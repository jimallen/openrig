// PL-005 Phase A: Mission Control action log (append-only).
//
// Owns inserts into mission_control_actions. Append-only at the API
// surface: only `record()` is exposed. UPDATE/DELETE/remove are not
// methods — direct SQL could mutate but is a contract violation
// enforced at this domain boundary (per PRD § Q5 + slice IMPL).
//
// Pattern mirrors PL-004 Phase C's WatchdogHistoryLog and Phase A's
// QueueTransitionLog and Phase D's WorkflowStepTrailLog.

import { ulid } from "ulid";
import type { QitemId } from "../qitem-id.js";
import type { Instant, StoredTime } from "../time-values.js";

export const MISSION_CONTROL_VERBS = [
  "approve",
  "deny",
  "route",
  "annotate",
  "hold",
  "drop",
  "handoff",
  // OPR.0.4.4.19 FR-7 — resolve: the human's on-surface answer to a leg-1
  // parked qitem (state=blocked on a human seat). NON-CLOSURE: blocked →
  // in-progress only; the decision text lands in queue_transitions.
  "resolve",
] as const;

export type MissionControlVerb = (typeof MISSION_CONTROL_VERBS)[number];

export interface MissionControlActionRecordInput {
  actionVerb: MissionControlVerb;
  qitemId: QitemId | null;
  actorSession: string;
  /** workspaces-pocg.15: the moment the domain took the action, off its own clock. */
  actedAt: Instant;
  beforeState?: Record<string, unknown> | null;
  afterState?: Record<string, unknown> | null;
  reason?: string | null;
  annotation?: string | null;
  notifyAttempted?: boolean;
  notifyResult?: string | null;
  auditNotes?: Record<string, unknown> | null;
  /** P21 era-stamp: the identity provenance of `actorSession`. The transport chokepoint writes
   *  `transport:v1`; absent/null = claimed-era (pre-verification), never re-labeled. */
  identityProvenance?: string | null;
}

export interface MissionControlActionEntry {
  actionId: string;
  actionVerb: MissionControlVerb;
  qitemId: QitemId | null;
  actorSession: string;
  actedAt: Instant;
  beforeState: Record<string, unknown> | null;
  afterState: Record<string, unknown> | null;
  reason: string | null;
  annotation: string | null;
  notifyAttempted: boolean;
  notifyResult: string | null;
  auditNotes: Record<string, unknown> | null;
  identityProvenance: string | null;
}

/** workspaces-pocg.15: an action as the store reads it back. Its acted-at is the stored text, minted by the adapter's row mapping. */
export type StoredMissionControlAction = Omit<MissionControlActionEntry, "actedAt"> & { actedAt: StoredTime };

/** A stored action as it is served: its acted-at is the text the store holds, byte for byte, in the field's own position. */
export type MissionControlActionView = Omit<MissionControlActionEntry, "actedAt"> & { actedAt: string };

export function missionControlActionView(action: StoredMissionControlAction): MissionControlActionView {
  return { ...action, actedAt: action.actedAt.text };
}

export class MissionControlActionLogError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "MissionControlActionLogError";
  }
}

/**
 * What the action log asks of its persistence (a port, in the domain's words): append one finished entry, and read entries back newest
 * first. The log's own rules (the verbs, which verb needs which field, the action id) are the domain's; the store only keeps rows.
 * Append-only by construction: there is no update or remove question.
 */
export interface MissionControlActionStore {
  append(entry: MissionControlActionEntry): void;
  listRecent(limit: number): StoredMissionControlAction[];
  listForQitem(qitemId: QitemId, limit: number): StoredMissionControlAction[];
  listForActor(actorSession: string, limit: number): StoredMissionControlAction[];
  countAll(): number;
  /**
   * TRANSITIONAL (pocg.9; deleted with pocg.18, which moves the transaction behind the store): true when this store writes through the same
   * connection as `handle`. The write contract appends an action inside the transaction it opens on its own connection; a store on another
   * connection would write outside it, so the contract refuses that at construction (same-connection guard; never dropped).
   */
  sharesConnectionWith(handle: object): boolean;
}

export class MissionControlActionLog {
  constructor(private readonly store: MissionControlActionStore) {}

  /**
   * Append an action record. Validates verb-specific required fields
   * (annotate → annotation; hold/drop → reason). Designed to compose
   * inside an outer caller-managed transaction (used by the
   * write-contract for the atomic 4-step handoff): the store appends on the connection the caller's transaction is on.
   */
  record(input: MissionControlActionRecordInput): MissionControlActionEntry {
    if (!MISSION_CONTROL_VERBS.includes(input.actionVerb)) {
      throw new MissionControlActionLogError(
        "verb_unknown",
        `unknown action_verb '${input.actionVerb}'; Phase A v1 supports: ${MISSION_CONTROL_VERBS.join(", ")}`,
        { actionVerb: input.actionVerb, supported: [...MISSION_CONTROL_VERBS] },
      );
    }
    if (input.actionVerb === "annotate" && !input.annotation) {
      throw new MissionControlActionLogError(
        "annotation_required",
        `action_verb=annotate requires annotation`,
        { actionVerb: input.actionVerb },
      );
    }
    if ((input.actionVerb === "hold" || input.actionVerb === "drop") && !input.reason) {
      throw new MissionControlActionLogError(
        "reason_required",
        `action_verb=${input.actionVerb} requires reason`,
        { actionVerb: input.actionVerb },
      );
    }
    const entry: MissionControlActionEntry = {
      actionId: ulid(),
      actionVerb: input.actionVerb,
      qitemId: input.qitemId ?? null,
      actorSession: input.actorSession,
      actedAt: input.actedAt,
      beforeState: input.beforeState ?? null,
      afterState: input.afterState ?? null,
      reason: input.reason ?? null,
      annotation: input.annotation ?? null,
      notifyAttempted: Boolean(input.notifyAttempted),
      notifyResult: input.notifyResult ?? null,
      auditNotes: input.auditNotes ?? null,
      identityProvenance: input.identityProvenance ?? null,
    };
    this.store.append(entry);
    return entry;
  }

  listRecent(limit = 50): StoredMissionControlAction[] {
    return this.store.listRecent(limit);
  }

  listForQitem(qitemId: QitemId, limit = 50): StoredMissionControlAction[] {
    return this.store.listForQitem(qitemId, limit);
  }

  listForActor(actorSession: string, limit = 50): StoredMissionControlAction[] {
    return this.store.listForActor(actorSession, limit);
  }

  countAll(): number {
    return this.store.countAll();
  }

  /** TRANSITIONAL: see MissionControlActionStore.sharesConnectionWith. */
  sharesConnectionWith(handle: object): boolean {
    return this.store.sharesConnectionWith(handle);
  }
}
