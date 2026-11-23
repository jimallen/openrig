// The SQLite adapter of the mission-control write contract's store port (domain/mission-control/mission-control-write-contract.ts), workspaces-pocg.18.
// The contract's rules are pure decisions in the domain (mission-control-write-decisions.ts); this adapter only APPLIES a plan: it opens the one
// transaction on its own connection, writes the queue close, the successor and its wake intent, the audit row and the event, and commits. The
// domain never sees the connection or the transaction. A refusal from the audit log propagates unchanged (the contract translates it).

import type Database from "better-sqlite3";
import type { EventBus } from "../domain/event-bus.js";
import type { QueueRepository } from "../domain/queue-repository.js";
import type { PersistedEvent } from "../domain/types.js";
import type { MissionControlActionEntry, MissionControlActionLog } from "../domain/mission-control/mission-control-action-log.js";
import {
  MissionControlWriteContractError,
  type ClosureApplied,
  type MissionControlWriteStore,
} from "../domain/mission-control/mission-control-write-contract.js";
import type { AnnotationPlan, ClosurePlan, ResolutionPlan } from "../domain/mission-control/mission-control-write-decisions.js";

interface WriteStoreDeps {
  /** The connection the transaction opens on. */
  db: Database.Database;
  eventBus: EventBus;
  queueRepo: QueueRepository;
  actionLog: MissionControlActionLog;
}

export class SqliteMissionControlWriteStore implements MissionControlWriteStore {
  private readonly db: Database.Database;
  private readonly eventBus: EventBus;
  private readonly queueRepo: QueueRepository;
  private readonly actionLog: MissionControlActionLog;

  constructor(deps: WriteStoreDeps) {
    this.db = deps.db;
    this.eventBus = deps.eventBus;
    this.queueRepo = deps.queueRepo;
    this.actionLog = deps.actionLog;
    // Same-connection guard (kept from the contract, same code and text; deleted with sharesConnectionWith at U12d): the action is appended inside the
    // transaction this adapter opens on its own connection, so an action log whose store writes through another one would append outside it (a verb
    // could commit with no audit row, or the reverse). Refuse that here.
    if (!this.actionLog.sharesConnectionWith(this.db)) {
      throw new MissionControlWriteContractError(
        "action_log_other_connection",
        "the mission-control action log writes through a different database connection than the write contract's own (deps.db); its appends would fall outside the contract's transaction",
        { contractConnection: "deps.db", actionLogConnection: "a different handle" },
      );
    }
  }

  applyClosure(plan: ClosurePlan): ClosureApplied {
    let createdQitemId: ClosureApplied["createdQitemId"] = null;
    let createdDestination: string | undefined;
    let createdNudge: boolean | undefined;
    let action: MissionControlActionEntry | null = null;
    this.eventBus.withNotifyEnvelope((register) => {
      // 1. Close/transition the source via Phase A's queue closure primitive.
      const closeResult = this.queueRepo.updateWithinTransaction(plan.close);
      register(closeResult.persistedEvent);

      // 2. For route/handoff: create the destination packet in same txn.
      if (plan.successor) {
        const created = this.queueRepo.createWithinTransaction(plan.successor.create);
        createdQitemId = created.qitemId;
        createdDestination = created.destinationSession;
        createdNudge = created.nudge;
        register(created.persistedEvent);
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
      action = this.actionLog.record(plan.record(this.queueRepo.getById(plan.qitemId)));

      // 4. Persist the mission_control.action_executed event in same txn.
      register(this.eventBus.persistWithinTransaction(plan.executed(action.actionId)));

      // P34: the W1 seam, run as the LAST statement of this transaction. If this act terminally closed the source AND created a successor, the
      // successor's wake intent must be durable in the SAME transaction — otherwise the whole act rolls back here rather than committing an
      // executed-but-unwoken item. A non-terminal transition (the `hold` park) returns early inside the primitive itself (queue-repository.ts,
      // isTerminalState), so park callers are untouched by construction; a terminal close with NO successor has nothing to wake and is not paired here.
      if (createdQitemId && createdDestination) {
        this.queueRepo.assertTerminalClosureHasIntent(plan.qitemId, createdQitemId, createdNudge);
      }
    });
    return { action: action!, createdQitemId, createdDestination, createdNudge };
  }

  applyAnnotation(plan: AnnotationPlan): { action: MissionControlActionEntry } {
    let action: MissionControlActionEntry | null = null;
    const persistedEvents: PersistedEvent[] = [];
    this.db.transaction(() => {
      action = this.actionLog.record(plan.record);
      persistedEvents.push(this.eventBus.persistWithinTransaction(plan.executed(action.actionId)));
    })();
    for (const e of persistedEvents) this.eventBus.notifySubscribers(e);
    return { action: action! };
  }

  applyResolution(plan: ResolutionPlan): { action: MissionControlActionEntry } {
    let action: MissionControlActionEntry | null = null;
    this.eventBus.withNotifyEnvelope((register) => {
      // Rail 2+3: blocked → in-progress; decision text = transition_note; actor_session = the resolving human/relay session.
      const updateResult = this.queueRepo.updateWithinTransaction(plan.unpark);
      register(updateResult.persistedEvent);
      action = this.actionLog.record(plan.record(this.queueRepo.getById(plan.qitemId)));
      register(this.eventBus.persistWithinTransaction(plan.executed(action.actionId)));
    });
    return { action: action! };
  }
}
