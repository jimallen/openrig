// PL-005 Phase A: Mission Control write-contract — atomic 7-verb actions.
//
// LOAD-BEARING. Per PRD § Acceptance Criteria + slice IMPL § Guard
// Checkpoint Focus item 2: each of 7 verbs is one atomic transaction.
// The 4-step `handoff` shape (source-update + destination-create +
// opt-in best-effort notify + audit-record append) is the canonical
// proof case; other 6 verbs follow the same atomic-update + audit
// shape with verb-specific metadata.
//
// Composition (workspaces-pocg.18: the rules are the pure decisions in mission-control-write-decisions.ts; the owning adapter applies the plan,
// one transaction per verb call, on its own connection, through the MissionControlWriteStore port):
//   1. The store adapter reads the target qitem INSIDE its transaction and asks the pure decision whether it exists and isn't already terminal.
//   2. The decision computes the verb-specific queue mutation (Phase D); the store adapter applies it through the
//      queue repository's transactional update (preserves Phase A
//      hot-potato closure validation; emits queue.updated event).
//   3. For handoff: also call QueueRepository.createWithinTransaction
//      to make the destination packet (the same outer txn).
//   4. Append the mission_control_actions audit record with before +
//      after state snapshots.
//   5. Persist the mission_control.action_executed event.
//
// Post-commit (outside the transaction): the event envelope drains to
// subscribers, then opt-in best-effort transport notify runs. Notify failure
// does NOT roll back durable mutations (PRD invariant: "notify failure does
// NOT roll back durable mutations").
//
// Verb mappings:
//   approve   → state="done",        closure_reason="no-follow-on"
//   deny      → state="done",        closure_reason="denied"
//   route     → state="done",        closure_reason="handed_off_to",
//                closure_target+handed_off_to=<route target>;
//                creates new qitem at the route target (1-hop)
//   annotate  → no queue mutation; audit record only (annotation field
//                attached to mission_control_actions)
//   hold      → state="blocked",     closure_reason="blocked_on",
//                closure_target+blocked_on=<reason text>
//   drop      → state="done",        closure_reason="canceled",
//                closure_target=<reason>
//   handoff   → state="handed-off",  closure_reason="handed_off_to",
//                closure_target+handed_off_to=<destination>;
//                creates new qitem at destination (4-step canonical)

import { instantOf, type Instant } from "../time-values.js";
import type { QueueItem, QueueRepository } from "../queue-repository.js";
import { MissionControlActionLogError, type MissionControlActionEntry, type MissionControlVerb } from "./mission-control-action-log.js";
import type { MissionControlActionInput, MissionControlRefusal } from "./mission-control-write-decisions.js";
import type { QitemId } from "../qitem-id.js";

export type { MissionControlActionInput } from "./mission-control-write-decisions.js";

export class MissionControlWriteContractError extends Error {
  public readonly code: string;
  public readonly details: Record<string, unknown> | undefined;
  constructor(
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.code = code;
    this.details = details;
    this.name = "MissionControlWriteContractError";
  }
}

export interface MissionControlActionResult {
  actionId: string;
  verb: MissionControlVerb;
  qitemId: QitemId;
  closedQitem: QueueItem | null;
  createdQitemId: QitemId | null;
  notifyAttempted: boolean;
  notifyResult: string | null;
  auditedAt: string;
}

/** What a closing verb left behind, for the notification after commit. */
export interface ClosureApplied {
  action: MissionControlActionEntry;
  createdQitemId: QitemId | null;
  createdDestination: string | undefined;
  createdNudge: boolean | undefined;
  /** When the decision was taken (the audit row's acted-at): the contract's clock, minted once per write (workspaces-pocg.15). */
  evaluatedAt: Instant;
}

export interface AnnotationApplied {
  action: MissionControlActionEntry;
  evaluatedAt: Instant;
}

/** What a resolution left behind: the owner to nudge and the decision text, both as the transaction read and recorded them. */
export interface ResolutionApplied {
  action: MissionControlActionEntry;
  evaluatedAt: Instant;
  decision: string;
  ownerSession: string;
}

/** A verb either committed (`applied`) or was refused on the facts the store read (`refusal`); a refusal wrote nothing. */
export type MissionControlOutcome<Applied> = { ok: true; applied: Applied } | { ok: false; refusal: MissionControlRefusal };

/**
 * The write contract's outbound port (the decider pattern): each method takes the verb's input, and the adapter reads the queue facts INSIDE its own
 * transaction, asks the domain's pure decision for the plan or the refusal, and applies the plan atomically (the queue write, the audit row and the
 * event, all or none), returning once it has committed; a failure rolls everything back. The adapter owns the connection and the transaction; the
 * domain never sees them. `clock` is read ONCE by the adapter inside its transaction and handed to the decision as a value; the decision calls nothing. An audit-log refusal (MissionControlActionLogError)
 * propagates unchanged: the contract translates it.
 */
export interface MissionControlWriteStore {
  applyClosure(input: MissionControlActionInput, clock: () => Instant): MissionControlOutcome<ClosureApplied>;
  applyAnnotation(input: MissionControlActionInput, clock: () => Instant): MissionControlOutcome<AnnotationApplied>;
  applyResolution(input: MissionControlActionInput, clock: () => Instant): MissionControlOutcome<ResolutionApplied>;
}

interface WriteContractDeps {
  store: MissionControlWriteStore;
  /** The notification after commit and the closed item read back for the result; the facts a decision uses and the writes go through the store. */
  queueRepo: QueueRepository;
  now?: () => Date;
}

export class MissionControlWriteContract {
  private readonly store: MissionControlWriteStore;
  private readonly queueRepo: QueueRepository;
  private readonly now: () => Date;
  private readonly evaluatedAt = (): Instant => instantOf(this.now());

  constructor(deps: WriteContractDeps) {
    this.store = deps.store;
    this.queueRepo = deps.queueRepo;
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * Execute one verb. Atomic at the durable layer: queue mutation +
   * audit record + event persistence in one transaction (the store's). Post-commit:
   * notify subscribers + opt-in transport wake (handoff only).
   */
  async act(input: MissionControlActionInput): Promise<MissionControlActionResult> {
    if (input.verb === "annotate") {
      return this.annotateOnly(input);
    }
    if (input.verb === "resolve") {
      return this.resolveParked(input);
    }

    let applied: ClosureApplied;
    try {
      applied = this.accept(this.store.applyClosure(input, this.evaluatedAt));
    } catch (err) {
      throw translateActionLogError(err);
    }
    const { createdQitemId, createdDestination, createdNudge } = applied;

    // Post-commit best-effort notify on handoff/route. Default true per
    // PL-004 R1 pattern; failure does NOT roll back durable mutations.
    let notifyAttempted = false;
    let notifyResult: string | null = null;
    if (createdQitemId && createdDestination && (input.verb === "route" || input.verb === "handoff")) {
      try {
        // V0.3.1 slice 23: thread actorSession as the source so the
        // nudge envelope shows where the route/handoff came from.
        // P34: deliver through the SHARED staged-intent path, not maybeNudge —
        // it claims and finalizes the intent row this txn staged, so the startup
        // recovery sweep cannot send the same wake a second time. With no intent
        // store attached it falls back to the pre-W1 best-effort nudge.
        await this.queueRepo.deliverWakeForSuccessor(
          createdQitemId,
          createdDestination,
          createdNudge,
          input.actorSession,
        );
        notifyAttempted = createdNudge !== false;
        notifyResult = notifyAttempted ? "attempted-best-effort" : "skipped";
      } catch (err) {
        notifyAttempted = true;
        notifyResult = `failed:${err instanceof Error ? err.message : String(err)}`;
      }
    }

    return {
      actionId: applied.action.actionId,
      verb: input.verb,
      qitemId: input.qitemId,
      closedQitem: this.queueRepo.getById(input.qitemId),
      createdQitemId,
      notifyAttempted,
      notifyResult,
      auditedAt: applied.evaluatedAt,
    };
  }

  /**
   * Annotate has no queue mutation — only an audit record + event.
   * Still one transaction (the store's) so the audit + event are atomic.
   */
  private annotateOnly(input: MissionControlActionInput): MissionControlActionResult {
    // An audit-log refusal here propagates as it always did (annotate had no translation).
    const applied = this.accept(this.store.applyAnnotation(input, this.evaluatedAt));

    return {
      actionId: applied.action.actionId,
      verb: "annotate",
      qitemId: input.qitemId,
      closedQitem: this.queueRepo.getById(input.qitemId),
      createdQitemId: null,
      notifyAttempted: false,
      notifyResult: null,
      auditedAt: applied.evaluatedAt,
    };
  }

  /**
   * OPR.0.4.4.19 FR-7 — resolve + unpark (all six arch rails encoded):
   *
   *   1. A verb in the mission-control family (this method), NOT an overload
   *      of annotate/route.
   *   2. The decision text lands durably + queryably in
   *      queue_transitions.transition_note with actor_session = the
   *      resolving session (the composer reads it there forever).
   *   3. Unpark = blocked → in-progress via the Phase-A enum-validated
   *      update (no state-machine change) + the existing nudge machinery.
   *   4. Resolution routes BACK to the parked owner — the qitem keeps its
   *      destination; no new potato owner is ever created here.
   *   5. Enforcement symmetry: park required summary + evidence_ref;
   *      resolve requires NON-EMPTY decision text, daemon-enforced.
   *   6. The human acts on the surface/feed card; this is the ONE write
   *      path (POST /api/mission-control/action verb=resolve) — the CLI
   *      wrapper is a thin client of the same endpoint.
   *
   * NON-CLOSURE by contract: no closure mapping for resolve — a
   * resolved qitem is state=in-progress with closure_reason still null.
   * One transaction: transition + decision note + audit row + events.
   * The owner nudge (carrying the decision text) is post-commit
   * best-effort — the unpark is never lost to a transport failure (BR-8).
   */
  private async resolveParked(input: MissionControlActionInput): Promise<MissionControlActionResult> {
    let applied: ResolutionApplied;
    try {
      applied = this.accept(this.store.applyResolution(input, this.evaluatedAt));
    } catch (err) {
      throw translateActionLogError(err);
    }

    // Rail 3 + BR-8: best-effort nudge to the PARKED OWNER carrying the
    // decision text, after the commit — nudge outcome recorded via the
    // existing last_nudge_* mechanics; a failed nudge never unwinds the
    // unpark.
    let notifyAttempted = false;
    let notifyResult: string | null = null;
    if (input.notify !== false) {
      try {
        await this.queueRepo.maybeNudge(
          input.qitemId,
          applied.ownerSession,
          input.notify,
          input.actorSession,
          `Decision resolved on ${input.qitemId}: ${applied.decision} — unparked (blocked → in-progress); you still own it. Check your queue.`,
        );
        notifyAttempted = true;
        notifyResult = "attempted-best-effort";
      } catch (err) {
        notifyAttempted = true;
        notifyResult = `failed:${err instanceof Error ? err.message : String(err)}`;
      }
    }

    return {
      actionId: applied.action.actionId,
      verb: "resolve",
      qitemId: input.qitemId,
      closedQitem: this.queueRepo.getById(input.qitemId),
      createdQitemId: null,
      notifyAttempted,
      notifyResult,
      auditedAt: applied.evaluatedAt,
    };
  }

  /** A refusal is thrown as the contract's own error, with the code, text and details the decision gave. */
  private accept<Applied>(outcome: MissionControlOutcome<Applied>): Applied {
    if (outcome.ok) return outcome.applied;
    const { code, message, details } = outcome.refusal;
    throw new MissionControlWriteContractError(code, message, details);
  }
}

function translateActionLogError(err: unknown): unknown {
  return err instanceof MissionControlActionLogError ? new MissionControlWriteContractError(err.code, err.message, err.details) : err;
}
