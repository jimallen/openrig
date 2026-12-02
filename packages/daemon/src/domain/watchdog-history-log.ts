import type { StoredTime, TimeText } from "./time-values.js";

/**
 * Watchdog history log (PL-004 Phase C; append-only audit writer).
 *
 * Per slice IMPL § Guard Checkpoint Focus item 2:
 * - Pure `not_due` polls are NOT recorded (matches POC; minimizes
 *   table size). Only `sent` / `skipped` / `terminal` outcomes pass
 *   through this log.
 * - Append-only API surface: only `record()` exposed. UPDATE/DELETE
 *   are not exposed. SQLite has no view/role layer so direct SQL
 *   could mutate, but the contract is enforced at this domain
 *   boundary.
 */

export type WatchdogOutcome = "sent" | "skipped" | "terminal";

export interface WatchdogHistoryRecordInput {
  jobId: string;
  evaluatedAt: TimeText;
  outcome: WatchdogOutcome;
  skipReason?: string | null;
  deliveryTargetSession?: string | null;
  deliveryStatus?: string | null;
  deliveryMessage?: string | null;
  evaluationNotes?: Record<string, unknown> | null;
}

export interface WatchdogHistoryEntry {
  historyId: string;
  jobId: string;
  evaluatedAt: StoredTime;
  outcome: WatchdogOutcome;
  skipReason: string | null;
  deliveryTargetSession: string | null;
  deliveryStatus: string | null;
  deliveryMessage: string | null;
  evaluationNotes: Record<string, unknown> | null;
  /** OF-117: set only on an entry read in "mark" mode (the status route) when its saved `evaluation_notes` are not readable
   *  JSON; `evaluationNotes` is then null BECAUSE of that. The parked-owner policy reconciles from the notes, so its reads
   *  refuse (UnreadableRowError) instead. */
  unreadable?: string[];
}

/** Append-only history of meaningful watchdog evaluations. */
export interface WatchdogHistory {
  record(input: WatchdogHistoryRecordInput): WatchdogHistoryEntry;
  listForJob(jobId: string, limit?: number, damage?: "refuse" | "mark"): WatchdogHistoryEntry[];
  listAll(limit?: number, damage?: "refuse" | "mark"): WatchdogHistoryEntry[];
  countForJob(jobId: string): number;
}
