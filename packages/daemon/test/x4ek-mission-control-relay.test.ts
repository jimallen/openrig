import { afterEach, describe, expect, it } from "vitest";
import { Hono, type Context } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { SqliteMissionControlActionStore } from "../src/adapters/sqlite-mission-control-action-store.js";
import { SqliteMissionControlWriteStore } from "../src/adapters/sqlite-mission-control-write-store.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { peerTrustGateMiddleware, requestPeer } from "../src/middleware/peer-trust-gate.js";
import { missionControlRoutes } from "../src/routes/mission-control.js";
import { fakeCredentialProtection } from "./helpers/xow7-protection.js";

// A real peer cannot be represented by loopback alone: this in-memory transport drives both production routes and the
// real SQLite action store while presenting the receiver's socket facts explicitly. It does not establish a real tailnet connection.
const otherHost = { incoming: { socket: { remoteAddress: "100.64.0.10", localAddress: "100.64.0.20" } }, outgoing: {} };
const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); setSelfHostId(null); });

async function destination(enforce: boolean) {
  const db = createDb(); databases.push(db); migrate(db, ALL_MIGRATIONS);
  const bus = new EventBus(db, new SqliteRigEventLog(db));
  const queue = new QueueRepository(db, bus, sqliteQueuePorts(db), { validateRig: () => true });
  const actionLog = new MissionControlActionLog(new SqliteMissionControlActionStore(db));
  const writeContract = new MissionControlWriteContract({ store: new SqliteMissionControlWriteStore({ db, eventBus: bus, queueRepo: queue, actionLog }), queueRepo: queue });
  const item = await queue.create({ sourceSession: "sender@rig", destinationSession: "worker@rig", body: "private fixture" });
  const peers: string[] = [];
  const app = new Hono();
  app.use("*", peerTrustGateMiddleware());
  app.use("*", async (c: Context, next) => {
    peers.push(requestPeer(c));
    c.set("missionControlWriteContract" as never, writeContract);
    if (enforce) c.set("seatCredentialEnforce" as never, new Set(["mission-control.action"]));
    await next();
  });
  app.route("/api/mission-control", missionControlRoutes());
  return { app, db, item, peers };
}

const bodyFor = (qitemId: string) => ({ verb: "annotate", qitemId, annotation: "reviewed", hostId: "destination" });

describe("mission-control actions across a host boundary", () => {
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
      c.set("hostRegistryLoader" as never, () => ({ ok: true, registry: { hosts: [{ id: "destination", transport: "http", url: "http://private-target" }] } }));
      c.set("remoteFetchProtection" as never, fakeCredentialProtection);
      if (enforce) {
        c.set("seatCredentialEnforce" as never, new Set(["mission-control.action"]));
        c.set("seatCredentialAnswer" as never, { kind: "seat", sessionName: "engineer@rig" });
      }
      c.set("remoteFetchImpl" as never, async (url: string, init: RequestInit) => {
        setSelfHostId("target-host");
        try {
          const response = await target.app.fetch(new Request(url, init), otherHost);
          targetStatus = response.status;
          return response;
        } finally { setSelfHostId("source-host"); }
      });
      await next();
    });
    source.route("/api/mission-control", missionControlRoutes());
    setSelfHostId("source-host");
    const result = await source.request("/api/mission-control/action", {
      method: "POST", headers: { "content-type": "application/json", "x-openrig-session": "engineer@rig" },
      body: JSON.stringify(bodyFor(target.item.qitemId)),
    });
    expect(target.peers).toEqual(["tailnet"]);
    expect(result.status, `target status ${targetStatus}: ${await result.clone().text()}`).toBe(200);
    expect(target.db.prepare("SELECT COUNT(*) AS n FROM mission_control_actions").get()).toEqual({ n: 1 });
  });
});
