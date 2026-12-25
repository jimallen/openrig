import { planRetentionCutoffs, type RetentionPolicy } from "./retention-policy.js";
import type {
  RetentionDryRunReport,
  RetentionPruneBatchResult,
  RetentionScanCursor,
  StorageRetentionPort,
  StorageRetentionSweepSummary,
} from "./storage-retention-port.js";

function yieldToLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Prune one lane batch by batch until it is done, or until its deletions fill maxBatchesPerTable; the daemon gets its turn after each batch.
 * The cursor keeps an aged row that is kept from being looked at again in this sweep (workspaces-8uxot). Only deletions count toward the limit, a full
 * batch of them as one. Were looking counted, enough kept rows would use up every sweep, and what lies behind them would never go (review-371 F1). The
 * lane ends without that: the cursor only moves forward, and no row becomes old while the plan stands.
 */
async function pruneByCursor(
  policy: RetentionPolicy,
  prune: (cursor: RetentionScanCursor | undefined) => RetentionPruneBatchResult,
): Promise<{ readonly deleted: number; readonly batches: number }> {
  let cursor: RetentionScanCursor | undefined;
  let deleted = 0;
  let counted = 0;
  while (Math.ceil(counted / policy.batchSize) < policy.maxBatchesPerTable) {
    const batch = prune(cursor);
    if (batch.deletedRows === 0 && batch.nextCursor === undefined) break;
    deleted += batch.deletedRows;
    // Without a cursor there is no telling a batch that stopped early from a full one.
    counted += batch.nextCursor === undefined ? policy.batchSize : batch.deletedRows;
    await yieldToLoop();
    if (batch.nextCursor === null || (batch.nextCursor !== undefined && batch.nextCursor === cursor)) break;  // done, or a port that does not move on
    cursor = batch.nextCursor;
  }
  return { deleted, batches: Math.ceil(counted / policy.batchSize) };
}

/**
 * Inbound domain use case for storage retention (workspaces-vxhz).
 * Pure domain orchestration over StorageRetentionPort: dry-run counts and bounded,
 * cooperative-yield batch sweeps. Phase 1 keeps the new events and 24h watchdog
 * quiet-skip lanes gated behind explicit policy flags (default false).
 */
export class RetentionSweepService {
  private readonly port: StorageRetentionPort;
  constructor(port: StorageRetentionPort) {
    this.port = port;
  }

  dryRun(policy: RetentionPolicy, nowIso: string): RetentionDryRunReport {
    const plan = planRetentionCutoffs(policy, nowIso);
    const counts = this.port.countPrunable(plan);
    return {
      dryRun: true,
      evaluatedAt: plan.nowIso,
      lanesEnabled: {
        queueTransitions: true,
        watchdogHistory: true,
        usageSamples: true,
        events: policy.eventsLaneEnabled,
        watchdogQuietSkips: policy.watchdogQuietSkipLaneEnabled,
      },
      cutoffs: {
        queueTransitionsIso: plan.transitionsCutoffIso,
        watchdogHistoryIso: plan.watchdogGeneralCutoffIso,
        watchdogQuietSkipsIso: plan.watchdogQuietSkipCutoffIso,
        usageSamplesIso: plan.usageSamplesCutoffIso,
        eventsIso: plan.ephemeralEventsCutoffIso,
        eventsSqlite: plan.ephemeralEventsCutoffSqlite,
      },
      counts,
    };
  }

  async runSweep(policy: RetentionPolicy, nowIso: string): Promise<StorageRetentionSweepSummary> {
    const plan = planRetentionCutoffs(policy, nowIso);
    const maxBatches = policy.maxBatchesPerTable;
    const summary: StorageRetentionSweepSummary = {
      archivedQitems: 0,
      archivedRows: 0,
      watchdogDeleted: 0,
      watchdogUnreadableKept: 0,
      watchdogQuietSkipsDeleted: 0,
      watchdogQuietSkipsUnreadableKept: 0,
      usageSamplesDeleted: 0,
      eventsAgentActivityDeleted: 0,
      eventsOtherEphemeralDeleted: 0,
      transitionBatches: 0,
      watchdogBatches: 0,
      watchdogQuietSkipsBatches: 0,
      usageSamplesBatches: 0,
      eventsAgentActivityBatches: 0,
      eventsOtherEphemeralBatches: 0,
    };

    for (let i = 0; i < maxBatches; i++) {
      const batch = this.port.archiveTerminalTransitionsBatch(plan);
      if (batch.archivedQitems === 0) break;
      summary.archivedQitems += batch.archivedQitems;
      summary.archivedRows += batch.archivedRows;
      summary.transitionBatches += 1;
      await yieldToLoop();
    }

    // Physical table budget: watchdog_history shares maxBatches across general + quiet-skip lanes (workspaces-e3hh).
    // Each lane threads an opaque scan cursor across batches of one run so kept rows are never re-read (workspaces-43k2.4.9 F1).
    let watchdogTableBatches = 0;
    let generalCursor: RetentionScanCursor | undefined;
    for (; watchdogTableBatches < maxBatches; watchdogTableBatches++) {
      const batch = this.port.pruneWatchdogHistoryBatch(plan, generalCursor);
      summary.watchdogUnreadableKept += batch.keptUnreadableRows ?? 0;
      const hasMore = batch.nextCursor !== undefined && batch.nextCursor !== null;
      if (batch.deletedRows === 0 && !hasMore) break;
      summary.watchdogDeleted += batch.deletedRows;
      summary.watchdogBatches += 1;
      generalCursor = batch.nextCursor ?? undefined;
      if (batch.nextCursor === null) break;
      await yieldToLoop();
    }

    if (policy.watchdogQuietSkipLaneEnabled) {
      let quietSkipCursor: RetentionScanCursor | undefined;
      for (; watchdogTableBatches < maxBatches; watchdogTableBatches++) {
        const batch = this.port.pruneWatchdogQuietSkipsBatch(plan, quietSkipCursor);
        summary.watchdogQuietSkipsUnreadableKept += batch.keptUnreadableRows ?? 0;
        const hasMore = batch.nextCursor !== undefined && batch.nextCursor !== null;
        if (batch.deletedRows === 0 && !hasMore) break;
        summary.watchdogQuietSkipsDeleted += batch.deletedRows;
        summary.watchdogQuietSkipsBatches += 1;
        quietSkipCursor = batch.nextCursor ?? undefined;
        if (batch.nextCursor === null) break;
        await yieldToLoop();
      }
    }

    // The newest sample of every seat ever seen is kept, so a batch may find only samples it keeps, with more behind them (workspaces-bh7w0).
    const usage = await pruneByCursor(policy, (cursor) => this.port.pruneUsageSamplesBatch(plan, cursor));
    summary.usageSamplesDeleted = usage.deleted;
    summary.usageSamplesBatches = usage.batches;

    // Physical table budget: events shares maxBatches across agent.activity + other ephemeral lanes (workspaces-e3hh).
    if (policy.eventsLaneEnabled) {
      const activity = await pruneByCursor(policy, (cursor) => this.port.pruneAgentActivityEventsBatch(plan, cursor));
      summary.eventsAgentActivityDeleted = activity.deleted;
      summary.eventsAgentActivityBatches = activity.batches;

      let eventsTableBatches = summary.eventsAgentActivityBatches;
      for (; eventsTableBatches < maxBatches; eventsTableBatches++) {
        const batch = this.port.pruneOtherEphemeralEventsBatch(plan);
        if (batch.deletedRows === 0) break;
        summary.eventsOtherEphemeralDeleted += batch.deletedRows;
        summary.eventsOtherEphemeralBatches += 1;
        await yieldToLoop();
      }
    }

    return summary;
  }
}
