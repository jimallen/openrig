import type { RetentionCutoffPlan } from "./retention-policy.js";

/**
 * Outbound port for storage retention (workspaces-vxhz).
 * Pure domain contract: zero SQLite or filesystem types.
 */

/** A persisted retention identifier cannot safely cross the numeric port. */
export class RetentionNumericUnavailableError extends Error {
  readonly code = "stored_numeric_unavailable";
  readonly field: string;
  constructor(field: string) {
    super(`stored_numeric_unavailable: ${field}`);
    this.name = "RetentionNumericUnavailableError";
    this.field = field;
  }
}

export interface LanePrunableCount {
  readonly total: number;
  readonly prunable: number;
  /** Aged candidates kept fail-closed because their persisted evidence was unreadable (workspaces-43k2.4.9 F2). */
  readonly unreadable?: number;
  readonly firstId: number | null;
  readonly lastId: number | null;
  readonly firstSeen: string | null;
  readonly lastSeen: string | null;
}

export interface StoragePrunableCounts {
  readonly queueTransitions: LanePrunableCount;
  readonly watchdogHistory: LanePrunableCount;
  readonly watchdogQuietSkips: LanePrunableCount;
  readonly usageSamples: LanePrunableCount;
  readonly eventsAgentActivity: LanePrunableCount;
  readonly eventsOtherEphemeral: LanePrunableCount;
}

export interface RetentionArchiveBatchResult {
  readonly archivedQitems: number;
  readonly archivedRows: number;
}

/** Opaque scan-position cursor scoped to a single retention sweep run so consecutive batches resume
 *  where the previous batch's scan budget stopped without re-reading kept rows (workspaces-43k2.4.9 F1). */
export type RetentionScanCursor = string;

export interface RetentionPruneBatchResult {
  readonly deletedRows: number;
  /** Candidate rows examined during this batch (bounded by policy scan budget when applicable). */
  readonly scannedRows?: number;
  /** Aged candidate rows kept fail-closed because their persisted evidence was unreadable. */
  readonly keptUnreadableRows?: number;
  /** Opaque resumption cursor when the batch hit its delete or scan budget; null when the lane is exhausted. */
  readonly nextCursor?: RetentionScanCursor | null;
}

export interface RetentionDryRunReport {
  readonly dryRun: true;
  readonly evaluatedAt: string;
  readonly lanesEnabled: {
    readonly queueTransitions: true;
    readonly watchdogHistory: true;
    readonly usageSamples: true;
    readonly events: boolean;
    readonly watchdogQuietSkips: boolean;
  };
  readonly cutoffs: {
    readonly queueTransitionsIso: string;
    readonly watchdogHistoryIso: string;
    readonly watchdogQuietSkipsIso: string;
    readonly usageSamplesIso: string;
    readonly eventsIso: string;
    readonly eventsSqlite: string;
  };
  readonly counts: StoragePrunableCounts;
}

export interface StorageRetentionSweepSummary {
  archivedQitems: number;
  archivedRows: number;
  watchdogDeleted: number;
  watchdogUnreadableKept: number;
  watchdogQuietSkipsDeleted: number;
  watchdogQuietSkipsUnreadableKept: number;
  usageSamplesDeleted: number;
  eventsAgentActivityDeleted: number;
  eventsOtherEphemeralDeleted: number;
  transitionBatches: number;
  watchdogBatches: number;
  watchdogQuietSkipsBatches: number;
  usageSamplesBatches: number;
  eventsAgentActivityBatches: number;
  eventsOtherEphemeralBatches: number;
}

export interface StorageRetentionPort {
  countPrunable(plan: RetentionCutoffPlan): StoragePrunableCounts;
  archiveTerminalTransitionsBatch(plan: RetentionCutoffPlan): RetentionArchiveBatchResult;
  pruneWatchdogHistoryBatch(plan: RetentionCutoffPlan, cursor?: RetentionScanCursor): RetentionPruneBatchResult;
  pruneWatchdogQuietSkipsBatch(plan: RetentionCutoffPlan, cursor?: RetentionScanCursor): RetentionPruneBatchResult;
  pruneUsageSamplesBatch(plan: RetentionCutoffPlan, cursor?: RetentionScanCursor): RetentionPruneBatchResult;
  pruneAgentActivityEventsBatch(plan: RetentionCutoffPlan, cursor?: RetentionScanCursor): RetentionPruneBatchResult;
  pruneOtherEphemeralEventsBatch(plan: RetentionCutoffPlan): RetentionPruneBatchResult;
}
