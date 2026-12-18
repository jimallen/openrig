import { clockReading } from "./helpers/clock-reading.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
// workspaces-pocg.18: the mission-control write contract holds no Database and no transaction. Its RULES are pure decisions over facts
// (mission-control-write-decisions.ts, driven here over plain facts, no database); the owning adapter (SqliteMissionControlWriteStore) applies a
// plan atomically on its own connection. Rows: the decisions' refusals and plans; atomicity in both directions (a failure after the queue write
// leaves no audit row, and a failure after the audit row leaves no queue change), for each of the three plan kinds; the same-connection guard
// at the adapter; and the domain's two files import no database.
import { parseInstant, type Instant } from "../src/domain/time-values.js";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { missionControlActionsSchema } from "../src/db/migrations/037_mission_control_actions.js";
import { queueItemSummarySchema } from "../src/db/migrations/044_queue_item_summary.js";
import { queueItemEvidenceRefSchema } from "../src/db/migrations/048_queue_item_evidence_ref.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository, type QueueItem, type QueueRepositoryDomainOptions } from "../src/domain/queue-repository.js";
import {
  composeQueueRepository,
  SqliteQueueEventJournal,
  sqliteQueuePorts,
  type ComposedQueueRepository,
} from "../src/adapters/sqlite-queue-ports.js";
import { MissionControlActionLog, MissionControlActionLogError, type MissionControlActionStore } from "../src/domain/mission-control/mission-control-action-log.js";
import { MissionControlWriteContract, MissionControlWriteContractError, type MissionControlWriteStore } from "../src/domain/mission-control/mission-control-write-contract.js";
import { decideAnnotation, decideClosure, decideResolution } from "../src/domain/mission-control/mission-control-write-decisions.js";
import type { QitemId } from "../src/domain/qitem-id.js";
import { SqliteMissionControlActionStore } from "../src/adapters/sqlite-mission-control-action-store.js";
import { bindSqliteConnection } from "../src/adapters/sqlite-connection-identity.js";
import { SqliteMissionControlWriteStore } from "../src/adapters/sqlite-mission-control-write-store.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { must } from "./helpers/must.js";

const DAEMON = resolve(import.meta.dirname, "..");

/** A queue that records what the write adapter asked it to stage as the successor's wake intent. */
class StagingSpyQueue extends QueueRepository {
  private readonly backingDb: Database.Database;
  readonly staged: Parameters<QueueRepository["stageWakeIntent"]>[] = [];
  constructor(backingDb: Database.Database, eventBus: EventBus, opts?: Partial<QueueRepositoryDomainOptions>) {
    super(new SqliteQueueEventJournal(backingDb, eventBus), sqliteQueuePorts(backingDb), { ...opts, clock: opts?.clock ?? queueClock(() => Date.now()), monotonicClock: opts?.monotonicClock ?? nodeMonotonicClock });
    this.backingDb = backingDb;
  }
  sharesConnectionWith(handle: unknown): boolean {
    return handle === this.backingDb;
  }
  isConnectionSharedBy(collaborator: { sharesConnectionWith(handle: unknown): boolean }): boolean {
    return collaborator.sharesConnectionWith(this.backingDb);
  }
  override stageWakeIntent(...args: Parameters<QueueRepository["stageWakeIntent"]>): void {
    this.staged.push(args);
    super.stageWakeIntent(...args);
  }
}

/**
 * A store that lets a concurrent writer move the source qitem once, after the contract has started the verb and before the store's own transaction
 * opens: the window in which a plan made from an earlier read would be stale (verify-sec's interleaving, workspaces-pocg.18 FAIL 1).
 */
function interleaving(inner: MissionControlWriteStore, move: () => void): MissionControlWriteStore {
  let moved = 0;
  const once = (): void => { if (moved++ === 0) move(); };
  return {
    applyClosure: (...a) => { once(); return inner.applyClosure(...a); },
    applyAnnotation: (...a) => { once(); return inner.applyAnnotation(...a); },
    applyResolution: (...a) => { once(); return inner.applyResolution(...a); },
  };
}

function withExecutedEventInsertTrigger<T>(db: Database.Database, run: () => Promise<T>): Promise<T> {
  db.exec(`
    CREATE TEMP TRIGGER fail_mc_action_executed
    BEFORE INSERT ON events
    WHEN NEW.type = 'mission_control.action_executed'
    BEGIN
      SELECT RAISE(ABORT, 'event persistence failed');
    END;
  `);
  return run().finally(() => {
    db.exec(`DROP TRIGGER IF EXISTS temp.fail_mc_action_executed;`);
  });
}

async function withMoveBeforeTransaction<T>(db: Database.Database, move: () => void, run: () => Promise<T>): Promise<T> {
  let moved = false;
  const original = db.transaction.bind(db);
  const spy = vi.spyOn(db, "transaction").mockImplementation((fn) => {
    if (!moved) {
      moved = true;
      move();
    }
    return original(fn);
  });
  try {
    return await run();
  } finally {
    spy.mockRestore();
  }
}

function collectIdentifiersAndCalls(filePath: string): { identifiers: Set<string>; calls: Map<string, number> } {
  const sourceText = readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const identifiers: Set<string> = new Set();
  const calls: Map<string, number> = new Map();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) identifiers.add(node.text);
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const name = ts.isIdentifier(expr)
        ? expr.text
        : ts.isPropertyAccessExpression(expr)
          ? expr.name.text
          : null;
      if (name) calls.set(name, (calls.get(name) ?? 0) + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { identifiers, calls };
}

describe("workspaces-pocg.18: the write contract over the adapter", () => {
  let db: Database.Database;
  const otherDbs: Database.Database[] = [];
  let bus: EventBus;
  let queueRepo: StagingSpyQueue;
  let actionStore: SqliteMissionControlActionStore;

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, missionControlActionsSchema, queueItemSummarySchema, queueItemEvidenceRefSchema]);
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
    bus = new EventBus(new SqliteRigEventLog(db));
    queueRepo = new StagingSpyQueue(db, bus, { validateRig: () => true });
    actionStore = new SqliteMissionControlActionStore(db);
  });
  afterEach(() => {
    for (const other of otherDbs.splice(0)) other.close();
    db.close();
  });
  const SCHEMAS = [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, missionControlActionsSchema, queueItemSummarySchema, queueItemEvidenceRefSchema];
  function anotherConnection(): Database.Database {
    const other = createDb();
    migrate(other, SCHEMAS);
    otherDbs.push(other);
    return other;
  }

  const contractWith = (over: { eventBus?: EventBus; store?: MissionControlActionStore } = {}): MissionControlWriteContract =>
    new MissionControlWriteContract({ clock: clockReading(() => new Date()),
      store: new SqliteMissionControlWriteStore({ db, eventBus: over.eventBus ?? bus, queueRepo, actionLog: new MissionControlActionLog(over.store ?? actionStore) }),
      queueRepo,
    });

  async function pending(): Promise<QueueItem> {
    const created = await queueRepo.create({
      sourceSession: "src@rig", destinationSession: "dst@rig", body: "test work", tier: "human-gate",
      summary: "test summary", evidenceRef: "proof/test-evidence.md", nudge: false,
    });
    const item = queueRepo.getById(created.qitemId);
    if (!item) throw new Error("seed missing");
    return item;
  }
  async function parked(): Promise<QueueItem> {
    const created = await queueRepo.create({ sourceSession: "orch@rig", destinationSession: "driver@rig", body: "build", nudge: false });
    queueRepo.claim({ qitemId: created.qitemId, destinationSession: "driver@rig" });
    queueRepo.update({ qitemId: created.qitemId, actorSession: "driver@rig", state: "blocked", blockedOn: "human-review@kernel", summary: "Which rule?", evidenceRef: "x/OPTIONS.md" });
    const item = queueRepo.getById(created.qitemId);
    if (!item) throw new Error("seed missing");
    return item;
  }
  const count = (table: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  const evaluatedAt = (): Instant => parseInstant("2026-11-23T12:00:00.000Z");

  describe("the decisions, over facts alone (no database)", () => {
    it("closure refusals: the qitem is missing, terminal, or a route/handoff names no destination, in the contract's order and words", async () => {
      const item = await pending();
      const input = { verb: "approve" as const, qitemId: item.qitemId, actorSession: "human@r" };
      expect(decideClosure({ input, source: null, evaluatedAt: evaluatedAt() })).toEqual({ ok: false, refusal: { code: "qitem_not_found", message: `qitem ${item.qitemId} not found`, details: { qitemId: item.qitemId } } });
      const done = decideClosure({ input, source: { ...item, state: "done" }, evaluatedAt: evaluatedAt() });
      expect(done).toMatchObject({ ok: false, refusal: { code: "qitem_already_terminal", details: { qitemId: item.qitemId, state: "done" } } });
      const handoff = decideClosure({ input: { ...input, verb: "handoff" }, source: item, evaluatedAt: evaluatedAt() });
      expect(handoff).toEqual({ ok: false, refusal: { code: "destination_required", message: "verb=handoff requires destinationSession", details: { verb: "handoff" } } });
    });

    it("each closing verb maps to its closure, and a refusal needs no time", async () => {
      const item = await pending();
      const base = { qitemId: item.qitemId, actorSession: "human@r" };
      expect(decideClosure({ input: { ...base, verb: "approve" }, source: null, evaluatedAt: parseInstant("2026-11-23T00:00:00.000Z") }).ok).toBe(false);
      const closing = (verb: "approve" | "deny" | "drop" | "hold", reason?: string) => {
        const decision = decideClosure({ input: { ...base, verb, reason }, source: item, evaluatedAt: evaluatedAt() });
        if (!decision.ok) throw new Error("refused");
        return decision.plan.close;
      };
      expect(closing("approve")).toMatchObject({ state: "done", closureReason: "no-follow-on", closureTarget: undefined, transitionNote: "mission-control:approve" });
      expect(closing("deny")).toMatchObject({ state: "done", closureReason: "denied", closureTarget: "operator denied" });
      expect(closing("drop", "stale")).toMatchObject({ state: "done", closureReason: "canceled", closureTarget: "stale", transitionNote: "mission-control:drop (stale)" });
      expect(closing("hold", "wait")).toMatchObject({ state: "blocked", closureReason: "blocked_on", closureTarget: "wait", blockedOn: "wait" });
    });

    it("route and handoff plan the successor from the source: body default, tags, chain of record, the actor and provenance for the wake intent", async () => {
      const item = await pending();
      const decision = decideClosure({
        input: { verb: "handoff", qitemId: item.qitemId, actorSession: "human@r", destinationSession: "next@rig", identityProvenance: "transport:v1", notify: false },
        source: item, evaluatedAt: evaluatedAt(),
      });
      if (!decision.ok) throw new Error("refused");
      const { plan } = decision;
      expect(plan.close).toMatchObject({ state: "handed-off", closureReason: "handed_off_to", closureTarget: "next@rig", handedOffTo: "next@rig" });
      expect(plan.successor).toMatchObject({
        actorSession: "human@r", identityProvenance: "transport:v1",
        create: { sourceSession: "human@r", destinationSession: "next@rig", body: item.body, tags: ["mission-control:handoff"], chainOfRecord: [item.qitemId], nudge: false },
      });
      const approve = decideClosure({ input: { verb: "approve", qitemId: item.qitemId, actorSession: "human@r" }, source: item, evaluatedAt: evaluatedAt() });
      expect(approve.ok && approve.plan.successor).toBeNull();
    });

    it("the audit row is built from the before snapshot and the qitem as read back, with the era stamp", async () => {
      const item = await pending();
      const decision = decideClosure({ input: { verb: "deny", qitemId: item.qitemId, actorSession: "human@r", reason: "no", identityProvenance: "transport:v1" }, source: item, evaluatedAt: evaluatedAt() });
      if (!decision.ok) throw new Error("refused");
      const closed: QueueItem = { ...item, state: "done", closureReason: "denied" };
      const record = decision.plan.record(closed);
      expect(record).toMatchObject({ actionVerb: "deny", actedAt: evaluatedAt(), reason: "no", identityProvenance: "transport:v1", notifyAttempted: false });
      expect(record.beforeState).toMatchObject({ qitemId: item.qitemId, state: item.state });
      expect(record.afterState).toMatchObject({ state: "done", closureReason: "denied" });
      expect(decision.plan.record(null).afterState).toBeNull();
      expect(decision.plan.executed("A1")).toEqual({ type: "mission_control.action_executed", actionId: "A1", actionVerb: "deny", qitemId: item.qitemId, actorSession: "human@r" });
    });

    it("annotate needs its text first, then a live qitem; resolve needs a decision, a qitem, and a leg-1 park", async () => {
      const item = await pending();
      const note = { verb: "annotate" as const, qitemId: item.qitemId, actorSession: "human@r" };
      expect(decideAnnotation({ input: note, source: item, evaluatedAt: evaluatedAt() })).toMatchObject({ ok: false, refusal: { code: "annotation_required" } });
      expect(decideAnnotation({ input: { ...note, annotation: "n" }, source: null, evaluatedAt: evaluatedAt() })).toMatchObject({ ok: false, refusal: { code: "qitem_not_found" } });
      const ok = decideAnnotation({ input: { ...note, annotation: "n" }, source: item, evaluatedAt: evaluatedAt() });
      expect(ok.ok && ok.plan.record).toMatchObject({ actionVerb: "annotate", annotation: "n", actedAt: evaluatedAt() });

      const resolve = { verb: "resolve" as const, qitemId: item.qitemId, actorSession: "human@r" };
      expect(decideResolution({ input: { ...resolve, decision: "  " }, source: item, evaluatedAt: evaluatedAt() })).toMatchObject({ ok: false, refusal: { code: "decision_required" } });
      expect(decideResolution({ input: { ...resolve, decision: "go" }, source: null, evaluatedAt: evaluatedAt() })).toMatchObject({ ok: false, refusal: { code: "qitem_not_found" } });
      const notParked = decideResolution({ input: { ...resolve, decision: "go" }, source: item, evaluatedAt: evaluatedAt() });
      expect(notParked).toMatchObject({ ok: false, refusal: { code: "qitem_not_leg1_parked", details: { qitemId: item.qitemId, state: item.state } } });
      const park = await parked();
      const parkedDecision = decideResolution({ input: { ...resolve, qitemId: park.qitemId, decision: " go " }, source: park, evaluatedAt: evaluatedAt() });
      if (!parkedDecision.ok) throw new Error("refused");
      expect(parkedDecision.plan.decision).toBe("go");
      expect(parkedDecision.plan.unpark).toMatchObject({ state: "in-progress", transitionNote: "go", ownerNotificationKind: "human-decision-resolved" });
    });
  });

  describe("atomicity, in both directions, for each plan kind", () => {
    const failingStore = (): MissionControlActionStore => {
      const store: MissionControlActionStore = {
        append: () => { throw new Error("audit append failed"); },
        listRecent: (limit) => actionStore.listRecent(limit),
        listForQitem: (id: QitemId, limit) => actionStore.listForQitem(id, limit),
        listForActor: (actor, limit) => actionStore.listForActor(actor, limit),
        countAll: () => actionStore.countAll(),
      };
      bindSqliteConnection(store, db);
      return store;
    };
    const snapshot = () => ({ queue: count("queue_items"), transitions: count("queue_transitions"), events: count("events"), actions: count("mission_control_actions") });

    it("a failure AFTER the queue write (the audit append) leaves the qitem, its transitions, the successor and the events untouched", async () => {
      const item = await pending();
      const before = snapshot();
      await expect(contractWith({ store: failingStore() }).act({ verb: "handoff", qitemId: item.qitemId, actorSession: "human@r", destinationSession: "next@rig" })).rejects.toThrow("audit append failed");
      expect(snapshot()).toEqual(before);
      expect(queueRepo.getById(item.qitemId)?.state).toBe(item.state);
    });

    it("a failure AFTER the audit row (the verb's event) leaves no audit row and no queue change", async () => {
      const item = await pending();
      const before = snapshot();
      await withExecutedEventInsertTrigger(db, async () => {
        await expect(contractWith().act({ verb: "approve", qitemId: item.qitemId, actorSession: "human@r" })).rejects.toThrow("event persistence failed");
      });
      expect(snapshot()).toEqual(before);
      expect(queueRepo.getById(item.qitemId)?.state).toBe(item.state);
    });

    it("W1: a terminal close whose successor's wake intent was never staged rolls the whole act back", async () => {
      class UnstagedQueue extends StagingSpyQueue {
        override stageWakeIntent(): void { /* the wake intent is never written */ }
      }
      const unstaged = new UnstagedQueue(db, bus, { validateRig: () => true });
      const item = await pending();
      const before = snapshot();
      const contract = new MissionControlWriteContract({ clock: clockReading(() => new Date()),
        store: new SqliteMissionControlWriteStore({ db, eventBus: bus, queueRepo: unstaged, actionLog: new MissionControlActionLog(actionStore) }),
        queueRepo: unstaged,
      });
      await expect(contract.act({ verb: "handoff", qitemId: item.qitemId, actorSession: "human@r", destinationSession: "next@rig" })).rejects.toThrow();
      expect(snapshot()).toEqual(before);
      expect(queueRepo.getById(item.qitemId)?.state).toBe(item.state);
    });

    it("annotate: a failure after its audit row rolls the row back", async () => {
      const item = await pending();
      const before = snapshot();
      await withExecutedEventInsertTrigger(db, async () => {
        await expect(contractWith().act({ verb: "annotate", qitemId: item.qitemId, actorSession: "human@r", annotation: "note" })).rejects.toThrow("event persistence failed");
      });
      expect(snapshot()).toEqual(before);
    });

    it("resolve: a failure after the unpark and its audit row rolls both back, and a failing audit append rolls the unpark back", async () => {
      const park = await parked();
      const before = snapshot();
      await withExecutedEventInsertTrigger(db, async () => {
        await expect(contractWith().act({ verb: "resolve", qitemId: park.qitemId, actorSession: "human@r", decision: "go", notify: false })).rejects.toThrow("event persistence failed");
      });
      expect(snapshot()).toEqual(before);
      expect(queueRepo.getById(park.qitemId)?.state).toBe("blocked");
      await expect(contractWith({ store: failingStore() }).act({ verb: "resolve", qitemId: park.qitemId, actorSession: "human@r", decision: "go", notify: false })).rejects.toThrow("audit append failed");
      expect(snapshot()).toEqual(before);
      expect(queueRepo.getById(park.qitemId)?.state).toBe("blocked");
    });

    it("the control: the same verbs commit all of it when nothing fails (queue change, audit row, event, one transaction's worth)", async () => {
      const item = await pending();
      const before = snapshot();
      const result = await contractWith().act({ verb: "handoff", qitemId: item.qitemId, actorSession: "human@r", destinationSession: "next@rig", notify: false });
      expect(queueRepo.getById(item.qitemId)?.state).toBe("handed-off");
      expect(result.createdQitemId).not.toBeNull();
      const after = snapshot();
      expect(after.queue).toBe(before.queue + 1);
      expect(after.actions).toBe(before.actions + 1);
      expect(after.events).toBeGreaterThan(before.events);
      const audit = actionStore.listForQitem(item.qitemId, 5)[0];
      expect(audit?.afterState).toMatchObject({ state: "handed-off" });
      expect(audit?.beforeState).toMatchObject({ state: item.state });
    });
  });

  describe("a true decider: the adapter reads the facts inside its own transaction (verify-sec FAIL 1; red at 8b4e72007, the state verify-sec reviewed)", () => {
    const storeOn = (): SqliteMissionControlWriteStore => new SqliteMissionControlWriteStore({ db, eventBus: bus, queueRepo, actionLog: new MissionControlActionLog(actionStore) });
    const contractMoving = (move: () => void): MissionControlWriteContract => new MissionControlWriteContract({ clock: clockReading(() => new Date()), store: interleaving(storeOn(), move), queueRepo });
    const snapshot = () => ({ queue: count("queue_items"), transitions: count("queue_transitions"), events: count("events"), actions: count("mission_control_actions") });

    it("a closing verb records the TRUE before-state when the source moved after the contract began (it used to record the stale one)", async () => {
      const item = await pending();
      let ran = 0;
      const contract = contractMoving(() => { ran++; queueRepo.claim({ qitemId: item.qitemId, destinationSession: "dst@rig" }); });
      await contract.act({ verb: "approve", qitemId: item.qitemId, actorSession: "human@r" });
      expect(ran).toBe(1);
      expect(item.state).toBe("pending");
      const audit = actionStore.listForQitem(item.qitemId, 5)[0];
      expect(audit?.beforeState).toMatchObject({ state: "in-progress" });
      expect(audit?.afterState).toMatchObject({ state: "done" });
    });

    it("the time is read ONCE per apply, inside the transaction, and handed to the decision as a value (CoS ruling 00:28Z; a refusal reads it too)", async () => {
      const item = await pending();
      const store = storeOn();
      const open: boolean[] = [];
      const reads: string[] = [];
      const clock = (): Instant => { open.push(db.inTransaction); reads.push("t"); return parseInstant("2026-11-24T00:00:00.000Z"); };
      const annotated = store.applyAnnotation({ verb: "annotate", qitemId: item.qitemId, actorSession: "human@r", annotation: "n" }, clockReading(clock));
      expect(annotated.ok && annotated.applied.evaluatedAt).toBe("2026-11-24T00:00:00.000Z");
      const closure = store.applyClosure({ verb: "approve", qitemId: item.qitemId, actorSession: "human@r" }, clockReading(clock));
      expect(closure.ok && closure.applied.evaluatedAt).toBe("2026-11-24T00:00:00.000Z");
      const refused = store.applyClosure({ verb: "approve", qitemId: item.qitemId, actorSession: "human@r" }, clockReading(clock));
      expect(refused.ok).toBe(false);
      const resolved = store.applyResolution({ verb: "resolve", qitemId: item.qitemId, actorSession: "human@r", decision: "go" }, clockReading(clock));
      expect(resolved.ok).toBe(false);
      expect(reads).toHaveLength(4);
      expect(open).toEqual([true, true, true, true]);
    });

    it("annotate records the TRUE state when the source moved in that window", async () => {
      const item = await pending();
      const contract = contractMoving(() => { queueRepo.claim({ qitemId: item.qitemId, destinationSession: "dst@rig" }); });
      await contract.act({ verb: "annotate", qitemId: item.qitemId, actorSession: "human@r", annotation: "note" });
      const audit = actionStore.listForQitem(item.qitemId, 5)[0];
      expect(audit?.beforeState).toMatchObject({ state: "in-progress" });
      expect(audit?.afterState).toMatchObject({ state: "in-progress" });
    });

    it("a source that became terminal in that window is REFUSED on the true facts, and nothing is written", async () => {
      const item = await pending();
      const contract = contractMoving(() => {
        queueRepo.claim({ qitemId: item.qitemId, destinationSession: "dst@rig" });
        queueRepo.update({ qitemId: item.qitemId, actorSession: "dst@rig", state: "done", closureReason: "no-follow-on" });
      });
      const refusal = await contract.act({ verb: "approve", qitemId: item.qitemId, actorSession: "human@r" }).catch((e: unknown) => e);
      expect(refusal).toBeInstanceOf(MissionControlWriteContractError);
      expect(refusal).toMatchObject({ code: "qitem_already_terminal", details: { state: "done" } });
      expect(actionStore.listForQitem(item.qitemId, 5)).toEqual([]);
      expect(snapshot().actions).toBe(0);
    });

    it("resolve of an item that someone else already resolved in that window is REFUSED as no longer parked, and nothing is written", async () => {
      const park = await parked();
      const contract = contractMoving(() => { queueRepo.update({ qitemId: park.qitemId, actorSession: "human@r", state: "in-progress", transitionNote: "someone else" }); });
      const refusal = await contract.act({ verb: "resolve", qitemId: park.qitemId, actorSession: "human@r", decision: "go", notify: false }).catch((e: unknown) => e);
      expect(refusal).toBeInstanceOf(MissionControlWriteContractError);
      expect(refusal).toMatchObject({ code: "qitem_not_leg1_parked", details: { state: "in-progress" } });
      expect(actionStore.listForQitem(park.qitemId, 5)).toEqual([]);
    });

    it("a read made before the store's transaction would go stale: with the source moved right as db.transaction opens, closure, annotate, and resolve still act on the true facts", async () => {
      const item = await pending();
      await withMoveBeforeTransaction(
        db,
        () => { queueRepo.claim({ qitemId: item.qitemId, destinationSession: "dst@rig" }); },
        () => contractWith().act({ verb: "approve", qitemId: item.qitemId, actorSession: "human@r" }),
      );
      expect(actionStore.listForQitem(item.qitemId, 5)[0]?.beforeState).toMatchObject({ state: "in-progress" });

      const annotateItem = await pending();
      await withMoveBeforeTransaction(
        db,
        () => { queueRepo.claim({ qitemId: annotateItem.qitemId, destinationSession: "dst@rig" }); },
        () => contractWith().act({ verb: "annotate", qitemId: annotateItem.qitemId, actorSession: "human@r", annotation: "fresh-read" }),
      );
      expect(actionStore.listForQitem(annotateItem.qitemId, 5)[0]?.beforeState).toMatchObject({ state: "in-progress" });

      const park = await parked();
      const refusal = await withMoveBeforeTransaction(
        db,
        () => { queueRepo.update({ qitemId: park.qitemId, actorSession: "human@r", state: "in-progress", transitionNote: "someone else" }); },
        () => contractWith().act({ verb: "resolve", qitemId: park.qitemId, actorSession: "human@r", decision: "go", notify: false }).catch((e: unknown) => e),
      );
      expect(refusal).toMatchObject({ code: "qitem_not_leg1_parked", details: { state: "in-progress" } });
    });

    it("structurally, each apply method reads the source only after its db.transaction has opened", () => {
      const text = readFileSync(join(DAEMON, "src/adapters/sqlite-mission-control-write-store.ts"), "utf8");
      const body = (name: string, next: string | null): string => text.slice(text.indexOf(`  ${name}(`), next ? text.indexOf(`  ${next}(`) : undefined);
      const methods: [string, string | null, string][] = [["applyClosure", "applyAnnotation", ".transaction("], ["applyAnnotation", "applyResolution", ".transaction("], ["applyResolution", null, ".transaction("]];
      for (const [name, next, opener] of methods) {
        const code = body(name, next);
        expect(code.length, name).toBeGreaterThan(100);
        const open = code.indexOf(opener);
        const read = code.indexOf("getById(input.qitemId)");
        expect(open, `${name} opens a transaction`).toBeGreaterThan(-1);
        expect(read, `${name} reads the source`).toBeGreaterThan(open);
      }
    });

    it("the control: with no concurrent move the same verbs record the state they found and commit (the interleaver alone changes nothing)", async () => {
      const item = await pending();
      await contractMoving(() => undefined).act({ verb: "approve", qitemId: item.qitemId, actorSession: "human@r" });
      expect(actionStore.listForQitem(item.qitemId, 5)[0]?.beforeState).toMatchObject({ state: "pending" });
    });
  });

  describe("same-connection guards at construction (verify-sec FAIL 2; red at 8b4e72007, the state verify-sec reviewed)", () => {
    const build = (deps: { eventBus?: EventBus; queueRepo?: ComposedQueueRepository }): SqliteMissionControlWriteStore =>
      new SqliteMissionControlWriteStore({ db, eventBus: deps.eventBus ?? bus, queueRepo: deps.queueRepo ?? queueRepo, actionLog: new MissionControlActionLog(actionStore) });

    it("an event bus on another connection is refused at construction, with its own code, before any verb can run", () => {
      const refused = (() => { try { build({ eventBus: (() => { const other = anotherConnection(); return new EventBus(new SqliteRigEventLog(other)); })() }); return null; } catch (e) { return e; } })();
      expect(refused).toBeInstanceOf(MissionControlWriteContractError);
      expect(refused).toMatchObject({ code: "event_bus_other_connection", details: { storeConnection: "deps.db" } });
      expect((refused as Error).message).toContain("the event bus persists through a different database connection");
    });

    it("a queue repository on another connection is refused at construction too", () => {
      const other = anotherConnection();
      const stray = composeQueueRepository(other, new EventBus(new SqliteRigEventLog(other)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
      const refused = (() => { try { build({ queueRepo: stray }); return null; } catch (e) { return e; } })();
      expect(refused).toBeInstanceOf(MissionControlWriteContractError);
      expect(refused).toMatchObject({ code: "queue_other_connection" });
    });

    it("the control: an event bus and a queue repository on the store's own connection construct", () => {
      expect(() => build({})).not.toThrow();
    });
  });

  describe("what crosses the port", () => {
    it("the successor's wake intent is staged for the successor, from the actor, to the destination, with the era stamp and the nudge choice", async () => {
      const item = await pending();
      const result = await contractWith().act({ verb: "handoff", qitemId: item.qitemId, actorSession: "human@r", destinationSession: "next@rig", identityProvenance: "transport:v1", notify: false });
      expect(queueRepo.staged).toEqual([[result.createdQitemId, "human@r", "next@rig", "transport:v1", false]]);
      const plain = await pending();
      await contractWith().act({ verb: "route", qitemId: plain.qitemId, actorSession: "human@r", destinationSession: "other@rig", notify: false });
      expect(queueRepo.staged[1]?.slice(1)).toEqual(["human@r", "other@rig", null, false]);
    });

    it("an audit-log refusal from the store is the contract's own error for a closing verb and for resolve, and unchanged for annotate", async () => {
      const refusing: MissionControlActionStore = {
        append: () => { throw new MissionControlActionLogError("log_refused", "the log said no", { why: "test" }); },
        listRecent: (limit) => actionStore.listRecent(limit),
        listForQitem: (id: QitemId, limit) => actionStore.listForQitem(id, limit),
        listForActor: (actor, limit) => actionStore.listForActor(actor, limit),
        countAll: () => actionStore.countAll(),
      };
      bindSqliteConnection(refusing, db);
      const item = await pending();
      const closing = await contractWith({ store: refusing }).act({ verb: "approve", qitemId: item.qitemId, actorSession: "human@r" }).catch((e: unknown) => e);
      expect(closing).toBeInstanceOf(MissionControlWriteContractError);
      expect(closing).toMatchObject({ code: "log_refused", message: "the log said no", details: { why: "test" } });
      const park = await parked();
      const resolving = await contractWith({ store: refusing }).act({ verb: "resolve", qitemId: park.qitemId, actorSession: "human@r", decision: "go", notify: false }).catch((e: unknown) => e);
      expect(resolving).toBeInstanceOf(MissionControlWriteContractError);
      expect(resolving).toMatchObject({ code: "log_refused" });
      const annotating = await contractWith({ store: refusing }).act({ verb: "annotate", qitemId: item.qitemId, actorSession: "human@r", annotation: "n" }).catch((e: unknown) => e);
      expect(annotating).toBeInstanceOf(MissionControlActionLogError);
    });
  });

  describe("the domain holds no database", () => {
    const source = (path: string): string => readFileSync(join(DAEMON, path), "utf8");
    const DOMAIN = ["src/domain/mission-control/mission-control-write-contract.ts", "src/domain/mission-control/mission-control-write-decisions.ts"];
    it("neither domain file imports a database or opens a transaction; the adapter does (positive control)", () => {
      for (const file of DOMAIN) {
        const text = source(file);
        expect(text, file).not.toMatch(/from "better-sqlite3"/);
        expect(text, file).not.toMatch(/\.transaction\(/);
        expect(text, file).not.toMatch(/\bDatabase\b/);
      }
      const adapter = source("src/adapters/sqlite-mission-control-write-store.ts");
      expect(adapter).toMatch(/from "better-sqlite3"/);
      expect(adapter).toMatch(/\.transaction\(/);
    });
  });

  describe("S29 (workspaces-pocg.9 Path A): committed-before-heard, atomic rollback with 0 notifications, seq order, and AST boundary", () => {
    const snapshot = () => ({
      queue: count("queue_items"),
      transitions: count("queue_transitions"),
      events: count("events"),
      actions: count("mission_control_actions"),
    });
    const storeOn = (): SqliteMissionControlWriteStore =>
      new SqliteMissionControlWriteStore({ db, eventBus: bus, queueRepo, actionLog: new MissionControlActionLog(actionStore) });

    it("AST boundary: adapters/sqlite-mission-control-write-store.ts invokes zero transitional EventBus seams and persists via appendEventInTransaction inside db.transaction", () => {
      const { identifiers, calls } = collectIdentifiersAndCalls(join(DAEMON, "src/adapters/sqlite-mission-control-write-store.ts"));
      for (const forbidden of ["withNotifyEnvelope", "persistWithinTransaction", "registerPersistedWithinActiveEnvelope"]) {
        expect(identifiers.has(forbidden), `forbidden seam token ${forbidden}`).toBe(false);
      }
      expect(calls.get("appendEventInTransaction") ?? 0).toBeGreaterThanOrEqual(3);
      expect(calls.get("transaction") ?? 0).toBeGreaterThanOrEqual(3);
    });

    it("INVARIANT (committed-before-heard & strict seq order): handoff, annotate, and resolve deliver every committed event once in ascending seq order after commit", async () => {
      interface Observed {
        type: string;
        seq: number;
        inTransaction: boolean;
        rowVisible: number;
        actionsVisible: number;
      }
      const seen: Observed[] = [];
      bus.subscribe((e) => {
        const row = db.prepare<[number], { n: number }>("SELECT COUNT(*) AS n FROM events WHERE seq = ?").get(e.seq);
        seen.push({
          type: e.type,
          seq: e.seq,
          inTransaction: db.inTransaction,
          rowVisible: row?.n ?? 0,
          actionsVisible: count("mission_control_actions"),
        });
      });

      const item = await pending();
      seen.length = 0;
      const handoff = await contractWith().act({
        verb: "handoff",
        qitemId: item.qitemId,
        actorSession: "human@r",
        destinationSession: "next@rig",
        notify: false,
      });
      expect(handoff.createdQitemId).not.toBeNull();
      expect(seen.map((s) => s.type)).toEqual(["queue.updated", "queue.created", "mission_control.action_executed"]);
      expect(seen.every((s) => !s.inTransaction && s.rowVisible === 1 && s.actionsVisible === 1)).toBe(true);
      expect(must(seen[0]).seq).toBeLessThan(must(seen[1]).seq);
      expect(must(seen[1]).seq).toBeLessThan(must(seen[2]).seq);

      const annotateTarget = await pending();
      seen.length = 0;
      await contractWith().act({
        verb: "annotate",
        qitemId: annotateTarget.qitemId,
        actorSession: "human@r",
        annotation: "checked",
      });
      expect(seen.map((s) => s.type)).toEqual(["mission_control.action_executed"]);
      expect(seen.every((s) => !s.inTransaction && s.rowVisible === 1 && s.actionsVisible === 2)).toBe(true);

      const park = await parked();
      seen.length = 0;
      await contractWith().act({
        verb: "resolve",
        qitemId: park.qitemId,
        actorSession: "human@r",
        decision: "proceed",
        notify: false,
      });
      expect(seen.map((s) => s.type)).toEqual(["queue.updated", "mission_control.action_executed"]);
      expect(seen.every((s) => !s.inTransaction && s.rowVisible === 1 && s.actionsVisible === 3)).toBe(true);
      expect(must(seen[0]).seq).toBeLessThan(must(seen[1]).seq);
    });

    it("INVARIANT (atomic rollback with 0 notifications): inner trigger abort on applyClosure, applyAnnotation, and applyResolution emits 0 notifications and leaves DB byte-identical", async () => {
      const seen: { type: string; inTransaction: boolean }[] = [];
      bus.subscribe((e) => seen.push({ type: e.type, inTransaction: db.inTransaction }));

      const closureItem = await pending();
      seen.length = 0;
      const beforeClosure = snapshot();
      await withExecutedEventInsertTrigger(db, async () => {
        await expect(
          contractWith().act({
            verb: "handoff",
            qitemId: closureItem.qitemId,
            actorSession: "human@r",
            destinationSession: "next@rig",
            notify: false,
          }),
        ).rejects.toThrow("event persistence failed");
      });
      await Promise.resolve();
      expect(seen).toEqual([]);
      expect(snapshot()).toEqual(beforeClosure);

      const annotateItem = await pending();
      seen.length = 0;
      const beforeAnnotate = snapshot();
      await withExecutedEventInsertTrigger(db, async () => {
        await expect(
          contractWith().act({
            verb: "annotate",
            qitemId: annotateItem.qitemId,
            actorSession: "human@r",
            annotation: "rolled-back",
          }),
        ).rejects.toThrow("event persistence failed");
      });
      await Promise.resolve();
      expect(seen).toEqual([]);
      expect(snapshot()).toEqual(beforeAnnotate);

      const park = await parked();
      seen.length = 0;
      const beforeResolve = snapshot();
      await withExecutedEventInsertTrigger(db, async () => {
        await expect(
          contractWith().act({
            verb: "resolve",
            qitemId: park.qitemId,
            actorSession: "human@r",
            decision: "rolled-back",
            notify: false,
          }),
        ).rejects.toThrow("event persistence failed");
      });
      await Promise.resolve();
      expect(seen).toEqual([]);
      expect(snapshot()).toEqual(beforeResolve);
    });

    it("INVARIANT (committed-before-heard under outer rollback): applyClosure, applyAnnotation, and applyResolution deliver 0 notifications when an outer SQLite transaction rolls back", async () => {
      const seen: { type: string; inTransaction: boolean }[] = [];
      bus.subscribe((e) => seen.push({ type: e.type, inTransaction: db.inTransaction }));
      const store = storeOn();

      const closureItem = await pending();
      seen.length = 0;
      const beforeClosure = snapshot();
      expect(() =>
        db.transaction(() => {
          const out = store.applyClosure(
            { verb: "handoff", qitemId: closureItem.qitemId, actorSession: "human@r", destinationSession: "next@rig", notify: false },
            clockReading(evaluatedAt),
          );
          expect(out.ok).toBe(true);
          throw new Error("outer-rollback");
        })(),
      ).toThrow("outer-rollback");
      await Promise.resolve();
      expect(seen).toEqual([]);
      expect(snapshot()).toEqual(beforeClosure);

      const annotateItem = await pending();
      seen.length = 0;
      const beforeAnnotate = snapshot();
      expect(() =>
        db.transaction(() => {
          const out = store.applyAnnotation(
            { verb: "annotate", qitemId: annotateItem.qitemId, actorSession: "human@r", annotation: "rolled-back" },
            clockReading(evaluatedAt),
          );
          expect(out.ok).toBe(true);
          throw new Error("outer-rollback");
        })(),
      ).toThrow("outer-rollback");
      await Promise.resolve();
      expect(seen).toEqual([]);
      expect(snapshot()).toEqual(beforeAnnotate);

      const park = await parked();
      seen.length = 0;
      const beforeResolve = snapshot();
      expect(() =>
        db.transaction(() => {
          const out = store.applyResolution(
            { verb: "resolve", qitemId: park.qitemId, actorSession: "human@r", decision: "rolled-back", notify: false },
            clockReading(evaluatedAt),
          );
          expect(out.ok).toBe(true);
          throw new Error("outer-rollback");
        })(),
      ).toThrow("outer-rollback");
      await Promise.resolve();
      expect(seen).toEqual([]);
      expect(snapshot()).toEqual(beforeResolve);
    });
  });
});
