import { clockReading } from "./helpers/clock-reading.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { fakeCredentialProtection } from "./helpers/xow7-protection.js";
// OPR.0.4.4.15 FR-4 — remote action forwarding on POST /api/mission-control/action.
//
// The load-bearing pins: hostId absent/local = the existing path
// byte-for-byte (write contract invoked); remote = server-side forward with
// the origin's structured response passed through VERBATIM (success AND
// failure — the fake-success negative); NOTHING written to the local write
// contract on the forwarded path (arch ruling 4 addition riding R15-3:
// origin's audit row is THE record); only the one verb allowlist gates.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { SqliteMissionControlActionStore } from "../src/adapters/sqlite-mission-control-action-store.js";
import { MissionControlWriteContract, type MissionControlActionResult } from "../src/domain/mission-control/mission-control-write-contract.js";
import { SqliteMissionControlWriteStore } from "../src/adapters/sqlite-mission-control-write-store.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { nodeId } from "../src/domain/node-id.js";
import type { SeatCredentialAnswer } from "../src/domain/seat-identity/seat-credentials.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { Hono } from "hono";
import { missionControlRoutes } from "../src/routes/mission-control.js";
import type { HostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";

const REGISTRY: HostRegistry = {
  hosts: [
    { id: "vps-b", transport: "http", url: "http://vps-b:7433" },
    { id: "ssh-1", transport: "ssh", target: "x.local" },
  ],
};

const LOCAL_ACTION_RESULT: MissionControlActionResult = {
  actionId: "local-act-1",
  verb: "resolve",
  qitemId: qitemId("qitem-1"),
  closedQitem: null,
  createdQitemId: null,
  notifyAttempted: false,
  notifyResult: null,
  auditedAt: "2026-07-08T14:00:00.000Z",
};

const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function makeApp(opts: { fetchImpl?: typeof fetch; enforce?: boolean; answer?: SeatCredentialAnswer } = {}) {
  const db = createDb();
  databases.push(db);
  migrate(db, ALL_MIGRATIONS);
  const eventBus = new EventBus(new SqliteRigEventLog(db));
  const queueRepo = composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
  const actionLog = new MissionControlActionLog(new SqliteMissionControlActionStore(db));
  const writeContract = new MissionControlWriteContract({ clock: clockReading(() => new Date()),
    store: new SqliteMissionControlWriteStore({ db, eventBus, queueRepo, actionLog }),
    queueRepo,
  });
  const localActs: unknown[] = [];
  vi.spyOn(writeContract, "act").mockImplementation((req) => {
    localActs.push(req);
    return Promise.resolve(LOCAL_ACTION_RESULT);
  });
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("missionControlWriteContract", writeContract);
    if (opts.enforce) c.set("seatCredentialEnforce", new Set(["mission-control.action"]));
    if (opts.answer) c.set("seatCredentialAnswer", opts.answer);
    c.set("hostRegistryLoader", () => ({ ok: true, registry: REGISTRY }));
    c.set("remoteFetchProtection", fakeCredentialProtection);
    if (opts.fetchImpl) c.set("remoteFetchImpl", opts.fetchImpl);
    c.set("eventBus", eventBus);
    await next();
  });
  app.route("/api/mission-control", missionControlRoutes());
  return { app, localActs };
}

const BASE_BODY = { verb: "resolve", qitemId: "qitem-1", actorSession: "human@host" };
// workspaces-x4ek: a forward needs this daemon's own host id, which qualifies the actor it relays.
const SELF = "host-a";

function post(app: Hono, body: Record<string, unknown>) {
  // P21: the caller's transport identity is the X-OpenRig-Session header (stamped by DaemonClient from
  // the seat env). Mirror it from the body's actorSession so these fixtures present a legit caller
  // (header == claim ⇒ tolerated); the forward then RE-STAMPS it and drops the body claim.
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (typeof body["actorSession"] === "string") headers["X-OpenRig-Session"] = body["actorSession"];
  return app.request("/api/mission-control/action", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

// workspaces-06u5: no bearer is sent. A token stays in the environment so the forward rows also pin that it is never read.
process.env["B"] = "remote-token";

describe("POST /action — FR-4 remote forwarding", () => {
  beforeEach(() => { setSelfHostId(SELF); });
  afterEach(() => { setSelfHostId(null); });

  it("hostId ABSENT: the existing local write path runs byte-for-byte", async () => {
    const { app, localActs } = makeApp();
    const res = await post(app, BASE_BODY);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(LOCAL_ACTION_RESULT);
    expect(localActs).toHaveLength(1);
  });

  it("hostId 'local': same local path (the contract's literal is not a remote)", async () => {
    const { app, localActs } = makeApp();
    const res = await post(app, { ...BASE_BODY, hostId: "local" });
    expect(res.status).toBe(200);
    expect(localActs).toHaveLength(1);
  });

  it("remote hostId: forwards the SAME body (minus hostId) with no Authorization (workspaces-06u5); origin's SUCCESS response passes through verbatim; LOCAL write contract untouched", async () => {
    const capture: { url?: string; init?: RequestInit | undefined } = {};
    const { app, localActs } = makeApp({
      fetchImpl: (url: string | URL | Request, init?: RequestInit) => {
        capture.url = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
        capture.init = init;
        return Promise.resolve(new Response(JSON.stringify({ ok: true, actionId: "origin-act-9", audited: "on-origin" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }));
      },
    });
    const res = await post(app, { ...BASE_BODY, hostId: "vps-b", annotation: "from the merged feed" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, actionId: "origin-act-9", audited: "on-origin" });
    expect(capture.url).toBe("http://vps-b:7433/api/mission-control/action");
    const fwdHeaders = capture.init?.headers as Record<string, string>;
    expect(Object.keys(fwdHeaders).filter((k) => k.toLowerCase() === "authorization")).toEqual([]);
    // P21 I2 cross-host RE-STAMP: the forward carries THIS daemon's derived actor + a relay marker,
    // and DROPS the inbound body actorSession claim — the origin derives the re-stamped actor.
    expect(fwdHeaders["X-OpenRig-Session"]).toBe(`human@host@${SELF}`); // re-stamped from the derived actor, qualified with this host (x4ek)
    expect(fwdHeaders["X-OpenRig-Relay"]).toBe(SELF); // relay provenance marked: the relaying host's own id
    // P21 review-actions deferral: the forward CARRIES the resolved provenance so the origin never
    // launders it. A CLI-derived (header-present) actor is carried as transport:v1 (origin ⇒ relay:v1).
    expect(fwdHeaders["X-OpenRig-Provenance"]).toBe("transport:v1");
    const forwarded = JSON.parse(typeof capture.init?.body === "string" ? capture.init.body : "") as Record<string, unknown>;
    expect(forwarded).toEqual({ verb: "resolve", qitemId: "qitem-1", annotation: "from the merged feed" }); // hostId AND actorSession stripped
    expect(forwarded).not.toHaveProperty("actorSession"); // the inbound claim never rides the wire
    expect(localActs).toEqual([]); // arch pin: local mission_control_actions CLEAN after forward
  });

  it("P21 forward PRESERVES claimed-era: a HEADERLESS (browser UI) action forwarded carries the claimed actor + X-OpenRig-Provenance=claimed:v1 — never upgraded to transport:v1", async () => {
    const capture: { init?: RequestInit | undefined } = {};
    const { app, localActs } = makeApp({
      fetchImpl: (_url: string | URL | Request, init?: RequestInit) => {
        capture.init = init;
        return Promise.resolve(new Response(JSON.stringify({ ok: true, actionId: "origin-act-ui" }), {
          status: 200, headers: { "Content-Type": "application/json" },
        }));
      },
    });
    // Browser UI: NO X-OpenRig-Session header, a body actorSession, targeting a REMOTE item.
    const res = await app.request("/api/mission-control/action", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ verb: "resolve", qitemId: "qitem-1", actorSession: "founder@host", hostId: "vps-b" }),
    });
    expect(res.status).toBe(200);
    const fwdHeaders = capture.init?.headers as Record<string, string>;
    expect(fwdHeaders["X-OpenRig-Session"]).toBe(`founder@host@${SELF}`); // the claimed actor rides the header, qualified with this host (x4ek)
    expect(fwdHeaders["X-OpenRig-Provenance"]).toBe("claimed:v1"); // PRESERVED — the origin cannot launder it to verified
    expect(JSON.parse(typeof capture.init?.body === "string" ? capture.init.body : "")).not.toHaveProperty("actorSession"); // body claim still stripped
    expect(localActs).toEqual([]);
  });

  it("enforces locally before forwarding and preserves the existing forward headers and body", async () => {
    const captures: RequestInit[] = [];
    const fetchImpl = ((_url: string | URL | Request, init?: RequestInit) => {
      captures.push(init ?? {});
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } }));
    }) as typeof fetch;
    const denied = makeApp({ fetchImpl, enforce: true });
    expect((await post(denied.app, { ...BASE_BODY, hostId: "vps-b" })).status).toBe(403);
    expect(captures).toEqual([]);
    expect(denied.localActs).toEqual([]);

    const answer: SeatCredentialAnswer = { kind: "seat", seat: nodeId("seat-human"), generation: "gen-1", sessionName: "human@host" };
    const label = makeApp({ fetchImpl, answer });
    const enforced = makeApp({ fetchImpl, answer, enforce: true });
    const body = { ...BASE_BODY, hostId: "vps-b", annotation: "audit" };
    expect((await post(label.app, body)).status).toBe(200);
    expect((await post(enforced.app, body)).status).toBe(200);
    expect(captures).toHaveLength(2);
    expect(captures[1]?.headers).toEqual(captures[0]?.headers);
    expect(captures[1]?.body).toEqual(captures[0]?.body);
    const forwardedBody = captures[1]?.body;
    expect(typeof forwardedBody).toBe("string");
    if (typeof forwardedBody !== "string") throw new Error("expected serialized forward body");
    expect(JSON.parse(forwardedBody)).toEqual({ verb: "resolve", qitemId: "qitem-1", annotation: "audit" });
    expect(enforced.localActs).toEqual([]);
  });

  it("origin REFUSAL passes through as structured failure — no fake success, local contract untouched", async () => {
    const { app, localActs } = makeApp({
      fetchImpl: () =>
        Promise.resolve(new Response(JSON.stringify({ error: "qitem qitem-1 not found on this host" }), { status: 404, headers: { "Content-Type": "application/json" } })),
    });
    const res = await post(app, { ...BASE_BODY, hostId: "vps-b" });
    expect(res.status).toBe(502);
    const data = (await res.json()) as Record<string, unknown>;
    expect(data).toMatchObject({ error: "remote_action_failed", hostId: "vps-b", failureClass: "remote-error", remoteStatus: 404 });
    expect(typeof data["detail"] === "string" ? data["detail"] : "").toContain("not found on this host");
    expect(localActs).toEqual([]);
  });

  it("origin unreachable at action time: structured per-host error (never optimistic), never hangs (deadline through body)", async () => {
    const { app, localActs } = makeApp({
      fetchImpl: () => Promise.reject(new Error("ECONNREFUSED")),
    });
    const res = await post(app, { ...BASE_BODY, hostId: "vps-b" });
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: "remote_action_failed", failureClass: "unreachable", detail: "ECONNREFUSED" });
    expect(localActs).toEqual([]);
  });

  it("reports the exact body-timeout and empty HTTP-refusal diagnostics", async () => {
    let started: (() => void) | undefined;
    const fetchStarted: Promise<void> = new Promise((resolve) => { started = resolve; });
    const stalled = makeApp({ fetchImpl: () => { started?.(); return Promise.resolve(new Response(new ReadableStream({ start() { return; } }), { status: 503 })); } });
    vi.useFakeTimers();
    try {
      const pending = post(stalled.app, { ...BASE_BODY, hostId: "vps-b" });
      await fetchStarted;
      await vi.advanceTimersByTimeAsync(10_000);
      const res = await pending;
      expect(res.status).toBe(502);
      expect(await res.json()).toMatchObject({ failureClass: "unreachable", remoteStatus: 503, detail: "remote action timed out: response headers arrived (HTTP 503) but the body never completed" });
    } finally { vi.useRealTimers(); }
    const refused = makeApp({ fetchImpl: () => Promise.resolve(new Response(null, { status: 503 })) });
    const res = await post(refused.app, { ...BASE_BODY, hostId: "vps-b" });
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ failureClass: "remote-error", remoteStatus: 503, detail: "HTTP 503" });
  });

  it("SSH-declared and unknown hosts fail structurally BEFORE any wire attempt", async () => {
    let wireTouched = false;
    const { app } = makeApp({
      fetchImpl: () => {
        wireTouched = true;
        return Promise.resolve(new Response("{}", { status: 200 }));
      },
    });
    const ssh = await post(app, { ...BASE_BODY, hostId: "ssh-1" });
    expect(ssh.status).toBe(502);
    expect(await ssh.json()).toMatchObject({ failureClass: "unsupported-transport" });
    const ghost = await post(app, { ...BASE_BODY, hostId: "ghost" });
    expect(await ghost.json()).toMatchObject({ failureClass: "unknown-host" });
    expect(wireTouched).toBe(false);
  });

  it("the verb allowlist gates BEFORE any forward (one allowlist, no duplicated validation)", async () => {
    let wireTouched = false;
    const { app } = makeApp({
      fetchImpl: () => {
        wireTouched = true;
        return Promise.resolve(new Response("{}", { status: 200 }));
      },
    });
    const res = await post(app, { verb: "reboot-host", qitemId: "q", actorSession: "a", hostId: "vps-b" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "verb_unknown" });
    expect(wireTouched).toBe(false);
  });

  // workspaces-x4ek (build-arch ruling): the forward refuses, before any wire attempt and with no local write, when it cannot name the
  // actor's host honestly or when it would be a second hop; an action addressed to this host's own id is a local action.
  describe("workspaces-x4ek: what a forward refuses", () => {
    function wireApp(peer?: { incoming: { socket: { remoteAddress: string; localAddress: string } }; outgoing: object }) {
      const wire: RequestInit[] = [];
      const made = makeApp({
        fetchImpl: (_url: string | URL | Request, init?: RequestInit) => {
          wire.push(init ?? {});
          return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } }));
        },
      });
      const send = (body: Record<string, unknown>, headers: Record<string, string> = {}) => made.app.request("/api/mission-control/action", {
        method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
      }, peer);
      return { ...made, wire, send };
    }
    const FORWARD = { verb: "resolve", qitemId: "qitem-1", hostId: "vps-b" };

    it.each([
      ["no self host id", null, "relay_host_unresolved"],
      ["a reserved self host id", "local", "relay_host_unresolved"],
      ["a self host id equal to the target's registry id", "vps-b", "local"],
    ])("%s", async (_label, selfId, expected) => {
      setSelfHostId(selfId);
      const { send, wire, localActs } = wireApp();
      const res = await send(FORWARD, { "X-OpenRig-Session": "human@host" });
      expect(wire).toEqual([]);
      if (expected === "local") {
        // vps-b is this daemon's own id: the action is written here, never relayed to itself.
        expect(res.status).toBe(200);
        expect(localActs).toHaveLength(1);
        return;
      }
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: expected, hostId: "vps-b" });
      expect(localActs).toEqual([]);
    });

    it.each([
      ["an actor that is already another host's seat", {}, { "X-OpenRig-Session": "human@host@host-c" }, undefined, "relay_chain_refused"],
      ["a request relayed to this host", {}, { "X-OpenRig-Session": "human@host@host-c", "X-OpenRig-Relay": "host-c" }, undefined, "relay_chain_refused"],
      // A bare seat header from another host is already dropped as unproven (actor_required); the UI's body actor is what reaches the forward.
      ["a request from another tailnet host", { incoming: { socket: { remoteAddress: "100.64.0.10", localAddress: "100.64.0.20" } }, outgoing: {} }, {}, "founder@host", "relay_chain_refused"],
      ["a UI actor that is not a seat name", {}, {}, "founder", "relay_actor_invalid"],
    ] as const)("refuses %s", async (_label, peer, headers, claim, error) => {
      const { send, wire, localActs } = wireApp("incoming" in peer ? peer : undefined);
      const res = await send(claim === undefined ? FORWARD : { ...FORWARD, actorSession: claim }, headers);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error, hostId: "vps-b" });
      expect(wire).toEqual([]);
      expect(localActs).toEqual([]);
    });

    it("a self-qualified actor is canonicalized once and qualified once, never twice", async () => {
      const { send, wire } = wireApp();
      expect((await send(FORWARD, { "X-OpenRig-Session": `human@host@${SELF}` })).status).toBe(200);
      expect((wire[0]?.headers as Record<string, string>)["X-OpenRig-Session"]).toBe(`human@host@${SELF}`);
    });
  });
});
