import { clockReading } from "./helpers/clock-reading.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { afterEach, describe, expect, it } from "vitest";
import { fixtureNumberText } from "./helpers/fixture-number-text.js";
import { Hono, type Context } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { SqliteMissionControlActionStore } from "../src/adapters/sqlite-mission-control-action-store.js";
import { SqliteMissionControlWriteStore } from "../src/adapters/sqlite-mission-control-write-store.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { peerTrustGateMiddleware, requestPeer } from "../src/middleware/peer-trust-gate.js";
import { missionControlRoutes } from "../src/routes/mission-control.js";
import { nodeId } from "../src/domain/node-id.js";
import { fakeCredentialProtection } from "./helpers/xow7-protection.js";

// A real peer cannot be represented by loopback alone: this in-memory transport drives both production routes and the
// real SQLite action store while presenting the receiver's socket facts explicitly. It does not establish a real tailnet connection.
const otherHost = { incoming: { socket: { remoteAddress: "100.64.0.10", localAddress: "100.64.0.20" } }, outgoing: {} };
const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); setSelfHostId(null); });

async function destination(enforce: boolean) {
  const db = createDb(); databases.push(db); migrate(db, ALL_MIGRATIONS);
  const bus = new EventBus(new SqliteRigEventLog(db));
  const queue = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
  const actionLog = new MissionControlActionLog(new SqliteMissionControlActionStore(db));
  const writeContract = new MissionControlWriteContract({ clock: clockReading(() => new Date()), store: new SqliteMissionControlWriteStore({ db, eventBus: bus, queueRepo: queue, actionLog }), queueRepo: queue });
  const item = await queue.create({ sourceSession: "sender@rig", destinationSession: "worker@rig", body: "private fixture" });
  const peers: string[] = [];
  const app = new Hono();
  app.use("*", peerTrustGateMiddleware());
  app.use("*", async (c: Context, next) => {
    peers.push(requestPeer(c));
    c.set("missionControlWriteContract", writeContract);
    if (enforce) c.set("seatCredentialEnforce", new Set(["mission-control.action"]));
    await next();
  });
  app.route("/api/mission-control", missionControlRoutes());
  return { app, db, item, peers };
}

const bodyFor = (qitemId: string) => ({ verb: "annotate", qitemId, annotation: "reviewed", hostId: "destination" });

describe("mission-control actions across a host boundary", () => {
  it.each([
    ["bare actor", "engineer@rig", "source-host", "relay_identity_inconsistent"],
    ["disagreeing relay", "engineer@rig@source-host", "other-host", "relay_identity_inconsistent"],
    ["too many actor parts", "engineer@rig@source-host@extra", "source-host", "relay_identity_inconsistent"],
    ["receiver collision", "engineer@rig@target-host", "target-host", "relay_self_collision"],
    ["a relay that names the receiver", "engineer@rig@source-host", "target-host", "relay_self_collision"],
    ["actor names the receiver", "engineer@rig@target-host", "source-host", "relay_self_collision"],
    ["no actor", "", "source-host", "relay_identity_inconsistent"],
  ])("receiver refuses %s before recording an action", async (_label, actor, relay, error) => {
    const target = await destination(true); setSelfHostId("target-host");
    const result = await target.app.request("/api/mission-control/action", {
      method: "POST", headers: { "content-type": "application/json", ...(actor ? { "x-openrig-session": actor } : {}), "x-openrig-relay": relay },
      body: JSON.stringify({ verb: "annotate", qitemId: target.item.qitemId, annotation: "reviewed" }),
    }, otherHost);
    expect(target.peers).toEqual(["tailnet"]);
    expect(result.status).toBe(400);
    expect(await result.json()).toMatchObject({ error });
    expect(target.db.prepare("SELECT COUNT(*) AS n FROM mission_control_actions").get()).toEqual({ n: 0 });
  });

  it("control: the receiving route writes an already-qualified actor from a tailnet peer", async () => {
    const target = await destination(true); setSelfHostId("target-host");
    const result = await target.app.request("/api/mission-control/action", {
      method: "POST", headers: { "content-type": "application/json", "x-openrig-session": "engineer@rig@source-host" },
      body: JSON.stringify({ verb: "annotate", qitemId: target.item.qitemId, annotation: "reviewed" }),
    }, otherHost);
    expect(target.peers).toEqual(["tailnet"]);
    expect(result.status).toBe(200);
    expect(target.db.prepare("SELECT COUNT(*) AS n FROM mission_control_actions").get()).toEqual({ n: 1 });
  });

  it.each([false, true])("a locally resolved actor can act on its remote item (enforcing=%s)", async (enforce) => {
    const target = await destination(enforce);
    let targetStatus: number | undefined;
    const source = new Hono();
    source.use("*", peerTrustGateMiddleware());
    source.use("*", async (c, next) => {
      c.set("hostRegistryLoader", () => ({ ok: true, registry: { hosts: [{ id: "destination", transport: "http", url: "http://private-target" }] } }));
      c.set("remoteFetchProtection", fakeCredentialProtection);
      if (enforce) {
        c.set("seatCredentialEnforce", new Set(["mission-control.action"]));
        c.set("seatCredentialAnswer", { kind: "seat", seat: nodeId("seat-eng"), generation: "gen-1", sessionName: "engineer@rig" });
      }
      const remoteFetch: typeof fetch = async (input, init) => {
        setSelfHostId("target-host");
        try {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const response = await target.app.fetch(new Request(url, init), otherHost);
          targetStatus = response.status;
          return response;
        } finally { setSelfHostId("source-host"); }
      };
      c.set("remoteFetchImpl", remoteFetch);
      await next();
    });
    source.route("/api/mission-control", missionControlRoutes());
    setSelfHostId("source-host");
    const result = await source.request("/api/mission-control/action", {
      method: "POST", headers: { "content-type": "application/json", "x-openrig-session": "engineer@rig" },
      body: JSON.stringify(bodyFor(target.item.qitemId)),
    });
    expect(target.peers).toEqual(["tailnet"]);
    expect(result.status, `target status ${fixtureNumberText(targetStatus)}: ${await result.clone().text()}`).toBe(200);
    // The receiver records the relayed seat of the source host, one hop away: never a local seat, never verified here.
    expect(target.db.prepare("SELECT actor_session AS actor, identity_provenance AS provenance FROM mission_control_actions").all())
      .toEqual([{ actor: "engineer@rig@source-host", provenance: "relay:v1" }]);
  });

  it("a receiver that has not resolved its own host id refuses a relay (503) and records nothing", async () => {
    const target = await destination(true);
    const result = await target.app.request("/api/mission-control/action", {
      method: "POST", headers: { "content-type": "application/json", "x-openrig-session": "engineer@rig@source-host", "x-openrig-relay": "source-host" },
      body: JSON.stringify({ verb: "annotate", qitemId: target.item.qitemId, annotation: "reviewed" }),
    }, otherHost);
    expect(result.status).toBe(503);
    expect(await result.json()).toMatchObject({ error: "relay_receiver_unresolved" });
    expect(target.db.prepare("SELECT COUNT(*) AS n FROM mission_control_actions").get()).toEqual({ n: 0 });
  });
});
