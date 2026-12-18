import { clockFromDate } from "./helpers/clock-from-date.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { parseInstant } from "../src/domain/time-values.js";
import { testPumpCustody } from "./helpers/pump-custody.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { targetNode, targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
// Seat Messaging S4h: a message to a seat on another host. Two real databases, two real pumps, the real route and the real SessionTransport,
// joined by a fetch that calls the far app in process, so every far answer is the route's own. The far seat's gate and hop are stubs: the real
// pair of daemons is in cross-host-messages.real.test.ts.
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import type { HostRegistryLoadResult } from "../src/domain/hosts/hosts-registry-reader.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { MESSAGE_MAX_BYTES, SessionTransport } from "../src/domain/session-transport.js";
import { MESSAGE_NOT_FOUND, OriginPollsSenderReturn, crossHostMessageId, FarDaemons, FarSeatDirectory, farSeatName, parseFarSeat, withFarSeats } from "../src/domain/seat-messaging/far-daemon.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { PumpHandOff } from "../src/domain/seat-messaging/hand-off.js";
import { MessagePump } from "../src/domain/seat-messaging/message-pump.js";
import { nodeSleep, nodeTimerPort } from "../src/adapters/node-timer.js";
import { messageId, type LastHop, type SeatGate } from "../src/domain/seat-messaging/ports.js";
import { NO_SEAT_MESSAGING_PORTS, type SeatMessagingPorts, type SenderReturn } from "../src/domain/seat-messaging/pump-ports.js";
import { MESSAGE_STUCK_AFTER_MS, SeatMessagingHealthSource } from "../src/domain/seat-messaging/message-health.js";
import { messageRoutes } from "../src/routes/messages.js";
import { createTestApp } from "./helpers/test-app.js";
import { stubOf, tmuxStub } from "./helpers/tmux-stub.js";
import { setContextValue } from "./helpers/context.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import type { HostDirectory } from "../src/domain/seat-messaging/reply-path.js";
import { wrapPaneEnvelope } from "../src/lib/pane-envelope.js";
import { waitBound, waitTimedOut } from "./helpers/wait-timeout.js";
import { HttpRemoteDaemonClient } from "../src/adapters/remote-daemon-http.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { gateRecordAt } from "./helpers/gate-record.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteQueuedMessages } from "../src/adapters/sqlite-queued-messages.js";
import { readQueuedBody } from "../src/domain/seat-messaging/queued-messages.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const FAR_SEAT = "dev@far";
const LOCAL_SENDER = "lead@near";
const NEAR = "near-host";
const FAST = { tickMs: 5, pauseRecheckMs: 5, backoffMs: [1, 1, 1] };
const until = async (check: () => boolean, what: string) => {
  const bound = waitBound(400 * 5);
  for (let i = 0; i < bound.attempts(400); i++) { if (check()) return; await new Promise((r) => setTimeout(r, 5)); }
  throw waitTimedOut(`timed out: ${what}`, bound);
};
const rowOf = (db: Database.Database, id: string) => db.prepare("SELECT * FROM outbox_entries WHERE outbox_id = ?").get(id) as Record<string, unknown> | undefined;
const rowCount = (db: Database.Database) => (db.prepare("SELECT count(*) AS n FROM outbox_entries").get() as { n: number }).n;
const post = (app: Hono, path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.fetch(new Request(`http://far${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }));

interface Side { db: Database.Database; app: Hono; store: MessageStore; hopCalls: string[]; pump: MessagePump; seen: Set<string> }

/** One daemon. `seatPorts` is what its own seats get; `far` adds the far seats, as startup does. */
function side(opts: { gated: boolean; pumpOff?: boolean; far?: FarDaemons; senders?: SenderReturn; seatTakes?: boolean; hosts?: HostDirectory }): Side {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
  const eventBus = new EventBus(new SqliteRigEventLog(db));
  const rig = rigRepo.createRig("far");
  const node = rigRepo.addNode(rig.id, mintLogicalId("dev"), { role: "worker", runtime: "claude-code" });
  forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(node.id, mintSessionName(FAR_SEAT)).id, "running");
  seedSeatBinding(sessionRegistry, node.id, { attachmentType: "tmux", tmuxSession: FAR_SEAT, tmuxPane: "%1" });
  const hopCalls: string[] = [];
  const seen: Set<string> = new Set();
  const gate: SeatGate = { version: 1, lookup: (_seat, id) => Promise.resolve((seen.has(id) ? { kind: "seen", record: gateRecordAt(id, "2026-11-01T00:00:00.000Z") } : { kind: "not_seen" })) };
  const hop: LastHop = { attempt: (m) => { hopCalls.push(m.ids[0]); if (opts.seatTakes !== false) seen.add(m.ids[0]); return Promise.resolve({ kind: "sent" }); } };
  const store = new MessageStore(db);
  const own: SeatMessagingPorts = opts.gated ? { gateFor: () => gate, hopFor: () => hop } : NO_SEAT_MESSAGING_PORTS;
  const ports = opts.far ? withFarSeats(own, opts.far, (id) => store.senderOf(id), systemClock) : own;
  // The real directory, as the daemon builds it: a row is bound to the occupant the database names, and the pump reads the same one.
  const inner = new DbSeatDirectory(db, new SqliteSessionRecords(db));
  const pump = new MessagePump({
    store, ports, directory: opts.far ? new FarSeatDirectory(inner) : inner, held: { status: () => "held" },
    senders: opts.senders ?? { returnToSender: () => Promise.resolve({ kind: "returned", qitemId: mintQitemId("q") }) }, clock: systemClock, timing: FAST,
    sleep: nodeSleep,
    timers: nodeTimerPort,
  });
  const tmuxAdapter = tmuxStub({
    hasSession: () => Promise.resolve(true), probeSession: () => Promise.resolve({ state: "present" as const }), capturePaneContent: () => Promise.resolve("idle\n❯ "),
    listSessions: () => Promise.resolve([]), listWindows: () => Promise.resolve([]), listPanes: () => Promise.resolve([]), getPanePid: () => Promise.resolve(null), getPaneCommand: () => Promise.resolve(null),
    sendText: () => { return Promise.reject(new Error("no write outside the pump")); }, sendKeys: () => { return Promise.reject(new Error("no write outside the pump")); },
  });
  if (!opts.pumpOff) tmuxAdapter.messageHandOff = new PumpHandOff(store, pump, ports);
  const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db),  seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, agentActivityStore: new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus }), eventBus, tmuxAdapter, sleep: () => Promise.resolve(undefined) });
  const app = new Hono();
  app.use("*", async (c, next) => { setContextValue(c, "sessionTransport", transport); setContextValue(c, "outboxHandler", new OutboxHandler(db)); await next(); });
  // typed variable, so the lane port adds no cast to this file
  app.use("*", createMiddleware<{ Variables: { seatMessages: MessageStore } }>(async (c, next) => { c.set("seatMessages", store); await next(); }));
  app.get("/healthz", (c) => c.json({ status: "ok", ...(transport.messageHandOff ? { messaging: 1 } : {}) }));
  app.route("/api/messages", messageRoutes({ far: opts.far, hosts: opts.hosts }));
  return { db, app, store, hopCalls, pump, seen };
}

const postBound = (side: Side, body: Record<string, unknown>) => {
  const node = side.db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev'").get() as { id: string };
  return post(side.app, "/api/messages/accept-bound", { ...body, targetNodeId: node.id });
};

const originBody = (over: Record<string, unknown> = {}) => ({ id: "m1", seat: FAR_SEAT, body: "the text", origin: { host: NEAR, sender: `${LOCAL_SENDER}@${NEAR}` }, class: "content", ...over });

describe("the far binding storage boundary", () => {
  it("refuses a protected row when no target node was supplied", () => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const outbox = new OutboxHandler(db);
      expect(() => outbox.record({ messageClass: "content", outboxId: "missing-node", senderSession: LOCAL_SENDER, destinationSession: FAR_SEAT,
        body: "text", requireTargetNode: true }, targetNode.noLocalNode())).toThrow("target node");
      expect(outbox.getById("missing-node")).toBeNull();
    } finally { db.close(); }
  });

  it("refuses a protected row if the schema cannot persist its node", () => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS.filter((m) => m.name !== "135_outbox_target_node.sql" && m.name !== "136_outbox_far_binding.sql"));
      const outbox = new OutboxHandler(db);
      expect(() => outbox.record({ messageClass: "content", outboxId: "must-not-write", senderSession: LOCAL_SENDER, destinationSession: FAR_SEAT,
        body: "text", requireTargetNode: true }, targetNode.node(mintNodeId("node-a")))).toThrow("Cannot persist the target node");
      expect(outbox.getById("must-not-write")).toBeNull();
    } finally { db.close(); }
  });
});

describe("the far daemon's accept", () => {
  let far: Side;
  beforeEach(() => { far = side({ gated: true }); });

  it("commits one row under (origin host, id), however often it is repeated, and answers the same", async () => {
    const first = await postBound(far, originBody());
    const second = await postBound(far, originBody());
    expect([first.status, second.status]).toEqual([200, 200]);
    const id = crossHostMessageId(NEAR, "m1");
    expect((await first.json() as { id: string }).id).toBe(id);
    expect((await second.json() as { id: string }).id).toBe(id);
    expect(rowCount(far.db)).toBe(1);
    expect(rowOf(far.db, id)).toMatchObject({ destination_session: FAR_SEAT, body: "the text", sender_session: `${LOCAL_SENDER}@${NEAR}`, message_pump_owned: 1, class: "content", lane: 2 });
  });

  it("an accept writes nothing to the seat itself, and a repeat after it arrived does not send it again", async () => {
    await postBound(far, originBody());
    const id = crossHostMessageId(NEAR, "m1");
    await until(() => far.hopCalls.includes(id), "the far pump's attempt");
    far.seen.add(id);
    await new Promise((r) => setTimeout(r, 5));
    await far.pump.tick();
    expect(rowOf(far.db, id)?.["message_state"]).toBe("received");
    const attempts = far.hopCalls.length;
    const again = await postBound(far, originBody());
    expect(again.status).toBe(200);
    await new Promise((r) => setTimeout(r, 5));
    await far.pump.tick();
    expect(far.hopCalls.length).toBe(attempts);
    expect(rowCount(far.db)).toBe(1);
  });

  it("the same id from two origins is two messages", async () => {
    await postBound(far, originBody());
    await postBound(far, originBody({ origin: { host: "other-host", sender: `${LOCAL_SENDER}@other-host` } }));
    expect(rowCount(far.db)).toBe(2);
  });

  it("the same key with another body is delivery_identity_conflict, and the row keeps its text", async () => {
    await postBound(far, originBody());
    const res = await postBound(far, originBody({ body: "changed" }));
    expect(res.status).toBe(409);
    expect((await res.json() as { code: string }).code).toBe("delivery_identity_conflict");
    expect(rowOf(far.db, crossHostMessageId(NEAR, "m1"))?.["body"]).toBe("the text");
  });

  it.each(["wake-intent-1", "guard-send-1"])("refuses the daemon's own id %s, so a remote caller never reaches the drain", async (id) => {
    const res = await postBound(far, originBody({ id }));
    expect(res.status).toBe(400);
    expect(rowCount(far.db)).toBe(0);
  });

  it("takes a daemon-minted id: the sender's seat-msg- ids are what it carries", async () => {
    expect((await postBound(far, originBody({ id: "seat-msg-abc" }))).status).toBe(200);
  });

  it.each(["lifecycle", "command"])("refuses class %s: a remote caller does not get a lower lane or a command", async (messageClass) => {
    expect((await postBound(far, originBody({ class: messageClass }))).status).toBe(400);
    expect(rowCount(far.db)).toBe(0);
  });

  // workspaces-45hp: the sender's urgency crosses with the message, as the far daemon's own word; nothing else makes it urgent.
  const urgencyOf = (db: Database.Database, id: string) => rowOf(db, id)?.["urgency"];
  it("q9sc: acknowledges the urgency actually stored, including an idempotent repeat", async () => {
    const first = await postBound(far, originBody({ id: "ack-u", urgency: "urgent" }));
    expect(await first.json()).toMatchObject({ ok: true, urgency: "urgent" });
    const repeat = await postBound(far, originBody({ id: "ack-u", urgency: "routine" }));
    expect(await repeat.json()).toMatchObject({ ok: true, urgency: "urgent" });
    const routine = await postBound(far, originBody({ id: "ack-r" }));
    expect(await routine.json()).toMatchObject({ ok: true, urgency: "routine" });
  });
  it("45hp: takes urgency urgent, and stores the row urgent; an accept naming routine, or without it, is routine", async () => {
    expect((await postBound(far, originBody({ id: "u1", urgency: "urgent" }))).status).toBe(200);
    expect((await postBound(far, originBody({ id: "n1", urgency: "routine" }))).status).toBe(200);
    expect((await postBound(far, originBody({ id: "r1" }))).status).toBe(200);
    expect([urgencyOf(far.db, crossHostMessageId(NEAR, "u1")), urgencyOf(far.db, crossHostMessageId(NEAR, "n1")), urgencyOf(far.db, crossHostMessageId(NEAR, "r1"))])
      .toEqual(["urgent", "routine", "routine"]);
  });
  it.each([["now"], [true], [null]])("45hp: refuses urgency %j, with no row", async (urgency) => {
    const res = await postBound(far, originBody({ urgency }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "invalid_accept" });
    expect(rowCount(far.db)).toBe(0);
  });

  // workspaces-865n: the Message aggregate's one idempotency rule at the cross-host entry. Class is identity everywhere.
  it("a replay that differs only in class is a delivery_identity_conflict, and the row keeps its first class", async () => {
    expect((await postBound(far, originBody())).status).toBe(200);
    const again = await postBound(far, originBody({ class: "nudge" }));
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ code: "delivery_identity_conflict" });
    expect(rowOf(far.db, crossHostMessageId(NEAR, "m1"))).toMatchObject({ class: "content" });
  });

  it("the one accepted widening: a row stored with no class is read as content, so a content replay is the same message", async () => {
    expect((await postBound(far, originBody())).status).toBe(200);
    far.db.prepare("UPDATE outbox_entries SET class = NULL WHERE outbox_id = ?").run(crossHostMessageId(NEAR, "m1"));
    expect((await postBound(far, originBody())).status).toBe(200);
    expect((await postBound(far, originBody({ class: "nudge" }))).status).toBe(409);
  });

  it("takes class nudge, in the content lane", async () => {
    await postBound(far, originBody({ class: "nudge" }));
    expect(rowOf(far.db, crossHostMessageId(NEAR, "m1"))).toMatchObject({ class: "nudge", lane: 2 });
  });

  it("refuses a sender that is not of the origin host, so a key can't be spent in another host's name", async () => {
    expect((await postBound(far, originBody({ origin: { host: NEAR, sender: "lead@near@elsewhere" } }))).status).toBe(400);
    expect(rowCount(far.db)).toBe(0);
    expect((await postBound(far, originBody({ origin: { host: NEAR, sender: "unknown" } }))).status).toBe(200);
  });

  it("refuses a lifecycle class at the remote entry without recording a row", async () => {
    const response = await postBound(far, originBody({ class: "command" }));
    expect(response.status).toBe(400);
    expect((await response.json() as { code: string }).code).toBe("invalid_accept");
    expect(rowCount(far.db)).toBe(0);
  });

  it("refuses a body the pump could never carry, with no row", async () => {
    expect((await postBound(far, originBody({ body: "/compact" }))).status).toBe(400);
    expect((await postBound(far, originBody({ body: "!rm -rf x" }))).status).toBe(400);
    expect(rowCount(far.db)).toBe(0);
  });

  it.each([
    ["an id that is no string", { id: 7 }],
    ["an id outside the marker alphabet", { id: "a b" }],
    ["no seat", { seat: "" }],
    ["no body", { body: "" }],
    ["a body that is no string", { body: 7 }],
    ["no origin", { origin: null }],
    ["an origin host outside its alphabet", { origin: { host: "a b", sender: "unknown" } }],
  ])("refuses %s, with no row", async (_name, over) => {
    const res = await postBound(far, originBody(over));
    expect(res.status).toBe(400);
    expect((await res.json() as { code: string }).code).toBe("invalid_accept");
    expect(rowCount(far.db)).toBe(0);
  });

  it("refuses a first legacy accept on an upgraded receiver without creating a row", async () => {
    const response = await post(far.app, "/api/messages/accept", originBody({ id: "old-sender-first", seat: "ghost@far" }));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "far_unbound: a first remote acceptance requires the original target node", code: "far_unbound" });
    expect(rowCount(far.db)).toBe(0);
    expect(far.hopCalls).toEqual([]);
  });

  it("the bound and legacy routes share one id and reject a different bound node", async () => {
    const node = far.db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev'").get() as { id: string };
    const first = await post(far.app, "/api/messages/accept-bound", originBody({ targetNodeId: node.id }));
    expect(first.status).toBe(200);
    expect((await post(far.app, "/api/messages/accept", originBody())).status).toBe(200);
    const mismatch = await post(far.app, "/api/messages/accept-bound", originBody({ targetNodeId: `other-${node.id}` }));
    expect(mismatch.status).toBe(409);
    expect(rowCount(far.db)).toBe(1);
  });

  // workspaces-39r49 (L499, 865n): /accept-bound sets targetNode.required=true so an unbound stored row conflicts instead of matching.
  it("/accept-bound refuses a replay whose stored row has no bound target node", async () => {
    const node = far.db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev'").get() as { id: string };
    const first = await post(far.app, "/api/messages/accept-bound", originBody({ targetNodeId: node.id }));
    expect(first.status).toBe(200);
    far.db.prepare("UPDATE outbox_entries SET target_node_id = NULL").run();
    const replayBound = await post(far.app, "/api/messages/accept-bound", originBody({ targetNodeId: node.id }));
    expect(replayBound.status).toBe(409);
    expect(await replayBound.json()).toMatchObject({ code: "delivery_identity_conflict" });
  });

  it("reads back an accepted id after its seat node has gone, without re-admitting it", async () => {
    const binding = await (await far.app.fetch(new Request(`http://far/api/messages/accept-bound?seat=${encodeURIComponent(FAR_SEAT)}`))).json() as { nodeId: string };
    const body = originBody({ targetNodeId: binding.nodeId });
    expect((await post(far.app, "/api/messages/accept-bound", body)).status).toBe(200);
    far.db.prepare("DELETE FROM nodes WHERE id = ?").run(binding.nodeId);
    expect((await post(far.app, "/api/messages/accept-bound", body)).status).toBe(200);
    expect((await post(far.app, "/api/messages/accept", originBody())).status).toBe(200);
    const conflict = await post(far.app, "/api/messages/accept", originBody({ body: "changed" }));
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: "The message id already names different content or target identity.", code: "delivery_identity_conflict" });
    expect(rowCount(far.db)).toBe(1);
  });

  it("does not accept a bound message after the seat node is removed and recreated", async () => {
    const binding = await (await far.app.fetch(new Request(`http://far/api/messages/accept-bound?seat=${encodeURIComponent(FAR_SEAT)}`))).json() as { seat: string; nodeId: string };
    expect(binding.seat).toBe(FAR_SEAT);
    const rig = must(new RigRepository(new SqliteRigRepositoryRecords(far.db)).findRigsByName("far")[0]);
    far.db.prepare("DELETE FROM nodes WHERE id = ?").run(binding.nodeId);
    const replacement = new RigRepository(new SqliteRigRepositoryRecords(far.db)).addNode(rig.id, mintLogicalId("dev"), { role: "worker", runtime: "claude-code" });
    const registry = new SessionRegistry(new SqliteSessionRecords(far.db));
    forceSessionStatus(registry, registry.registerSession(replacement.id, mintSessionName(FAR_SEAT)).id, "running");
    seedSeatBinding(registry, replacement.id, { attachmentType: "tmux", tmuxSession: FAR_SEAT, tmuxPane: "%1" });
    expect(replacement.id).not.toBe(binding.nodeId);
    const response = await post(far.app, "/api/messages/accept-bound", originBody({ targetNodeId: binding.nodeId }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "target_replaced" });
    expect(rowCount(far.db)).toBe(0);
    expect(far.hopCalls).toEqual([]);
  });

  it("a bound accept refuses a replaced node and commits nothing", async () => {
    const actual = far.db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev'").get() as { id: string };
    const res = await post(far.app, "/api/messages/accept-bound", originBody({ targetNodeId: `old-${actual.id}` }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "target_replaced" });
    expect(rowCount(far.db)).toBe(0);
    expect(far.hopCalls).toEqual([]);
  });

  it("a body over the limit is 413, with no row", async () => {
    expect((await postBound(far, originBody({ body: "x".repeat(MESSAGE_MAX_BYTES + 1) }))).status).toBe(413);
    expect(rowCount(far.db)).toBe(0);
  });

  it("an ambiguous seat is 409, not 404", async () => {
    const stub = new Hono();
    stub.use("*", async (c, next) => { setContextValue(c, "sessionTransport", { messageHandOff: {}, resolveSessions: () => Promise.resolve({ ok: false, code: "ambiguous", error: "two seats" }) }); await next(); });
    stub.route("/api/messages", messageRoutes({}));
    const res = await post(stub, "/api/messages/accept-bound", originBody({ targetNodeId: "node" }));
    expect(res.status).toBe(409);
    expect((await res.json() as { code: string }).code).toBe("seat_unresolved");
  });

  it("names an unknown seat 404, with no row", async () => {
    expect((await postBound(far, originBody({ seat: "ghost@far" }))).status).toBe(404);
    expect(rowCount(far.db)).toBe(0);
  });

  it("a seat with no gate is refused, with no row: nothing could confirm it", async () => {
    const ungated = side({ gated: false });
    const res = await postBound(ungated, originBody());
    expect(res.status).toBe(409);
    expect((await res.json() as { code: string }).code).toBe("seat_not_gated");
    expect(rowCount(ungated.db)).toBe(0);
  });

  it("with the pump off it is 503", async () => {
    const off = side({ gated: true, pumpOff: true });
    expect((await post(off.app, "/api/messages/accept", originBody())).status).toBe(503);
  });

  it("reads a cross-host row's state, and nothing else", async () => {
    await postBound(far, originBody());
    const id = crossHostMessageId(NEAR, "m1");
    const res = await far.app.fetch(new Request(`http://far/api/messages/${id}`));
    expect(res.status).toBe(200);
    const shown = await res.json() as Record<string, unknown>;
    expect(shown).toMatchObject({ id, state: "open" });
    expect(JSON.stringify(shown)).not.toContain("the text");
    far.store.accept({ messageClass: "content", id: messageId("plain"), seat: FAR_SEAT, sender: "a@b", body: "x" }, targetNodeAtAdmission(new FarSeatDirectory(new DbSeatDirectory(far.db, new SqliteSessionRecords(far.db))), FAR_SEAT));
    const local = await far.app.fetch(new Request("http://far/api/messages/plain"));
    expect(local.status).toBe(404);
    expect((await local.json() as { error: string }).error).toBe("message_not_found");
    expect((await far.app.fetch(new Request(`http://far/api/messages/${crossHostMessageId(NEAR, "nope")}`))).status).toBe(404);
  });

  it("says whether its seat takes a pumped message", async () => {
    expect(await (await far.app.fetch(new Request(`http://far/api/messages/takes?seat=${encodeURIComponent(FAR_SEAT)}`))).json()).toEqual({ takes: true, seat: FAR_SEAT });
    expect(await (await far.app.fetch(new Request("http://far/api/messages/takes?seat=ghost%40far"))).json()).toEqual({ takes: false });
    const ungated = side({ gated: false });
    expect(await (await ungated.app.fetch(new Request(`http://far/api/messages/takes?seat=${encodeURIComponent(FAR_SEAT)}`))).json()).toEqual({ takes: false });
  });
});

// workspaces-o9o.16: a message from another host names that host, and its reply line is a command that works here or says there is none.
// The envelope is the one the sending CLI writes (wrapPaneEnvelope is its byte-identical twin); only this host's registry knows the origin's name.
describe("an arrival from another host", () => {
  const STU = "host-148dbc2f";
  const SENT = "2026-11-16T09:31:00.000Z";
  const named: HostDirectory = { nameFor: (id) => (id === STU ? "stu" : null) };
  const unnamed: HostDirectory = { nameFor: () => null };
  const envelope = (from: string | undefined, text = "hello") => wrapPaneEnvelope(from, FAR_SEAT, text, { stampISO: SENT });
  const arrive = async (hosts: HostDirectory, from: string | undefined, sender: string, over: Record<string, unknown> = {}) => {
    const far = side({ gated: true, hosts });
    const res = await postBound(far, { id: "m1", seat: FAR_SEAT, body: envelope(from), class: "content", origin: { host: STU, sender }, ...over });
    expect(res.status).toBe(200);
    return String(rowOf(far.db, crossHostMessageId(STU, "m1"))?.["body"]);
  };
  const lines = (from: string, reply: string, text = "hello") => [`From: ${from}`, `To: ${FAR_SEAT}`, "Sent: 11-16 09:31Z", "---", text, "---", reply].join("\n");

  it("(a) a seat on a host this registry names: From names it, and the reply is a command that reaches it", async () => {
    expect(await arrive(named, `build-impl@openrig@${STU}`, `build-impl@openrig@${STU}`))
      .toBe(lines("build-impl@openrig@stu", "↩ Reply: rig send build-impl@openrig@stu '...'"));
  });

  it("(b) a seat on a host this registry cannot name: the reply line says there is no path, and why", async () => {
    expect(await arrive(unnamed, `build-impl@openrig@${STU}`, `build-impl@openrig@${STU}`))
      .toBe(lines(`build-impl@openrig@${STU}`, `↩ No reply path from this host: ${STU} is not in this host's registry ('rig host ls')`));
  });

  it("(c) a shell with a label: From says it is a shell on that host, and no rig address answers it", async () => {
    expect(await arrive(named, "openrig-23", "unknown"))
      .toBe(lines("openrig-23 (a shell on stu)", "↩ No reply path: openrig-23 is a shell on stu, not a seat; no rig address answers it"));
    expect(await arrive(unnamed, "openrig-23", "unknown"))
      .toBe(lines(`openrig-23 (a shell on ${STU})`, `↩ No reply path: openrig-23 is a shell on ${STU}, not a seat; no rig address answers it`));
  });

  it("(d) a shell with no label (the 09:31Z symptom): never '<unknown sender>', and never a reply command that names nobody", async () => {
    const body = await arrive(named, undefined, "unknown");
    expect(body).toBe(lines("a shell on stu", "↩ No reply path: a shell on stu is not a seat; no rig address answers it"));
    expect(body).not.toContain("<unknown sender>");
  });

  it("o9o.16 review F1, verify-qa2's probe: a claimed seat a shell would split gets no reply command at all", async () => {
    const probe = "dev;echo${IFS}O9O16_PROBE@openrig";
    const body = await arrive(named, `${probe}@${STU}`, `${probe}@${STU}`);
    expect(body).toBe(lines("a sender on stu whose seat name is not valid", "↩ No reply path: the sender's seat name is not valid; no rig address answers it"));
    expect(body).not.toContain("rig send");
  });

  it("only the From line and the closing reply line change: a body line that looks like either rides as written", async () => {
    const text = "From: someone else\n↩ Reply: rig send x@y '...'";
    const far = side({ gated: true, hosts: named });
    await postBound(far, { id: "m1", seat: FAR_SEAT, body: envelope(undefined, text), class: "content", origin: { host: STU, sender: "unknown" } });
    expect(rowOf(far.db, crossHostMessageId(STU, "m1"))?.["body"]).toBe(lines("a shell on stu", "↩ No reply path: a shell on stu is not a seat; no rig address answers it", text));
  });

  it("text that is not an envelope, and a nudge, ride as written", async () => {
    expect(await arrive(named, undefined, "unknown", { body: "plain words" })).toBe("plain words");
    expect(await arrive(named, undefined, "unknown", { class: "nudge" })).toBe(envelope(undefined));
  });

  it("a repeat after the registry learned the host is the same message, not a conflict; another text under the id still is one", async () => {
    let name: string | null = null;
    const far = side({ gated: true, hosts: { nameFor: () => name } });
    const accept = (body: string) => postBound(far, { id: "m1", seat: FAR_SEAT, body, class: "content", origin: { host: STU, sender: "unknown" } });
    expect((await accept(envelope(undefined))).status).toBe(200);
    name = "stu";
    expect((await accept(envelope(undefined))).status).toBe(200);
    expect(rowOf(far.db, crossHostMessageId(STU, "m1"))?.["body"]).toBe(lines(`a shell on ${STU}`, `↩ No reply path: a shell on ${STU} is not a seat; no rig address answers it`));
    const other = await accept(envelope(undefined, "other words"));
    expect(other.status).toBe(409);
    expect(rowCount(far.db)).toBe(1);
  });
});

describe("the sender's daemon", () => {
  const registry: HostRegistryLoadResult = { ok: true, registry: { hosts: [{ id: "sparky", transport: "http", url: "http://far:1" }] } };
  let farSide: Side; let near: Side; let farDown: boolean; let requests: string[];
  const daemons = (fetchImpl: typeof fetch) => new FarDaemons({ hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES, selfHost: () => NEAR, loadRegistry: () => registry, remoteDaemons: new HttpRemoteDaemonClient({ fetchImpl }), clock: nodeMonotonicClock, capabilityTtlMs: 0 });
  const bridge = (app: () => Hono): typeof fetch => async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    requests.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
    if (farDown) throw new Error("connection refused");
    return app().fetch(new Request(url, init));
  };
  const sendFar = (body: Record<string, unknown>, app = near.app) => post(app, "/api/messages/send-far", { host: "sparky", session: FAR_SEAT, text: "the text", ...body }, { "x-openrig-session": LOCAL_SENDER });
  const FAR_ID = (id: string) => crossHostMessageId(NEAR, id);

  beforeEach(() => {
    farDown = false; requests = [];
    farSide = side({ gated: true });
    farSide.pump.start();
    near = side({ gated: false, far: daemons(bridge(() => farSide.app)) });
    near.pump.start();
  });
  afterEach(() => { farSide.pump.stop(); });

  it("returns a proven absent pre-binding source row without sending it to today's node", async () => {
    const seat = farSeatName("sparky", FAR_SEAT);
    near.store.accept({ messageClass: "content", id: messageId("old-unbound"), seat, sender: LOCAL_SENDER, body: "old text" },
      targetNodeAtAdmission(new FarSeatDirectory(new DbSeatDirectory(near.db, new SqliteSessionRecords(near.db))), seat));
    await until(() => rowOf(near.db, "old-unbound")?.["message_state"] === "undeliverable", "old unbound row is returned");
    expect(rowOf(near.db, "old-unbound")).toMatchObject({ message_closed_reason: "The original remote node was not recorded; delivery could not be confirmed.", ack_evidence: "far_unbound" });
    expect(new OutboxHandler(near.db).getById("old-unbound")).toMatchObject({ messageClosedReason: "The original remote node was not recorded; delivery could not be confirmed." });
    expect(JSON.stringify(new SeatMessagingHealthSource(near.store, NO_SEAT_MESSAGING_PORTS, systemClock).coverage())).toContain("The original remote node was not recorded; delivery could not be confirmed.");
    expect(rowOf(farSide.db, FAR_ID("old-unbound"))).toBeUndefined();
    expect(farSide.hopCalls).toEqual([]);
  });

  it("returns an old unbound row before even a permissive remote hop can run", async () => {
    near.pump.stop();
    const seat = farSeatName("sparky", FAR_SEAT);
    const directory = new FarSeatDirectory(new DbSeatDirectory(near.db, new SqliteSessionRecords(near.db)));
    near.store.accept({ messageClass: "content", id: messageId("old-unbound-hop"), seat, sender: LOCAL_SENDER, body: "old text" }, targetNodeAtAdmission(directory, seat));
    const attempt = vi.fn(() => Promise.resolve({ kind: "sent" as const }));
    const gate: SeatGate = { version: 1, lookup: () => Promise.resolve({ kind: "not_seen" }) };
    const pump = new MessagePump({ store: near.store, ports: { gateFor: () => gate, hopFor: () => ({ attempt }) }, directory,
      held: { status: () => "held" }, senders: { returnToSender: () => Promise.resolve({ kind: "returned", qitemId: mintQitemId("q") }) }, clock: systemClock, timing: FAST, sleep: nodeSleep, timers: nodeTimerPort });
    await pump.tick();
    expect(rowOf(near.db, "old-unbound-hop")).toMatchObject({ message_state: "undeliverable", attempts: 0 });
    expect(attempt).not.toHaveBeenCalled();
  });

  it("keeps an unbound head when the remote receipt cannot be read", async () => {
    farDown = true;
    const seat = farSeatName("sparky", FAR_SEAT);
    near.store.accept({ messageClass: "content", id: messageId("old-unreadable"), seat, sender: LOCAL_SENDER, body: "old text" }, targetNode.unrecorded("pre-binding"));
    await until(() => rowOf(near.db, "old-unreadable")?.["message_pause_reason"] === "gate_unavailable", "remote receipt unavailable");
    expect(rowOf(near.db, "old-unreadable")).toMatchObject({ message_state: "attempting", message_closed_reason: null });
  });

  it("does not touch an unbound row behind a held head", async () => {
    near.pump.stop();
    const seat = farSeatName("sparky", FAR_SEAT);
    near.store.accept({ messageClass: "content", id: messageId("held-first"), seat, sender: LOCAL_SENDER, body: "first" }, targetNode.node(mintNodeId("remote-node")));
    near.store.accept({ messageClass: "content", id: messageId("old-behind"), seat, sender: LOCAL_SENDER, body: "old text" }, targetNode.unrecorded("pre-binding"));
    near.store.accept({ messageClass: "content", id: messageId("compat-behind"), seat, sender: LOCAL_SENDER, body: "compat text", farBindingMode: "far_unbound" }, targetNode.noLocalNode());
    const directory = new FarSeatDirectory(new DbSeatDirectory(near.db, new SqliteSessionRecords(near.db)));
    const gate: SeatGate = { version: 1, lookup: () => Promise.resolve({ kind: "waiting", reason: "far_held" }) };
    const pump = new MessagePump({ store: near.store, ports: { gateFor: () => gate, hopFor: () => null }, directory,
      held: { status: () => "held" }, senders: { returnToSender: () => Promise.resolve({ kind: "returned", qitemId: mintQitemId("q") }) }, clock: systemClock, timing: FAST, sleep: nodeSleep, timers: nodeTimerPort });
    await pump.tick();
    expect(rowOf(near.db, "old-behind")).toMatchObject({ message_state: "accepted", message_closed_reason: null, attempts: 0 });
    expect(rowOf(near.db, "compat-behind")).toMatchObject({ message_state: "accepted", message_closed_reason: null, attempts: 0 });
  });

  it("settles a proven remote receipt before holding an old unbound source row", async () => {
    const id = "old-received";
    expect((await postBound(farSide, originBody({ id, body: "already sent" }))).status).toBe(200);
    await until(() => farSide.hopCalls.includes(FAR_ID(id)), "the remote first delivery");
    await until(() => rowOf(farSide.db, FAR_ID(id))?.["message_state"] === "received", "remote receipt is recorded");
    const seat = farSeatName("sparky", FAR_SEAT);
    near.store.accept({ messageClass: "content", id: messageId(id), seat, sender: LOCAL_SENDER, body: "already sent" },
      targetNodeAtAdmission(new FarSeatDirectory(new DbSeatDirectory(near.db, new SqliteSessionRecords(near.db))), seat));
    await until(() => rowOf(near.db, id)?.["message_state"] === "received", "source settles remote receipt");
    expect(rowOf(near.db, id)).toMatchObject({ message_state: "received", ack_evidence: "far_received", message_closed_reason: null });
  });

  it("settles a proven remote receipt before returning an unbound compatibility row", async () => {
    const id = "compat-received";
    expect((await postBound(farSide, originBody({ id, body: "already sent" }))).status).toBe(200);
    await until(() => rowOf(farSide.db, FAR_ID(id))?.["message_state"] === "received", "remote compatibility receipt is recorded");
    const seat = farSeatName("sparky", FAR_SEAT);
    near.store.accept({ messageClass: "content", id: messageId(id), seat, sender: LOCAL_SENDER, body: "already sent", farBindingMode: "far_unbound" }, targetNode.noLocalNode());
    await until(() => rowOf(near.db, id)?.["message_state"] === "received", "compatibility source settles receipt");
    expect(rowOf(near.db, id)).toMatchObject({ message_state: "received", ack_evidence: "far_received", message_closed_reason: null });
  });

  it("keeps an unbound compatibility row when the remote receipt cannot be read", async () => {
    farDown = true;
    const seat = farSeatName("sparky", FAR_SEAT);
    near.store.accept({ messageClass: "content", id: messageId("compat-unreadable"), seat, sender: LOCAL_SENDER, body: "old text", farBindingMode: "far_unbound" }, targetNode.noLocalNode());
    await until(() => rowOf(near.db, "compat-unreadable")?.["message_pause_reason"] === "gate_unavailable", "compatibility receipt unavailable");
    expect(rowOf(near.db, "compat-unreadable")).toMatchObject({ message_state: "attempting", message_closed_reason: null });
  });

  it("the local row commits, the hop accepts at the far daemon, and the record is the far daemon's accept", async () => {
    const res = await sendFar({ deliveryId: "m1", waitMs: 2000 });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ outcome: "received", host: "sparky", messageId: "m1" });
    const local = rowOf(near.db, "m1");
    const farNode = farSide.db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev'").get() as { id: string };
    expect(local).toMatchObject({ message_state: "received", destination_session: farSeatName("sparky", FAR_SEAT), ack_evidence: "far_received", sender_session: LOCAL_SENDER, class: "content", lane: 2, target_node_id: farNode.id, target_node_recorded: 1 });
    expect(local?.["gate_recorded_at"]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/); // the far gate's record time is written as the text of its Instant
    expect(rowOf(farSide.db, FAR_ID("m1"))).toMatchObject({ destination_session: FAR_SEAT, body: "the text", sender_session: `${LOCAL_SENDER}@${NEAR}`, target_node_id: farNode.id, target_node_recorded: 1 });
    expect(new OutboxHandler(near.db).getById("m1")).toMatchObject({ ackEvidence: "far_received" });
    near.pump.stop();
  });

  it("does not deliver to a replacement between source admission and far acceptance", async () => {
    near.pump.stop();
    const first = await sendFar({ deliveryId: "replace-before-accept", waitMs: 0 });
    expect(first.status).toBe(200);
    const old = rowOf(near.db, "replace-before-accept")?.["target_node_id"];
    expect(old).toEqual(expect.any(String));
    const rig = must(new RigRepository(new SqliteRigRepositoryRecords(farSide.db)).findRigsByName("far")[0]);
    farSide.db.prepare("DELETE FROM nodes WHERE id = ?").run(old);
    const replacement = new RigRepository(new SqliteRigRepositoryRecords(farSide.db)).addNode(rig.id, mintLogicalId("dev"), { role: "worker", runtime: "claude-code" });
    const registry = new SessionRegistry(new SqliteSessionRecords(farSide.db));
    forceSessionStatus(registry, registry.registerSession(replacement.id, mintSessionName(FAR_SEAT)).id, "running");
    seedSeatBinding(registry, replacement.id, { attachmentType: "tmux", tmuxSession: FAR_SEAT, tmuxPane: "%1" });
    near.pump.start();
    await until(() => rowOf(near.db, "replace-before-accept")?.["message_state"] === "undeliverable", "the removed target is returned");
    expect(rowOf(farSide.db, FAR_ID("replace-before-accept"))).toBeUndefined();
    expect(farSide.hopCalls).toEqual([]);
    near.pump.stop();
  });

  it("does not type into a replacement after the far daemon has accepted the bound row", async () => {
    farSide.pump.stop();
    expect((await sendFar({ deliveryId: "replace-after-accept", waitMs: 0 })).status).toBe(200);
    await until(() => rowOf(farSide.db, FAR_ID("replace-after-accept")) !== undefined, "far bound row was committed");
    const old = rowOf(farSide.db, FAR_ID("replace-after-accept"))?.["target_node_id"];
    expect(old).toEqual(expect.any(String));
    const rig = must(new RigRepository(new SqliteRigRepositoryRecords(farSide.db)).findRigsByName("far")[0]);
    farSide.db.prepare("DELETE FROM nodes WHERE id = ?").run(old);
    const replacement = new RigRepository(new SqliteRigRepositoryRecords(farSide.db)).addNode(rig.id, mintLogicalId("dev"), { role: "worker", runtime: "claude-code" });
    const registry = new SessionRegistry(new SqliteSessionRecords(farSide.db));
    forceSessionStatus(registry, registry.registerSession(replacement.id, mintSessionName(FAR_SEAT)).id, "running");
    seedSeatBinding(registry, replacement.id, { attachmentType: "tmux", tmuxSession: FAR_SEAT, tmuxPane: "%1" });
    farSide.pump.start();
    await until(() => rowOf(farSide.db, FAR_ID("replace-after-accept"))?.["message_state"] === "undeliverable", "far node removal is recorded");
    expect(farSide.hopCalls).toEqual([]);
    await until(() => rowOf(near.db, "replace-after-accept")?.["message_state"] === "undeliverable", "source learns far refusal");
    near.pump.stop();
  });

  // workspaces-45hp: urgent: true from `rig send --host --urgent` is the local row's urgency, and the hop carries it to the far row.
  it("45hp: urgent: true makes the local row urgent, and the far row is urgent too; a send without it is routine at both ends", async () => {
    const urgent = await sendFar({ deliveryId: "u1", urgent: true, waitMs: 2000 });
    expect(urgent.status).toBe(200);
    expect(await urgent.json()).toMatchObject({ urgency: "urgent" });
    expect((await sendFar({ deliveryId: "r1", waitMs: 2000 })).status).toBe(200);
    const urgency = (db: Database.Database, id: string) => rowOf(db, id)?.["urgency"];
    expect([urgency(near.db, "u1"), urgency(near.db, "r1")]).toEqual(["urgent", "routine"]);
    expect([urgency(farSide.db, FAR_ID("u1")), urgency(farSide.db, FAR_ID("r1"))]).toEqual(["urgent", "routine"]);
    near.pump.stop();
  });
  it("q9sc: an old far daemon that drops urgency yields no acknowledgement and stores routine", async () => {
    near.pump.stop();
    const current = bridge(() => farSide.app);
    const old: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (init?.method !== "POST" || !new URL(url).pathname.endsWith("/accept-bound")) return current(input, init);
      if (typeof init.body !== "string") throw new Error("expected a JSON request body");
      const body = JSON.parse(init.body) as Record<string, unknown>;
      delete body["urgency"];
      const response = await current(input, { ...init, body: JSON.stringify(body) });
      const ack = await response.json() as { id: string };
      return new Response(JSON.stringify({ ok: true, id: ack.id }), { status: response.status, headers: { "content-type": "application/json" } });
    };
    near = side({ gated: false, far: daemons(old) });
    near.pump.start();
    const response = await sendFar({ deliveryId: "old-urgent", urgent: true, waitMs: 2000 });
    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty("urgency");
    expect(rowOf(farSide.db, FAR_ID("old-urgent"))?.["urgency"]).toBe("routine");
    near.pump.stop();
  });
  it("q9sc: an urgent acknowledgement for a different id cannot confirm this send", async () => {
    near.pump.stop();
    const current = bridge(() => farSide.app);
    const wrongId: typeof fetch = async (input, init) => {
      const response = await current(input, init);
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (init?.method !== "POST" || !new URL(url).pathname.endsWith("/accept-bound")) return response;
      return new Response(JSON.stringify({ ok: true, id: "another-id", urgency: "urgent" }), { status: response.status, headers: { "content-type": "application/json" } });
    };
    near = side({ gated: false, far: daemons(wrongId) });
    near.pump.start();
    const response = await sendFar({ deliveryId: "wrong-ack", urgent: true, waitMs: 2000 });
    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty("urgency");
    expect(rowOf(farSide.db, FAR_ID("wrong-ack"))?.["urgency"]).toBe("urgent");
    near.pump.stop();
  });
  it.each([["yes"], [1], [null]])("45hp: send-far refuses urgent %j, and commits nothing", async (urgent) => {
    const res = await sendFar({ deliveryId: "u1", urgent });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ reason: "invalid_urgent" });
    expect(rowOf(near.db, "u1")).toBeUndefined();
    near.pump.stop();
  });

  // workspaces-eb1z.2: the Supersession is scoped to the sender's own daemon; a cross-host send refuses a key rather than drop it.
  it.each([["status"], [""]])("eb1z.2: send-far refuses replaceKey %j, and commits nothing", async (replaceKey) => {
    const res = await sendFar({ deliveryId: "k1", replaceKey });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ reason: "replace_key_unsupported" });
    expect(rowOf(near.db, "k1")).toBeUndefined();
    near.pump.stop();
  });

  it("decision 36: the local row stays open while the far row is, under a named wait, and is received when the far row is", async () => {
    farSide.pump.stop();
    farSide = side({ gated: true, seatTakes: false });
    farSide.pump.start();
    const res = await sendFar({ deliveryId: "h1", waitMs: 200 });
    expect(await res.json()).toMatchObject({ outcome: "held", messageId: "h1" });
    expect(rowOf(near.db, "h1")).toMatchObject({ message_state: "attempting", delivery_state: "pending", message_pause_reason: "far_held", delivered_at: null });
    expect(near.store.endedSince(parseInstant("1970-01-01T00:00:00.000Z")).received).toBe(0);
    const posts = requests.filter((r) => r === "POST /api/messages/accept").length;
    await new Promise((r) => setTimeout(r, 40));
    expect(requests.filter((r) => r === "POST /api/messages/accept").length).toBe(posts);  // held is not a reason to send again
    farSide.seen.add(FAR_ID("h1"));
    await until(() => rowOf(near.db, "h1")?.["message_state"] === "received", "received");
    expect(rowOf(near.db, "h1")).toMatchObject({ ack_evidence: "far_received", delivery_state: "delivered" });
    near.pump.stop();
  });

  it("decision 36: a far row that ended ends this one undeliverable, and its sender is told here", async () => {
    const told: string[] = [];
    near.pump.stop();
    near = side({ gated: false, far: daemons(bridge(() => farSide.app)), senders: { returnToSender: (_m, reason) => { told.push(reason); return Promise.resolve({ kind: "returned", qitemId: mintQitemId("q") }); } } });
    farSide.pump.stop();
    farSide = side({ gated: true, seatTakes: false });
    farSide.pump.start();
    near.pump.start();
    const target = farSide.db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev'").get() as { id: string };
    near.store.accept({ id: messageId("h2"), seat: farSeatName("sparky", FAR_SEAT), sender: LOCAL_SENDER, body: "b", messageClass: "content" }, targetNode.node(mintNodeId(target.id)));
    await until(() => rowOf(near.db, "h2")?.["message_pause_reason"] === "far_held", "held");
    farSide.store.cancel(messageId(FAR_ID("h2")), "the far seat's rig went", parseInstant("2026-11-02T00:00:00.000Z"));
    await until(() => rowOf(near.db, "h2")?.["message_state"] === "undeliverable", "ended");
    expect(told).toEqual([expect.stringContaining("could not deliver")]);
    expect(rowOf(near.db, "h2")?.["delivery_state"]).toBe("failed");
    near.pump.stop();
  });

  it("decision 36: a far build that reports no state is a named wait, never received", async () => {
    near.pump.stop();
    const noState = new Hono();
    noState.get("/healthz", (c) => c.json({ status: "ok", messaging: 1 }));
    noState.post("/api/messages/accept", (c) => c.json({ ok: true }));
    noState.get("/api/messages/:id", (c) => c.json({ id: c.req.param("id") }));
    near = side({ gated: false, far: daemons(bridge(() => noState)) });
    near.store.accept({ messageClass: "content", id: messageId("h3"), seat: farSeatName("sparky", FAR_SEAT), sender: LOCAL_SENDER, body: "b" }, targetNode.node(mintNodeId("fixture-remote-node")));
    await near.pump.tick();
    expect(rowOf(near.db, "h3")).toMatchObject({ message_state: "attempting", message_pause_reason: "far_no_state" });
  });

  it("preserves a far host's unverifiable result without resending or claiming non-delivery", async () => {
    near.pump.stop();
    const remote = new Hono();
    remote.get("/healthz", (c) => c.json({ status: "ok", messaging: 1 }));
    remote.get("/api/messages/:id", (c) => c.json({ id: c.req.param("id"), state: "unverifiable" }));
    near = side({ gated: false, far: daemons(bridge(() => remote)) });
    near.store.accept({ messageClass: "content", id: messageId("far-unknown"), seat: farSeatName("sparky", FAR_SEAT), sender: LOCAL_SENDER, body: "b" }, targetNode.node(mintNodeId("fixture-remote-node")));
    await near.pump.tick();
    expect(rowOf(near.db, "far-unknown")).toMatchObject({ message_state: "unverifiable", delivery_state: "indeterminate", ack_evidence: "retired_unverifiable", attempts: 0 });
  });

  it("decision 37: a far seat that is gone ends undeliverable and the sender is told", async () => {
    near.pump.stop();
    const told: string[] = [];
    near = side({ gated: false, far: daemons(bridge(() => farSide.app)), senders: { returnToSender: (_m, reason) => { told.push(reason); return Promise.resolve({ kind: "returned", qitemId: mintQitemId("q") }); } } });
    near.store.accept({ id: messageId("x2"), seat: farSeatName("sparky", "ghost@far"), sender: LOCAL_SENDER, body: "b", messageClass: "content" }, targetNode.node(mintNodeId("fixture-remote-node")));
    await near.pump.tick();
    await near.pump.tick();
    expect(rowOf(near.db, "x2")).toMatchObject({ message_state: "undeliverable", delivery_state: "failed" });
    expect(told).toEqual([expect.stringContaining("ghost@far")]);
  });

  it("a 404 with no such code, from a proxy, ends nothing", async () => {
    near.pump.stop();
    const proxy = new Hono();
    proxy.get("/healthz", (c) => c.json({ status: "ok", messaging: 1 }));
    proxy.get("/api/messages/:id", (c) => c.json({ error: MESSAGE_NOT_FOUND }, 404));
    proxy.post("/api/messages/accept-bound", (c) => c.json({ error: "no such route" }, 404));
    near = side({ gated: false, far: daemons(bridge(() => proxy)) });
    near.store.accept({ messageClass: "content", id: messageId("x3"), seat: farSeatName("sparky", FAR_SEAT), sender: LOCAL_SENDER, body: "b" }, targetNode.node(mintNodeId("fixture-remote-node")));
    await near.pump.tick();
    expect(rowOf(near.db, "x3")).toMatchObject({ message_state: "attempting", message_last_refusal: expect.stringContaining("no such route") as string });
  });

  it("decision 37 (the row was pinned open here before): a far seat with no gate pauses under its name, retried at the cap, and health says so", async () => {
    await postBound(farSide, originBody({ id: "other" }));
    farSide = side({ gated: false });  // the far seat lost its gate: accepts are refused
    near.store.accept({ id: messageId("m2"), seat: farSeatName("sparky", FAR_SEAT), sender: LOCAL_SENDER, body: "b", messageClass: "content" }, targetNode.node(mintNodeId("fixture-remote-node")));
    await until(() => rowOf(near.db, "m2")?.["message_pause_reason"] === "far_not_gated", "the pause");
    expect(rowOf(near.db, "m2")).toMatchObject({ message_state: "attempting", message_pause_reason: "far_not_gated", attempts: 0 });
    near.pump.stop();
  });

  it("a repeat of the hop leaves one far row", async () => {
    const node = farSide.db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev'").get() as { id: string };
    const message = { ids: [messageId("m3")] as [ReturnType<typeof messageId>], seat: farSeatName("sparky", FAR_SEAT), body: "b", messageClass: "content" as const, lane: 2 as const, expectedNodeId: mintNodeId(node.id) };
    near.store.accept({ messageClass: "content", id: messageId("m3"), seat: message.seat, sender: LOCAL_SENDER, body: "b" }, targetNode.node(mintNodeId("fixture-remote-node")));
    const ports = withFarSeats(NO_SEAT_MESSAGING_PORTS, daemons(bridge(() => farSide.app)), (id) => near.store.senderOf(id), systemClock);
    const hop = must(ports.hopFor(message.seat));
    expect(await hop.attempt(message, testPumpCustody(message.ids))).toEqual({ kind: "sent" });
    expect(await hop.attempt(message, testPumpCustody(message.ids))).toEqual({ kind: "sent" });
    expect(rowCount(farSide.db)).toBe(1);
    near.pump.stop();
  });

  it("a far daemon down mid-flight holds the row, and it goes when the daemon is back", async () => {
    await sendFar({ deliveryId: "warm", waitMs: 2000 });
    near.pump.stop();
    const res = await sendFar({ deliveryId: "m4", waitMs: 0 });
    farDown = true;
    near.pump.start();
    // The row already captured its node before the host went down.
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ outcome: "accepted", messageId: "m4" });
    await until(() => rowOf(near.db, "m4")?.["message_pause_reason"] === "gate_unavailable", "the pause");
    expect(rowOf(near.db, "m4")?.["message_state"]).toBe("attempting");
    expect(rowOf(farSide.db, FAR_ID("m4"))).toBeUndefined();
    farDown = false;
    await until(() => rowOf(near.db, "m4")?.["message_state"] === "received", "received after return");
    expect(rowCount(farSide.db)).toBe(2);
    near.pump.stop();
  });

  it("a far daemon that went old mid-flight holds the row: its 404 is not read as `not seen`", async () => {
    await sendFar({ deliveryId: "warm", waitMs: 2000 });
    const newFar = farSide.app;
    const oldFar = new Hono();
    oldFar.get("/healthz", (c) => c.json({ status: "ok", pid: 123 }));
    let current = oldFar;
    near = side({ gated: false, far: daemons(bridge(() => current)) });
    const target = farSide.db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev'").get() as { id: string };
    near.store.accept({ messageClass: "content", id: messageId("m5"), seat: farSeatName("sparky", FAR_SEAT), sender: LOCAL_SENDER, body: "b" }, targetNode.node(mintNodeId(target.id)));
    await near.pump.tick();
    expect(rowOf(near.db, "m5")).toMatchObject({ message_state: "attempting", message_pause_reason: "gate_unavailable", attempts: 0 });
    expect(requests.filter((r) => r === "POST /api/messages/accept-bound").length).toBe(1);  // the warm-up's, none for m5
    current = newFar;
    near.pump.start();
    await until(() => rowOf(near.db, "m5")?.["message_state"] === "received", "received once it is back");
    near.pump.stop();
  });

  it("an old body at a new healthz is not `not seen` either: only the route's own answer is", async () => {
    const proxy = new Hono();
    proxy.get("/healthz", (c) => c.json({ status: "ok", messaging: 1 }));  // a 404 with no route behind it
    const ports = withFarSeats(NO_SEAT_MESSAGING_PORTS, daemons(bridge(() => proxy)), () => LOCAL_SENDER, systemClock);
    const seat = farSeatName("sparky", FAR_SEAT);
    expect((await must(ports.gateFor(seat)).lookup(seat, messageId("m6"))).kind).toBe("unavailable");
    near.pump.stop();
  });

  it("a far build with its pump off says `not found` honestly, and the gate still cannot call that `not seen`: it could not take the message", async () => {
    farSide = side({ gated: true, pumpOff: true });
    const seat = farSeatName("sparky", FAR_SEAT);
    expect((await farSide.app.fetch(new Request(`http://far/api/messages/${FAR_ID("m18")}`))).status).toBe(404);
    const ports = withFarSeats(NO_SEAT_MESSAGING_PORTS, daemons(bridge(() => farSide.app)), () => LOCAL_SENDER, systemClock);
    expect((await must(ports.gateFor(seat)).lookup(seat, messageId("m18"))).kind).toBe("unavailable");
    near.pump.stop();
  });

  it("marks an old receiver's accepted row as far_unbound and keeps the legacy delivery path", async () => {
    const oldFar = new Hono();
    oldFar.get("/healthz", (c) => c.json({ status: "ok", messaging: 1 }));
    oldFar.get("/api/messages/takes", (c) => c.json({ takes: true, seat: FAR_SEAT }));
    oldFar.get("/api/messages/:id", (c) => c.json({ error: MESSAGE_NOT_FOUND }, 404));
    const acceptedBytes: string[] = [];
    oldFar.post("/api/messages/accept", async (c) => { acceptedBytes.push(await c.req.text()); return c.json({ ok: true }); });
    const local = side({ gated: false, far: daemons(bridge(() => oldFar)) });
    const res = await sendFar({ deliveryId: "legacy-boundary", waitMs: 0 }, local.app);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ outcome: "accepted", binding: "far_unbound" });
    expect(rowOf(local.db, "legacy-boundary")).toMatchObject({ far_binding_mode: "far_unbound" });
    expect(new SqliteQueuedMessages(local.db).openRowsFor(farSeatName("sparky", FAR_SEAT), 10).rows).toMatchObject([{ farBindingMode: "far_unbound" }]);
    const reader = new SqliteQueuedMessages(local.db);
    const request = { seat: farSeatName("sparky", FAR_SEAT), id: "legacy-boundary", operator: "operator@near", sharesRig: () => false };
    expect(readQueuedBody(reader, { ...request, actor: "other@near" })).toEqual({ kind: "forbidden" });
    expect(readQueuedBody(reader, { ...request, actor: "operator@near" })).toEqual({ kind: "body", body: "the text" });
    expect(new SeatMessagingHealthSource(local.store, withFarSeats(NO_SEAT_MESSAGING_PORTS, daemons(bridge(() => oldFar)), () => LOCAL_SENDER, systemClock), systemClock).coverage().map((c) => JSON.stringify(c)).join(" ")).toContain("far_unbound");
    local.pump.start();
    await until(() => requests.includes("POST /api/messages/accept"), "legacy accept attempt");
    expect(acceptedBytes.length).toBeGreaterThan(0);
    expect(acceptedBytes.every((bytes) => bytes === JSON.stringify({ id: "legacy-boundary", seat: FAR_SEAT, body: "the text", class: "content", origin: { host: NEAR, sender: `${LOCAL_SENDER}@${NEAR}` } }))).toBe(true);
    local.pump.stop();
    near.pump.stop();
  });

  it("does not deliver if a legacy receiver upgrades between the probe and old accept", async () => {
    const oldFar = new Hono();
    oldFar.get("/healthz", (c) => c.json({ status: "ok", messaging: 1 }));
    oldFar.get("/api/messages/takes", (c) => c.json({ takes: true, seat: FAR_SEAT }));
    oldFar.get("/api/messages/:id", (c) => c.json({ error: MESSAGE_NOT_FOUND }, 404));
    let current = oldFar;
    let bindingChecks = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requests.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
      const response = await current.fetch(new Request(url, init));
      if (new URL(url).pathname === "/api/messages/accept-bound" && ++bindingChecks === 2) current = farSide.app;
      return response;
    };
    const local = side({ gated: false, far: daemons(fetchImpl) });
    const response = await sendFar({ deliveryId: "upgrade-race", waitMs: 0 }, local.app);
    expect(await response.json()).toMatchObject({ binding: "far_unbound" });
    local.pump.start();
    await until(() => rowOf(local.db, "upgrade-race")?.["message_state"] === "undeliverable", "upgrade race is returned");
    expect(rowOf(local.db, "upgrade-race")?.["ack_evidence"]).toBe("far_unbound");
    expect(requests).not.toContain("POST /api/messages/accept");
    expect(bindingChecks).toBeGreaterThanOrEqual(3);
    expect(rowOf(farSide.db, FAR_ID("upgrade-race"))).toBeUndefined();
    expect(farSide.hopCalls).toEqual([]);
    local.pump.stop();
    near.pump.stop();
  });

  it("pauses the legacy hop itself when a receiver has upgraded", async () => {
    const seat = farSeatName("sparky", FAR_SEAT);
    const ports = withFarSeats(NO_SEAT_MESSAGING_PORTS, daemons(bridge(() => farSide.app)), () => LOCAL_SENDER, systemClock);
    const message = { ids: [messageId("legacy-hop")] as [ReturnType<typeof messageId>], seat, body: "old text", messageClass: "content" as const,
      lane: 2 as const, farBindingMode: "far_unbound" as const };
    expect(await must(ports.hopFor(seat)).attempt(message, testPumpCustody(message.ids))).toEqual({ kind: "paused", reason: "far_unbound" });
    expect(requests.filter((r) => r.startsWith("POST "))).toEqual([]);
    near.pump.stop();
  });

  it("does not rebind a legacy row when the receiver upgrades before its first attempt", async () => {
    const oldFar = new Hono();
    oldFar.get("/healthz", (c) => c.json({ status: "ok", messaging: 1 }));
    oldFar.get("/api/messages/takes", (c) => c.json({ takes: true, seat: FAR_SEAT }));
    let current = oldFar;
    const local = side({ gated: false, far: daemons(bridge(() => current)) });
    const response = await sendFar({ deliveryId: "legacy-upgrade", waitMs: 0 }, local.app);
    expect(await response.json()).toMatchObject({ binding: "far_unbound" });
    current = farSide.app;
    local.pump.start();
    await until(() => rowOf(local.db, "legacy-upgrade")?.["message_state"] === "undeliverable", "upgraded receiver returns legacy row");
    expect(rowOf(local.db, "legacy-upgrade")?.["ack_evidence"]).toBe("far_unbound");
    expect(rowOf(farSide.db, FAR_ID("legacy-upgrade"))).toBeUndefined();
    expect(farSide.hopCalls).toEqual([]);
    local.pump.stop();
    near.pump.stop();
  });

  it("answers far_legacy, and commits nothing, when the far daemon has no capability", async () => {
    const oldFar = new Hono();
    oldFar.get("/healthz", (c) => c.json({ status: "ok", pid: 123 }));
    const local = side({ gated: false, far: daemons(bridge(() => oldFar)) });
    const res = await sendFar({ deliveryId: "m7" }, local.app);
    expect(await res.json()).toMatchObject({ outcome: "far_legacy", binding: "far_unbound" });
    expect(rowCount(local.db)).toBe(0);
    near.pump.stop();
  });

  it("fails before admission when the destination host is unreachable, naming it without invoking legacy fallback", async () => {
    farDown = true;
    const local = side({ gated: false, far: daemons(bridge(() => farSide.app)) });
    const response = await sendFar({ deliveryId: "m8" }, local.app);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ reason: "far_unreachable", error: expect.stringContaining("sparky") as string });
    expect(rowCount(local.db)).toBe(0);
    near.pump.stop();
  });

  it("refuses a send when the far health response is status-only, without falling back to legacy", async () => {
    const restricted = new Hono();
    restricted.get("/healthz", (c) => c.json({ status: "ok" }));
    const local = side({ gated: false, far: daemons(bridge(() => restricted)) });
    const res = await sendFar({ deliveryId: "status-only" }, local.app);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, reason: "far_unreachable" });
    expect(rowCount(local.db)).toBe(0);
    near.pump.stop();
  });

  it("refuses when capability has never been read and the far daemon is down, and commits nothing", async () => {
    farDown = true;
    const local = side({ gated: false, far: daemons(bridge(() => farSide.app)) });
    expect((await sendFar({ deliveryId: "m8" }, local.app)).status).toBe(503);
    expect(rowCount(local.db)).toBe(0);
    near.pump.stop();
  });

  it("refuses an ungated seat on a binding-capable receiver without falling back", async () => {
    farSide = side({ gated: false });
    const response = await sendFar({ deliveryId: "m9" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ reason: "far_target_unavailable" });
    expect(rowCount(near.db)).toBe(0);
    near.pump.stop();
  });

  it("answers far_legacy for an ssh host and for text the pump can't carry", async () => {
    const ssh: HostRegistryLoadResult = { ok: true, registry: { hosts: [{ id: "sparky", transport: "ssh", target: "s" }] } };
    const local = side({ gated: false, far: new FarDaemons({ hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES, selfHost: () => NEAR, loadRegistry: () => ssh, remoteDaemons: new HttpRemoteDaemonClient({ fetchImpl: bridge(() => farSide.app) }), clock: nodeMonotonicClock }) });
    expect(await (await sendFar({ deliveryId: "m10" }, local.app)).json()).toMatchObject({ outcome: "far_legacy" });
    expect(await (await sendFar({ deliveryId: "m11", text: "/compact" })).json()).toMatchObject({ outcome: "far_legacy" });
    expect(rowCount(local.db) + rowCount(near.db)).toBe(0);
    near.pump.stop();
  });

  it.each([["a paste terminator", "text \u001b[201~ more"], ["nothing but blanks", "   "]])("answers far_legacy for %s, since the far daemon could never take the row", async (_name, text) => {
    expect(await (await sendFar({ deliveryId: "m17", text })).json()).toMatchObject({ outcome: "far_legacy" });
    expect(rowCount(near.db)).toBe(0);
    near.pump.stop();
  });

  it("answers far_legacy for text over the limit, and commits nothing", async () => {
    expect(await (await sendFar({ deliveryId: "m14", text: "x".repeat(MESSAGE_MAX_BYTES + 1) })).json()).toMatchObject({ outcome: "far_legacy" });
    expect(rowCount(near.db)).toBe(0);
    near.pump.stop();
  });

  it("an id whose row ended undelivered is refused, not held", async () => {
    await sendFar({ deliveryId: "warm", waitMs: 2000 });
    near.pump.stop();
    await sendFar({ deliveryId: "m15", waitMs: 0 });
    farDown = true;
    near.pump.cancel(messageId("m15"), "nobody wants it");
    const res = await sendFar({ deliveryId: "m15", waitMs: 0 });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: "message_already_ended", messageId: "m15" });
    near.pump.stop();
  });

  it("a caller's long wait is cut to the route's own limit while a bound row is open", async () => {
    await sendFar({ deliveryId: "warm", waitMs: 2000 });
    near.pump.stop();
    // workspaces-oa25: the route's limit (8 s) is pinned by what the route ASKS the pump to wait, not by waiting it out in real time (8 s of wall
    // clock that a loaded host stretches past the test's timeout, and an elapsed assertion that a loaded host fails). The pump then waits a
    // short time for real, so the answer is still the pump's own.
    const asked: number[] = [];
    const real = near.pump.awaitReceived.bind(near.pump);
    vi.spyOn(near.pump, "awaitReceived").mockImplementation((id, waitMs) => { asked.push(waitMs); return real(id, 50); });
    expect(await (await sendFar({ deliveryId: "m16", waitMs: 600_000 })).json()).toMatchObject({ outcome: "accepted" });
    expect(asked, "a caller's 600 000 ms wait is cut to the route's own 8 000 ms").toEqual([8_000]);
    near.pump.stop();
  });

  it("answers far_legacy with the local pump off", async () => {
    const off = side({ gated: false, pumpOff: true, far: daemons(bridge(() => farSide.app)) });
    expect(await (await sendFar({ deliveryId: "m12" }, off.app)).json()).toMatchObject({ outcome: "far_legacy" });
    near.pump.stop();
  });

  it("reuses an admitted target on retry when its host is down and rejects changed content", async () => {
    near.pump.stop();
    const first = await sendFar({ deliveryId: "retry-while-down", waitMs: 0 });
    expect(first.status).toBe(200);
    const before = rowOf(near.db, "retry-while-down");
    expect(before?.["target_node_id"]).toEqual(expect.any(String));
    farDown = true;
    const retry = await sendFar({ deliveryId: "retry-while-down", waitMs: 0 });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ outcome: "accepted", messageId: "retry-while-down" });
    expect(rowOf(near.db, "retry-while-down")?.["target_node_id"]).toBe(before?.["target_node_id"]);
    const conflict = await sendFar({ deliveryId: "retry-while-down", text: "different" });
    expect(conflict.status).toBe(409);
    expect(rowCount(near.db)).toBe(1);
  });

  it("a resend under the id is free; another body under it is a conflict", async () => {
    await sendFar({ deliveryId: "m13", waitMs: 2000 });
    const again = await sendFar({ deliveryId: "m13", waitMs: 2000 });
    expect(await again.json()).toMatchObject({ outcome: "received", messageId: "m13" });
    expect(rowCount(farSide.db)).toBe(1);
    const changed = await sendFar({ deliveryId: "m13", text: "other" });
    expect(changed.status).toBe(409);
    near.pump.stop();
  });

  // workspaces-865n F1 (verify-qa): the far-send readback asks the one rule, so the sender and the class are identity there too.
  it("a replay of a far send from another sender is a delivery_identity_conflict, and the row keeps its sender", async () => {
    await sendFar({ deliveryId: "m20", waitMs: 2000 });
    const stored = rowOf(near.db, "m20");
    expect(stored).toBeDefined();
    const other = await post(near.app, "/api/messages/send-far", { host: "sparky", session: FAR_SEAT, text: "the text", deliveryId: "m20" }, { "x-openrig-session": "other@near" });
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({ reason: "delivery_identity_conflict" });
    expect(rowOf(near.db, "m20")).toEqual(stored);
    near.pump.stop();
  });

  it("a far send stored as a nudge, replayed through send-far (content), is a delivery_identity_conflict", async () => {
    await sendFar({ deliveryId: "m21", waitMs: 2000 });
    near.db.prepare("UPDATE outbox_entries SET class = 'nudge' WHERE outbox_id = ?").run("m21");
    expect(rowOf(near.db, "m21")).toMatchObject({ class: "nudge" });
    const again = await sendFar({ deliveryId: "m21", waitMs: 0 });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ reason: "delivery_identity_conflict" });
    expect(rowOf(near.db, "m21")).toMatchObject({ class: "nudge" });
    near.pump.stop();
  });

  it("mints an id when the caller names none, and refuses one under a daemon prefix", async () => {
    const res = await sendFar({ waitMs: 2000 });
    expect((await res.json() as { messageId: string }).messageId).toMatch(/^seat-msg-/);
    expect((await sendFar({ deliveryId: "wake-intent-1" })).status).toBe(400);
    near.pump.stop();
  });
});

describe("the sender's daemon reads its far daemon", () => {
  const registry: HostRegistryLoadResult = { ok: true, registry: { hosts: [{ id: "sparky", transport: "http", url: "http://far:1" }] } };
  const answering = (routes: (app: Hono) => void) => {
    const app = new Hono();
    routes(app);
    const requests: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => { const u = input instanceof Request ? input.url : String(input); requests.push(new URL(u).pathname); return app.fetch(new Request(u, init)); };
    return { fetchImpl, requests };
  };
  const capable = (app: Hono) => { app.get("/healthz", (c) => c.json({ status: "ok", messaging: 1 })); };

  it("treats a status-only health response as unknown, never legacy, and does not cache it", async () => {
    const { fetchImpl, requests } = answering((app) => { app.get("/healthz", (c) => c.json({ status: "ok" })); });
    const far = new FarDaemons({ hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES, selfHost: () => NEAR, loadRegistry: () => registry, remoteDaemons: new HttpRemoteDaemonClient({ fetchImpl }), clock: nodeMonotonicClock });
    expect(await far.capability("sparky")).toBe("unknown");
    expect(await far.capability("sparky")).toBe("unknown");
    expect(requests).toEqual(["/healthz", "/healthz"]);
  });

  it("reads the capability once per TTL", async () => {
    const { fetchImpl, requests } = answering(capable);
    let now = 0;
    const far = new FarDaemons({ hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES, selfHost: () => NEAR, loadRegistry: () => registry, remoteDaemons: new HttpRemoteDaemonClient({ fetchImpl }), clock: { nowMs: () => now }, capabilityTtlMs: 1000 });
    expect(await far.capability("sparky")).toBe("capable");
    now = 999;
    expect(await far.capability("sparky")).toBe("capable");
    expect(requests).toEqual(["/healthz"]);
    now = 1000;
    expect(await far.capability("sparky")).toBe("capable");
    expect(requests).toEqual(["/healthz", "/healthz"]);
  });

  it("this host with no id yet carries nothing: the send is far_legacy, the gate cannot say, the hop refuses", async () => {
    const { fetchImpl, requests } = answering(capable);
    const far = new FarDaemons({ hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES, selfHost: () => null, loadRegistry: () => registry, remoteDaemons: new HttpRemoteDaemonClient({ fetchImpl }), clock: nodeMonotonicClock });
    const near = side({ gated: false, far });
    const res = await post(near.app, "/api/messages/send-far", { host: "sparky", session: FAR_SEAT, text: "x" });
    expect(await res.json()).toMatchObject({ outcome: "far_legacy" });
    expect(rowCount(near.db)).toBe(0);
    const ports = withFarSeats(NO_SEAT_MESSAGING_PORTS, far, () => LOCAL_SENDER, systemClock);
    const seat = farSeatName("sparky", FAR_SEAT);
    expect((await must(ports.gateFor(seat)).lookup(seat, messageId("m"))).kind).toBe("unavailable");
    expect((await must(ports.hopFor(seat)).attempt({ ids: [messageId("m")], seat, body: "b", messageClass: "content", lane: 2 }, testPumpCustody([messageId("m")]))).kind).toBe("refused");
    expect(requests).toEqual([]);
  });

  it("the local row names the far seat as the far daemon knows it, not as it was typed", async () => {
    const { fetchImpl } = answering((app) => {
      capable(app);
      app.get("/api/messages/takes", (c) => c.json({ takes: true, seat: "canon@far" }));
    });
    const near = side({ gated: false, far: new FarDaemons({ hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES, selfHost: () => NEAR, loadRegistry: () => registry, remoteDaemons: new HttpRemoteDaemonClient({ fetchImpl }), clock: nodeMonotonicClock }) });
    await post(near.app, "/api/messages/send-far", { host: "sparky", session: "short", text: "x", deliveryId: "m1", waitMs: 0 });
    expect(rowOf(near.db, "m1")?.["destination_session"]).toBe(farSeatName("sparky", "canon@far"));
  });

  it("health names a far seat's held message and why, once it is stuck", async () => {
    const down: typeof fetch = () => { return Promise.reject(new Error("connection refused")); };
    const far = new FarDaemons({ hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES, selfHost: () => NEAR, loadRegistry: () => registry, remoteDaemons: new HttpRemoteDaemonClient({ fetchImpl: down }), clock: nodeMonotonicClock });
    const near = side({ gated: false, far });
    const seat = farSeatName("sparky", FAR_SEAT);
    near.store.accept({ messageClass: "content", id: messageId("m1"), seat, sender: LOCAL_SENDER, body: "b" }, targetNode.node(mintNodeId("fixture-remote-node")));
    await near.pump.tick();
    expect(rowOf(near.db, "m1")).toMatchObject({ message_state: "attempting", message_pause_reason: "gate_unavailable" });
    const later = new Date(Date.now() + MESSAGE_STUCK_AFTER_MS + 120_000);
    const reasons = new SeatMessagingHealthSource(near.store, withFarSeats(NO_SEAT_MESSAGING_PORTS, far, () => LOCAL_SENDER, systemClock), clockFromDate(() => later)).coverage().map((row) => (row as { reason: string }).reason);
    expect(reasons).toEqual([expect.stringContaining(`to ${seat} not received`)]);
    expect(reasons[0]).toContain("paused: gate_unavailable");
  });
});

describe("the daemon's real app", () => {
  const app = (transport: object) => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    return createTestApp(db, { appDeps: { sessionTransport: transport as SessionTransport } }).app;
  };
  const handOff = { takes: () => false };

  it("/healthz says `messaging` only when the pump runs", async () => {
    expect(await (await app({ messageHandOff: handOff }).fetch(new Request("http://x/healthz"))).json()).toMatchObject({ messaging: 1 });
    expect(await (await app({ messageHandOff: undefined }).fetch(new Request("http://x/healthz"))).json()).not.toHaveProperty("messaging");
  });

  // workspaces-o9o.16: the app gives both arrival routes this host's names for other hosts, and by default its own registry.
  it("both arrival routes name the origin host: with the given directory, and by default from this host's registry", async () => {
    const STU = "host-148dbc2f";
    const raw = wrapPaneEnvelope(undefined, FAR_SEAT, "hello", { stampISO: "2026-11-16T09:31:00.000Z" });
    const arrivals = async (hostDirectory?: HostDirectory) => {
      const sent: string[] = [];
      const transport = stubOf<SessionTransport>({
        messageHandOff: stubOf<NonNullable<SessionTransport["messageHandOff"]>>({ takes: () => true, targetAtAdmission: () => targetNode.node(mintNodeId("fixture-node")) }),
        resolveSessions: () => Promise.resolve({ ok: true, sessions: [stubOf<Extract<Awaited<ReturnType<SessionTransport["resolveSessions"]>>, { ok: true }>["sessions"][number]>({ sessionName: FAR_SEAT })] }),
        send: (seat: string, text: string) => { sent.push(text); return Promise.resolve({ ok: true, sessionName: seat, sent: true, reason: "handed_to_pump" }); },
      });
      const db = createDb();
      migrate(db, ALL_MIGRATIONS);
      const real = createTestApp(db, { appDeps: { sessionTransport: transport, ...(hostDirectory ? { hostDirectory } : {}) } }).app;
      const ask = (path: string, body: unknown) => real.fetch(new Request(`http://x${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
      expect((await ask("/api/messages/accept-bound", { id: "m1", seat: FAR_SEAT, body: raw, class: "content", origin: { host: STU, sender: "unknown" }, targetNodeId: "fixture-node" })).status).toBe(200);
      expect((await ask("/api/transport/send", { session: FAR_SEAT, text: raw, deliveryId: "o9o16-app", origin: { host: STU, sender: "unknown" } })).status).toBe(200);
      return sent.map((t) => t.split("\n")[0]);
    };
    expect(await arrivals({ nameFor: (id) => (id === STU ? "stu" : null) })).toEqual(["From: a shell on stu", "From: a shell on stu"]);
    expect(await arrivals()).toEqual([`From: a shell on ${STU}`, `From: a shell on ${STU}`]);  // the test home has no hosts.yaml
  });

  // workspaces-06u5: no bearer; the /api peer-trust gate admits a tailnet peer and refuses an outside one, like every route.
  it.each(["/api/messages/accept", "/api/messages/send-far"])("%s needs no bearer from a tailnet peer and refuses an outside one", async (path) => {
    const real = app({ messageHandOff: handOff });
    const from = (remoteAddress: string) => real.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
      { incoming: { socket: { remoteAddress, localAddress: "100.64.0.5" } } });
    expect((await from("100.64.0.9")).status).toBe(400);
    const outside = await from("192.168.1.20");
    expect(outside.status).toBe(403);
    expect(((await outside.json()) as { error: string }).error).toBe("outside_tailnet");
  });
});

describe("the far seat's name", () => {
  it("round-trips, and no local seat parses as one", () => {
    expect(parseFarSeat(farSeatName("sparky", "dev@rig"))).toEqual({ hostId: "sparky", seat: "dev@rig" });
    expect(parseFarSeat("dev@sparky")).toBeNull();
    expect(parseFarSeat("dev@rig@sparky")).toBeNull();
  });

  it("the directory calls a far seat live and asks the real one about the rest", () => {
    const directory = new FarSeatDirectory({ fate: () => ({ kind: "gone", reason: "no" }) });
    expect(directory.fate(farSeatName("sparky", "dev@rig"))).toEqual({ kind: "live", occupantGeneration: null });
    expect(directory.fate("dev@rig").kind).toBe("gone");
  });
});

describe("undeliverable at the far end", () => {
  const message = { id: messageId("m1"), seat: FAR_SEAT, sender: `${LOCAL_SENDER}@${NEAR}`, body: "the text" };
  const inner: SenderReturn = { returnToSender: () => Promise.resolve({ kind: "no_return_path", reason: "inner" }) };

  it("decision 36: this daemon posts nothing to a host a sender only claims. Its origin polls, and the row counts as told", async () => {
    const back = new OriginPollsSenderReturn(inner, () => "far-host");
    expect(await back.returnToSender(message, "gone")).toEqual({ kind: "returned", qitemId: `origin-polls:${NEAR}` });
  });

  it("a local sender is the real queue's", async () => {
    const back = new OriginPollsSenderReturn(inner, () => "far-host");
    expect(await back.returnToSender({ ...message, sender: LOCAL_SENDER }, "gone")).toEqual({ kind: "no_return_path", reason: "inner" });
  });
});
