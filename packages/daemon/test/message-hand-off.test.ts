import { clockFromDate } from "./helpers/clock-from-date.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
// Seat Messaging S3: for a gated seat only the pump drives a row. SessionTransport hands off and never races it. Real database and real
// SessionTransport; the send adapters fail if touched, so "the transport wrote nothing" is measured.
import { beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { daemonOutboxIdAuthority } from "../src/domain/outbox-handler.js";
import { retainedNudgeResult } from "../src/domain/queue-repository.js";
import { classifyWakeResult } from "../src/domain/queue-wake-ladder.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { HANDED_TO_PUMP, SessionTransport } from "../src/domain/session-transport.js";
import type { SeatTerminalStatusReader } from "../src/domain/seat-posture.js";
import { PumpHandOff } from "../src/domain/seat-messaging/hand-off.js";
import { replaceKeyOf } from "../src/domain/seat-messaging/replace-key.js";
import { MessagePump } from "../src/domain/seat-messaging/message-pump.js";
import { nodeSleep, nodeTimerPort } from "../src/adapters/node-timer.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { messageId, type LastHop, type SeatGate } from "../src/domain/seat-messaging/ports.js";
import { NO_SEAT_MESSAGING_PORTS } from "../src/domain/seat-messaging/pump-ports.js";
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
import { gateRecordAt } from "./helpers/gate-record.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const SEAT = "dev@hr";

describe("a wake's record", () => {
  it("the ladder leaves a wake the pump owns, and still retries one the typing guard holds", () => {
    expect(classifyWakeResult("retained:pump")).toBeNull();
    expect(classifyWakeResult("retained:typing_guard")).toBe("failed");
  });

  it("names whose hands it is in", () => {
    expect(retainedNudgeResult(HANDED_TO_PUMP)).toBe("retained:pump");
    expect(retainedNudgeResult("typing_guard_enabled")).toBe("retained:typing_guard");
  });
});

describe("SessionTransport and the pump", () => {
  let db: Database.Database;
  let writes: string[];
  let hopCalls: string[];
  let transport: SessionTransport;
  let activityStore: AgentActivityStore;
  const row = (id: string) => db.prepare("SELECT * FROM outbox_entries WHERE outbox_id = ?").get(id) as Record<string, unknown> | undefined;

  function build(gated: boolean, extra: { now?: () => Date; runtime?: string; seatTerminalStatus?: SeatTerminalStatusReader } = {}) {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    writes = []; hopCalls = [];
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const rig = rigRepo.createRig("hr");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev"), { role: "worker", runtime: extra.runtime ?? "claude-code" });
    forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(node.id, mintSessionName(SEAT)).id, "running");
    seedSeatBinding(sessionRegistry, node.id, { attachmentType: "tmux", tmuxSession: SEAT, tmuxPane: "%1" });
    const gate: SeatGate = { version: 1, lookup: () => Promise.resolve({ kind: "not_seen" }) };
    const hop: LastHop = { attempt: (m) => { hopCalls.push(m.ids[0]); return Promise.resolve({ kind: "sent" }); } };
    const ports = gated ? { gateFor: () => gate, hopFor: () => hop } : NO_SEAT_MESSAGING_PORTS;
    const store = new MessageStore(db);
    const pump = new MessagePump({ store, ports, directory: new DbSeatDirectory(db, new SqliteSessionRecords(db)), held: { status: () => "held" }, senders: { returnToSender: () => Promise.resolve({ kind: "returned", qitemId: mintQitemId("q") }) }, clock: systemClock, sleep: nodeSleep, timers: nodeTimerPort });
    const tmuxAdapter = tmuxStub({
      hasSession: () => Promise.resolve(true), probeSession: () => Promise.resolve({ state: "present" as const }), capturePaneContent: () => Promise.resolve("idle\n❯ "),
      listSessions: () => Promise.resolve([]), listWindows: () => Promise.resolve([]), listPanes: () => Promise.resolve([]), getPanePid: () => Promise.resolve(null), getPaneCommand: () => Promise.resolve(null),
      sendText: (_t: string, text: string) => { writes.push(text); return Promise.resolve({ ok: true as const }); }, sendKeys: () => { writes.push("<keys>"); return Promise.resolve({ ok: true as const }); },
    });
    tmuxAdapter.messageHandOff = new PumpHandOff(store, pump, ports);
    activityStore = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus });
    transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db),  seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, agentActivityStore: activityStore, eventBus, tmuxAdapter, sleep: () => Promise.resolve(undefined), ...(extra.now ? { clock: clockFromDate(extra.now) } : {}), ...(extra.seatTerminalStatus ? { seatTerminalStatus: extra.seatTerminalStatus } : {}) });
    return { store, pump, tmuxAdapter };
  }

  describe("a gated seat", () => {
    let built: ReturnType<typeof build>;
    beforeEach(() => { built = build(true); });

    it("keeps an ambiguous name at admission from falling through to direct input", () => {
      const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
      const other = rigs.addNode(rigs.createRig("other").id, mintLogicalId("dev"), { role: "worker", runtime: "codex" });
      seedSeatBinding(new SessionRegistry(new SqliteSessionRecords(db)), other.id, { attachmentType: "hc", tmuxSession: SEAT });
      const handoff = new PumpHandOff(built.store, built.pump, NO_SEAT_MESSAGING_PORTS);
      expect(handoff.takes(SEAT)).toBe(true);
      expect(handoff.accept({ messageClass: "content", id: messageId("ambiguous"), seat: SEAT, sender: "lead@hr", body: "hello" })).toMatchObject({ kind: "ambiguous" });
      expect(handoff.handOverFromRetiringOccupant(SEAT, "1970-01-01T00:00:00.000Z", "old")).toEqual({ carried: [], reissued: [], notHandedOver: [] });
      expect(handoff.countHandOverSince(SEAT, "1970-01-01T00:00:00.000Z")).toBe(0);
      expect(writes).toEqual([]);
    });

    it("hands a send to the pump: the transport writes nothing, the row is the pump's, and the answer says so", async () => {
      const result = await transport.send(SEAT, "hello", { deliveryId: "m1", actorSession: "lead@hr" });
      await new Promise((r) => setImmediate(r));
      expect(writes).toEqual([]);
      expect(hopCalls).toEqual(["m1"]);
      expect(result).toMatchObject({ ok: true, sent: false, verified: false, outcome: "retained", reason: "handed_to_pump", outboxIds: ["m1"] });
      expect(row("m1")).toMatchObject({ message_state: "attempting", delivery_state: "pending", attempts: 1, body: "hello", sender_session: "lead@hr" });
    });

    // workspaces-eb1z.1: the replace key goes through the real PumpHandOff and MessagePump to the store, and what it did comes back in the answer.
    it("a send with a replace key supersedes the sender's waiting message, and the answer names it", async () => {
      built.store.accept({ messageClass: "content", id: messageId("m0"), seat: SEAT, sender: "lead@hr", body: "first", replaceKey: replaceKeyOf("status") }, targetNodeAtAdmission(testOutboxPorts(db).seatDirectory, SEAT));
      const result = await transport.send(SEAT, "second", { deliveryId: "m1", actorSession: "lead@hr", replaceKey: replaceKeyOf("status") });
      expect(result).toMatchObject({ ok: true, outcome: "retained", outboxIds: ["m1"], supersession: { key: "status", superseded: ["m0"], notSuperseded: [] } });
      expect(row("m0")).toMatchObject({ message_state: "undeliverable", superseded_by: "m1" });
    });

    // A paste told `sent` keeps its claim and writes no other column, so the answer can say only that an attempt holds it.
    it("a send with a replace key leaves a message the pump already sent, and the answer says an attempt holds it", async () => {
      await transport.send(SEAT, "first", { deliveryId: "m0", actorSession: "lead@hr", replaceKey: replaceKeyOf("status") });
      await new Promise((r) => setImmediate(r));
      expect(hopCalls).toEqual(["m0"]);
      const result = await transport.send(SEAT, "second", { deliveryId: "m1", actorSession: "lead@hr", replaceKey: replaceKeyOf("status") });
      expect(result.supersession).toEqual({ key: "status", superseded: [], notSuperseded: [{ id: "m0", reason: "in_attempt", markers: [] }] });
      expect(row("m0")).toMatchObject({ message_state: "attempting", superseded_by: null });
    });

    // OF-267: "Accepted, not yet received" alone reads as a broken delivery path when the seat is only busy in a long tool call.
    // Clock injected far from wall clock (2031); the hook is the measured build-arch shape (PreToolUse bash, then silence).
    describe("what the answer says about the seat", () => {
      const HOOK_AT = Date.parse("2031-03-04T16:04:41.008Z");
      const clock = { now: HOOK_AT };
      beforeEach(() => {
        built = build(true, { now: () => new Date(clock.now) });
        activityStore.recordHookEvent({ sessionName: SEAT, runtime: "claude-code", hookEvent: "PreToolUse", subtype: "bash", occurredAt: new Date(HOOK_AT).toISOString() });
      });

      it("a stale tool-start hook is carried as unknown-open-turn, in a field and in the one-line warning, never as busy", async () => {
        clock.now = HOOK_AT + 66 * 60_000;
        const result = await transport.send(SEAT, "hello", { deliveryId: "m1", actorSession: "lead@hr" });
        expect(result.seatPosture).toMatchObject({ kind: "unknown-open-turn", source: "runtime_hook", tool: "bash", at: "2031-03-04T16:04:41.008Z" });
        expect(result.warning).toBe("Accepted, not yet received: OpenRig carries it until the seat's gate records it. (seat unknown: bash started 16:04Z, 66 min ago, no end recorded)");
        expect(result.warning).not.toContain("busy");
        expect(result.warning).not.toContain("\n");
      });

      it("a fresh running hook is busy", async () => {
        clock.now = HOOK_AT + 2 * 60_000;
        const result = await transport.send(SEAT, "hello", { deliveryId: "m1", actorSession: "lead@hr" });
        expect(result.seatPosture).toMatchObject({ kind: "busy" });
        expect(result.warning).toContain("(seat busy: running bash for 2 min (since 16:04Z))");
      });

      // 2026-11-16: "3 held" beside an empty `rig seat held-messages` (which lists only guard-retained rows) read as a stuck seat.
      it("rows waiting for a busy seat are 'queued (seat busy)', with the oldest's age and the command to look at the seat, never 'held'", async () => {
        clock.now = HOOK_AT + 2 * 60_000;
        await transport.send(SEAT, "one", { deliveryId: "q1", actorSession: "lead@hr" });
        db.prepare("UPDATE outbox_entries SET ts_dispatched = ? WHERE outbox_id = 'q1'").run(new Date(Date.now() - 381 * 60_000).toISOString());
        const result = await transport.send(SEAT, "two", { deliveryId: "q2", actorSession: "lead@hr" });
        expect(result.seatPosture).toMatchObject({ kind: "busy" });
        // workspaces-o9o.9: and the command that lists them, so the count is never a number nobody can look behind.
        expect(result.warning).toMatch(/\(2 queued \(seat busy\) for this seat, oldest 6h2[01]m; list them: 'rig seat queued dev@hr'\)$/);
        expect(result.warning).not.toContain("held");
        expect(result.heldMessages).toMatchObject({ count: 2 }); // the JSON field keeps its name and shape
      });

      it("a wake the drain already claimed gets the same answer", async () => {
        clock.now = HOOK_AT + 66 * 60_000;
        const outbox = new OutboxHandler(db);
        outbox.record({ messageClass: "content", outboxId: "wake-intent-a", daemonIdAuthority: daemonOutboxIdAuthority("wake-intent-a"), senderSession: "lead@hr", destinationSession: SEAT, body: "wake" }, targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), SEAT));
        const deliveryCustody = must(outbox.claimDelivery(["wake-intent-a"], "wake"));
        const result = await transport.send(SEAT, "wake", { committedOutboxIds: ["wake-intent-a"], deliveryCustody, actorSession: "lead@hr" });
        expect(result.seatPosture?.kind).toBe("unknown-open-turn");
      });

      // OF-278: on 2026-11-07 seven messages waited 160 to 382 min behind one question and the sender was told only the seat's state.
      it("OF-278: says how many messages wait for the seat and how long the oldest has waited, and that the seat waits on a question", async () => {
        built = build(true);
        activityStore.recordHookEvent({ sessionName: SEAT, runtime: "claude-code", hookEvent: "PermissionRequest", subtype: "AskUserQuestion", occurredAt: new Date().toISOString() });
        const first = await transport.send(SEAT, "one", { deliveryId: "h1", actorSession: "lead@hr" });
        expect(first.heldMessages).toBeUndefined();   // just accepted: a delivery in flight
        db.prepare("UPDATE outbox_entries SET ts_dispatched = ? WHERE outbox_id = 'h1'").run(new Date(Date.now() - 381 * 60_000).toISOString());
        const second = await transport.send(SEAT, "two", { deliveryId: "h2", actorSession: "lead@hr" });
        expect(second.heldMessages).toMatchObject({ count: 2 });
        expect(second.heldMessages?.line).toMatch(/^2 held, oldest 6h2[01]m$/);
        expect(second.seatPosture).toMatchObject({ kind: "needs_input" });
        expect(second.seatPosture?.line).toMatch(/^waiting on a question to the human since /);
        // Not busy: the posture line says what the seat waits on, and the rows are only "queued".
        expect(second.warning).toMatch(/\(seat waiting on a question to the human since .*\) \(2 queued for this seat, oldest 6h2[01]m; list them: 'rig seat queued dev@hr'\)$/);
        expect(second.warning).not.toContain("held");
        expect(second.warning).not.toContain("permission_prompt");
      });

      it("OF-278: a message that has only just been accepted is a delivery in flight, not a wait: nothing is said", async () => {
        built = build(true);
        const result = await transport.send(SEAT, "hello", { deliveryId: "h3", actorSession: "lead@hr" });
        expect(result.heldMessages).toBeUndefined();
        expect(result.warning).not.toContain("held");
      });

      it("a seat with no hook says so", async () => {
        built = build(true, { now: () => new Date(clock.now) });
        const result = await transport.send(SEAT, "hello", { deliveryId: "m2" });
        expect(result.seatPosture).toMatchObject({ kind: "unknown", source: null, line: "unknown: no runtime hook recorded" });
      });

      // OF-267 (B): for a Pi seat the core's terminal status settles what the hooks could not. Reader is injected; the real core's behaviour
      // is pinned in seat-hc-status.real.test.ts.
      describe("a Pi seat, with the hc terminal status", () => {
        const sinceMs = Date.parse("2031-03-04T16:04:40.000Z");
        const piSeat = (reader: SeatTerminalStatusReader | undefined, runtime = "pi") => {
          built = build(true, { now: () => new Date(clock.now), runtime, ...(reader ? { seatTerminalStatus: reader } : {}) });
          activityStore.recordHookEvent({ sessionName: SEAT, runtime, hookEvent: "PreToolUse", subtype: "bash", occurredAt: new Date(HOOK_AT).toISOString() });
          clock.now = HOOK_AT + 66 * 60_000;
        };

        // workspaces-o9o.4: the run is working (hc) and its newest hook is a tool start with no end, so the answer names that tool and times
        // it from its own start, not from the start of the run.
        it("an open tool call in a working run: busy for the run, the call named as unended (verify-qa F1), in the field and in the warning", async () => {
          const asked: string[] = [];
          piSeat((seat) => { asked.push(seat); return Promise.resolve({ live: true, status: "working", sinceMs }); });
          const result = await transport.send(SEAT, "hello", { deliveryId: "m1", actorSession: "lead@hr" });
          expect(asked).toEqual([SEAT]);
          expect(result.seatPosture).toMatchObject({ kind: "busy", source: "hc_status", tool: "bash", toolConfirmed: false, at: "2031-03-04T16:04:40.000Z" });
          expect(result.warning).toBe("Accepted, not yet received: OpenRig carries it until the seat's gate records it. (seat busy: working since 16:04Z (hc status); bash started 16:04Z, 66 min ago, no end recorded)");
        });

        it.each<readonly [string, Awaited<ReturnType<SeatTerminalStatusReader>>]>([
          ["idle", { live: true, status: "idle", sinceMs }],
          ["blocked", { live: true, status: "blocked", sinceMs }],
          ["not reported", { live: true, status: null, sinceMs: null }],
          ["a finished terminal still carrying working", { live: false, status: "working", sinceMs }],
          ["the core could not say", null],
        ])("%s keeps the hook answer, unknown-open-turn", async (_name, status) => {
          piSeat(() => Promise.resolve(status));
          const result = await transport.send(SEAT, "hello", { deliveryId: "m1" });
          expect(result.seatPosture?.kind).toBe("unknown-open-turn");
          expect(result.seatPosture?.source).toBe("runtime_hook");
        });

        it("a read that throws keeps the hook answer", async () => {
          piSeat(() => { return Promise.reject(new Error("core gone")); });
          expect((await transport.send(SEAT, "hello", { deliveryId: "m1" })).seatPosture?.kind).toBe("unknown-open-turn");
        });

        it("a Claude seat is never asked: its hook answer stands even when a reader would say working", async () => {
          let asked = 0;
          piSeat(() => { asked++; return Promise.resolve({ live: true, status: "working", sinceMs }); }, "claude-code");
          const result = await transport.send(SEAT, "hello", { deliveryId: "m1" });
          expect(asked).toBe(0);
          expect(result.seatPosture?.kind).toBe("unknown-open-turn");
        });

        it("a fresh hook is not second-guessed: the reader is not asked", async () => {
          let asked = 0;
          piSeat(() => { asked++; return Promise.resolve({ live: true, status: "working", sinceMs }); });
          clock.now = HOOK_AT + 60_000;
          expect((await transport.send(SEAT, "hello", { deliveryId: "m1" })).seatPosture).toMatchObject({ kind: "busy", source: "runtime_hook" });
          expect(asked).toBe(0);
        });
      });

      // Review F5: the hook a seat left behind when it stopped running says nothing about busy.
      it.each(["exited", "detached"])("a %s seat gets no posture and its warning is the plain one", async (status) => {
        clock.now = HOOK_AT + 66 * 60_000;
        db.prepare("UPDATE sessions SET status = ? WHERE session_name = ?").run(status, SEAT);
        const result = await transport.send(SEAT, "hello", { deliveryId: "m1", actorSession: "lead@hr" });
        expect(result).toMatchObject({ reason: "handed_to_pump", warning: "Accepted, not yet received: OpenRig carries it until the seat's gate records it." });
        expect(result.seatPosture).toBeUndefined();
      });

      it("a store that throws leaves the answer exactly as it was", async () => {
        activityStore.getLatestForNode = () => { throw new Error("db closed"); };
        const result = await transport.send(SEAT, "hello", { deliveryId: "m3" });
        expect(result).toMatchObject({ ok: true, reason: "handed_to_pump", warning: "Accepted, not yet received: OpenRig carries it until the seat's gate records it." });
        expect(result.seatPosture).toBeUndefined();
      });
    });

    it("keeps class, lane and occupant on the row", async () => {
      await transport.send(SEAT, "p", { deliveryId: "m1", messageClass: "lifecycle", lane: 1, occupantGeneration: "g1" });
      expect(row("m1")).toMatchObject({ class: "lifecycle", lane: 1, occupant_generation: "g1" });
    });

    it("a repeat under the same id is the same message: no second row, no second driver", async () => {
      await transport.send(SEAT, "hello", { deliveryId: "m1", actorSession: "lead@hr" });
      const second = await transport.send(SEAT, "hello", { deliveryId: "m1", actorSession: "lead@hr" });
      expect(second).toMatchObject({ ok: true, reason: "handed_to_pump" });
      expect((db.prepare("SELECT count(*) AS n FROM outbox_entries").get() as { n: number }).n).toBe(1);
      expect(writes).toEqual([]);
    });

    it("a repeat of an id that already ended is unconfirmed and writes nothing", async () => {
      const { store } = built;
      await transport.send(SEAT, "hello", { deliveryId: "m1", actorSession: "lead@hr" });
      store.recordReceived(gateRecordAt(messageId("m1"), "1970-01-01T00:00:00.000Z"), 1);
      expect(await transport.send(SEAT, "hello", { deliveryId: "m1", actorSession: "lead@hr" })).toMatchObject({ ok: false, reason: "delivery_outcome_unknown" });
      expect(writes).toEqual([]);
    });

    it("a different body under the id is refused, and nothing is written", async () => {
      await transport.send(SEAT, "hello", { deliveryId: "m1", actorSession: "lead@hr" });
      expect(await transport.send(SEAT, "other", { deliveryId: "m1", actorSession: "lead@hr" })).toMatchObject({ ok: false, reason: "delivery_identity_conflict" });
      expect(writes).toEqual([]);
    });

    it("a row that cannot be committed refuses the send", async () => {
      db.exec("DROP TABLE outbox_entries");
      const result = await transport.send(SEAT, "hello", { deliveryId: "m1" });
      expect(result).toMatchObject({ ok: false, reason: "message_not_recorded" });
      expect(writes).toEqual([]);
    });

    it("a wake row the drain claimed moves to the pump, whole group, and the drain's final write cannot take it back", async () => {
      const outbox = new OutboxHandler(db);
      for (const id of ["wake-intent-a", "wake-intent-b"]) {
        outbox.record({ messageClass: "nudge", outboxId: id, daemonIdAuthority: daemonOutboxIdAuthority(id), senderSession: "lead@hr", destinationSession: SEAT, body: `wake ${id}` }, targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), SEAT));
      }
      const deliveryCustody = must(outbox.claimDelivery(["wake-intent-a", "wake-intent-b"], "wake"));
      const result = await transport.send(SEAT, "joined text", { committedOutboxIds: ["wake-intent-a", "wake-intent-b"], deliveryCustody, actorSession: "lead@hr" });
      expect(writes).toEqual([]);
      expect(result).toMatchObject({ ok: true, outcome: "retained", reason: "handed_to_pump" });
      for (const id of ["wake-intent-a", "wake-intent-b"]) {
        expect(row(id)).toMatchObject({ delivery_state: "pending", lane: 2, class: "nudge" });
        expect(must(row(id))["message_state"]).not.toBeNull();
        outbox.finalizeDelivery(id, "retained");
        expect(must(row(id))["delivery_state"]).toBe("pending");
      }
      expect(outbox.listPending("wake-intent-")).toEqual([]);
    });

    it("the pump's own attempt goes through: it is not handed back to itself", async () => {
      const accepted = built.store.accept({ messageClass: "content", id: messageId("m1"), seat: SEAT, sender: "unknown", body: "hello" }, targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), SEAT));
      const pumpCustody = must(built.store.claimAttempts([accepted], Date.now() + 60_000));
      const result = await transport.send(SEAT, "hello", { deliveryId: "m1", pumpAttempt: true, pumpCustody });
      expect(result.reason).not.toBe("handed_to_pump");
      expect(writes.join("")).toContain("hello");
    });

    it("a row its caller settles stays with that caller", async () => {
      const result = await transport.send(SEAT, "hello", { deliveryId: "m1", ownsOutboxRow: true });
      expect(result.reason).not.toBe("handed_to_pump");
      expect(writes.join("")).toContain("hello");
    });

    it("a seat with a gate and no hop is not the pump's: nothing could carry it", () => {
      const { store, pump } = built;
      const gate: SeatGate = { version: 1, lookup: () => Promise.resolve({ kind: "not_seen" }) };
      expect(new PumpHandOff(store, pump, { gateFor: () => gate, hopFor: () => null }).takes(SEAT)).toBe(false);
    });

    it("slash text stays direct whatever its class: it fires no hook, so no gate could ever record it (M10)", async () => {
      const result = await transport.send(SEAT, "/status", { deliveryId: "s1", actorSession: "lead@hr" });
      expect(result.reason).not.toBe("handed_to_pump");
      expect(writes.join("")).toContain("/status");
      expect(row("s1")?.["message_state"] ?? null).toBeNull();
      expect(hopCalls).toEqual([]);
    });

    it("an id no marker can carry stays direct", async () => {
      expect((await transport.send(SEAT, "text", { deliveryId: "has space" })).reason).not.toBe("handed_to_pump");
      expect(writes.join("")).toContain("text");
    });

    it("a person's answer to a prompt writes no row: it can be a credential", async () => {
      await transport.send(SEAT, "password: x", { deliveryId: "p1", dangerouslyInteract: true, reason: "answer", actorSession: "jim@hr" });
      expect(row("p1")).toBeUndefined();
    });

    it("!text stays a single send: it runs in Codex's composer with no hook, so a resend would run it again", async () => {
      expect((await transport.send(SEAT, "!sleep 20", { deliveryId: "b1", actorSession: "lead@hr" })).reason).not.toBe("handed_to_pump");
      expect(hopCalls).toEqual([]);
    });

    it("what is not a message stays direct: a submit-only Enter, and a person's answer to a prompt", async () => {
      expect((await transport.send(SEAT, "", { submitOnly: true })).reason).not.toMatch(/handed_to_pump|empty_message/);
      expect((await transport.send(SEAT, "1", { dangerouslyInteract: true, reason: "answer", actorSession: "jim@hr" })).reason).not.toBe("handed_to_pump");
    });

    for (const [name, opts] of [
      ["/compact, a command", { messageClass: "command" as const }],
      ["a send with a closure on it", { beforeWrite: () => undefined }],
      ["startup text with its submit check", { onStartupMismatch: () => undefined }],
    ] as const) {
      it(`${name} stays direct, and its row is never open to the pump, so a crash cannot make two drivers`, async () => {
        const result = await transport.send(SEAT, "text", { deliveryId: "d1", keepRowOpenOnRefusal: true, ...opts });
        expect(result.reason).not.toBe("handed_to_pump");
        expect(writes.join("")).toContain("text");
        expect(row("d1")?.["message_state"] ?? null).toBeNull();
      });
    }

    it("a direct send's row is closed to the pump before the write, not after it", async () => {
      let during: unknown = "unset";
      await transport.send(SEAT, "text", { deliveryId: "d1", beforeWrite: () => { during = row("d1")?.["message_state"] ?? null; } });
      expect(during).toBeNull();
    });
  });

  it("a claimed wake group the drain hands over goes out as one text", async () => {
    build(true);
    const outbox = new OutboxHandler(db);
    for (const id of ["wake-intent-a", "wake-intent-b"]) outbox.record({ messageClass: "content", outboxId: id, daemonIdAuthority: daemonOutboxIdAuthority(id), senderSession: "lead@hr", destinationSession: SEAT, body: id }, targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), SEAT));
    const deliveryCustody = must(outbox.claimDelivery(["wake-intent-a", "wake-intent-b"], "wake"));
    const result = await transport.send(SEAT, "wake-intent-a\nwake-intent-b", { committedOutboxIds: ["wake-intent-a", "wake-intent-b"], deliveryCustody });
    await new Promise((r) => setImmediate(r));
    expect(result.reason).toBe("handed_to_pump");
    expect(hopCalls).toEqual(["wake-intent-a"]);
    expect(row("wake-intent-b")).toMatchObject({ attempts: 1, message_group: "wake-intent-a" });
  });

  describe("a seat with no gate", () => {
    beforeEach(() => { build(false); });

    it("is exactly as it was: the transport sends", async () => {
      const result = await transport.send(SEAT, "hello", { deliveryId: "m1", actorSession: "lead@hr" });
      expect(result.reason).not.toBe("handed_to_pump");
      expect(writes.join("")).toContain("hello");
      expect(hopCalls).toEqual([]);
    });
  });

  it("with no hand-off wired (the setting off), every seat is as it was", async () => {
    build(true).tmuxAdapter.messageHandOff = undefined;
    await transport.send(SEAT, "hello", { deliveryId: "m9" });
    expect(writes.join("")).toContain("hello");
  });
});
