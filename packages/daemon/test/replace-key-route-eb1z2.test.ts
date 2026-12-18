import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
// workspaces-eb1z.2: `rig send --replace-key` reaches the Supersession (workspaces-eb1z.1) through the send route, and the sender is told what
// was replaced and what was not. The real route, the real SessionTransport, the real pump and store; only the seat's gate and hop are stubs.
import { describe, it, expect } from "vitest";
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { publicOutboxEntry } from "../src/domain/outbox-handler.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { PumpHandOff } from "../src/domain/seat-messaging/hand-off.js";
import { MessagePump } from "../src/domain/seat-messaging/message-pump.js";
import { nodeSleep, nodeTimerPort } from "../src/adapters/node-timer.js";
import { systemClock } from "../src/adapters/system-clock.js";
import type { LastHop, LastHopResult, SeatGate } from "../src/domain/seat-messaging/ports.js";
import { transportRoutes } from "../src/routes/transport.js";
import { tmuxStub } from "./helpers/tmux-stub.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
const SEAT = "dev@hr";
const SENDER = "lead@hr";
type Hop = "pauses" | "holds";

describe("eb1z.2: the send route carries a replace key to the Supersession", () => {
  let db: Database.Database;
  /** `pauses`: every attempt gives its claim back (the row stays replaceable). `holds`: the attempt never ends (an attempt holds the row). */
  function app(opts: { hop?: Hop; pumped?: boolean } = {}) {
    db = createDb(); migrate(db, ALL_MIGRATIONS);
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const node = rigRepo.addNode(rigRepo.createRig("hr").id, mintLogicalId("dev"), { role: "worker", runtime: "codex" });
    forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(node.id, mintSessionName(SEAT)).id, "running");
    seedSeatBinding(sessionRegistry, node.id, { attachmentType: "tmux", tmuxSession: SEAT, tmuxPane: "%1" });
    const gate: SeatGate = { version: 1, lookup: () => Promise.resolve({ kind: "not_seen" }) };
    const hop: LastHop = { attempt: () => opts.hop === "holds" ? new Promise<LastHopResult>(() => undefined) : Promise.resolve({ kind: "paused", reason: "busy" }) };
    const ports = { gateFor: () => gate, hopFor: () => hop };
    const store = new MessageStore(db);
    const pump = new MessagePump({ store, ports, directory: new DbSeatDirectory(db, new SqliteSessionRecords(db)), held: { status: () => "held" }, senders: { returnToSender: () => Promise.resolve({ kind: "returned", qitemId: mintQitemId("q") }) }, clock: systemClock, sleep: nodeSleep, timers: nodeTimerPort });
    const tmuxAdapter = tmuxStub({
      hasSession: () => Promise.resolve(true), probeSession: () => Promise.resolve({ state: "present" as const }), capturePaneContent: () => Promise.resolve("idle\n❯ "),
      listSessions: () => Promise.resolve([]), listWindows: () => Promise.resolve([]), listPanes: () => Promise.resolve([]), getPanePid: () => Promise.resolve(null), getPaneCommand: () => Promise.resolve(null),
      sendText: () => Promise.reject(new Error("nothing may be typed")), sendKeys: () => Promise.reject(new Error("no keys")),
    });
    if (opts.pumped !== false) tmuxAdapter.messageHandOff = new PumpHandOff(store, pump, ports);
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), rigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter, sleep: () => Promise.resolve() });
    const hono: Hono<{ Variables: { sessionTransport: SessionTransport; outboxHandler: OutboxHandler } }> = new Hono();
    hono.use("*", async (c, next) => { c.set("sessionTransport", transport); c.set("outboxHandler", new OutboxHandler(db)); await next(); });
    hono.route("/", transportRoutes());
    return hono;
  }
  const headers = (signed: boolean) => ({ "content-type": "application/json", ...(signed ? { "x-openrig-session": SENDER } : {}) });
  const post = (hono: { request: Hono["request"] }, body: unknown, signed = true) => hono.request("/send", { method: "POST", headers: headers(signed), body: JSON.stringify(body) });
  const send = (hono: { request: Hono["request"] }, id: string, extra: Record<string, unknown> = {}, signed = true) =>
    post(hono, { session: SEAT, text: `status ${id}`, deliveryId: id, ...extra }, signed);
  const settle = () => new Promise((r) => setImmediate(r));
  const rowOf = (id: string) => db.prepare("SELECT message_state, superseded_by, message_closed_reason, retired_by FROM outbox_entries WHERE outbox_id = ?").get(id) as
    { message_state: string; superseded_by: string | null; message_closed_reason: string | null; retired_by: string | null } | undefined;
  const rows = () => (db.prepare("SELECT count(*) AS n FROM outbox_entries").get() as { n: number }).n;

  it("R1: a second send under the key replaces the first, which has not left; the answer names it", async () => {
    const hono = app();
    expect((await send(hono, "k1", { replaceKey: "build-status" })).status).toBe(200);
    await settle();
    const res = await send(hono, "k2", { replaceKey: "build-status" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ messageId: "k2", supersession: { key: "build-status", superseded: ["k1"], notSuperseded: [] } });
    expect(rowOf("k1")).toEqual({ message_state: "undeliverable", superseded_by: "k2", message_closed_reason: "superseded by k2 (replace key build-status)", retired_by: SENDER });
    expect(rowOf("k2")?.superseded_by).toBeNull();
  });

  it("R2: a message an attempt holds is not replaced, and the answer says so, with the reason in_attempt", async () => {
    const hono = app({ hop: "holds" });
    expect((await send(hono, "k1", { replaceKey: "build-status" })).status).toBe(200);
    await settle();
    const res = await send(hono, "k2", { replaceKey: "build-status" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ supersession: { superseded: [], notSuperseded: [{ id: "k1", reason: "in_attempt", markers: [] }] } });
    expect(rowOf("k1")?.superseded_by).toBeNull();
  });

  it("R3: a message whose bytes left is not replaced, and the answer says departed and which marker", async () => {
    const hono = app();
    expect((await send(hono, "k1", { replaceKey: "build-status" })).status).toBe(200);
    await settle();
    db.prepare("UPDATE outbox_entries SET message_socket_written_ms = 1 WHERE outbox_id = 'k1'").run();
    const res = await send(hono, "k2", { replaceKey: "build-status" });
    expect(await res.json()).toMatchObject({ supersession: { superseded: [], notSuperseded: [{ id: "k1", reason: "departed", markers: ["socket_write"] }] } });
    expect(rowOf("k1")?.superseded_by).toBeNull();
  });

  it("R4 (control): a send without a key carries no supersession and replaces nothing", async () => {
    const hono = app();
    expect((await send(hono, "k1", { replaceKey: "build-status" })).status).toBe(200);
    await settle();
    const res = await send(hono, "k2");
    expect(await res.json()).not.toHaveProperty("supersession");
    expect(rowOf("k1")?.superseded_by).toBeNull();
  });

  it.each([[""], ["has space"], ["x".repeat(129)], [5], [null]])("R5: replaceKey %j is refused 400, and nothing is stored", async (replaceKey) => {
    const hono = app();
    const res = await send(hono, "k1", { replaceKey });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { reason?: string; error?: string };
    expect(body.reason).toBe("invalid_replace_key");
    expect(body.error).toContain("No text was sent.");
    expect(rows()).toBe(0);
  });

  it("R6: a send with no seat identity cannot use a key: every unsigned sender would share its scope", async () => {
    const hono = app();
    const res = await send(hono, "k1", { replaceKey: "build-status" }, false);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ reason: "replace_key_needs_sender" });
    expect(rows()).toBe(0);
  });

  it("R6 (control): the same unsigned send without a key is sent", async () => {
    const hono = app();
    expect((await send(hono, "k1", {}, false)).status).toBe(200);
    expect(rows()).toBe(1);
  });

  it("R7: a seat the pump does not serve refuses the key 409 replace_key_unsupported, and nothing is typed or stored", async () => {
    const hono = app({ pumped: false });
    const res = await send(hono, "k1", { replaceKey: "build-status" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: "replace_key_unsupported" });
    expect(rows()).toBe(0);
  });

  it.each([["build-status"], [""]])("R8: a fan-out refuses replaceKey %j 400 replace_key_unsupported, and stores nothing", async (replaceKey) => {
    const hono = app();
    const res = await hono.request("/broadcast", { method: "POST", headers: headers(true), body: JSON.stringify({ sessions: [SEAT], text: "x", deliveryId: "f1", replaceKey, envelopeSender: SENDER }) });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ reason: "replace_key_unsupported" });
    expect(rows()).toBe(0);
  });

  it("L1: the sender's listing shows the replaced row with supersededBy, and no other row carries the field", async () => {
    const hono = app();
    await send(hono, "k1", { replaceKey: "build-status" });
    await settle();
    await send(hono, "k2", { replaceKey: "build-status" });
    await send(hono, "plain");
    const listed = new OutboxHandler(db).listForSender(SENDER).map(publicOutboxEntry);
    const byId = new Map(listed.map((entry) => [entry["outboxId"], entry]));
    expect(byId.get("k1")).toMatchObject({ supersededBy: "k2" });
    expect(byId.get("k2")).not.toHaveProperty("supersededBy");
    expect(byId.get("plain")).not.toHaveProperty("supersededBy");
  });
});
