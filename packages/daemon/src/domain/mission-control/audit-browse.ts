// PL-005 Phase B: read-only audit-history browse over mission_control_actions.
//
// Filters: qitem_id (exact), action_verb (exact), actor_session (exact),
// since/until (acted_at range). Pagination via before_id + limit.
// Returns {rows, has_more, next_before_id} shape so the UI can paginate.
//
// Read-only: no writers, no UPDATE/DELETE methods. Phase A's
// MissionControlActionLog is the only writer; this layer only queries.

import type { QitemId } from "../qitem-id.js";
import {
  type MissionControlActionView,
  type MissionControlVerb,
  type StoredMissionControlAction,
  MISSION_CONTROL_VERBS,
  missionControlActionView,
} from "./mission-control-action-log.js";
import type { StoredTime, TimeText } from "../time-values.js";

export interface AuditQueryInput {
  qitemId?: string | undefined;
  actionVerb?: string | undefined;
  actorSession?: string | undefined;
  /** ISO timestamp; rows with acted_at >= since are included. */
  since?: TimeText | undefined;
  /** ISO timestamp; rows with acted_at <= until are included. */
  until?: TimeText | undefined;
  /** Default 50; capped at 200. */
  limit?: number | undefined;
  /** Pagination cursor: returns rows whose action_id < beforeId. */
  beforeId?: string | undefined;
  /** OPR.0.4.4.19 FR-9 — the scope-approval target filters (the pinned
   *  audit_notes_json shape's read path). These make Packet 2's one-query
   *  UNVERIFIED-stamp cross-check real: filter by the stable scope target
   *  (tier + dot-ID + canonical path) and/or approval scope. */
  scopeTier?: string | undefined;
  scopeId?: string | undefined;
  scopePath?: string | undefined;
  approvalScope?: string | undefined;
}

export interface AuditQueryResult {
  rows: StoredMissionControlAction[];
  hasMore: boolean;
  nextBeforeId: string | null;
  /** OF-168: present only when a scope filter was given AND rows matching every OTHER filter have an `audit_notes_json` that is not
   *  JSON. Such a row cannot say what scope it carries, so a scope filter cannot match it; it is named here (action ids, newest
   *  first, at most NAMED_ROWS_LIMIT) instead of the filtered browse reading as if it did not exist. Which rows match is unchanged. */
  unreadableAuditNotes?: string[];
  /** How many MORE such rows exist beyond the ones named; present only when the list was cut at NAMED_ROWS_LIMIT. */
  unreadableAuditNotesMore?: number;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;


export class MissionControlAuditQueryError extends Error {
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
    this.name = "MissionControlAuditQueryError";
  }
}

/** The filters of one browse, already checked, with the page size already clamped: what the audit store is asked. */
export type AuditSearch = AuditQueryInput & { limit: number };

/**
 * What the audit browse asks of its persistence (a port, in the domain's words): the rows of the action log that match a search, newest
 * first, one page at a time, with the paging and the damaged-notes naming the result carries. Read-only: no writer lives behind it.
 */
export interface MissionControlAuditSearch {
  search(search: AuditSearch): AuditQueryResult;
}

/**
 * workspaces-pocg.19: the question family the review and slice readers ask of the mission-control action log (the anchor aggregate's reader port). They read the
 * log across aggregates and name no table; the SQLite adapter answers, beside the audit search. Read-only.
 */
export interface MissionControlActionQuestions {
  /** Has an approval record named this slice's exact identity and approval scope? A log that cannot be read throws. */
  hasApprovalRecorded(question: ApprovalRecordedQuestion): boolean;
  /** The operator actions on these queue items, oldest first (the slice timeline). */
  actionsOnQitemsOldestFirst(qitemIds: readonly string[]): OperatorActionRecord[];
  /** The operator actions on these queue items, newest first (the slice's decisions). */
  actionsOnQitemsNewestFirst(qitemIds: readonly string[]): OperatorActionRecord[];
}

export interface ApprovalRecordedQuestion {
  approvalScope: "spec" | "delivery";
  /** The slice's id, or null when it has none (then its name stands in for the id). */
  sliceId: string | null;
  sliceName: string;
}

/** An approval applies only to the exact structured slice identity and scope that the operator recorded. */
export function approvalRecordMatches(question: ApprovalRecordedQuestion, actionVerb: string, auditNotesJson: string | null): boolean {
  const targetId = question.sliceId ?? question.sliceName;
  if (actionVerb !== "approve" || !targetId || auditNotesJson === null) return false;
  try {
    const notes: unknown = JSON.parse(auditNotesJson);
    if (notes === null || typeof notes !== "object" || Array.isArray(notes)) return false;
    const record = notes as Record<string, unknown>;
    return record["kind"] === "scope-approval" && record["scope_tier"] === "slice"
      && record["approval_scope"] === question.approvalScope && record["scope_id"] === targetId;
  } catch {
    return false;
  }
}

/** One operator action as the readers see it: the columns the timeline and the decisions need, in the domain's words. */
export interface OperatorActionRecord {
  actionId: string;
  /** workspaces-pocg.15: the stored text, minted by the adapter's row mapping; every served form reads `text`. */
  actedAt: StoredTime;
  qitemId: QitemId;
  actionVerb: string;
  actorSession: string;
  beforeStateJson: string | null;
  afterStateJson: string | null;
  reason: string | null;
  annotation: string | null;
  /** workspaces-ztzw (additive): provenance stamp from mission_control_actions.identity_provenance when stored (e.g. "relay:v1", "transport:v1"); omitted when null/absent. */
  identityProvenance?: string | null;
}

/** workspaces-pocg.15: an audit page as it is served: each row's acted-at is the text the store holds, in the field's own position. */
export type AuditQueryView = Omit<AuditQueryResult, "rows"> & { rows: MissionControlActionView[] };

export function auditQueryView(result: AuditQueryResult): AuditQueryView {
  return { ...result, rows: result.rows.map(missionControlActionView) };
}

export class MissionControlAuditBrowse {
  private readonly store: MissionControlAuditSearch;
  constructor(store: MissionControlAuditSearch) {
    this.store = store;
  }

  query(input: AuditQueryInput): AuditQueryResult {
    if (input.actionVerb && !MISSION_CONTROL_VERBS.includes(input.actionVerb as MissionControlVerb)) {
      throw new MissionControlAuditQueryError(
        "verb_unknown",
        `unknown action_verb '${input.actionVerb}'; supported: ${MISSION_CONTROL_VERBS.join(", ")}`,
        { actionVerb: input.actionVerb, supported: [...MISSION_CONTROL_VERBS] },
      );
    }
    return this.store.search({ ...input, limit: clampLimit(input.limit) });
  }
}

function clampLimit(input: number | undefined): number {
  if (input === undefined || !Number.isFinite(input)) return DEFAULT_LIMIT;
  if (input < 1) return 1;
  if (input > MAX_LIMIT) return MAX_LIMIT;
  return Math.floor(input);
}
