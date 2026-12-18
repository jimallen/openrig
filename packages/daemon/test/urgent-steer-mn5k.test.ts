import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
// Both routine and urgent messages can reach a working Codex seat; the blocked, draft and unreadable guards hold for both classes.
// Receipt on a real Codex 0.166.0 pane (hc send --if working, one task): evidence/mn5k in the build-arch seat, measured 2026-11-27.
import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SqliteQueuedMessages } from "../src/adapters/sqlite-queued-messages.js";
import { CodexPasteHop } from "../src/adapters/codex-paste-hop.js";
import { hcHopInput } from "../src/adapters/seat-hops.js";
import { Hono } from "hono";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { PumpHandOff } from "../src/domain/seat-messaging/hand-off.js";
import { MessagePump } from "../src/domain/seat-messaging/message-pump.js";
import { nodeSleep, nodeTimerPort } from "../src/adapters/node-timer.js";
import { systemClock } from "../src/adapters/system-clock.js";
import type { LastHop, SeatGate } from "../src/domain/seat-messaging/ports.js";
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
import { MESSAGE_LANES } from "../src/domain/seat-messaging/message-store.js";
import { messageId, type SeatMessage, type SeatMessageUrgency } from "../src/domain/seat-messaging/ports.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const MARKER = "[openrig-msg m-1:0123456789abcdef0123]";
const BODY = `Stop that checker now\n${MARKER}`;
const FOOTER = "  GPT-6-Sol low · /work/cx1 · Run sleep 45 command\n  ? for shortcuts";
const screen = (composer: string) => `› Run sleep 45\n  [openrig-msg old:0123456789abcdef0123]\n• Working (12s • esc to interrupt)\n\n${composer}\n\n${FOOTER}\n`;

type Sent = { ok: true } | { ok: false; code: string; message: string };

function codexHop(opts: { status: string | null; composer?: string | null; sent?: Sent }) {
  const calls: string[] = [];
  const client = { call: <T,>(method: string): Promise<T> => {
    const reply = method === "terminal.get"
      ? { state: "live", cols: 80, status: opts.status === null ? null : { state: opts.status } }
      : { text: opts.composer === null ? "Welcome to Codex\n" : screen(opts.composer ?? "› Ask Codex to do anything") };
    return Promise.resolve(reply as T);
  } };
  const sent = opts.sent ?? { ok: true as const };
  return { calls, hop: new CodexPasteHop(client, {
    submitText: (_seat, text, options) => { calls.push(`paste:${String(text.length)}${options?.ifStatus ? `:if=${options.ifStatus}` : ""}`); return Promise.resolve(sent); },
    sendKeys: (_seat, keys) => { calls.push(`keys:${keys.join("+")}`); return Promise.resolve(sent); },
  }) };
}
const message = (urgency?: SeatMessageUrgency): SeatMessage => ({
  ids: [messageId("m-1")], seat: "dev@rig", body: BODY, messageClass: "content", lane: 2, ...(urgency ? { urgency } : {}),
});

describe("mn5k: the Codex hop takes an urgent message while the seat works", () => {
  it("H1: urgent, working, empty composer: pasted with Enter, typed only if the seat is still working", async () => {
    const h = codexHop({ status: "working" });
    await expect(h.hop.attempt(message("urgent"))).resolves.toEqual({ kind: "sent" });
    expect(h.calls).toEqual([`paste:${String(BODY.length)}:if=working`]);
  });
  it("H2: urgent, working, a draft in the composer: held, nothing typed", async () => {
    const h = codexHop({ status: "working", composer: "› half a thought" });
    await expect(h.hop.attempt(message("urgent"))).resolves.toEqual({ kind: "paused", reason: "draft" });
    expect(h.calls).toEqual([]);
  });
  it("H3: urgent, blocked on a dialog: held, nothing typed", async () => {
    const h = codexHop({ status: "blocked" });
    await expect(h.hop.attempt(message("urgent"))).resolves.toEqual({ kind: "paused", reason: "blocked" });
    expect(h.calls).toEqual([]);
  });
  it("H4: urgent, working, no composer on the screen: held as unreadable", async () => {
    const h = codexHop({ status: "working", composer: null });
    await expect(h.hop.attempt(message("urgent"))).resolves.toEqual({ kind: "paused", reason: "screen_unreadable" });
    expect(h.calls).toEqual([]);
  });
  it.each([[undefined], ["routine" as const]])("H5: a routine message (%s) reaches a working seat", async (urgency) => {
    const h = codexHop({ status: "working" });
    await expect(h.hop.attempt(message(urgency))).resolves.toEqual({ kind: "sent" });
    expect(h.calls).toEqual([`paste:${String(BODY.length)}:if=working`]);
  });
  it.each([
    ["blocked", "› Ask Codex to do anything", "blocked"],
    ["working", "› half a thought", "draft"],
    ["working", null, "screen_unreadable"],
  ])("routine messages hold for status %s and composer %s", async (status, composer, reason) => {
    const h = codexHop({ status, composer });
    await expect(h.hop.attempt(message("routine"))).resolves.toEqual({ kind: "paused", reason });
    expect(h.calls).toEqual([]);
  });
  it("H6: the turn ended between the read and the send (hc's status_mismatch): busy, tried again, never refused", async () => {
    const h = codexHop({ status: "working", sent: { ok: false, code: "status_mismatch", message: "m" } });
    await expect(h.hop.attempt(message("urgent"))).resolves.toEqual({ kind: "paused", reason: "busy" });
  });
  it("a routine message is held if the working status changes before the send", async () => {
    const h = codexHop({ status: "working", sent: { ok: false, code: "status_mismatch", message: "m" } });
    await expect(h.hop.attempt(message("routine"))).resolves.toEqual({ kind: "paused", reason: "busy" });
    expect(h.calls).toEqual([`paste:${String(BODY.length)}:if=working`]);
  });
  it("H7: urgent to a seat at rest goes the routine way, with no status condition", async () => {
    const h = codexHop({ status: "idle" });
    await expect(h.hop.attempt(message("urgent"))).resolves.toEqual({ kind: "sent" });
    expect(h.calls).toEqual([`paste:${String(BODY.length)}`]);
  });
  it("H8: urgent, working, its own staged copy showing its marker: Enter only", async () => {
    const h = codexHop({ status: "working", composer: `› Stop that checker now\n  ${MARKER}` });
    await expect(h.hop.attempt(message("urgent"))).resolves.toEqual({ kind: "sent" });
    expect(h.calls).toEqual(["keys:Enter"]);
  });
  it("H9: urgent to a seat whose status is unknown waits as busy", async () => {
    const h = codexHop({ status: null });
    await expect(h.hop.attempt(message("urgent"))).resolves.toEqual({ kind: "paused", reason: "busy" });
    expect(h.calls).toEqual([]);
  });
});

describe("mn5k: which message of a seat goes next", () => {
  const SEAT = "dev@rig";
  let db: Database.Database;
  let store: MessageStore;
  beforeEach(() => {
    db = createDb(); migrate(db, ALL_MIGRATIONS);
    store = new MessageStore(db);
  });
  const accept = (id: string, urgency?: SeatMessageUrgency, lane?: 0 | 1 | 2) =>
    store.accept({ messageClass: "content", id: messageId(id), seat: SEAT, sender: "cos@rig", body: `${id}\n[openrig-msg ${id}:n]`, ...(urgency ? { urgency } : {}), ...(lane !== undefined ? { lane, messageClass: lane === 0 ? "lifecycle" : "content" } : {}) }, targetNodeAtAdmission(testOutboxPorts(db).seatDirectory, SEAT));
  const settle = (id: string) => db.prepare("UPDATE outbox_entries SET message_state = 'received', delivery_state = 'delivered' WHERE outbox_id = ?").run(id);
  const order = () => {
    const seen: string[] = [];
    for (let head = store.headOf(SEAT); head; head = store.headOf(SEAT)) { seen.push(head.id); settle(head.id); }
    return seen;
  };

  it("S1: an urgent message goes before routine ones not yet tried, and the routine ones keep their order", () => {
    accept("r1"); accept("r2"); accept("u1", "urgent"); accept("r3");
    expect(order()).toEqual(["u1", "r1", "r2", "r3"]);
  });
  it("S2: urgent messages among themselves go in the order they came", () => {
    accept("r1"); accept("u1", "urgent"); accept("u2", "urgent");
    expect(order()).toEqual(["u1", "u2", "r1"]);
  });
  it("S3: a routine message already typed to the seat stays first: nothing goes over text that may be on its screen", () => {
    const r1 = accept("r1"); accept("u1", "urgent");
    expect(store.claimAttempts([r1], Date.now() + 60_000)).not.toBeNull();
    expect(store.headOf(SEAT)?.id).toBe("r1");
  });
  it("S4: urgent never goes ahead of the startup lane", () => {
    accept("s1", undefined, MESSAGE_LANES.startup); accept("u1", "urgent");
    expect(order()).toEqual(["s1", "u1"]);
  });
  it("S5: the head carries its urgency, and an unmarked message is routine", () => {
    accept("r1"); accept("u1", "urgent");
    expect(store.headOf(SEAT)).toMatchObject({ id: "u1", urgency: "urgent" });
    settle("u1");
    expect(store.headOf(SEAT)).toMatchObject({ id: "r1", urgency: "routine" });
  });
  it("S6: a routine-only seat is delivered exactly in arrival order (control)", () => {
    accept("r1"); accept("r2"); accept("r3");
    expect(order()).toEqual(["r1", "r2", "r3"]);
  });
  it("S8: the seat's queued list is in the pump's order, so its first row is the next to go even when the list is cut short", () => {
    accept("r1"); accept("r2"); accept("u1", "urgent");
    const queued = new SqliteQueuedMessages(db);
    expect(queued.openRowsFor(SEAT, 1)).toMatchObject({ total: 3, rows: [{ id: "u1" }] });
    expect(queued.openRowsFor(SEAT, 10).rows.map((r) => r.id)).toEqual(["u1", "r1", "r2"]);
  });
  it("S9: the seat's wait is the oldest message's: an urgent message at the head does not make an old backlog look new", () => {
    accept("r1"); accept("u1", "urgent");
    db.prepare("UPDATE outbox_entries SET ts_dispatched = ? WHERE outbox_id = ?").run("2026-01-02 03:04:05", "r1");
    db.prepare("UPDATE outbox_entries SET ts_dispatched = ? WHERE outbox_id = ?").run("2026-01-02 05:06:07", "u1");
    expect(store.openBySeat()).toEqual([expect.objectContaining({ seat: SEAT, open: 2, headId: "u1", oldestAcceptedAtText: "2026-01-02 03:04:05" })]);
  });
  it("S7: wakes adopted together are one text only within one urgency: the urgent wake goes alone, then the routine group", () => {
    const wake = (id: string, urgency?: SeatMessageUrgency) => new OutboxHandler(db).record({ messageClass: "content", outboxId: id, senderSession: "lead@rig", destinationSession: SEAT, body: `wake ${id}`, auditPointer: `q-${id}`, ...(urgency ? { urgency } : {}) }, targetNodeAtAdmission(testOutboxPorts(db).seatDirectory, SEAT));
    wake("w1"); wake("w2", "urgent"); wake("w3");
    store.adoptClaimed([messageId("w1"), messageId("w2"), messageId("w3")]);
    const urgentHead = must(store.headOf(SEAT));
    expect(urgentHead.id).toBe("w2");
    expect(store.groupOf(urgentHead).map((m) => m.id)).toEqual(["w2"]);
    settle("w2");
    expect(store.groupOf(must(store.headOf(SEAT))).map((m) => m.id)).toEqual(["w1", "w3"]);
  });
});

describe("mn5k: the hops' input carries the status condition to hc", () => {
  const recorder = () => {
    const seen: unknown[] = [];
    const input = hcHopInput({
      submitText: (target, text, options) => { seen.push({ target, text, options }); return Promise.resolve({ ok: false, code: "status_mismatch", message: "m" }); },
      sendKeys: (target, keys) => { seen.push({ target, keys }); return Promise.resolve({ ok: true }); },
    });
    return { seen, input };
  };
  it("I1: a condition goes to hc as hc's own, and hc's refusal comes back by its code", async () => {
    const r = recorder();
    await expect(r.input.submitText("dev@rig", "x", { ifStatus: "working" })).resolves.toEqual({ ok: false, code: "status_mismatch", message: "m" });
    expect(r.seen).toEqual([{ target: "dev@rig", text: "x", options: { ifStatus: "working" } }]);
  });
  it("I2: no condition, none sent", async () => {
    const r = recorder();
    await r.input.submitText("dev@rig", "x");
    expect(r.seen).toEqual([{ target: "dev@rig", text: "x", options: {} }]);
  });
});

describe("mn5k: the daemon wires the hops to hc through hcHopInput", () => {
  // Pinned as text: nothing boots the whole daemon here. Typed any other way, the hop's status condition could be dropped on the way to hc.
  it("W1: startup.ts gives the seat ports the hc adapter through hcHopInput, whole", () => {
    const WIRED = /rolloutOf: currentSessionCodexRollout,\s*input: hcHopInput\(hcAdapter\),\n/;
    expect(WIRED.test("    rolloutOf: currentSessionCodexRollout,\n    input: hcHopInput(hcAdapter),\n")).toBe(true);                                // positive control
    expect(WIRED.test("    rolloutOf: currentSessionCodexRollout,\n    input: { ...hcHopInput(hcAdapter), submitText: (s, t) => x(s, t) },\n")).toBe(false); // negative control
    const startup = readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");
    expect(startup.match(/hcHopInput\(/g)).toHaveLength(1);
    expect(WIRED.test(startup)).toBe(true);
  });
});

describe("mn5k: rig send --urgent reaches the row the pump reads", () => {
  const SEAT = "dev@hr";
  let db: Database.Database;
  let hopped: SeatMessage[];
  function app() {
    db = createDb(); migrate(db, ALL_MIGRATIONS); hopped = [];
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const node = rigRepo.addNode(rigRepo.createRig("hr").id, mintLogicalId("dev"), { role: "worker", runtime: "codex" });
    forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(node.id, mintSessionName(SEAT)).id, "running");
    seedSeatBinding(sessionRegistry, node.id, { attachmentType: "tmux", tmuxSession: SEAT, tmuxPane: "%1" });
    const gate: SeatGate = { version: 1, lookup: () => Promise.resolve({ kind: "not_seen" }) };
    const hop: LastHop = { attempt: (m) => { hopped.push(m); return Promise.resolve({ kind: "paused", reason: "busy" }); } };
    const ports = { gateFor: () => gate, hopFor: () => hop };
    const store = new MessageStore(db);
    const pump = new MessagePump({ store, ports, directory: new DbSeatDirectory(db, new SqliteSessionRecords(db)), held: { status: () => "held" }, senders: { returnToSender: () => Promise.resolve({ kind: "returned", qitemId: mintQitemId("q") }) }, clock: systemClock, sleep: nodeSleep, timers: nodeTimerPort });
    const tmuxAdapter = tmuxStub({
      hasSession: () => Promise.resolve(true), probeSession: () => Promise.resolve({ state: "present" as const }), capturePaneContent: () => Promise.resolve("idle\n❯ "),
      listSessions: () => Promise.resolve([]), listWindows: () => Promise.resolve([]), listPanes: () => Promise.resolve([]), getPanePid: () => Promise.resolve(null), getPaneCommand: () => Promise.resolve(null),
      sendText: () => Promise.reject(new Error("the transport must not type to a pumped seat")), sendKeys: () => Promise.reject(new Error("no keys")),
    });
    tmuxAdapter.messageHandOff = new PumpHandOff(store, pump, ports);
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter, sleep: () => Promise.resolve() });
    const hono: Hono<{ Variables: { sessionTransport: SessionTransport; outboxHandler: OutboxHandler } }> = new Hono();
    hono.use("*", async (c, next) => { c.set("sessionTransport", transport); c.set("outboxHandler", new OutboxHandler(db)); await next(); });
    hono.route("/", transportRoutes());
    return hono;
  }
  const post = (hono: { request: Hono["request"] }, body: unknown) => hono.request("/send", { method: "POST", headers: { "content-type": "application/json", "x-openrig-session": "lead@hr" }, body: JSON.stringify(body) });
  const urgencyOf = (id: string) => (db.prepare("SELECT urgency FROM outbox_entries WHERE outbox_id = ?").get(id) as { urgency: string } | undefined)?.urgency;

  it("R1: urgent: true is stored urgent and reaches the hop as urgent; a send without it is routine", async () => {
    const hono = app();
    const urgent = await post(hono, { session: SEAT, text: "stop now", deliveryId: "u1", urgent: true });
    expect(urgent.status).toBe(200);
    expect(await urgent.json()).toMatchObject({ urgency: "urgent" });
    expect((await post(hono, { session: SEAT, text: "later", deliveryId: "r1" })).status).toBe(200);
    await new Promise((r) => setImmediate(r));
    expect([urgencyOf("u1"), urgencyOf("r1")]).toEqual(["urgent", "routine"]);
    expect(hopped[0]).toMatchObject({ ids: ["u1"], urgency: "urgent" });
  });
  // workspaces-m5ju: on stu, "(7 queued for this seat, oldest 2h44m)" after `rig send --urgent` read as "waiting behind 7": the count held the
  // urgent message itself and six routine ones it goes ahead of. The reply for an urgent send says where it stands.
  const backlog = async (hono: { request: Hono["request"] }, n: number) => {
    for (let i = 1; i <= n; i++) expect((await post(hono, { session: SEAT, text: `routine ${String(i)}`, deliveryId: `r${String(i)}` })).status).toBe(200);
    db.prepare("UPDATE outbox_entries SET ts_dispatched = ? WHERE outbox_id LIKE 'r%'").run(new Date(Date.now() - (164 * 60_000 + 30_000)).toISOString());
  };
  const warningOf = async (res: Response): Promise<string> => {
    const { warning } = (await res.json()) as { warning?: unknown };
    return typeof warning === "string" ? warning : "";
  };
  it("R3 (m5ju): an urgent send behind six routine messages says it goes ahead of them, and counts the others, not itself", async () => {
    const hono = app();
    await backlog(hono, 6);
    const warning = await warningOf(await post(hono, { session: SEAT, text: "stop now", deliveryId: "u1", urgent: true }));
    expect(warning).toContain("urgent: it goes ahead of the routine messages not yet tried; 6 others queued for this seat, oldest 2h44m");
    expect(warning).not.toContain("7 queued");
  });
  it("R4 (m5ju, control): a routine send behind the same six keeps today's count, which includes it", async () => {
    const hono = app();
    await backlog(hono, 6);
    const warning = await warningOf(await post(hono, { session: SEAT, text: "later", deliveryId: "x1" }));
    expect(warning).toContain("(7 queued for this seat, oldest 2h44m");
    expect(warning).not.toContain("urgent");
  });
  // workspaces-45hp: a fan-out names its urgency once, and every recipient's row carries it.
  const broadcast = (hono: { request: Hono["request"] }, body: unknown) => hono.request("/broadcast", { method: "POST", headers: { "content-type": "application/json", "x-openrig-session": "lead@hr" }, body: JSON.stringify(body) });
  const fanUrgency = (id: string): unknown[] => db.prepare("SELECT urgency FROM outbox_entries WHERE outbox_id LIKE ?").pluck().all(`${id}:%`);
  it("B1 (45hp): a fan-out with urgent: true stores every recipient's row urgent, and reaches the hop as urgent; one without is routine", async () => {
    const hono = app();
    expect((await broadcast(hono, { sessions: [SEAT], text: "stop now", deliveryId: "fu", urgent: true, envelopeSender: "lead@hr" })).status).toBe(200);
    expect((await broadcast(hono, { sessions: [SEAT], text: "later", deliveryId: "fr", envelopeSender: "lead@hr" })).status).toBe(200);
    await new Promise((r) => setImmediate(r));
    expect([fanUrgency("fu"), fanUrgency("fr")]).toEqual([["urgent"], ["routine"]]);
    expect(hopped[0]).toMatchObject({ urgency: "urgent" });
  });
  it.each([["yes"], [1], [null]])("B2 (45hp): a fan-out's urgent %j is refused and nothing is stored", async (urgent) => {
    const hono = app();
    const res = await broadcast(hono, { sessions: [SEAT], text: "x", deliveryId: "fu", urgent });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ reason: "invalid_urgent" });
    expect(fanUrgency("fu")).toEqual([]);
  });
  it.each([["yes"], [1], [null]])("R2: urgent %j is refused and nothing is stored", async (urgent) => {
    const hono = app();
    const res = await post(hono, { session: SEAT, text: "x", deliveryId: "u1", urgent });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ reason: "invalid_urgent" });
    expect(urgencyOf("u1")).toBeUndefined();
  });
});
