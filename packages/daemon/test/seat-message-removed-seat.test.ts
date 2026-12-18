import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { composeRigLifecycleService } from "../src/adapters/sqlite-lifecycle-b-composition.js";
import { instantOf, parseInstant } from "../src/domain/time-values.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
// OF-209 — a message waiting for a seat that `rig remove` took out of a LIVE rig was returned to its sender as "rig <name> is archived".
//
// Measured on the live laptop daemon, 2026-11-03 (read-only): 1d1c6820, 5a7d140b and 0ffce4de (attempts 0, behind a Codex seat's long turn)
// were open on verify-ops@eztrack when `rig remove 01M5WP54... verify.ops` deleted the node at ~08:36:3x; the pump's next pass asked
// DbSeatDirectory.fate("verify-ops@eztrack"), whose seat query matches by name and, with the node gone and no binding, found only the
// unbound nodes of ten ARCHIVED rigs also named "eztrack": no live row, so { gone, "rig eztrack is archived" } and all three went back to
// exec-cos at 08:36:40.9Z, while the live rig 01M5WP54... was running and a successor was added seconds later.
//
// Jim's rule (2026-11-01): a message for a seat that is gone goes to its successor, labelled, and is returned only once its rig is archived,
// with a true reason. The pump has no time bound ("a row leaves only on a gate record, or when its seat is gone for good"), so none is added.
// Deployed entrypoint: startup.ts constructs MessagePump with DbSeatDirectory; server.ts constructs RigLifecycleService behind `rig remove`.
// Real database, directory, store and pump; the gate and the hop are stubs; no tmux adapter, so removal kills nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import type { RigLifecycleService } from "../src/domain/rig-lifecycle-service.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { SqliteRigTeardownStorage, nodeRigTeardownFiles } from "../src/adapters/sqlite-rig-teardown.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { setContextValue } from "./helpers/context.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { Hono } from "hono";
import { TmuxAdapter, type TmuxResult } from "../src/adapters/tmux.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { transportRoutes } from "../src/routes/transport.js";
import { messageRoutes } from "../src/routes/messages.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { MessagePump } from "../src/domain/seat-messaging/message-pump.js";
import { nodeSleep, nodeTimerPort } from "../src/adapters/node-timer.js";
import { ComposedRetiredTargetHandler } from "../src/adapters/retired-target-handler.js";
import { SqliteReplacementReturns } from "../src/adapters/sqlite-replacement-returns.js";
import type { RetiredTargetHandler } from "../src/domain/seat-messaging/retired-target-handler.js";
import { targetNode, targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
import { FarSeatDirectory, OriginPollsSenderReturn } from "../src/domain/seat-messaging/far-daemon.js";
import { QueueSenderReturn } from "../src/domain/seat-messaging/seat-directory.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { guarded } from "../src/adapters/seat-hops.js";
import { PumpHandOff, type MessageHandOff } from "../src/domain/seat-messaging/hand-off.js";
import { liveRigsNamedBy, rigHadSeat } from "./helpers/legacy-seat-history.js";
import { SqliteSeatHistoryFacts } from "../src/adapters/sqlite-seat-history-facts.js";
import type { SeatHistory } from "../src/domain/seat-messaging/seat-history-port.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { messageId, type GateLookup, type GateRecord, type LastHop, type MessageId, type LastHopResult, type SeatGate, type SeatMessage } from "../src/domain/seat-messaging/ports.js";
import type { HeldMessages, SenderReturn } from "../src/domain/seat-messaging/pump-ports.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SqliteRigDirectory } from "../src/adapters/sqlite-rig-directory.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { gateRecordAt } from "./helpers/gate-record.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const T0 = 7_000_000;
const MIN = 60_000;
const SEAT = "verify-ops@eztrack";
const row = (db: Database.Database, id: string) => db.prepare("SELECT * FROM outbox_entries WHERE outbox_id = ?").get(id) as Record<string, unknown>;

class StubGate implements SeatGate {
  readonly version = 3;
  readonly seen: Map<string, GateRecord> = new Map();
  hold = false;
  record(id: string): void { this.seen.set(id, gateRecordAt(messageId(id), "1970-01-01T02:00:00.000Z")); }
  lookup(_seat: string, id: MessageId): Promise<GateLookup> {
    if (this.hold) return Promise.resolve({ kind: "unavailable", cause: "fixture holds the gate" });
    const record = this.seen.get(id);
    return Promise.resolve(record ? { kind: "seen", record } : { kind: "not_seen" });
  }
}
/** Counts how often the pump asks for a seat's head: a pump that spins on a vacant seat (answers "next" forever) would hang the suite, because its loop
 *  only awaits microtasks and so no test timeout can fire. This one throws past a bound, which ends the loop, and the test asserts the count. */
class CountingStore extends MessageStore {
  headCalls = 0;
  onGroup: (() => void) | null = null;
  override groupOf(message: Parameters<MessageStore["groupOf"]>[0]): ReturnType<MessageStore["groupOf"]> {
    this.onGroup?.();
    return super.groupOf(message);
  }
  override headOf(seat: string): ReturnType<MessageStore["headOf"]> {
    this.headCalls += 1;
    if (this.headCalls > 200) throw new Error("the pump spun on a seat that should wait");
    return super.headOf(seat);
  }
}
class StubHop implements LastHop {
  readonly calls: SeatMessage[] = [];
  attempt(message: SeatMessage): Promise<LastHopResult> { this.calls.push(message); return Promise.resolve({ kind: "sent" }); }
}

/** A seat host that ends nothing: every kill is refused, so a removal that must kill a session fails there. */
class KillRefusingHost extends TmuxAdapter {
  constructor() { super(() => Promise.reject(new Error("stand-in: no exec")), undefined, () => Promise.reject(new Error("stand-in: no exec"))); }
  override killSession(): Promise<TmuxResult> { return Promise.resolve({ ok: false, code: "kill_refused", message: "kill refused" }); }
}

describe("a seat removed from a live rig (OF-209)", () => {
  let db: Database.Database;
  let rigs: RigRepository;
  let composedRigRepo: ReturnType<typeof composeRigRepository>;
  let registry: SessionRegistry;
  let store: CountingStore;
  let gate: StubGate;
  let liveRigId: string;
  let nodeId: string;
  let first: string;
  let now: number;
  let hop: StubHop;
  let returned: { id: string; sender: string; reason: string }[];
  let lifecycle: RigLifecycleService;

  const senders: SenderReturn = { returnToSender: (m, reason) => { returned.push({ id: m.id, sender: m.sender, reason }); return Promise.resolve({ kind: "returned", qitemId: mintQitemId("qitem-back") }); } };
  const held: HeldMessages = { status: () => "held" };
  const pumpWith = (hasGate: boolean, lastHop: LastHop = hop, retiredTargets?: RetiredTargetHandler) => new MessagePump({
    store, directory: new FarSeatDirectory(new DbSeatDirectory(db, new SqliteSessionRecords(db))), held, senders, clock: { now: () => instantOf(new Date(now)) }, log: () => undefined,
    retiredTargets,
    ports: { gateFor: () => (hasGate ? gate : null), hopFor: () => (hasGate ? lastHop : null) },
    sleep: nodeSleep,
    timers: nodeTimerPort,
  });
  const accept = (input: Parameters<MessageStore["accept"]>[0]) => store.accept(input, targetNodeAtAdmission(new FarSeatDirectory(new DbSeatDirectory(db, new SqliteSessionRecords(db))), input.seat));
  const send = (id: string) => accept({ messageClass: "content", id: messageId(id), seat: SEAT, sender: "exec-cos@eztrack", body: `body of ${id}` });
  /** What the live rig did: `rig remove`'s node deletion. */
  const removeSeat = () => { recordHistory(liveRigId, nodeId, "verify.ops", SEAT); rigs.deleteNode(mintNodeId(nodeId)); };
  /** What the daemon's event log keeps of a node after `deleteNode` (it survives on purpose): the launch that named it, and its removal. */
  const recordHistory = (rigId: string, node: string, logicalId: string, sessionName: string) => {
    const insert = db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, ?, ?)");
    insert.run(rigId, node, "node.launched", JSON.stringify({ type: "node.launched", rigId, nodeId: node, logicalId, sessionName }));
    insert.run(rigId, node, "node.removed", JSON.stringify({ type: "node.removed", rigId, nodeId: node }));
  };
  /** The successor: `rig add` of the same logical id, bound to the same session name, a new occupant. */
  const addSuccessor = () => {
    const node = rigs.addNode(mintRigId(liveRigId), mintLogicalId("verify.ops"), { runtime: "pi" });
    registry.mintOccupantTenure(node.id, "initial", "native-B");
    seedSeatBinding(registry, node.id, { attachmentType: "hc", tmuxSession: SEAT });
    return node.id;
  };

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    composedRigRepo = composeRigRepository(db); rigs = composedRigRepo.repository;
    registry = new SessionRegistry(new SqliteSessionRecords(db));
    // The ten archived "eztrack" rigs of the live database, as two: each held a verify.ops node whose binding was never written.
    for (let i = 0; i < 2; i++) {
      const old = rigs.createRig("eztrack");
      rigs.addNode(old.id, mintLogicalId("verify.ops"), { runtime: "codex" });
      // A seat only the archived rigs ever had: one of them even removed it, so the event log names it, under THEIR rig id.
      const ghost = rigs.addNode(old.id, mintLogicalId("dev.ghost"), { runtime: "codex" });
      registry.registerSession(ghost.id, mintSessionName("dev-ghost@eztrack"));
      recordHistory(old.id, ghost.id, "dev.ghost", "dev-ghost@eztrack");
      db.prepare("UPDATE rigs SET archived_at = '2026-10-09 07:35:58' WHERE id = ?").run(old.id);
    }
    liveRigId = rigs.createRig("eztrack").id;
    const node = rigs.addNode(mintRigId(liveRigId), mintLogicalId("verify.ops"), { runtime: "codex" });
    nodeId = node.id;
    registry.registerSession(mintNodeId(nodeId), mintSessionName(SEAT));
    seedSeatBinding(registry, mintNodeId(nodeId), { attachmentType: "hc", tmuxSession: SEAT });
    first = registry.mintOccupantTenure(mintNodeId(nodeId), "initial", "native-A").generationUuid;
    store = new CountingStore(db);
    gate = new StubGate();
    now = T0; hop = new StubHop(); returned = [];
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    lifecycle = composeRigLifecycleService(composedRigRepo, { sessionRecords: new SqliteSessionRecords(db), host: fixedHostEnvironment(),
      db, rigRecords: new SqliteRigRecords(db, composedRigRepo), rigDirectory: new SqliteRigDirectory(db), discoveryRepo: new SqliteDiscoveryRepository(db), eventBus,
      queueRepo: composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true }),
    });
  });
  afterEach(() => db.close());

  it("routes a legacy row for a replaced gated seat to retired settlement before reading the successor gate", async () => {
    send("legacy-replaced");
    db.prepare("UPDATE outbox_entries SET target_node_id = NULL, target_node_recorded = 0, occupant_generation = ? WHERE outbox_id = ?").run(first, "legacy-replaced");
    removeSeat();
    addSuccessor();
    const settle = vi.fn(() => "hold" as const);
    const lookup = vi.spyOn(gate, "lookup");
    await pumpWith(true, hop, { settle, cancel: () => false, receive: () => false, sweep: () => undefined }).tick();
    expect(settle).toHaveBeenCalledTimes(1);
    expect(lookup).not.toHaveBeenCalled();
    expect(row(db, "legacy-replaced")["message_state"]).toBe("accepted");
  });

  it("routes a row retired while its gate lookup is in flight through retired settlement", async () => {
    send("replaced-during-gate");
    const settle = vi.fn(() => "hold" as const);
    vi.spyOn(gate, "lookup").mockImplementation(() => {
      removeSeat();
      addSuccessor();
      return Promise.resolve({ kind: "not_seen" });
    });
    await pumpWith(true, hop, { settle, cancel: () => false, receive: () => false, sweep: () => undefined }).tick();
    expect(settle).toHaveBeenCalledTimes(1);
    expect(row(db, "replaced-during-gate")["message_state"]).toBe("accepted");
  });

  it("seals a cohort on the next pass when another path closed its last sibling", async () => {
    send("cohort-first"); send("cohort-last");
    removeSeat();
    const queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    queue.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
    const retired = new ComposedRetiredTargetHandler(store, { receiptOf: () => ({ kind: "absent" }) }, new SqliteReplacementReturns(db), queue, { now: () => instantOf(new Date(now)) });
    expect(retired.settle(must(store.headOf(SEAT)), null, { kind: "removed", reason: "replaced" })).toBe("settled");
    expect(store.recordUndeliverable(messageId("cohort-last"), "ended", null, parseInstant("2026-12-12T00:00:00.000Z"), "target_replaced")).toBe(true);
    await pumpWith(false, hop, retired).tick();
    expect(db.prepare("SELECT state FROM replacement_returns").get()).toEqual({ state: "sealed" });
  });

  it.each([true, false])("does not return a message with an existing gate receipt after replacement (gate available: %s)", async (hasGate) => {
    send("received-before-replacement");
    await pumpWith(true).tick();
    gate.record("received-before-replacement");
    removeSeat();
    addSuccessor();
    const queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    const retired = new ComposedRetiredTargetHandler(store, { receiptOf: (query) => {
      const record = gate.seen.get(query.id);
      return record ? { kind: "received", family: "hook", record } : { kind: "unknown", cause: "missing" };
    } }, new SqliteReplacementReturns(db), queue, { now: () => instantOf(new Date(now)) });
    await pumpWith(hasGate, hop, retired).tick();
    expect(returned).toEqual([]);
    expect(row(db, "received-before-replacement")["message_state"]).not.toBe("undeliverable");
  });

  it("does not return a receipt already settled into the outbox before replacement", async () => {
    send("settled-before-replacement");
    await pumpWith(true).tick();
    gate.record("settled-before-replacement");
    await pumpWith(true).tick();
    expect(row(db, "settled-before-replacement")).toMatchObject({ message_state: "received", delivery_state: "delivered" });
    removeSeat();
    addSuccessor();
    await pumpWith(false).tick();
    expect(returned).toEqual([]);
    expect(row(db, "settled-before-replacement")["message_state"]).toBe("received");
  });

  describe("seat history facts preserve the original statements", () => {
    it("matches whole live-rig rows and history answers across live and archived names", () => {
      const facts = new SqliteSeatHistoryFacts(db);
      recordHistory(liveRigId, nodeId, "dev.multi.part", "alias@eztrack");
      const archived = (db.prepare("SELECT id FROM rigs WHERE archived_at IS NOT NULL ORDER BY id").all() as { id: string }[]).map((row) => mintRigId(row.id));
      expect(archived.length).toBe(2);
      const cases = ["alias@eztrack", "dev-multi-part@eztrack", "dev-ghost@eztrack", "missing@eztrack", "no-at", "x@nowhere"];
      for (const seat of cases) {
        expect(facts.liveRigsNamedBy(seat)).toEqual(liveRigsNamedBy(db, seat));
        for (const rig of [mintRigId(liveRigId), ...archived, ...liveRigsNamedBy(db, seat).map((row) => row.id)]) {
          expect(facts.rigHadSeat(rig, seat)).toBe(rigHadSeat(db, rig, seat));
        }
      }
      expect(facts.rigHadSeat(mintRigId(liveRigId), "alias@eztrack")).toBe(true);
      expect(facts.rigHadSeat(mintRigId(liveRigId), "dev-multi-part@eztrack")).toBe(true);
      expect(facts.rigHadSeat(mintRigId(liveRigId), "dev-ghost@eztrack")).toBe(false);
    });
    it("preserves the missing-table fallback and propagates malformed JSON errors", () => {
      const bare = createDb();
      try { expect(new SqliteSeatHistoryFacts(bare).rigHadSeat(mintRigId("r1"), "dev@r")).toBe(rigHadSeat(bare, mintRigId("r1"), "dev@r")); } finally { bare.close(); }
      const insert = db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, ?, ?)");
      insert.run(liveRigId, "bad-node", "node.added", "{");
      insert.run(liveRigId, "bad-node", "node.removed", "{}");
      expect(() => rigHadSeat(db, mintRigId(liveRigId), "bad@eztrack")).toThrow();
      expect(() => new SqliteSeatHistoryFacts(db).rigHadSeat(mintRigId(liveRigId), "bad@eztrack")).toThrow();
    });
  });

  describe("its fate", () => {
    it("records an adopted foreign wake's return reason on its queue item", async () => {
      const queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
      const item = await queue.create({ sourceSession: "lead@eztrack@foreign", destinationSession: SEAT, body: "work", nudge: false });
      accept({ id: messageId(`wake-intent-${item.qitemId}`), seat: SEAT, sender: "lead@eztrack@foreign", body: "old wake", auditPointer: item.qitemId, messageClass: "nudge" });
      removeSeat(); addSuccessor();
      const pump = new MessagePump({ store, directory: new FarSeatDirectory(new DbSeatDirectory(db, new SqliteSessionRecords(db))), held,
        senders: new OriginPollsSenderReturn(new QueueSenderReturn(queue), () => "local", queue), clock: { now: () => instantOf(new Date(now)) }, log: () => undefined,
        ports: { gateFor: () => gate, hopFor: () => hop }, sleep: nodeSleep, timers: nodeTimerPort });
      db.exec("CREATE TRIGGER reject_adopted_wake_note BEFORE INSERT ON queue_transitions WHEN NEW.transition_note LIKE 'Wake target replaced:%' BEGIN SELECT RAISE(ABORT, 'transition unavailable'); END");
      await pump.tick();
      expect(row(db, `wake-intent-${item.qitemId}`)).toMatchObject({ delivery_state: "pending", message_state: "accepted" });
      db.exec("DROP TRIGGER reject_adopted_wake_note");
      await pump.tick();
      expect(row(db, `wake-intent-${item.qitemId}`)).toMatchObject({ delivery_state: "failed", ack_evidence: "target_replaced" });
      expect(hop.calls).toEqual([]);
      expect(queue.listTransitions(item.qitemId).some((t) => t.transitionNote?.includes("no authenticated origin"))).toBe(true);
    });
    it.each([
      ["earlier", "2026-01-01T11:59:59.999Z", true],
      ["same second", "2026-01-01T12:00:00.900Z", true],
      ["later", "2026-01-01T12:00:01.000Z", false],
    ] as const)("legacy row with a resolvable generation: %s dispatch is judged against node creation", async (_label, acceptedAt, shouldReturn) => {
      send("legacy-time");
      db.prepare("UPDATE nodes SET created_at = '2026-01-01 12:00:00' WHERE id = ?").run(nodeId);
      db.prepare("UPDATE outbox_entries SET target_node_id = NULL, target_node_recorded = 0, occupant_generation = ?, ts_dispatched = ? WHERE outbox_id = 'legacy-time'").run(first, acceptedAt);
      await pumpWith(true).tick();
      expect(hop.calls.flatMap((call) => call.ids).includes(messageId("legacy-time"))).toBe(!shouldReturn);
      expect(returned.some((item) => item.id === "legacy-time")).toBe(shouldReturn);
      if (shouldReturn) expect(row(db, "legacy-time")).toMatchObject({ message_state: "undeliverable", ack_evidence: "target_replaced" });
    });
    it.each([
      ["previous occupant", "2026-01-01T11:59:59.999Z", true],
      ["previous occupant", "2026-01-01T12:00:00.900Z", true],
      ["previous occupant", "2026-01-01T12:00:01.000Z", false],
      ["guard binding", "2026-01-01T11:59:59.999Z", true],
      ["guard binding", "2026-01-01T12:00:00.900Z", true],
      ["guard binding", "2026-01-01T12:00:01.000Z", false],
    ] as const)("legacy row resolved by %s at %s obeys the timestamp rule", async (source, acceptedAt, shouldReturn) => {
      send("legacy-resolved-time");
      db.prepare("UPDATE nodes SET created_at = '2026-01-01 12:00:00' WHERE id = ?").run(nodeId);
      const previous = source === "previous occupant" ? first : null;
      const binding = source === "guard binding" ? JSON.stringify({ nodeId, session: SEAT, occupant: null, pane: null }) : null;
      db.prepare("UPDATE outbox_entries SET target_node_id = NULL, target_node_recorded = 0, occupant_generation = NULL, message_previous_occupant = ?, guard_binding = ?, ts_dispatched = ? WHERE outbox_id = 'legacy-resolved-time'").run(previous, binding, acceptedAt);
      await pumpWith(true).tick();
      expect(hop.calls.flatMap((call) => call.ids).includes(messageId("legacy-resolved-time"))).toBe(!shouldReturn);
      expect(returned.some((item) => item.id === "legacy-resolved-time")).toBe(shouldReturn);
    });
    it("records the node at admission and delivers after a same-node occupant change", async () => {
      send("same-node");
      expect(row(db, "same-node")).toMatchObject({ target_node_id: nodeId, target_node_recorded: 1 });
      db.prepare("UPDATE nodes SET created_at = '2026-01-01 12:00:00' WHERE id = ?").run(nodeId);
      db.prepare("UPDATE outbox_entries SET ts_dispatched = '2026-01-01T12:00:00.700Z' WHERE outbox_id = 'same-node'").run();
      registry.mintOccupantTenure(mintNodeId(nodeId), "initial", "native-next");
      await pumpWith(true).tick();
      expect(hop.calls.flatMap((call) => call.ids)).toContain("same-node");
      expect(returned).toEqual([]);
    });
    it("records a new row with no local node separately from a legacy row", () => {
      accept({ messageClass: "content", id: messageId("no-local"), seat: "far:h2:dev@rig", sender: "exec-cos@eztrack", body: "hello" });
      expect(row(db, "no-local")).toMatchObject({ target_node_id: null, target_node_recorded: 1 });
    });
    it("returns a message admitted without a local node when that name later gains one", async () => {
      removeSeat();
      send("no-node-then-added");
      expect(row(db, "no-node-then-added")).toMatchObject({ target_node_id: null, target_node_recorded: 1 });
      addSuccessor();
      await pumpWith(true).tick();
      expect(hop.calls).toEqual([]);
      expect(returned.map((item) => item.id)).toEqual(["no-node-then-added"]);
      expect(returned[0]?.reason).toContain("not present at admission");
    });
    it.each([true, false])("returns a no-local-node message when its name gains multiple nodes (gate: %s)", async (hasGate) => {
      removeSeat();
      send("no-node-then-ambiguous");
      addSuccessor();
      const otherRig = rigs.createRig("eztrack");
      const other = rigs.addNode(otherRig.id, mintLogicalId("verify.ops"), { runtime: "codex" });
      registry.registerSession(other.id, mintSessionName(SEAT));
      seedSeatBinding(registry, other.id, { attachmentType: "hc", tmuxSession: SEAT });
      await pumpWith(hasGate).tick();
      expect(hop.calls).toEqual([]);
      expect(returned.map((item) => item.id)).toEqual(["no-node-then-ambiguous"]);
      expect(returned[0]?.reason).toContain("not present at admission");
    });
    it("moves the admitted node with a message redirected to a successor", async () => {
      const successorSeat = "dev-successor@eztrack";
      const successor = rigs.addNode(mintRigId(liveRigId), mintLogicalId("dev.successor"), { runtime: "pi" });
      registry.registerSession(successor.id, mintSessionName(successorSeat));
      send("moved");
      const target = targetNodeAtAdmission(new FarSeatDirectory(new DbSeatDirectory(db, new SqliteSessionRecords(db))), successorSeat);
      expect(store.moveToSuccessor(messageId("moved"), successorSeat, target)).toBe(true);
      expect(row(db, "moved")).toMatchObject({ destination_session: successorSeat, target_node_id: successor.id, target_node_recorded: 1 });
      await pumpWith(true).tick();
      expect(hop.calls.flatMap((call) => call.ids)).toContain("moved");
      expect(returned).toEqual([]);
    });
    it("uses a legacy guard node after an unknown previous occupant", async () => {
      send("legacy-unknown");
      db.prepare("UPDATE nodes SET created_at = '1999-01-01 00:00:00' WHERE id = ?").run(nodeId);
      const binding = JSON.stringify({ nodeId, session: SEAT, occupant: null, pane: null });
      db.prepare("UPDATE outbox_entries SET target_node_id = NULL, target_node_recorded = 0, occupant_generation = NULL, message_previous_occupant = 'unknown', guard_binding = ?, ts_dispatched = '2000-01-01T00:00:00.000Z' WHERE outbox_id = 'legacy-unknown'").run(binding);
      await pumpWith(true).tick();
      expect(hop.calls.flatMap((call) => call.ids)).toContain("legacy-unknown");
      expect(returned).toEqual([]);
    });
    it("resolves a legacy conversation UUID to its node", async () => {
      send("legacy-conversation");
      db.prepare("UPDATE nodes SET created_at = '1999-01-01 00:00:00' WHERE id = ?").run(nodeId);
      db.prepare("UPDATE occupant_tenures SET conversation_uuid = 'conversation-only' WHERE generation_uuid = ?").run(first);
      db.prepare("UPDATE outbox_entries SET target_node_id = NULL, target_node_recorded = 0, occupant_generation = 'conversation-only', ts_dispatched = '2000-01-01T00:00:00.000Z' WHERE outbox_id = 'legacy-conversation'").run();
      await pumpWith(true).tick();
      expect(hop.calls.flatMap((call) => call.ids)).toContain("legacy-conversation");
      expect(returned).toEqual([]);
    });
    it("is not 'rig eztrack is archived' while the live rig of that name runs: it is gone as removed from that rig", () => {
      removeSeat();
      expect(new DbSeatDirectory(db, new SqliteSessionRecords(db)).fate(SEAT)).toEqual({
        kind: "gone",
        reason: `seat ${SEAT} was removed from rig eztrack`,
        removedFromRig: "eztrack",
      });
    });
    it("reads live again the moment a successor is added", () => {
      removeSeat();
      addSuccessor();
      expect(new DbSeatDirectory(db, new SqliteSessionRecords(db)).fate(SEAT).kind).toBe("live");
    });
    it("is gone, with the true reason, once the rig is archived", () => {
      removeSeat();
      db.prepare("UPDATE rigs SET archived_at = '2026-11-03 08:40:00' WHERE id = ?").run(liveRigId);
      expect(new DbSeatDirectory(db, new SqliteSessionRecords(db)).fate(SEAT)).toEqual({ kind: "gone", reason: "rig eztrack is archived" });
    });
    it("is gone, 'no seat ... in rig ...', when the live rig never had the seat even though archived rigs of that name did (their history is not this rig's)", () => {
      expect(new DbSeatDirectory(db, new SqliteSessionRecords(db)).fate("dev-ghost@eztrack")).toEqual({ kind: "gone", reason: "no seat dev-ghost@eztrack in rig eztrack" });
    });
    it("is gone, 'no seat ... in rig ...', for a seat no rig ever had, with the live rig running", () => {
      expect(new DbSeatDirectory(db, new SqliteSessionRecords(db)).fate("typo-seat@eztrack")).toEqual({ kind: "gone", reason: "no seat typo-seat@eztrack in rig eztrack" });
    });
    it("is gone as removed when the seat's removal is recorded only by its logical id (a node.added event, no session name)", () => {
      const node = rigs.addNode(mintRigId(liveRigId), mintLogicalId("dev.byid"), { runtime: "codex" });
      db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, 'node.added', ?)").run(liveRigId, node.id, JSON.stringify({ type: "node.added", rigId: liveRigId, nodeId: node.id, logicalId: "dev.byid" }));
      db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, 'node.removed', ?)").run(liveRigId, node.id, JSON.stringify({ type: "node.removed", rigId: liveRigId, nodeId: node.id }));
      rigs.deleteNode(node.id);
      expect(new DbSeatDirectory(db, new SqliteSessionRecords(db)).fate("dev-byid@eztrack")).toEqual({
        kind: "gone",
        reason: "seat dev-byid@eztrack was removed from rig eztrack",
        removedFromRig: "eztrack",
      });
    });
    it("is gone as removed when the seat's session name is not what its logical id composes to (recorded by the session name alone)", () => {
      const node = rigs.addNode(mintRigId(liveRigId), mintLogicalId("dev.aliased"), { runtime: "codex" });
      recordHistory(liveRigId, node.id, "dev.aliased", "other-name@eztrack");
      rigs.deleteNode(node.id);
      expect(new DbSeatDirectory(db, new SqliteSessionRecords(db)).fate("other-name@eztrack")).toEqual({
        kind: "gone",
        reason: "seat other-name@eztrack was removed from rig eztrack",
        removedFromRig: "eztrack",
      });
    });
    it("is gone when no rig of that name exists at all", () => {
      expect(new DbSeatDirectory(db, new SqliteSessionRecords(db)).fate("verify-ops@nowhere")).toEqual({ kind: "gone", reason: "no seat verify-ops@nowhere exists" });
    });
  });

  describe.each([["a gate the seat still declares", true], ["no gate (the node is gone)", false]] as const)("the pump, with %s", (_name, hasGate) => {
    it("ends a message undeliverable at once when a seat is removed from a live rig (workspaces-k5id), and still returns target_replaced if replaced first", async () => {
      send("removed-immediate");
      removeSeat();
      const pump = pumpWith(hasGate);
      await pump.tick();
      expect(hop.calls).toEqual([]);
      expect(returned).toEqual([{ id: "removed-immediate", sender: "exec-cos@eztrack", reason: `seat ${SEAT} was removed from rig eztrack` }]);
      expect(row(db, "removed-immediate")).toMatchObject({ message_state: "undeliverable", ack_evidence: "seat_gone" });

      // Replacement before the pump ticks still records target_replaced (never delivered to the successor).
      const replacementId = addSuccessor();
      registry.registerSession(mintNodeId(replacementId), mintSessionName(SEAT));
      returned = [];
      send("waiting-bound");
      recordHistory(liveRigId, replacementId, "verify.ops", SEAT);
      rigs.deleteNode(mintNodeId(replacementId));
      addSuccessor();
      now += 2 * MIN;
      await pump.tick();
      expect(hop.calls).toEqual([]);
      expect(returned).toEqual([{ id: "waiting-bound", sender: "exec-cos@eztrack", reason: returned[0]?.reason }]);
      expect(returned[0]?.reason).toContain("replaced");
      expect(row(db, "waiting-bound")).toMatchObject({ message_state: "undeliverable", ack_evidence: "target_replaced" });
    });
    it("returns all open bound messages at once when their seat is removed from a live rig, without spinning", async () => {
      send("m1"); send("m2");
      removeSeat();
      const pump = pumpWith(hasGate);
      await pump.tick();
      expect(returned.map((item) => item.id)).toEqual(["m1", "m2"]);
      expect(returned.every((item) => item.reason === `seat ${SEAT} was removed from rig eztrack`)).toBe(true);
      expect(row(db, "m1")).toMatchObject({ message_state: "undeliverable", ack_evidence: "seat_gone" });
      expect(row(db, "m2")).toMatchObject({ message_state: "undeliverable", ack_evidence: "seat_gone" });
      expect(hop.calls).toEqual([]);
      expect(store.headCalls).toBeLessThan(20);
    });
    it("does not hand a removed node's messages to its successor", async () => {
      send("m1"); send("m2");
      removeSeat();
      addSuccessor();
      const pump = pumpWith(true);
      await pump.tick();
      expect(hop.calls).toEqual([]);
      expect(returned.map((item) => item.id)).toEqual(["m1", "m2"]);
      expect(row(db, "m1")).toMatchObject({ message_state: "undeliverable", ack_evidence: "target_replaced" });
    });
    it("returns a waiting message with the archived-rig reason when its rig is archived before a pump pass", async () => {
      send("m1");
      removeSeat();
      db.prepare("UPDATE rigs SET archived_at = '2026-11-03 08:40:00' WHERE id = ?").run(liveRigId);
      const pump = pumpWith(hasGate);
      await pump.tick();
      expect(returned).toEqual([{ id: "m1", sender: "exec-cos@eztrack", reason: "rig eztrack is archived" }]);
    });
  });

  describe("rig send refuses a seat the live rig never had, and queues nothing", () => {
    const appFor = (transport: SessionTransport) => {
      const app = new Hono();
      app.use("*", async (c, next) => { setContextValue(c, "sessionTransport", transport); await next(); });
      app.route("/api/transport", transportRoutes());
      app.route("/api/messages", messageRoutes());
      return app;
    };
    const route = (messageHandOff?: MessageHandOff, withHistory = true, injectedHistory?: SeatHistory) => {
      const tmuxAdapter = new TmuxAdapter(() => Promise.reject(new Error("no server running on /x")));
      tmuxAdapter.messageHandOff = messageHandOff;
      const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatInventoryFacts: testSeatInventoryFacts(db), seatHistory: injectedHistory ?? new SqliteSeatHistoryFacts(db), seatWriter: new SqliteSeatWriter(db, registry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo: rigs, sessionRecords: registry.sessionRecords, tmuxAdapter });
      if (!withHistory) Reflect.deleteProperty(transport, "seatHistory");
      const app = appFor(transport);
      return (session: string, text = "hello") => app.request("/api/transport/send", { method: "POST", headers: { "content-type": "application/json", "x-openrig-session": "exec-cos@eztrack" }, body: JSON.stringify({ session, text }) });
    };
    const outboxRows = () => (db.prepare("SELECT count(*) AS n FROM outbox_entries").get() as { n: number }).n;

    it("refuses by name without writing when seat history is unavailable", async () => {
      const send = route(undefined, false);
      const before = db.prepare("SELECT total_changes() AS n").get();
      const res = await send("dev-ghost@eztrack");
      expect(res.status).toBe(503);
      expect(((await res.json()) as { error: string }).error).toContain("seatHistory unavailable");
      expect(db.prepare("SELECT total_changes() AS n").get()).toEqual(before);
      expect(outboxRows()).toBe(0);
      expect(hop.calls).toEqual([]);
    });
    it("broadcast reports unavailable as a failed recipient and 503 without writing", async () => {
      const tmuxAdapter = new TmuxAdapter(() => Promise.reject(new Error("no server running on /x")));
      const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, registry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo: rigs, sessionRecords: registry.sessionRecords, tmuxAdapter });
      Reflect.deleteProperty(transport, "seatHistory");
      const before = db.prepare("SELECT total_changes() AS n").get();
      const response = await appFor(transport).request("/api/transport/broadcast", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessions: ["dev-ghost@eztrack"], text: "hello" }) });
      const result = await response.json() as { failed: number; results: { reason?: string }[] };
      expect(result.failed).toBe(1);
      expect(response.status).toBe(503);
      expect(result.results[0]?.reason).toBe("unavailable");
      expect(db.prepare("SELECT total_changes() AS n").get()).toEqual(before);
      expect(hop.calls).toEqual([]);
    });
    it("counts each distinct unavailable named recipient even after an unknown name", async () => {
      const old = rigs.createRig("eztrack");
      const ghost = rigs.addNode(old.id, mintLogicalId("dev.other"), { runtime: "codex" });
      registry.registerSession(ghost.id, mintSessionName("dev-other@eztrack"));
      db.prepare("UPDATE rigs SET archived_at = '2026-10-09 07:35:58' WHERE id = ?").run(old.id);
      const tmuxAdapter = new TmuxAdapter(() => Promise.reject(new Error("no server running on /x")));
      const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, registry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo: rigs, sessionRecords: registry.sessionRecords, tmuxAdapter });
      Reflect.deleteProperty(transport, "seatHistory");
      const before = db.prepare("SELECT total_changes() AS n").get();
      const response = await appFor(transport).request("/api/transport/broadcast", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessions: ["missing@eztrack", "dev-ghost@eztrack", "dev-other@eztrack", "dev-ghost@eztrack"], text: "hello" }) });
      const result = await response.json() as { failed: number; results: { sessionName: string; reason?: string }[] };
      expect(response.status).toBe(503);
      expect(result.failed).toBe(2);
      expect(result.results.map((r) => [r.sessionName, r.reason])).toEqual([["dev-ghost@eztrack", "unavailable"], ["dev-other@eztrack", "unavailable"]]);
      expect(db.prepare("SELECT total_changes() AS n").get()).toEqual(before);
      expect(hop.calls).toEqual([]);
    });
    it("broadcast retains delivered results and counts every unavailable recipient", async () => {
      const tmuxAdapter = new TmuxAdapter(() => Promise.reject(new Error("no server running on /x")));
      const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, registry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo: rigs, sessionRecords: registry.sessionRecords, tmuxAdapter });
      vi.spyOn(transport, "broadcast").mockResolvedValue({ total: 3, sent: 1, failed: 2, results: [{ ok: true, sessionName: "live" }, { ok: false, sessionName: "a", reason: "unavailable" }, { ok: false, sessionName: "b", reason: "unavailable" }] });
      const response = await appFor(transport).request("/api/transport/broadcast", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessions: ["live", "a", "b"], text: "hello" }) });
      const result = await response.json() as { sent: number; failed: number; results: { ok: boolean }[] };
      expect(response.status).toBe(503);
      expect(result.sent).toBe(1);
      expect(result.failed).toBe(2);
      expect(result.results.map((r) => r.ok)).toEqual([true, false, false]);
    });
    it("reports unavailable to a remote takes probe rather than saying the seat is absent", async () => {
      const tmuxAdapter = new TmuxAdapter(() => Promise.reject(new Error("no server running on /x")));
      tmuxAdapter.messageHandOff = new PumpHandOff(store, pumpWith(true), { gateFor: () => gate, hopFor: () => hop });
      const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, registry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo: rigs, sessionRecords: registry.sessionRecords, tmuxAdapter });
      Reflect.deleteProperty(transport, "seatHistory");
      const app = appFor(transport);
      const before = db.prepare("SELECT total_changes() AS n").get();
      const res = await app.request("/api/messages/takes?seat=dev-ghost%40eztrack");
      expect(res.status).toBe(503);
      expect(((await res.json()) as { error: string }).error).toContain("seatHistory unavailable");
      const binding = await app.request("/api/messages/accept-bound?seat=dev-ghost%40eztrack");
      expect(binding.status).toBe(503);
      expect(((await binding.json()) as { error: string }).error).toContain("seatHistory unavailable");
      const accepted = await app.request("/api/messages/accept-bound", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "m1", seat: "dev-ghost@eztrack", body: "hello", class: "content", origin: { host: "other", sender: "unknown" }, targetNodeId: "node-1" }) });
      expect(accepted.status).toBe(503);
      expect(((await accepted.json()) as { error: string }).error).toContain("seatHistory unavailable");
      expect(db.prepare("SELECT total_changes() AS n").get()).toEqual(before);
      expect(outboxRows()).toBe(0);
      expect(hop.calls).toEqual([]);
    });
    it("uses the injected history answers for both the live rig and its seat", async () => {
      const liveRigsNamed = vi.fn(() => [{ id: mintRigId(liveRigId), name: "eztrack" }]);
      const rigHadSeat = vi.fn(() => false);
      const history: SeatHistory = { liveRigsNamedBy: liveRigsNamed, rigHadSeat };
      const res = await route(undefined, true, history)("dev-ghost@eztrack");
      expect(res.status).toBe(404);
      expect(liveRigsNamed).toHaveBeenCalledWith("dev-ghost@eztrack");
      expect(rigHadSeat).toHaveBeenCalledWith(mintRigId(liveRigId), "dev-ghost@eztrack");
      expect(outboxRows()).toBe(0);
    });
    it("refuses with removed-seat reason when live-rig history says the seat was removed (workspaces-k5id)", async () => {
      const history: SeatHistory = { liveRigsNamedBy: () => [{ id: mintRigId(liveRigId), name: "eztrack" }], rigHadSeat: () => true };
      const tmuxAdapter = new TmuxAdapter(() => Promise.reject(new Error("no server running on /x")));
      const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatInventoryFacts: testSeatInventoryFacts(db), seatHistory: history, seatWriter: new SqliteSeatWriter(db, registry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo: rigs, sessionRecords: registry.sessionRecords, tmuxAdapter });
      const result = await transport.resolveSessions({ session: "dev-ghost@eztrack" });
      expect(result).toMatchObject({ ok: false, code: "not_found" });
      expect(result.ok ? "" : result.error).toContain("seat dev-ghost@eztrack was removed from rig eztrack");
      expect(outboxRows()).toBe(0);
    });
    it("a seat only archived rigs of that name had: 404 'no seat ... in rig ...', nothing queued", async () => {
      const res = await route()("dev-ghost@eztrack");
      expect(res.status).toBe(404);
      expect(((await res.json()) as { error: string }).error).toContain("no seat dev-ghost@eztrack in rig eztrack");
      expect(outboxRows()).toBe(0);
    });
    it("control: a live seat resolves as before", async () => {
      expect(((await (await route()(SEAT)).json()) as { error?: string }).error ?? "").not.toContain("no seat");
    });
    it("refuses an ambiguous name without admitting a message", async () => {
      const duplicate = rigs.addNode(mintRigId(liveRigId), mintLogicalId("dev.duplicate"), { runtime: "pi" });
      seedSeatBinding(registry, duplicate.id, { attachmentType: "hc", tmuxSession: SEAT });
      const pump = pumpWith(true);
      const response = await route(new PumpHandOff(store, pump, { gateFor: () => gate, hopFor: () => hop }))(SEAT);
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(await response.json()).toMatchObject({ reason: "seat_identity_ambiguous" });
      expect(outboxRows()).toBe(0);
      expect(hop.calls).toEqual([]);
    });

    it("does not deliver a pending message to a new node that reuses the removed seat's name", async () => {
      gate.hold = true;
      const pump = pumpWith(true);
      const handOff = new PumpHandOff(store, pump, { gateFor: () => gate, hopFor: () => hop });
      const response = await route(handOff)(SEAT, "Please remove verify.ops only.");
      expect(response.status).toBe(200);
      const result = await response.json() as { messageId: string; outboxIds?: string[] };
      const id = result.outboxIds?.[0] ?? result.messageId;
      expect(row(db, id)["occupant_generation"]).toBe(first);
      expect(row(db, id)).toMatchObject({ target_node_id: nodeId, target_node_recorded: 1 });
      await pump.tick();
      expect(hop.calls).toEqual([]);

      const removed = await lifecycle.removeNode(mintRigId(liveRigId), "verify.ops");
      expect(removed).toMatchObject({ ok: true, pendingMessageIds: [id] });
      const newNodeId = addSuccessor();
      const newNodeTime = new Date(Math.floor(Date.parse(String(row(db, id)["ts_dispatched"])) / 1000) * 1000)
        .toISOString().slice(0, 19).replace("T", " ");
      db.prepare("UPDATE nodes SET created_at = ? WHERE id = ?").run(newNodeTime, newNodeId);
      gate.hold = false;
      now += 16 * 60_000;
      await pump.tick();

      expect(hop.calls, "the old instruction must not reach the new node with the same seat name").toEqual([]);
      expect(returned).toEqual([expect.objectContaining({ id, sender: "exec-cos@eztrack" })]);
      expect(row(db, id)).toMatchObject({ message_state: "undeliverable", ack_evidence: "target_replaced" });
    });
    it("does not deliver a previously rebound pending message to a replacement node", async () => {
      gate.hold = true;
      const pump = pumpWith(true);
      const handOff = new PumpHandOff(store, pump, { gateFor: () => gate, hopFor: () => hop });
      const response = await route(handOff)(SEAT, "Old instruction");
      const result = await response.json() as { messageId: string; outboxIds?: string[] };
      const id = result.outboxIds?.[0] ?? result.messageId;
      await pump.tick();
      registry.mintOccupantTenure(mintNodeId(nodeId), "initial", "native-C");
      await pump.tick();
      expect(row(db, id)["occupant_generation"]).toBeNull();
      expect(row(db, id)["message_previous_occupant"]).toBe(first);
      expect((await lifecycle.removeNode(mintRigId(liveRigId), "verify.ops")).ok).toBe(true);
      const newNodeId = addSuccessor();
      const newNodeTime = new Date(Math.floor(Date.parse(String(row(db, id)["ts_dispatched"])) / 1000) * 1000 + 1000)
        .toISOString().slice(0, 19).replace("T", " ");
      db.prepare("UPDATE nodes SET created_at = ? WHERE id = ?").run(newNodeTime, newNodeId);
      gate.hold = false;
      now += 16 * MIN;
      await pump.tick();
      expect(hop.calls, "a rebound instruction must not reach a different node").toEqual([]);
    });
    it("does not deliver if the node is replaced after the pump checks it", async () => {
      send("race");
      store.onGroup = () => {
        store.onGroup = null;
        removeSeat();
        addSuccessor();
      };
      const guard = composeSeatDeliveryGuard(db, (target) => resolveGuardTarget(db, target));
      const reachedNodes: string[] = [];
      const guardedHop: LastHop = { attempt: (message) => guarded(guard, message.seat, () => {
        reachedNodes.push(guard.target(message.seat).nodeId);
        return Promise.resolve({ kind: "sent" as const });
      }, message.expectedNodeId, message.nodeAddressed) };
      await pumpWith(true, guardedHop).tick();
      expect(reachedNodes, "the delivery guard must not accept the replacement resolved after the check").toEqual([]);
    });
    it.each([false, true])("checks the recorded node when the directory is unknown (replaced: %s)", async (replaced) => {
      send("unknown-node");
      if (replaced) { removeSeat(); addSuccessor(); }
      const guard = composeSeatDeliveryGuard(db, (target) => resolveGuardTarget(db, target));
      const reachedNodes: string[] = [];
      const guardedHop: LastHop = { attempt: (message) => guarded(guard, message.seat, () => {
        reachedNodes.push(guard.target(message.seat).nodeId);
        return Promise.resolve({ kind: "sent" as const });
      }, message.expectedNodeId, message.nodeAddressed) };
      const pump = new MessagePump({ store, directory: { fate: () => ({ kind: "ambiguous" }) }, held, senders, clock: { now: () => instantOf(new Date(now)) }, log: () => undefined,
        ports: { gateFor: () => gate, hopFor: () => guardedHop }, sleep: nodeSleep, timers: nodeTimerPort });
      await pump.tick();
      expect(reachedNodes).toEqual(replaced ? [] : [nodeId]);
      if (replaced) expect(row(db, "unknown-node")).toMatchObject({ message_state: "undeliverable", ack_evidence: "target_replaced" });
    });
    it("routes a recorded target by node when another live node shares its name", async () => {
      send("ambiguous-target");
      const otherRig = rigs.createRig("eztrack");
      const other = rigs.addNode(otherRig.id, mintLogicalId("verify.ops"), { runtime: "codex" });
      registry.registerSession(other.id, mintSessionName(SEAT));
      seedSeatBinding(registry, other.id, { attachmentType: "hc", tmuxSession: SEAT });
      const directory = new DbSeatDirectory(db, new SqliteSessionRecords(db));
      expect(directory.fate(SEAT, { generation: null, acceptedAt: null, admitted: targetNode.node(mintNodeId(nodeId)) })).toMatchObject({ kind: "live", nodeId });
      const guard = composeSeatDeliveryGuard(db, (target) => resolveGuardTarget(db, target));
      const reachedNodes: string[] = [];
      const guardedHop: LastHop = { attempt: (message) => guarded(guard, message.seat, () => {
        reachedNodes.push(must(message.expectedNodeId));
        return Promise.resolve({ kind: "sent" as const });
      }, message.expectedNodeId, message.nodeAddressed) };
      const pump = pumpWith(true, guardedHop);
      await pump.tick();
      expect(reachedNodes).toEqual([nodeId]);
    });
    it("names an ambiguous recorded target when runtime selection supplies no gate", async () => {
      send("ambiguous-no-gate");
      const otherRig = rigs.createRig("eztrack");
      const other = rigs.addNode(otherRig.id, mintLogicalId("verify.ops"), { runtime: "codex" });
      registry.registerSession(other.id, mintSessionName(SEAT));
      seedSeatBinding(registry, other.id, { attachmentType: "hc", tmuxSession: SEAT });
      await pumpWith(false).tick();
      expect(row(db, "ambiguous-no-gate")).toMatchObject({ message_pause_reason: "target_ambiguous", lane: 2, attempts: 0 });
      expect(store.headOf(SEAT)?.pauseReason).toBe("target_ambiguous");
      expect(hop.calls).toEqual([]);
      rigs.deleteNode(other.id);
      now += MIN;
      await pumpWith(true).tick();
      expect(hop.calls).toHaveLength(1);
    });
    it("includes a replaced target in the returned message count", () => {
      send("returned-target");
      store.recordUndeliverable(messageId("returned-target"), "replaced", "return-item", parseInstant("2026-01-01T00:00:00.000Z"), "target_replaced");
      expect(store.endedSince(parseInstant("2025-01-01T00:00:00.000Z")).returned).toBe(1);
    });
    it("includes a replaced target in the unreturned message report", () => {
      send("unreturned-target");
      store.recordUndeliverable(messageId("unreturned-target"), "replaced", null, parseInstant("2026-01-01T00:00:00.000Z"), "target_replaced");
      expect(store.unreturnedSince(parseInstant("2025-01-01T00:00:00.000Z"))).toEqual([expect.objectContaining({ id: "unreturned-target" })]);
    });
    it.each([
      ["one second before", "2026-01-01T11:59:59.999Z", true, false],
      ["the same second at its start", "2026-01-01T12:00:00.000Z", true, false],
      // Even if creation was at .200 and admission at .700, storage retains only the second; return conservatively.
      ["later in the same second", "2026-01-01T12:00:00.700Z", true, false],
      ["one second after", "2026-01-01T12:00:01.000Z", false, false],
      ["one second before (rebound)", "2026-01-01T11:59:59.999Z", true, true],
      ["the same second at its start (rebound)", "2026-01-01T12:00:00.000Z", true, true],
      ["later in the same second (rebound)", "2026-01-01T12:00:00.700Z", true, true],
      ["one second after (rebound)", "2026-01-01T12:00:01.000Z", false, true],
    ])("uses whole seconds for an unbound row sent %s node creation", async (_label, at, stale, rebound) => {
      const id = `boundary-${at}-${String(rebound)}`;
      send(id);
      let previous: string | null = null;
      if (rebound) {
        const removed = rigs.addNode(mintRigId(liveRigId), mintLogicalId("dev.retired"), { runtime: "codex" });
        previous = registry.mintOccupantTenure(removed.id, "initial", "native-retired").generationUuid;
        rigs.deleteNode(removed.id);
      }
      db.prepare("UPDATE outbox_entries SET occupant_generation = NULL, target_node_id = NULL, target_node_recorded = 0, message_previous_occupant = ?, ts_dispatched = ? WHERE outbox_id = ?")
        .run(previous, at, id);
      db.prepare("UPDATE nodes SET created_at = '2026-01-01 12:00:00' WHERE id = ?").run(nodeId);
      await pumpWith(true).tick();
      expect(hop.calls.length).toBe(stale ? 0 : 1);
      expect(returned.length).toBe(stale ? 1 : 0);
    });
    it("does not carry a stale unbound member alongside a current grouped message", async () => {
      send("new"); send("old");
      db.prepare("UPDATE nodes SET created_at = '2026-01-01 12:00:00' WHERE id = ?").run(nodeId);
      db.prepare("UPDATE outbox_entries SET occupant_generation = NULL, target_node_id = NULL, target_node_recorded = 0, message_group = 'group', ts_dispatched = ? WHERE outbox_id = ?")
        .run("2026-01-01T12:00:01.000Z", "new");
      db.prepare("UPDATE outbox_entries SET occupant_generation = NULL, target_node_id = NULL, target_node_recorded = 0, message_group = 'group', ts_dispatched = ? WHERE outbox_id = ?")
        .run("2026-01-01T11:59:59.000Z", "old");
      await pumpWith(true).tick();
      expect(hop.calls.flatMap((call) => call.ids)).toEqual(["new"]);
      expect(returned.map((item) => item.id)).toEqual(["old"]);
      // The stale member is returned as a replaced target, not as a gone seat: the seat is live, only the old row's node is not.
      expect(row(db, "old")).toMatchObject({ message_state: "undeliverable", ack_evidence: "target_replaced" });
    });
    it("routes a stale grouped member through retired settlement before the successor gate", async () => {
      send("new-group"); send("old-group");
      db.prepare("UPDATE nodes SET created_at = '2026-01-01 12:00:00' WHERE id = ?").run(nodeId);
      db.prepare("UPDATE outbox_entries SET occupant_generation = NULL, target_node_id = NULL, target_node_recorded = 0, message_group = 'group', ts_dispatched = ? WHERE outbox_id = ?")
        .run("2026-01-01T12:00:01.000Z", "new-group");
      db.prepare("UPDATE outbox_entries SET occupant_generation = NULL, target_node_id = NULL, target_node_recorded = 0, message_group = 'group', ts_dispatched = ? WHERE outbox_id = ?")
        .run("2026-01-01T11:59:59.000Z", "old-group");
      const settle = vi.fn((message: Parameters<RetiredTargetHandler["settle"]>[0]) => message.id === "old-group" ? "hold" as const : "fallback" as const);
      const lookup = vi.spyOn(gate, "lookup");
      await pumpWith(true, hop, { settle, cancel: () => false, receive: () => false, sweep: () => undefined }).tick();
      expect(settle.mock.calls.map(([message]) => message.id)).toContain("old-group");
      expect(lookup.mock.calls.map((call) => call[1])).not.toContain("old-group");
      expect(hop.calls).toEqual([]);
    });
    it("a seat the live rig had and removed is refused at send with the removed-seat reason, queuing nothing (workspaces-k5id)", async () => {
      // The archived twins also hold sessions under this name, as in the live database, so the name resolves to an archived node.
      for (const archived of db.prepare("SELECT n.id AS id FROM nodes n JOIN rigs r ON r.id = n.rig_id WHERE r.archived_at IS NOT NULL AND n.logical_id = 'verify.ops'").all() as { id: string }[]) registry.registerSession(mintNodeId(archived.id), mintSessionName(SEAT));
      removeSeat();
      const res = await route()(SEAT);
      expect(res.status).toBe(404);
      expect(((await res.json()) as { error: string }).error).toContain(`seat ${SEAT} was removed from rig eztrack`);
      expect(outboxRows()).toBe(0);
    });
  });

  describe("a schema with no event log", () => {
    it("reads as 'the rig never had the seat' instead of throwing (a curated schema keeps no history)", () => {
      const bare = createDb();  // no migrations: no events table
      try { expect(rigHadSeat(bare, mintRigId("r1"), "dev@r")).toBe(false); } finally { bare.close(); }
    });
  });

  describe("rig remove", () => {
    it("reports the messages still waiting for the seat it removed, and does not close them", async () => {
      send("m1"); send("m2");
      db.prepare("UPDATE outbox_entries SET message_state = 'received' WHERE outbox_id = 'm2'").run();
      const result = await lifecycle.removeNode(mintRigId(liveRigId), "verify.ops");
      expect(result).toMatchObject({ ok: true, pendingMessageIds: ["m1"], reroutedQitemIds: [] });
      expect(row(db, "m1")).toMatchObject({ message_state: "accepted", message_closed_reason: null });
    });
    it("finds them by the seat's logical address when the node has no session row, and by its session name when that differs", async () => {
      const bare = rigs.addNode(mintRigId(liveRigId), mintLogicalId("dev.bare"), { runtime: "codex" });
      accept({ messageClass: "content", id: messageId("b1"), seat: "dev-bare@eztrack", sender: "exec-cos@eztrack", body: "x" });
      expect(await lifecycle.removeNode(mintRigId(liveRigId), bare.id)).toMatchObject({ ok: true, pendingMessageIds: ["b1"] });
      const named = rigs.addNode(mintRigId(liveRigId), mintLogicalId("dev.named"), { runtime: "codex" });
      registry.registerSession(named.id, mintSessionName("dev-alias@eztrack"));
      accept({ messageClass: "content", id: messageId("n1"), seat: "dev-alias@eztrack", sender: "exec-cos@eztrack", body: "x" });
      expect(await lifecycle.removeNode(mintRigId(liveRigId), named.id)).toMatchObject({ ok: true, pendingMessageIds: ["n1"] });
    });
    it("reports held messages separately and returns both held and open messages on the next pump pass (workspaces-k5id)", async () => {
      new OutboxHandler(db).retain({ messageClass: "content", outboxId: "h1", senderSession: "exec-cos@eztrack", destinationSession: SEAT, body: "held" }, { nodeId: mintNodeId(nodeId), session: SEAT, occupant: first, pane: null });
      new OutboxHandler(db).retain({ messageClass: "content", outboxId: "h2", senderSession: "exec-cos@eztrack", destinationSession: SEAT, body: "released" }, { nodeId: mintNodeId(nodeId), session: SEAT, occupant: first, pane: null });
      db.prepare("UPDATE outbox_entries SET message_hold_released_at = '2026-11-03T09:00:00.000Z' WHERE outbox_id = 'h2'").run();  // the guard let it go: not held any more
      new OutboxHandler(db).retain({ messageClass: "content", outboxId: "h3", senderSession: "exec-cos@eztrack", destinationSession: SEAT, body: "/compact" }, { nodeId: mintNodeId(nodeId), session: SEAT, occupant: first, pane: null });
      db.prepare("UPDATE outbox_entries SET class = 'command' WHERE outbox_id = 'h3'").run();  // a command is the guard owner's own, not a message
      send("m1");
      const result = await lifecycle.removeNode(mintRigId(liveRigId), "verify.ops");
      expect(result).toMatchObject({ ok: true, pendingMessageIds: ["m1"], heldMessageIds: ["h1"] });
      await pumpWith(true).tick();
      expect(returned.map((item) => item.id).sort()).toEqual(["h1", "m1"]);
      expect(returned.every((item) => item.reason === `seat ${SEAT} was removed from rig eztrack`)).toBe(true);
      expect(row(db, "h1")).toMatchObject({ message_state: "undeliverable", ack_evidence: "seat_gone" });
      expect(row(db, "m1")).toMatchObject({ message_state: "undeliverable", ack_evidence: "seat_gone" });
    });
    it("reports none when nothing waits", async () => {
      const result = await lifecycle.removeNode(mintRigId(liveRigId), "verify.ops");
      expect(result).toMatchObject({ ok: true, pendingMessageIds: [] });
    });
  });

  // OF-211: `rig shrink` deletes its pod's nodes through removeNode, so it leaves their messages vacant exactly as `rig remove` does, and said nothing of them.
  // `rig release --delete` is a different path (it deletes the rig's record, not nodes through removeNode): a deleted rig has no seat for a successor, so
  // its open messages go back to their senders. Both now report the ids; the wording of what happens next is the CLI's (remove-pending-messages.test.ts).
  // Deployed entrypoints: routes/rigs.ts `DELETE /:rigId/pods/:podRef` -> RigLifecycleService.shrinkPod, `POST /:id/release` -> releaseRig.
  describe("rig shrink", () => {
    const POD_SEATS = ["dev-a@eztrack", "dev-b@eztrack"];
    const shrinkFixture = () => {
      const pod = new SqlitePodRepository(db).createPod(mintRigId(liveRigId), "crew", "Crew");
      for (const member of ["a", "b"]) {
        const node = rigs.addNode(mintRigId(liveRigId), mintLogicalId(`dev.${member}`), { runtime: "codex", podId: pod.id });
        // What the launch left in the event log (the removal itself is written by shrinkPod, through removeNode).
        db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, 'node.launched', ?)").run(liveRigId, node.id, JSON.stringify({ type: "node.launched", rigId: liveRigId, nodeId: node.id, logicalId: `dev.${member}`, sessionName: `dev-${member}@eztrack` }));
      }
      return pod;
    };
    it("returns a bound message once a replacement appears after shrink removes its node, without typing it into the replacement", async () => {
      const pod = shrinkFixture();
      const member = db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev.a'").get() as { id: string };
      registry.registerSession(mintNodeId(member.id), mintSessionName(must(POD_SEATS[0])));
      const generation = registry.mintOccupantTenure(mintNodeId(member.id), "initial", "native-shrink").generationUuid;
      accept({ messageClass: "content", id: messageId("shrink-bound"), seat: must(POD_SEATS[0]), sender: "exec-cos@eztrack", body: "old instruction", occupantGeneration: generation });
      expect(row(db, "shrink-bound")["occupant_generation"]).toBe(generation);
      expect((await lifecycle.shrinkPod(mintRigId(liveRigId), pod.id)).ok).toBe(true);
      const replacement = rigs.addNode(mintRigId(liveRigId), mintLogicalId("dev.a"), { runtime: "codex" });
      registry.registerSession(replacement.id, mintSessionName(must(POD_SEATS[0])));
      await pumpWith(true).tick();
      expect(hop.calls).toEqual([]);
      expect(returned.map((item) => item.id)).toContain("shrink-bound");
    });
    it("reports the messages still open for every member it removed, and the next pump pass returns them at once (workspaces-k5id)", async () => {
      const pod = shrinkFixture();
      for (const [id, seat] of [["a1", must(POD_SEATS[0])], ["b1", must(POD_SEATS[1])], ["a2", must(POD_SEATS[0])]] as const) accept({ messageClass: "content", id: messageId(id), seat, sender: "exec-cos@eztrack", body: id });
      db.prepare("UPDATE outbox_entries SET message_state = 'received' WHERE outbox_id = 'a2'").run();  // delivered: not waiting
      send("keep");  // verify.ops is not in the pod
      const result = await lifecycle.shrinkPod(mintRigId(liveRigId), pod.id);
      expect(result).toMatchObject({ ok: true, status: "ok", removedLogicalIds: ["dev.a", "dev.b"], pendingMessageIds: ["a1", "b1"], heldMessageIds: [] });
      expect(row(db, "a1")).toMatchObject({ message_state: "accepted", message_closed_reason: null });
      const [removedSeat] = POD_SEATS;
      if (removedSeat === undefined) throw new Error("removed seat fixture missing");
      expect(new DbSeatDirectory(db, new SqliteSessionRecords(db)).fate(removedSeat)).toEqual({
        kind: "gone",
        reason: `seat ${removedSeat} was removed from rig eztrack`,
        removedFromRig: "eztrack",
      });
      await pumpWith(true).tick();
      expect(returned.map((item) => item.id).sort()).toEqual(["a1", "b1"]);
      expect(row(db, "a1")).toMatchObject({ message_state: "undeliverable", ack_evidence: "seat_gone" });
      expect(row(db, "b1")).toMatchObject({ message_state: "undeliverable", ack_evidence: "seat_gone" });
    });
    it("reports the messages the typing guard holds for a removed member separately", async () => {
      const pod = shrinkFixture();
      const member = db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev.a'").get() as { id: string };
      new OutboxHandler(db).retain({ messageClass: "content", outboxId: "h1", senderSession: "exec-cos@eztrack", destinationSession: must(POD_SEATS[0]), body: "held" }, { nodeId: mintNodeId(member.id), session: must(POD_SEATS[0]), occupant: first, pane: null });
      const result = await lifecycle.shrinkPod(mintRigId(liveRigId), pod.id);
      expect(result).toMatchObject({ ok: true, pendingMessageIds: [], heldMessageIds: ["h1"] });
    });
    it("a partial shrink still reports what waits for the members it did remove", async () => {
      const pod = shrinkFixture();
      const b = db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev.b'").get() as { id: string };
      registry.registerSession(mintNodeId(b.id), mintSessionName(must(POD_SEATS[1])));  // dev.b has a session its host will not kill; dev.a (removed first) has none
      accept({ messageClass: "content", id: messageId("a1"), seat: must(POD_SEATS[0]), sender: "exec-cos@eztrack", body: "a1" });
      accept({ messageClass: "content", id: messageId("b1"), seat: must(POD_SEATS[1]), sender: "exec-cos@eztrack", body: "b1" });
      const stuck = new KillRefusingHost();
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const partial = composeRigLifecycleService(composedRigRepo, { sessionRecords: new SqliteSessionRecords(db), host: fixedHostEnvironment(), db, rigRecords: new SqliteRigRecords(db, composedRigRepo), rigDirectory: new SqliteRigDirectory(db), discoveryRepo: new SqliteDiscoveryRepository(db), eventBus,
        queueRepo: composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true }), tmuxAdapter: stuck });
      const result = await partial.shrinkPod(mintRigId(liveRigId), pod.id);
      expect(result).toMatchObject({ ok: true, status: "partial", removedLogicalIds: ["dev.a"], pendingMessageIds: ["a1"], heldMessageIds: [] });
    });
    it("reports none when nothing waits", async () => {
      const pod = shrinkFixture();
      expect(await lifecycle.shrinkPod(mintRigId(liveRigId), pod.id)).toMatchObject({ ok: true, pendingMessageIds: [], heldMessageIds: [] });
    });
  });

  describe("rig down --delete", () => {
    it("returns a bound message after the rig and its node are deleted", async () => {
      send("down-bound");
      expect(row(db, "down-bound")["occupant_generation"]).toBe(first);
      db.prepare("UPDATE sessions SET status = 'exited' WHERE node_id = ?").run(nodeId);
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const sessionRecords = new SqliteSessionRecords(db);
      const snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry: registry, sessionRecords, eventBus,
        snapshotRepo: new SqliteSnapshotRepository(db), checkpointStore: new SqliteCheckpointStore(db), continuityStates: new SqliteContinuityStates(db) });
      const tmuxAdapter = new TmuxAdapter(() => Promise.reject(new Error("fixture must not access tmux")));
      const down = new RigTeardownOrchestrator({ platform: process.platform, storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles, rigRepo: rigs, rigRecords: new SqliteRigRecords(db, composedRigRepo), sessionRecords, eventBus, snapshotCapture, tmuxAdapter });
      expect(await down.teardown(mintRigId(liveRigId), { delete: true })).toMatchObject({ deleted: true });
      const replacementRig = rigs.createRig("eztrack");
      const replacement = rigs.addNode(replacementRig.id, mintLogicalId("verify.ops"), { runtime: "codex" });
      registry.registerSession(replacement.id, mintSessionName(SEAT));
      registry.mintOccupantTenure(replacement.id, "initial", "native-after-down");
      await pumpWith(true).tick();
      expect(hop.calls).toEqual([]);
      expect(returned.map((item) => item.id)).toContain("down-bound");
    });
  });

  describe("rig release --delete", () => {
    const releaseFixture = (name: string) => {
      const rig = rigs.createRig(name);
      const node = rigs.addNode(rig.id, mintLogicalId("dev.a"), { runtime: "codex" });
      const session = registry.registerSession(node.id, mintSessionName(`dev-a@${name}`));
      db.prepare("UPDATE sessions SET origin = 'claimed' WHERE id = ?").run(session.id);
      return { rig, node };
    };
    it("returns a bound message when release deletes its node", async () => {
      const { rig, node } = releaseFixture("bound-release");
      const generation = registry.mintOccupantTenure(node.id, "initial", "native-release").generationUuid;
      accept({ messageClass: "content", id: messageId("release-bound"), seat: "dev-a@bound-release", sender: "exec-cos@eztrack", body: "old instruction", occupantGeneration: generation });
      expect(row(db, "release-bound")["occupant_generation"]).toBe(generation);
      expect(await lifecycle.releaseRig(rig.id, { delete: true })).toMatchObject({ ok: true, deleted: true });
      const replacementRig = rigs.createRig("bound-release");
      const replacement = rigs.addNode(replacementRig.id, mintLogicalId("dev.a"), { runtime: "codex" });
      registry.registerSession(replacement.id, mintSessionName("dev-a@bound-release"));
      registry.mintOccupantTenure(replacement.id, "initial", "native-after-release");
      await pumpWith(true).tick();
      expect(hop.calls).toEqual([]);
      expect(returned.map((item) => item.id)).toContain("release-bound");
    });
    it("reports the messages open for the rig's seats, which go back to their senders because the rig is gone", async () => {
      const { rig } = releaseFixture("rel");
      accept({ messageClass: "content", id: messageId("r1"), seat: "dev-a@rel", sender: "exec-cos@eztrack", body: "r1" });
      const result = await lifecycle.releaseRig(rig.id, { delete: true });
      expect(result).toMatchObject({ ok: true, status: "ok", deleted: true, pendingMessageIds: ["r1"], heldMessageIds: [] });
      expect(new DbSeatDirectory(db, new SqliteSessionRecords(db)).fate("dev-a@rel")).toEqual({ kind: "gone", reason: "no seat dev-a@rel exists" });
      await pumpWith(true).tick();
      expect(returned.map((r) => r.id)).toEqual(["r1"]);
    });
    it("finds them by the seat's logical address when the node has no session row, and by its session name when that differs", async () => {
      const { rig } = releaseFixture("rel2");
      rigs.addNode(rig.id, mintLogicalId("dev.bare"), { runtime: "codex" });
      const named = rigs.addNode(rig.id, mintLogicalId("dev.named"), { runtime: "codex" });
      const s = registry.registerSession(named.id, mintSessionName("alias-n@rel2"));
      db.prepare("UPDATE sessions SET origin = 'claimed' WHERE id = ?").run(s.id);
      accept({ messageClass: "content", id: messageId("b1"), seat: "dev-bare@rel2", sender: "exec-cos@eztrack", body: "b1" });
      accept({ messageClass: "content", id: messageId("n1"), seat: "alias-n@rel2", sender: "exec-cos@eztrack", body: "n1" });
      expect(await lifecycle.releaseRig(rig.id, { delete: true })).toMatchObject({ ok: true, deleted: true, pendingMessageIds: ["b1", "n1"] });
    });
    it("reports the messages the typing guard holds for the rig's seats separately", async () => {
      const { rig, node } = releaseFixture("rel3");
      new OutboxHandler(db).retain({ messageClass: "content", outboxId: "h1", senderSession: "exec-cos@eztrack", destinationSession: "dev-a@rel3", body: "held" }, { nodeId: node.id, session: "dev-a@rel3", occupant: first, pane: null });
      expect(await lifecycle.releaseRig(rig.id, { delete: true })).toMatchObject({ ok: true, pendingMessageIds: [], heldMessageIds: ["h1"] });
    });
    it("reports none when the rig is kept (nothing is deleted, so nothing is returned)", async () => {
      const { rig } = releaseFixture("kept");
      accept({ messageClass: "content", id: messageId("k1"), seat: "dev-a@kept", sender: "exec-cos@eztrack", body: "k1" });
      expect(await lifecycle.releaseRig(rig.id)).toMatchObject({ ok: true, deleted: false, pendingMessageIds: [], heldMessageIds: [] });
    });
  });
});
