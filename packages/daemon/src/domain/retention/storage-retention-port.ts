import type { RetentionCutoffPlan } from "./retention-policy.js";

/**
 * Outbound port for storage retention (workspaces-vxhz).
 * Pure domain contract: zero SQLite or filesystem types.
 */

export interface LanePrunableCount {
  readonly total: number;
  readonly prunable: number;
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

export interface RetentionPruneBatchResult {
  readonly deletedRows: number;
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
  watchdogQuietSkipsDeleted: number;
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
  pruneWatchdogHistoryBatch(plan: RetentionCutoffPlan): RetentionPruneBatchResult;
  pruneWatchdogQuietSkipsBatch(plan: RetentionCutoffPlan): RetentionPruneBatchResult;
  pruneUsageSamplesBatch(plan: RetentionCutoffPlan): RetentionPruneBatchResult;
  pruneAgentActivityEventsBatch(plan: RetentionCutoffPlan): RetentionPruneBatchResult;
  pruneOtherEphemeralEventsBatch(plan: RetentionCutoffPlan): RetentionPruneBatchResult;
}
