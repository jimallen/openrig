import { systemClock } from "../src/adapters/system-clock.js";
import { daemonOutboxIdAuthority } from "../src/domain/outbox-handler.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { composeMessageLedger } from "../src/adapters/sqlite-message-ledger-composition.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
// Delivery S4d: the wake ladder's retry half moves to the pump. On a seat the pump serves a wake's row is the record: the ladder reads it and
// never sends, its cap ends nothing but the notice, and the item stays the obligation, so a closed item ends its wake at the next attempt.
// Real database, real queue, real SessionTransport and real pump; the gate and the hop are stubs, and the send adapters record any write.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { LADDER_ATTEMPT_PREFIX } from "../src/domain/queue/queue-stuck-sweep.js";
import { WAKE_ESCALATION_TAG } from "../src/domain/queue-wake-ladder.js";
import { composeRunWakeLadderTick as runWakeLadderTick } from "../src/adapters/sqlite-wake-ladder-composition.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { PumpHandOff } from "../src/domain/seat-messaging/hand-off.js";
import { MessagePump } from "../src/domain/seat-messaging/message-pump.js";
import { nodeSleep, nodeTimerPort } from "../src/adapters/node-timer.js";
import { messageId, type GateRecord, type LastHop, type LastHopResult, type SeatGate } from "../src/domain/seat-messaging/ports.js";
import { MessageObligations, type SeatMessagingPorts } from "../src/domain/seat-messaging/pump-ports.js";
import { tmuxStub } from "./helpers/tmux-stub.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { instantOf } from "../src/domain/time-values.js";
import { ComposedRetiredTargetHandler } from "../src/adapters/retired-target-handler.js";
import { SqliteReplacementReturns } from "../src/adapters/sqlite-replacement-returns.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { gateRecordAt } from "./helpers/gate-record.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const SEAT = "dev@hr";
const PLAIN = "plain@hr";
const LEAD = "lead@hr";
const MINUTE = 60_000;
const CAP = 3;
const INTERVAL_S = 300;

describe("a wake on a seat the pump serves", () => {
  let db: Database.Database;
  let repo: ComposedQueueRepository;
  let store: MessageStore;
  let pump: MessagePump;
  let writes: string[];
  let hopTexts: string[][];
  let hopResult: LastHopResult;
  let seen: Map<string, GateRecord>;
  let nowMs: number;
  let gone: boolean;
  let pumpHandOff: PumpHandOff;
  let transport: SessionTransport;

  beforeEach(() => {
    nowMs = Date.parse("2026-11-01T12:00:00.000Z");
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    writes = []; hopTexts = []; seen = new Map(); gone = false;
    hopResult = { kind: "paused", reason: "seat_stopped" };
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const rig = rigRepo.createRig("hr");
    for (const [logical, session] of [["dev", SEAT], ["plain", PLAIN], ["lead", LEAD]] as const) {
      const node = rigRepo.addNode(rig.id, mintLogicalId(logical), { role: "worker", runtime: "claude-code" });
      forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(node.id, mintSessionName(session)).id, "running");
      seedSeatBinding(sessionRegistry, node.id, { attachmentType: "tmux", tmuxSession: session, tmuxPane: "%1" });
    }
    const gate: SeatGate = { version: 1, lookup: (_seat, id) => { const record = seen.get(id); return Promise.resolve(record ? { kind: "seen" as const, record } : { kind: "not_seen" as const }); } };
    const hop: LastHop = {
      attempt: (message) => {
        hopTexts.push([...message.ids]);
        if (hopResult.kind === "sent") for (const id of message.ids) seen.set(id, gateRecordAt(id, new Date(nowMs).toISOString()));
        return Promise.resolve(hopResult);
      },
    };
    const ports: SeatMessagingPorts = { gateFor: (seat) => (seat === SEAT && !gone ? gate : null), hopFor: (seat) => (seat === SEAT && !gone ? hop : null) };
    store = new MessageStore(db);
    const obligations = new MessageObligations();
    pump = new MessagePump({
      store, ports, obligations, clock: { now: () => instantOf(new Date(nowMs)) },
      retiredTargets: {
        settle: (message, unwanted, fate) => new ComposedRetiredTargetHandler(store, { receiptOf: () => ({ kind: "unknown", cause: "fixture" }) }, new SqliteReplacementReturns(db), repo, { now: () => instantOf(new Date(nowMs)) }).settle(message, unwanted, fate),
        cancel: (id, reason, at, actor) => new ComposedRetiredTargetHandler(store, { receiptOf: () => ({ kind: "unknown", cause: "fixture" }) }, new SqliteReplacementReturns(db), repo, { now: () => instantOf(new Date(nowMs)) }).cancel(id, reason, at, actor),
        receive: (record, version) => new ComposedRetiredTargetHandler(store, { receiptOf: () => ({ kind: "unknown", cause: "fixture" }) }, new SqliteReplacementReturns(db), repo, { now: () => instantOf(new Date(nowMs)) }).receive(record, version),
        sweep: () => undefined,
      },
      directory: { fate: (seat) => (gone ? { kind: "gone", reason: "the rig is archived" } : new DbSeatDirectory(db, new SqliteSessionRecords(db)).fate(seat)) },
      held: { status: () => "held" }, senders: { returnToSender: () => Promise.resolve({ kind: "returned" as const, qitemId: mintQitemId("returned-item") }) },
      timing: { backoffMs: [0], pauseRecheckMs: 0 }, log: () => undefined,
      sleep: nodeSleep,
      timers: nodeTimerPort,
    });
    const handOff = new PumpHandOff(store, pump, ports);
    const tmuxAdapter = tmuxStub({
      hasSession: () => Promise.resolve(true), probeSession: () => Promise.resolve({ state: "present" as const }), capturePaneContent: () => Promise.resolve("idle\n❯ "),
      listSessions: () => Promise.resolve([]), listWindows: () => Promise.resolve([]), listPanes: () => Promise.resolve([]), getPanePid: () => Promise.resolve(null), getPaneCommand: () => Promise.resolve(null),
      sendText: (_t: string, text: string) => { writes.push(text); return Promise.resolve({ ok: true as const }); }, sendKeys: () => { writes.push("<keys>"); return Promise.resolve({ ok: true as const }); },
    });
    tmuxAdapter.messageHandOff = handOff;
    transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db),  seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, agentActivityStore: new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus }), eventBus, tmuxAdapter, sleep: () => Promise.resolve(undefined) });
    repo = composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    repo.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
    repo.attachTransport(transport);
    repo.attachMessagePump(handOff, obligations, () => new OutboxHandler(db));
    pumpHandOff = handOff;
  });
  afterEach(async () => { pump.stop(); await new Promise<void>((resolve) => setImmediate(resolve)); db.close(); });

  it("does not hand another attempt's claimed wake to the pump", async () => {
    const outbox = new OutboxHandler(db);
    const id = "wake-intent-custody";
    outbox.record({ messageClass: "content", outboxId: id, daemonIdAuthority: daemonOutboxIdAuthority(id), senderSession: LEAD, destinationSession: SEAT, body: "wake" }, targetNodeAtAdmission(testOutboxPorts(db).seatDirectory, SEAT));
    expect(outbox.claimDelivery([id], "wake")).not.toBeNull();
    const result = await transport.send(SEAT, "wake", { committedOutboxIds: [id], actorSession: LEAD });
    expect(result).toMatchObject({ ok: false, sent: false, reason: "delivery_in_flight" });
    expect(outbox.getById(id)?.deliveryState).toBe("sending");
    expect(hopTexts).toEqual([]);
  });

  const settle = async () => { await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r)); };
  const ladder = (extra: Partial<Parameters<typeof runWakeLadderTick>[0]> = {}) => runWakeLadderTick({
    db, queueRepo: repo, clock: queueClock(new Date(nowMs)), retryIntervalSeconds: INTERVAL_S, retryCap: CAP, swapGraceSeconds: 0, unconfirmedWindowMinutes: 30, resolveOrchestrator: () => LEAD, log: () => undefined, ...extra,
  });
  /** A baton to `dest`, delivered as production delivers it: stage, commit, drain. */
  async function baton(dest = SEAT, tag?: string): Promise<{ qitemId: string; wakeId: string }> {
    const src = await repo.create({ sourceSession: "sender@hr", destinationSession: "relay@hr", body: "the work", nudge: false, tags: tag ? [tag] : undefined });
    const { created } = await repo.handoff({ qitemId: src.qitemId, fromSession: "relay@hr", toSession: dest });
    await settle();
    await pump.tick();
    return { qitemId: created.qitemId, wakeId: `wake-intent-${created.qitemId}` };
  }
  const row = (id: string) => db.prepare("SELECT * FROM outbox_entries WHERE outbox_id = ?").get(id) as Record<string, unknown>;
  const rowsFor = (qitemId: string) => db.prepare("SELECT outbox_id FROM outbox_entries WHERE audit_pointer = ?").all(qitemId) as { outbox_id: string }[];
  const item = (id: string) => db.prepare("SELECT state, last_nudge_result FROM queue_items WHERE qitem_id = ?").get(id) as { state: string; last_nudge_result: string | null };
  const storedClass = (id: string) => (db.prepare("SELECT last_nudge_failure_class AS c FROM queue_items WHERE qitem_id = ?").get(id) as { c: string | null }).c;
  const notes = (id: string) => (db.prepare("SELECT transition_note AS n FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id").all(id) as { n: string | null }[]).map((r) => r.n ?? "");
  const escalations = () => db.prepare(`SELECT qitem_id, state FROM queue_items WHERE tags LIKE ?`).all(`%"${WAKE_ESCALATION_TAG}"%`) as { qitem_id: string; state: string }[];
  const advance = (minutes: number) => { nowMs += minutes * MINUTE; };
  /** Rows are stamped by wall clock at accept, so a fixture's age is written on them. */
  const age = (qitemId: string, minutes: number) => {
    const past = new Date(nowMs - minutes * MINUTE).toISOString();
    db.prepare("UPDATE outbox_entries SET ts_dispatched = ? WHERE audit_pointer = ?").run(past, qitemId);
    db.prepare("UPDATE queue_items SET last_nudge_attempt = ? WHERE qitem_id = ?").run(past, qitemId);
  };
  const noticeAgeMinutes = (CAP * INTERVAL_S) / 60;

  it("uses injected item state for both obligation families and candidates for settlement", () => {
    expect(repo["whyWakeNotWanted"]("wake-intent-any", null)).toBe("queue item (none) is gone");
    expect(repo["whyWakeNotWanted"]("wake-intent-any", "")).toBe("queue item  is gone");
    const state = vi.spyOn(repo["items"], "wakeItemStateOf").mockReturnValue("done");
    expect(repo["whyWakeNotWanted"]("wake-intent-any", "q1")).toContain("is done");
    const obligations = new MessageObligations(); repo.attachMessagePump(pumpHandOff, obligations, () => new OutboxHandler(db));
    const message = { id: messageId("guard-nudge-1"), seat: SEAT, messageClass: "nudge" as const, attempts: 0, occupantGeneration: null, auditPointer: "q1", redeliveryOf: null };
    expect(obligations.whyNoLongerWanted(message)).toContain("is closed");
    state.mockReturnValue("pending"); expect(obligations.whyNoLongerWanted(message)).toBeNull();
    state.mockImplementation(() => { throw new Error("state read failed"); });
    expect(() => repo["whyWakeNotWanted"]("wake-intent-any", "q1")).toThrow("state read failed");
    expect(() => obligations.whyNoLongerWanted(message)).toThrow("state read failed");
    const candidates = vi.spyOn(repo["items"], "pumpedWakeCandidateIds").mockReturnValue([mintQitemId("q2")]);
    vi.spyOn(repo, "pumpedWake").mockReturnValue({ kind: "received", nudgeResult: "verified" });
    const record = vi.spyOn(repo, "recordNudgeAttempt").mockImplementation(() => undefined);
    repo.settlePumpedWakes(); expect(candidates).toHaveBeenCalledWith("retained:pump"); expect(record).toHaveBeenCalledWith("q2", "verified", undefined);
    candidates.mockImplementation(() => { throw new Error("candidate read failed"); });
    expect(() => { repo.settlePumpedWakes(); }).toThrow("candidate read failed");
  });

  it("the drain hands it over: the row is the pump's, the item says so, and nothing is written past the pump", async () => {
    const { qitemId, wakeId } = await baton();
    expect(row(wakeId)).toMatchObject({ message_state: "attempting", class: "nudge", delivery_state: "pending", message_pump_owned: 1 });
    expect(item(qitemId).last_nudge_result).toBe("retained:pump");
    expect(hopTexts.flat()).toContain(wakeId);
    expect(writes).toEqual([]);
  });

  it("does not return an obsolete wake after its queue item has been claimed and the seat disappears", async () => {
    const { qitemId, wakeId } = await baton();
    repo.claim({ qitemId: mintQitemId(qitemId), destinationSession: SEAT });
    gone = true;
    await pump.tick();
    expect(row(wakeId)).toMatchObject({ message_state: "undeliverable", ack_evidence: "superseded" });
    expect(row(wakeId)["ack_detail"]).toBeNull();
  });

  it("does not return a still-wanted wake when its seat is gone", async () => {
    const { qitemId, wakeId } = await baton();
    gone = true;
    await pump.tick();
    expect(row(wakeId)).toMatchObject({ message_state: "undeliverable", ack_evidence: "superseded" });
    expect(row(wakeId)["ack_detail"]).toBeNull();
    expect(item(qitemId).state).toBe("pending");
  });

  describe("the cap ends nothing but the notice", () => {
    it("cap reached and seat restored: the wake still arrives, and exactly one escalation exists", async () => {
      const { qitemId, wakeId } = await baton();
      age(qitemId, noticeAgeMinutes + 1);
      await ladder();
      expect(escalations()).toHaveLength(1);
      expect(notes(qitemId).some((n) => n.includes("orchestrator -> lead@hr"))).toBe(true);

      for (let i = 0; i < 4; i++) { advance(10); age(qitemId, 30 + i); await ladder(); await pump.tick(); }
      expect(escalations()).toHaveLength(1);
      expect(row(wakeId)).toMatchObject({ message_state: "attempting", delivery_state: "pending" });

      hopResult = { kind: "sent" };
      await pump.tick();
      await pump.tick();
      expect(row(wakeId)).toMatchObject({ message_state: "received", delivery_state: "delivered", ack_evidence: "gate_seen" });
      await ladder();
      expect(item(qitemId).last_nudge_result).toBe("verified");
      expect(escalations().map((e) => e.state)).toEqual(["done"]);  // the notice retires with the wake
      expect(escalations()).toHaveLength(1);
    });

    it("no notice before the cap's time has run, off the oldest attempt, and one the moment it has", async () => {
      const { qitemId } = await baton();
      age(qitemId, noticeAgeMinutes - 1);
      await ladder();
      expect(escalations()).toHaveLength(0);
      age(qitemId, noticeAgeMinutes);
      await ladder();
      expect(escalations()).toHaveLength(1);
      expect(repo.getById(mintQitemId(must(escalations()[0]).qitem_id))?.body).toContain(`wake not received after ${String(noticeAgeMinutes)} min; OpenRig keeps trying`);
    });

    it("the ladder adds no attempt: no retry marker, no second row, however many ticks", async () => {
      const { qitemId, wakeId } = await baton();
      const attempts = () => row(wakeId)["attempts"];
      const before = attempts();
      for (let i = 0; i < 6; i++) { age(qitemId, 5 * i); await ladder(); }
      expect(attempts()).toBe(before);
      expect(notes(qitemId).filter((n) => n.startsWith(LADDER_ATTEMPT_PREFIX))).toEqual([]);
      expect(rowsFor(qitemId).map((r) => r.outbox_id)).toEqual([wakeId]);
    });

    it("the ladder's own wake is not called for it, even past the cap", async () => {
      const { qitemId } = await baton();
      age(qitemId, noticeAgeMinutes + 1);
      const called: string[] = [];
      await ladder({ attemptWake: (id) => { called.push(id); return Promise.resolve("verified"); } });
      expect(called).not.toContain(qitemId);
    });

    it("a wake received before the notice was due ends the ladder's interest: no notice, and the item reads verified", async () => {
      const { qitemId } = await baton();
      hopResult = { kind: "sent" };
      await pump.tick();
      await pump.tick();
      age(qitemId, noticeAgeMinutes + 1);
      await ladder();
      expect(item(qitemId).last_nudge_result).toBe("verified");
      expect(escalations()).toHaveLength(0);
    });

    it("a row that ended undelivered goes straight to the notice, with no retry and no new row", async () => {
      const { qitemId, wakeId } = await baton();
      expect(store.recordUndeliverable(messageId(wakeId), "delivery failed", null, instantOf(new Date(nowMs)), "seat_gone")).toBe(true);
      expect(row(wakeId)).toMatchObject({ message_state: "undeliverable", ack_evidence: "seat_gone" });
      await ladder();
      expect(item(qitemId).last_nudge_result).toMatch(/^failed:/);
      age(qitemId, INTERVAL_S / 60 + 1);  // the ladder's own spacing still applies to the act
      await ladder();
      expect(escalations()).toHaveLength(1);
      expect(repo.getById(mintQitemId(must(escalations()[0]).qitem_id))?.body).toContain("wake ended undelivered: delivery failed");
      expect(rowsFor(qitemId).map((r) => r.outbox_id)).toEqual([wakeId]);
      expect(notes(qitemId).filter((n) => n.startsWith(LADDER_ATTEMPT_PREFIX))).toEqual([]);
    });
  });

  describe("attemptWake reads the row", () => {
    // workspaces-d7l: `/queue/create` takes a caller's qitem id as it is, and the nudge's id carries it. Outside the alphabet a gate marker
    // carries, the nudge skipped the pump and was typed past it.
    it("d7l: a plain nudge for an item whose caller-chosen id holds `@` goes to the pump under an id a marker carries, and nothing is written", async () => {
      const { qitemId } = await repo.create({ qitemId: mintQitemId("ask@team-1"), sourceSession: "sender@hr", destinationSession: SEAT, body: "the work", nudge: false });
      await repo.maybeNudge(qitemId, SEAT, true, "sender@hr");
      await settle();
      expect(rowsFor(qitemId).map((r) => r.outbox_id)).toEqual([expect.stringMatching(/^guard-nudge-ask_40team-1-[0-9a-f]{64}$/)]);
      expect(item(qitemId).last_nudge_result).toBe("retained:pump");
      expect(writes).toEqual([]);
    });

    it("d7l: the wake of an item whose caller-chosen id holds `@` is the pump's, under an id a marker carries, and nothing is written", async () => {
      const { qitemId } = await repo.create({ qitemId: mintQitemId("ask@team-2"), sourceSession: "sender@hr", destinationSession: SEAT, body: "the work" });
      await settle();
      await pump.tick();
      expect(rowsFor(qitemId).map((r) => r.outbox_id)).toEqual(["wake-intent-ask_40team-2"]);
      expect(row("wake-intent-ask_40team-2")).toMatchObject({ class: "nudge", delivery_state: "pending", message_pump_owned: 1 });
      expect(hopTexts.flat()).toContain("wake-intent-ask_40team-2");
      expect(writes).toEqual([]);
    });

    it("a wake that failed before the seat had a gate is handed over once: one row, then only its state", async () => {
      const { qitemId } = await baton(SEAT);
      db.prepare("DELETE FROM outbox_entries WHERE audit_pointer = ?").run(qitemId);
      db.prepare("UPDATE queue_items SET last_nudge_result = 'failed:no session', last_nudge_attempt = ? WHERE qitem_id = ?").run(new Date(nowMs - 20 * MINUTE).toISOString(), qitemId);
      await ladder();
      await settle();
      const rows = rowsFor(qitemId).map((r) => r.outbox_id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatch(/^guard-nudge-/);
      expect(item(qitemId).last_nudge_result).toBe("retained:pump");
      expect(notes(qitemId).filter((n) => n.startsWith(LADDER_ATTEMPT_PREFIX))).toEqual([expect.stringContaining("outcome=retained:pump")]);
      await ladder();
      expect(rowsFor(qitemId)).toHaveLength(1);
    });

    it("the default attempt on a row that exists sends nothing and answers in the nudge grammar", async () => {
      const { qitemId, wakeId } = await baton();
      expect(repo.pumpedWake(mintQitemId(qitemId))).toMatchObject({ kind: "open", nudgeResult: "retained:pump" });
      seen.set(messageId(wakeId), gateRecordAt(messageId(wakeId), new Date(nowMs).toISOString()));
      await pump.tick();
      expect(repo.pumpedWake(mintQitemId(qitemId))).toEqual({ kind: "received", nudgeResult: "verified" });
    });

    it("U20-R1: a repository with the pump attached and NO outbox gives the BASE answer for an existing pump-owned row (open, retained:pump), read on its own connection, and its ladder tick stays clean (it used to throw, clean -> failed)", async () => {
      const { qitemId } = await baton();
      const bare = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
      bare.attachMessagePump(pumpHandOff, new MessageObligations(), () => new OutboxHandler(db));
      const reference = repo.pumpedWake(mintQitemId(qitemId));
      expect(reference).toMatchObject({ kind: "open", nudgeResult: "retained:pump" });
      expect(bare.pumpedWake(mintQitemId(qitemId))).toEqual(reference);
      expect(bare.pumpedWake(mintQitemId("qitem-none"))).toBeNull();
      expect(() => { bare.settlePumpedWakes(); }).not.toThrow();
      expect(() => bare.reconcileAbandonedWakeIntents()).not.toThrow();
      const tick = await runWakeLadderTick({ db, queueRepo: bare, clock: queueClock(new Date(nowMs)), retryIntervalSeconds: INTERVAL_S, retryCap: CAP, swapGraceSeconds: 0, unconfirmedWindowMinutes: 30, resolveOrchestrator: () => LEAD, log: () => undefined });
      expect(tick).toMatchObject({ outcome: "clean", actions: [] });
    });

    // workspaces-tb12y (exec-cos ruling Q2): a pump-ended wake is classed by the pump's typed evidence, never its closed-reason text;
    // every typed ending means the addressed seat does not resolve, and an ending with no typed evidence (an older row) is unknown.
    it.each([
      ["seat_gone", "permanent-topology"],
      ["target_replaced", "permanent-topology"],
      ["far_unbound", "permanent-topology"],
    ] as const)("workspaces-tb12y: a wake the pump ended %s stores the class %s with its failed: result", async (evidence, cls) => {
      const { qitemId, wakeId } = await baton();
      expect(store.recordUndeliverable(messageId(wakeId), "the wake timed out", null, instantOf(new Date(nowMs)), evidence)).toBe(true);
      await ladder();
      expect(item(qitemId).last_nudge_result).toBe("failed:the wake timed out");
      expect(storedClass(qitemId)).toBe(cls);
    });

    it("workspaces-tb12y: a pump-ended wake with no typed evidence is unknown, whatever its closed reason says", async () => {
      const { qitemId, wakeId } = await baton();
      db.prepare("UPDATE outbox_entries SET message_state = 'undeliverable', message_closed_reason = 'session not found', ack_evidence = NULL WHERE outbox_id = ?").run(wakeId);
      await ladder();
      expect(item(qitemId).last_nudge_result).toBe("failed:session not found");
      expect(storedClass(qitemId)).toBe("unknown");
    });

    it("U20-M6: the pump's rows are read in the order they were written (rowid), not by outbox id: the newest row decides", async () => {
      const { qitemId, wakeId } = await baton();
      const cols = (db.prepare("PRAGMA table_info(outbox_entries)").all() as { name: string }[]).map((c) => c.name);
      const first = row(wakeId);
      db.prepare("UPDATE outbox_entries SET message_state = 'undeliverable', message_closed_reason = 'the first wake ended', ack_evidence = NULL WHERE outbox_id = ?").run(wakeId);
      // The newer row sorts BEFORE the first by outbox id ("aaa-" < "wake-intent-"), so only the write order puts it last.
      db.prepare(`INSERT INTO outbox_entries (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
        .run(...cols.map((c) => (c === "outbox_id" ? `aaa-${wakeId}` : c === "message_state" ? "received" : c === "message_id" ? `aaa-${typeof first["message_id"] === "string" ? first["message_id"] : wakeId}` : c === "message_closed_reason" ? null : (first[c] ?? null))));
      expect((db.prepare("SELECT outbox_id FROM outbox_entries WHERE audit_pointer = ? ORDER BY rowid").all(qitemId) as { outbox_id: string }[]).map((r) => r.outbox_id)).toEqual([wakeId, `aaa-${wakeId}`]);
      expect(repo.pumpedWake(mintQitemId(qitemId))).toEqual({ kind: "received", nudgeResult: "verified" });
    });

    it("a stale failure on a wake that arrived: the attempt reads the row, says verified, and sends nothing", async () => {
      const { qitemId, wakeId } = await baton();
      hopResult = { kind: "sent" };
      await settle();
      await pump.tick();
      await pump.tick();
      expect(row(wakeId)["message_state"]).toBe("received");
      db.prepare("UPDATE queue_items SET last_nudge_result = 'failed:old', last_nudge_attempt = ? WHERE qitem_id = ?").run(new Date(nowMs - 20 * MINUTE).toISOString(), qitemId);
      await ladder();
      await settle();
      expect(item(qitemId).last_nudge_result).toBe("verified");
      expect(rowsFor(qitemId).map((r) => r.outbox_id)).toEqual([wakeId]);
    });

    it("only a wake counts: another message about the item, or a row the pump never took, says nothing", async () => {
      const src = await repo.create({ sourceSession: "relay@hr", destinationSession: SEAT, body: "x", nudge: false });
      store.accept({ id: messageId("content-1"), seat: SEAT, sender: "relay@hr", body: "text", auditPointer: src.qitemId, messageClass: "content" }, targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), SEAT));
      expect(repo.pumpedWake(src.qitemId)).toBeNull();
      const other = await repo.create({ sourceSession: "relay@hr", destinationSession: PLAIN, body: "y", nudge: false });
      composeMessageLedger(db, new OutboxHandler(db)).accept({ id: "ledger-1", seat: PLAIN, sender: "relay@hr", body: "text", identityProvenance: "transport:v1", auditPointer: other.qitemId, messageClass: "nudge" }, targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), PLAIN));
      expect(row("ledger-1")["message_state"]).toBe("accepted");
      expect(repo.pumpedWake(other.qitemId)).toBeNull();
    });
  });

  describe("the item stays the obligation", () => {
    it("a closed item ends its wake at the next attempt, with no send and no notice", async () => {
      const { qitemId, wakeId } = await baton();
      const hops = hopTexts.length;
      db.prepare("UPDATE queue_items SET state = 'done' WHERE qitem_id = ?").run(qitemId);
      await pump.tick();
      expect(hopTexts).toHaveLength(hops);
      expect(row(wakeId)).toMatchObject({ message_state: "undeliverable", ack_evidence: "superseded", delivery_state: "failed" });
    });

    it("a claimed item ends its wake too: only a pending item is waiting to be woken", async () => {
      const { qitemId, wakeId } = await baton();
      repo.claim({ qitemId: mintQitemId(qitemId), destinationSession: SEAT });
      await pump.tick();
      expect(row(wakeId)).toMatchObject({ message_state: "undeliverable", ack_evidence: "superseded" });
    });

    it("a plain nudge carrying a parked owner's decision outlives the claim, and ends when the item closes", async () => {
      const { qitemId, wakeId } = await baton();
      repo.claim({ qitemId: mintQitemId(qitemId), destinationSession: SEAT });
      await pump.tick();
      expect(row(wakeId)["message_state"]).toBe("undeliverable");
      await repo.maybeNudge(mintQitemId(qitemId), SEAT, true, "relay@hr", "Your decision came back.");
      await settle();
      await pump.tick();
      const nudge = must(rowsFor(qitemId).map((r) => r.outbox_id).find((id) => id.startsWith("guard-nudge-")));
      expect(row(nudge)["message_state"]).toBe("attempting");
      await settle();
      db.prepare("UPDATE queue_items SET state = 'done' WHERE qitem_id = ?").run(qitemId);
      await pump.tick();
      expect(row(nudge)).toMatchObject({ message_state: "undeliverable", ack_evidence: "superseded" });
    });

    it("a blocker wake ends when the item left the transition it was for", async () => {
      const { qitemId, wakeId } = await baton();
      db.prepare("UPDATE outbox_entries SET outbox_id = 'wake-intent-blocker-999999' WHERE outbox_id = ?").run(wakeId);
      await pump.tick();
      expect(row("wake-intent-blocker-999999")).toMatchObject({ message_state: "undeliverable", ack_evidence: "superseded" });
      expect(item(qitemId).state).toBe("pending");
      expect(repo.pumpedWake(mintQitemId(qitemId))).toBeNull();  // superseded says nothing about the item: the ladder's own path is open to it
    });
  });

  describe("one driver per row", () => {
    it("a later wake of the same group leaves the row the pump already has where it is", async () => {
      const first = await baton();
      const tag = "queue:return:same-work";
      db.prepare("UPDATE outbox_entries SET tags = ? WHERE outbox_id = ?").run(JSON.stringify([tag]), first.wakeId);
      const second = await repo.create({ sourceSession: "sender@hr", destinationSession: "relay@hr", body: "more", nudge: false });
      const { created } = await repo.handoff({ qitemId: second.qitemId, fromSession: "relay@hr", toSession: SEAT, nudge: false });
      const secondWake = `wake-intent-${created.qitemId}`;
      new OutboxHandler(db).record({ messageClass: "content", outboxId: secondWake, daemonIdAuthority: daemonOutboxIdAuthority(secondWake), senderSession: "relay@hr", destinationSession: SEAT, body: "second wake", tags: [tag], auditPointer: created.qitemId }, targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), SEAT));
      await repo.deliverWakeForSuccessor(created.qitemId, SEAT, true);
      await pump.tick();
      expect(row(first.wakeId)).toMatchObject({ delivery_state: "pending", message_state: "attempting" });
      expect(row(secondWake)["message_state"]).toBe("accepted");  // its turn comes after the row ahead of it
    });

    it("a second delivery of a row the pump has is a skip, and leaves it open", async () => {
      const { qitemId, wakeId } = await baton();
      await repo.deliverWakeForSuccessor(mintQitemId(qitemId), SEAT, true);
      expect(row(wakeId)).toMatchObject({ delivery_state: "pending", message_state: "attempting" });
    });
  });

  describe("a crash between the claim and the hand-over", () => {
    it("the early direct recovery leaves wakes for gated or ungated recovery before any pump send", async () => {
      const outbox = new OutboxHandler(db);
      const gated = await baton();
      db.prepare("DELETE FROM outbox_entries WHERE outbox_id = ?").run(gated.wakeId);
      outbox.record({ messageClass: "content", outboxId: gated.wakeId, daemonIdAuthority: daemonOutboxIdAuthority(gated.wakeId), senderSession: "relay@hr", destinationSession: SEAT, body: "wake", auditPointer: gated.qitemId }, targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), SEAT));
      expect(outbox.claimForDelivery(gated.wakeId)).toBe(true);
      const plain = await repo.create({ sourceSession: "relay@hr", destinationSession: PLAIN, body: "x", nudge: false });
      const plainWake = `wake-intent-${plain.qitemId}`;
      outbox.record({ messageClass: "content", outboxId: plainWake, daemonIdAuthority: daemonOutboxIdAuthority(plainWake), senderSession: "relay@hr", destinationSession: PLAIN, body: "wake", auditPointer: plain.qitemId }, targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), PLAIN));
      expect(outbox.claimForDelivery(plainWake)).toBe(true);
      hopTexts = [];

      outbox.reconcileAbandonedDirect("tmux");
      expect(outbox.claimDelivery([gated.wakeId])).toBeNull();
      expect(row(gated.wakeId)["delivery_state"]).toBe("sending");
      expect(row(plainWake)["delivery_state"]).toBe("sending");
      expect(repo.reconcileAbandonedWakeIntents("tmux", { deferPump: true })).toBe(1);
      await settle();
      expect(hopTexts).toEqual([]);
      expect(row(plainWake)["delivery_state"]).toBe("indeterminate");
      expect(row(gated.wakeId)).toMatchObject({ delivery_state: "pending", message_state: "accepted", message_pump_owned: 1 });
      await pump.tick();
      expect(hopTexts.flat()).toContain(gated.wakeId);
    });

    it("the boundary gives the claim to the pump, and an ungated seat's stays closed as ever", async () => {
      const outbox = new OutboxHandler(db);
      const gated = await baton();
      db.prepare("DELETE FROM outbox_entries WHERE outbox_id = ?").run(gated.wakeId);
      outbox.record({ messageClass: "content", outboxId: gated.wakeId, daemonIdAuthority: daemonOutboxIdAuthority(gated.wakeId), senderSession: "relay@hr", destinationSession: SEAT, body: "wake", auditPointer: gated.qitemId }, targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), SEAT));
      outbox.claimForDelivery(gated.wakeId);
      const plain = await repo.create({ sourceSession: "relay@hr", destinationSession: PLAIN, body: "x", nudge: false });
      const plainWake = `wake-intent-${plain.qitemId}`;
      outbox.record({ messageClass: "content", outboxId: plainWake, daemonIdAuthority: daemonOutboxIdAuthority(plainWake), senderSession: "relay@hr", destinationSession: PLAIN, body: "wake", auditPointer: plain.qitemId }, targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), PLAIN));
      outbox.claimForDelivery(plainWake);

      expect(repo.reconcileAbandonedWakeIntents()).toBe(1);
      expect(row(plainWake)["delivery_state"]).toBe("indeterminate");
      expect(row(gated.wakeId)).toMatchObject({ delivery_state: "pending", message_state: "accepted", message_pump_owned: 1 });
      await pump.tick();
      expect(hopTexts.flat().filter((id) => id === gated.wakeId).length).toBeGreaterThan(0);
    });
  });

  describe("a wake the typing guard holds", () => {
    function hold(id: string) {
      db.prepare(`UPDATE outbox_entries SET delivery_state = 'retained', message_state = NULL, message_pump_owned = NULL, attempts = 0,
        guard_binding = '{"nodeId":"n","session":"dev@hr","occupant":null,"pane":null}' WHERE outbox_id = ?`).run(id);
    }

    it("on a seat the pump serves it counts as the pump's: the ladder adds no second row", async () => {
      const { qitemId, wakeId } = await baton();
      hold(wakeId);
      db.prepare("UPDATE queue_items SET last_nudge_result = 'retained:typing_guard' WHERE qitem_id = ?").run(qitemId);
      expect(repo.pumpedWake(mintQitemId(qitemId))).toMatchObject({ kind: "open" });
      age(qitemId, INTERVAL_S / 60 + 1);  // due, and short of the notice
      await ladder();
      await settle();
      expect(rowsFor(qitemId).map((r) => r.outbox_id)).toEqual([wakeId]);
      expect(notes(qitemId).filter((n) => n.startsWith(LADDER_ATTEMPT_PREFIX))).toEqual([]);
    });

    it("a re-delivery says the pump holds it, so the ladder never reads a retry there", async () => {
      const { qitemId, wakeId } = await baton();
      hold(wakeId);
      await repo.deliverWakeForSuccessor(mintQitemId(qitemId), SEAT, true);
      expect(item(qitemId).last_nudge_result).toBe("retained:pump");
    });
  });

  describe("controls: a seat with no gate keeps its ladder", () => {
    it("a held row on an ungated seat is not the pump's", async () => {
      const plain = await repo.create({ sourceSession: "relay@hr", destinationSession: PLAIN, body: "x", nudge: false });
      const plainWakeId = `wake-intent-${plain.qitemId}`;
      new OutboxHandler(db).retain({ outboxId: plainWakeId, daemonIdAuthority: daemonOutboxIdAuthority(plainWakeId), senderSession: "relay@hr", destinationSession: PLAIN, body: "w", auditPointer: plain.qitemId, messageClass: "nudge" }, { nodeId: mintNodeId("n"), session: PLAIN, occupant: null, pane: null });
      expect(repo.pumpedWake(plain.qitemId)).toBeNull();
    });

    it("the retry rung runs as before: the ladder's wake is called and its marker written", async () => {
      const src = await repo.create({ sourceSession: "sender@hr", destinationSession: "relay@hr", body: "the work", nudge: false });
      const { created } = await repo.handoff({ qitemId: src.qitemId, fromSession: "relay@hr", toSession: PLAIN, nudge: false });
      db.prepare("UPDATE queue_items SET last_nudge_result = 'failed:no session', last_nudge_attempt = ? WHERE qitem_id = ?").run(new Date(nowMs - 20 * MINUTE).toISOString(), created.qitemId);
      const called: string[] = [];
      await ladder({ attemptWake: (id) => { called.push(id); return Promise.resolve("failed:no session"); } });
      expect(called).toEqual([created.qitemId]);
      expect(notes(created.qitemId).filter((n) => n.startsWith(LADDER_ATTEMPT_PREFIX))).toHaveLength(1);
    });

    it("a queue with no pump attached reads no row", async () => {
      const bare = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
      const { qitemId } = await baton();
      expect(bare.pumpedWake(mintQitemId(qitemId))).toBeNull();
    });
  });
});
