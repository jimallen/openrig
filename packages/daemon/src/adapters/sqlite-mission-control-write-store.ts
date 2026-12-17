// The SQLite adapter of the mission-control write contract's store port (domain/mission-control/mission-control-write-contract.ts), workspaces-pocg.18.
// The contract's rules are pure decisions in the domain (mission-control-write-decisions.ts). This adapter is the decider's driver: it opens the one
// transaction on its own connection, READS the queue facts inside it, asks the pure decision for the plan or the refusal, then writes the queue
// close, the successor and its wake intent, the audit row and the event, and commits; notification is after commit. So the facts a decision is made
// on are the facts the write is made on. The domain never sees the connection or the transaction. A refusal from the audit log propagates
// unchanged (the contract translates it); a decision's refusal comes back as a value and wrote nothing.

import type { Instant } from "../domain/time-values.js";
import type Database from "better-sqlite3";
import type { EventBus } from "../domain/event-bus.js";
import type { ComposedQueueRepository } from "./sqlite-queue-ports.js";
import type { PersistedEvent } from "../domain/rig-event-types.js";
import type { MissionControlActionLog } from "../domain/mission-control/mission-control-action-log.js";
import { appendEventInTransaction, sqliteConnectionForEventBus } from "./sqlite-rig-event-log.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";
import {
  MissionControlWriteContractError,
  type AnnotationApplied,
  type ClosureApplied,
  type MissionControlOutcome,
  type MissionControlWriteStore,
  type ResolutionApplied,
} from "../domain/mission-control/mission-control-write-contract.js";
import {
  decideAnnotation,
  decideClosure,
  decideResolution,
  type MissionControlActionInput,
} from "../domain/mission-control/mission-control-write-decisions.js";

type WriteStoreEventBus = Pick<EventBus, "eventLog" | "notifySubscribers">;

interface WriteStoreDeps {
  /** The connection the transaction opens on. */
  db: Database.Database;
  eventBus: WriteStoreEventBus;
  queueRepo: ComposedQueueRepository;
  actionLog: MissionControlActionLog;
}

export class SqliteMissionControlWriteStore implements MissionControlWriteStore {
  private readonly db: Database.Database;
  private readonly eventBus: WriteStoreEventBus;
  private readonly queueRepo: ComposedQueueRepository;
  private readonly actionLog: MissionControlActionLog;

  constructor(deps: WriteStoreDeps) {
    this.db = deps.db;
    this.eventBus = deps.eventBus;
    this.queueRepo = deps.queueRepo;
    this.actionLog = deps.actionLog;
    // Same-connection guard (kept from the contract, same code and text; deleted with sharesConnectionWith at U12d): the action is appended inside the
    // transaction this adapter opens on its own connection, so an action log whose store writes through another one would append outside it (a verb
    // could commit with no audit row, or the reverse). Refuse that here.
    if (!sqliteConnectionOf(this.actionLog.actionStore).sharesConnectionWith(this.db)) {
      throw new MissionControlWriteContractError(
        "action_log_other_connection",
        "the mission-control action log writes through a different database connection than the write contract's own (deps.db); its appends would fall outside the contract's transaction",
        { contractConnection: "deps.db", actionLogConnection: "a different handle" },
      );
    }
    // Each apply method opens its own db.transaction on deps.db, persists events through appendEventInTransaction(this.db, ...), and notifies
    // eventBus after commit (draining committed rows from deps.db); queueRepo writes through its own handle inside the same transaction. Both
    // must share deps.db or rows/events would fall outside the store's transaction. Refuse both here (error codes and text pinned by same-connection-guards).
    if (!sqliteConnectionForEventBus(this.eventBus).sharesConnectionWith(this.db)) {
      throw new MissionControlWriteContractError(
        "event_bus_other_connection",
        "the event bus persists through a different database connection than the write store's own (deps.db); the verb's event and its notify envelope would fall outside the store's transaction",
        { storeConnection: "deps.db", eventBusConnection: "a different handle" },
      );
    }
    if (!this.queueRepo.sharesConnectionWith(this.db)) {
      throw new MissionControlWriteContractError(
        "queue_other_connection",
        "the queue repository writes through a different database connection than the write store's own (deps.db); the close, the successor and the wake intent would fall outside the store's transaction",
        { storeConnection: "deps.db", queueConnection: "a different handle" },
      );
    }
  }

  applyClosure(input: MissionControlActionInput, clock: () => Instant): MissionControlOutcome<ClosureApplied> {
    const persistedEvents: PersistedEvent[] = [];
    const outcome = this.db.transaction((): MissionControlOutcome<ClosureApplied> => {
      // 0. The facts, read inside this transaction, and the pure decision over them: the plan is made on what is about to be written over.
      const evaluatedAt = clock();  // the one read of the time, inside the transaction, before the decision
      const decision = decideClosure({ input, source: this.queueRepo.getById(input.qitemId), evaluatedAt });
      if (!decision.ok) return { ok: false, refusal: decision.refusal };
      const plan = decision.plan;
      let createdQitemId: ClosureApplied["createdQitemId"] = null;
      let createdDestination: string | undefined;
      let createdNudge: boolean | undefined;

      // 1. Close/transition the source via Phase A's queue closure primitive.
      const closeResult = this.queueRepo.updateWithinTransaction(plan.close);
      persistedEvents.push(closeResult.persistedEvent);

      // 2. For route/handoff: create the destination packet in same txn.
      if (plan.successor) {
        const created = this.queueRepo.createWithinTransaction(plan.successor.create);
        createdQitemId = created.qitemId;
        createdDestination = created.destinationSession;
        createdNudge = created.nudge;
        persistedEvents.push(created.persistedEvent);
        // P34: stage the successor's WAKE INTENT inside this transaction, so the close and the durable wake commit as ONE act or NONE. The pane
        // write itself stays post-commit (reversed-never).
        this.queueRepo.stageWakeIntent(
          created.qitemId,
          plan.successor.actorSession,
          created.destinationSession,
          plan.successor.identityProvenance,
          created.nudge,
        );
      }

      // 3. Append the audit record, with the closed qitem as this transaction reads it back.
      const action = this.actionLog.record(plan.record(this.queueRepo.getById(plan.qitemId)));

      // 4. Persist the mission_control.action_executed event in same txn.
      persistedEvents.push(appendEventInTransaction(this.db, plan.executed(action.actionId)));

      // P34: the W1 seam, run as the LAST statement of this transaction. If this act terminally closed the source AND created a successor, the
      // successor's wake intent must be durable in the SAME transaction — otherwise the whole act rolls back here rather than committing an
      // executed-but-unwoken item. A non-terminal transition (the `hold` park) returns early inside the primitive itself (queue-repository.ts,
      // isTerminalState), so park callers are untouched by construction; a terminal close with NO successor has nothing to wake and is not paired here.
      if (createdQitemId && createdDestination) {
        this.queueRepo.assertTerminalClosureHasIntent(plan.qitemId, createdQitemId, createdNudge);
      }
      return { ok: true, applied: { action, createdQitemId, createdDestination, createdNudge, evaluatedAt: plan.evaluatedAt } };
    }).immediate();
    for (const e of persistedEvents) this.eventBus.notifySubscribers(e);
    return outcome;
  }

  applyAnnotation(input: MissionControlActionInput, clock: () => Instant): MissionControlOutcome<AnnotationApplied> {
    const persistedEvents: PersistedEvent[] = [];
    const outcome = this.db.transaction((): MissionControlOutcome<AnnotationApplied> => {
      const evaluatedAt = clock();  // the one read of the time, inside the transaction, before the decision
      const decision = decideAnnotation({ input, source: this.queueRepo.getById(input.qitemId), evaluatedAt });
      if (!decision.ok) return { ok: false, refusal: decision.refusal };
      const plan = decision.plan;
      const action = this.actionLog.record(plan.record);
      persistedEvents.push(appendEventInTransaction(this.db, plan.executed(action.actionId)));
      return { ok: true, applied: { action, evaluatedAt: plan.evaluatedAt } };
    })();
    for (const e of persistedEvents) this.eventBus.notifySubscribers(e);
    return outcome;
  }

  applyResolution(input: MissionControlActionInput, clock: () => Instant): MissionControlOutcome<ResolutionApplied> {
    const persistedEvents: PersistedEvent[] = [];
    const outcome = this.db.transaction((): MissionControlOutcome<ResolutionApplied> => {
      const evaluatedAt = clock();  // the one read of the time, inside the transaction, before the decision
      const decision = decideResolution({ input, source: this.queueRepo.getById(input.qitemId), evaluatedAt });
      if (!decision.ok) return { ok: false, refusal: decision.refusal };
      const plan = decision.plan;
      // Rail 2+3: blocked → in-progress; decision text = transition_note; actor_session = the resolving human/relay session.
      const updateResult = this.queueRepo.updateWithinTransaction(plan.unpark);
      persistedEvents.push(updateResult.persistedEvent);
      const action = this.actionLog.record(plan.record(this.queueRepo.getById(plan.qitemId)));
      persistedEvents.push(appendEventInTransaction(this.db, plan.executed(action.actionId)));
      return { ok: true, applied: { action, evaluatedAt: plan.evaluatedAt, decision: plan.decision, ownerSession: plan.source.destinationSession } };
    })();
    for (const e of persistedEvents) this.eventBus.notifySubscribers(e);
    return outcome;
  }
}
