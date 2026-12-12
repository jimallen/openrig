import { storedInstantOf } from "../time-values.js";
import type { RetentionPolicy } from "./retention-policy.js";

/**
 * Raw persisted evidence fields of one `watchdog_history` row as read by a retention adapter.
 * Typed as `unknown` so SQLite's dynamic typing (blobs, numbers, corrupt JSON, malformed
 * `newlyBlind` values, or malformed timestamps) reaches the domain rule unprojected and fails
 * closed rather than being coerced into a prunable default (workspaces-43k2.4.9, agents-qwj3v).
 */
export interface WatchdogHistoryEvidenceRow {
  readonly evaluatedAt: unknown;
  readonly skipReason: unknown;
  readonly evaluationNotes: unknown;
}

/**
 * Domain retention classification of one `watchdog_history` row:
 * - `"ordinary"`: readable row with neither an audited skip reason nor `newlyBlind` evidence.
 * - `"audited"`: readable row carrying an audited skip reason or non-empty `newlyBlind` evidence;
 *   protected from the 24h quiet-skip lane and retained in the general lane until `auditedBoundIso`.
 * - `"unreadable"`: `skip_reason` or `evaluation_notes` (or its `newlyBlind` field) cannot be read;
 *   fails closed and is never deleted by retention.
 */
export type WatchdogHistoryEvidenceClass = "ordinary" | "audited" | "unreadable";

function classifySkipReason(
  raw: unknown,
  auditedSkipReasons: readonly string[],
): WatchdogHistoryEvidenceClass {
  if (raw === null || raw === undefined) return "ordinary";
  if (typeof raw !== "string" || raw.trim().length === 0) return "unreadable";
  return auditedSkipReasons.includes(raw) ? "audited" : "ordinary";
}

function classifyEvaluationNotes(raw: unknown): WatchdogHistoryEvidenceClass {
  if (raw === null || raw === undefined) return "ordinary";
  if (typeof raw !== "string") return "unreadable";
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return "unreadable";
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return "unreadable";
  }
  const newlyBlind = (parsed as Record<string, unknown>)["newlyBlind"];
  if (newlyBlind === undefined || newlyBlind === null) return "ordinary";
  if (!Array.isArray(newlyBlind)) return "unreadable";
  return newlyBlind.length > 0 ? "audited" : "ordinary";
}

/** Pure domain classification of whether a `watchdog_history` row carries audited or unreadable evidence. */
export function classifyWatchdogHistoryEvidence(
  row: Pick<WatchdogHistoryEvidenceRow, "skipReason" | "evaluationNotes">,
  auditedSkipReasons: readonly string[],
): WatchdogHistoryEvidenceClass {
  const skipClass = classifySkipReason(row.skipReason, auditedSkipReasons);
  if (skipClass === "unreadable") return "unreadable";
  const notesClass = classifyEvaluationNotes(row.evaluationNotes);
  if (notesClass === "unreadable") return "unreadable";
  if (skipClass === "audited" || notesClass === "audited") return "audited";
  return "ordinary";
}

export interface WatchdogGeneralRetentionDecisionInput {
  readonly row: WatchdogHistoryEvidenceRow;
  readonly generalBoundIso: string;
  readonly auditedBoundIso: string | null;
  readonly policy: Pick<RetentionPolicy, "watchdogAuditedSkipReasons">;
}

/**
 * Domain retention verdict for one `watchdog_history` candidate row (workspaces-43k2.4.9 F2):
 * - `"prune"`: eligible for deletion in this lane.
 * - `"keep_recent"`: within the lane's retention window or per-job recency floor.
 * - `"keep_audited"`: carries readable audited evidence protected by the longer audited window.
 * - `"keep_unreadable"`: persisted timestamp, `skip_reason`, or `evaluation_notes` is unreadable;
 *   kept fail-closed and counted distinctly in dry-run and sweep reports.
 */
export type WatchdogHistoryRetentionOutcome =
  | "prune"
  | "keep_recent"
  | "keep_audited"
  | "keep_unreadable";

/**
 * Pure domain decision for the general `watchdog_history` retention lane.
 * - Unreadable `evaluatedAt`, `skipReason`, or `evaluationNotes` ALWAYS keeps the row (`"keep_unreadable"`).
 * - Audited rows survive until strictly older than `auditedBoundIso`.
 * - Ordinary rows are prunable when strictly older than `generalBoundIso`.
 */
export function decideWatchdogHistoryGeneral(
  input: WatchdogGeneralRetentionDecisionInput,
): WatchdogHistoryRetentionOutcome {
  const { row, generalBoundIso, auditedBoundIso, policy } = input;
  const generalBound = storedInstantOf(generalBoundIso);
  if (generalBound === null) return "keep_recent";
  const evaluatedAt = typeof row.evaluatedAt === "string" ? storedInstantOf(row.evaluatedAt) : null;
  if (evaluatedAt === null) return "keep_unreadable";
  if (!(evaluatedAt < generalBound)) return "keep_recent";

  const evidence = classifyWatchdogHistoryEvidence(row, policy.watchdogAuditedSkipReasons);
  if (evidence === "unreadable") return "keep_unreadable";
  if (evidence === "audited") {
    const auditedBound = auditedBoundIso !== null ? storedInstantOf(auditedBoundIso) : null;
    return auditedBound !== null && evaluatedAt < auditedBound ? "prune" : "keep_audited";
  }
  return "prune";
}

/** Convenience boolean predicate for callers that only need prune vs keep on the general lane. */
export function shouldPruneWatchdogHistoryGeneral(input: WatchdogGeneralRetentionDecisionInput): boolean {
  return decideWatchdogHistoryGeneral(input) === "prune";
}

export interface WatchdogQuietSkipRetentionDecisionInput {
  readonly row: WatchdogHistoryEvidenceRow;
  readonly quietSkipBoundIso: string;
  readonly policy: Pick<RetentionPolicy, "watchdogAuditedSkipReasons">;
}

/**
 * Pure domain decision for the 24h `watchdog_history` quiet-skip retention lane.
 * - Only readable `"ordinary"` rows strictly older than `quietSkipBoundIso` are `"prune"`.
 * - Audited rows return `"keep_audited"`; unreadable rows return `"keep_unreadable"` (fail closed).
 */
export function decideWatchdogQuietSkip(
  input: WatchdogQuietSkipRetentionDecisionInput,
): WatchdogHistoryRetentionOutcome {
  const { row, quietSkipBoundIso, policy } = input;
  const quietSkipBound = storedInstantOf(quietSkipBoundIso);
  if (quietSkipBound === null) return "keep_recent";
  const evaluatedAt = typeof row.evaluatedAt === "string" ? storedInstantOf(row.evaluatedAt) : null;
  if (evaluatedAt === null) return "keep_unreadable";
  if (!(evaluatedAt < quietSkipBound)) return "keep_recent";

  const evidence = classifyWatchdogHistoryEvidence(row, policy.watchdogAuditedSkipReasons);
  if (evidence === "unreadable") return "keep_unreadable";
  if (evidence === "audited") return "keep_audited";
  return "prune";
}

/** Convenience boolean predicate for callers that only need prune vs keep on the quiet-skip lane. */
export function shouldPruneWatchdogQuietSkip(input: WatchdogQuietSkipRetentionDecisionInput): boolean {
  return decideWatchdogQuietSkip(input) === "prune";
}
