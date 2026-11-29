import { RETENTION_DEFAULTS } from "../queue-retention.js";
import { RetentionPolicy, planRetentionCutoffs } from "../retention/retention-policy.js";
import type { LanePrunableCount, StorageRetentionPort } from "../retention/storage-retention-port.js";
import { RSI_RETENTION_DISABLED_GROWTH } from "./detector-ids.js";
import { RsiFindingSource, partitionText, type FindingSpec, type RsiFindingSourceDeps, type SourceContext, type SourceResult } from "./finding-builder.js";

export type StorageRetentionOf = (db: SourceContext["db"]) => StorageRetentionPort;

/**
 * D15 (OF-81): the retention sweep is OFF (`retention.enabled=false`, decided once at boot) and a
 * table the sweep would have bounded has grown past a size threshold. D10 deliberately reads a
 * complete zero when the sweep is off (nothing is "lagging"); that left nothing in RSI to say the
 * tables were growing without bound. This is that signal.
 *
 * "Size" is the number of rows the sweep WOULD delete now: rows past the table's live retention
 * window (for watchdog_history, also outside the most-recent-K per job, the sweep's own keep
 * rule). It is relative to the operator's own settings, so a tuned window moves the line, and it
 * ignores the steady-state rows retention would hold anyway.
 *
 * Tables: `usage_samples` and `watchdog_history`, the two telemetry tables with a plain
 * age-delete contract, and `queue_transitions`, whose sweep ARCHIVES (moves, never deletes) the
 * transitions of terminal qitems past the window that are not on a live workflow frontier. For
 * that table the stale count is countArchivableTransitions (queue-retention.ts), which shares the
 * sweep's own eligibility decision (archivableQitems), so the terminal-state, age and frontier rules cannot drift.
 */

/**
 * Stale rows (past retention) at which a table fires. Measured read-only on the live fork daemon
 * at 2026-10-27: usage_samples held 36,338 rows over 14.0 days (about 2,600 a day) and
 * watchdog_history 8,703 rows over 33 days. 10,000 is therefore about four days of excess
 * usage_samples (a sweep off for a few days is already worth a person's attention) and more than
 * a whole retained watchdog_history (so it fires only on a real, sustained absence of the sweep),
 * and it is twenty default sweep batches (500), far past anything a single slow sweep leaves.
 */
export const RETENTION_DISABLED_GROWTH_ROWS = 10_000;

/** The coverage note when the sweep is on: D15 did not look, which is not the same as looking and finding nothing. */
export const RETENTION_ENABLED_NOTE = "retention enabled at daemon start: not evaluated; a change to retention.enabled takes effect at the next daemon start";

export interface RetentionGrowthDeps extends RsiFindingSourceDeps {
  /** False when the daemon runs no retention sweep. When true this source reads a complete zero. Default true. */
  retentionEnabled?: boolean;
  /** Live `retention.usage_samples_days`, read on every scan. */
  usageSamplesDays: () => number;
  /** Live `retention.transitions_days`, read on every scan. */
  transitionsDays: () => number;
  /** Live `retention.watchdog_days` and `retention.watchdog_keep_per_job`, read on every scan. */
  watchdog: () => { days: number; keepPerJob: number };
  /** Test seam: the firing threshold. */
  thresholdRows?: number;
  /** Outbound storage retention port over the read-only handle (handed in by composition root). */
  storageRetentionOf: StorageRetentionOf;
}

const nonNegative = (name: string, value: number): number => {
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a non-negative number, got ${value}`);
  return value;
};

export class RetentionDisabledGrowthSource extends RsiFindingSource {
  readonly name = "rsi-retention-disabled-growth";
  readonly detectors = [RSI_RETENTION_DISABLED_GROWTH];

  constructor(private readonly growthDeps: RetentionGrowthDeps) {
    super(growthDeps);
  }

  protected query({ db, now, limit }: SourceContext): SourceResult {
    if (this.growthDeps.retentionEnabled !== false) return { findings: [], total: 0, unit: "tables", order: "table name", note: RETENTION_ENABLED_NOTE };
    const threshold = this.growthDeps.thresholdRows ?? RETENTION_DISABLED_GROWTH_ROWS;
    const usageDays = nonNegative("retention usage samples days", this.growthDeps.usageSamplesDays());
    const transitionsDays = nonNegative("retention transitions days", this.growthDeps.transitionsDays());
    const watchdog = this.growthDeps.watchdog();
    const watchdogDays = nonNegative("retention watchdog days", watchdog.days);
    const keep = nonNegative("watchdog keep per job", watchdog.keepPerJob);

    const policy = RetentionPolicy.create({
      transitionsRetentionDays: transitionsDays > 0 ? transitionsDays : RETENTION_DEFAULTS.transitionsRetentionDays,
      watchdogRetentionDays: watchdogDays > 0 ? watchdogDays : RETENTION_DEFAULTS.watchdogRetentionDays,
      watchdogKeepPerJob: keep,
      usageSamplesRetentionDays: Math.max(usageDays, 8),
      usageKeepLatestPerLane: false,
      eventsLaneEnabled: false,
      watchdogQuietSkipLaneEnabled: false,
    });
    const basePlan = planRetentionCutoffs(policy, now.toISOString());
    // Honor exact operator-supplied day windows (including test seams such as 0d) when counting stale rows.
    const cutoff = (days: number): string => new Date(now.getTime() - days * 24 * 3_600_000).toISOString();
    const plan = {
      ...basePlan,
      transitionsCutoffIso: cutoff(transitionsDays) as typeof basePlan.transitionsCutoffIso,
      watchdogGeneralCutoffIso: cutoff(watchdogDays) as typeof basePlan.watchdogGeneralCutoffIso,
      usageSamplesCutoffIso: cutoff(usageDays) as typeof basePlan.usageSamplesCutoffIso,
    };
    const counts = this.growthDeps.storageRetentionOf(db).countPrunable(plan);

    const defaults = RETENTION_DEFAULTS;
    const specs: FindingSpec[] = [];
    for (const [table, row, windowText] of [
      ["usage_samples", counts.usageSamples, `${usageDays} d`],
      ["watchdog_history", counts.watchdogHistory, `${watchdogDays} d, keeping the newest ${keep} per job`],
      ["queue_transitions", counts.queueTransitions, `${transitionsDays} d, terminal qitems not on a live workflow frontier`],
    ] as ReadonlyArray<readonly [string, LanePrunableCount, string]>) {
      const stale = row.prunable;
      if (stale < threshold) continue;
      specs.push({
        detectorId: RSI_RETENTION_DISABLED_GROWTH, className: "retained-table-unbounded", subjectKey: `table:${table}`,
        scope: { type: "instance", instanceId: this.deps.instanceId },
        count: stale, controlTotal: row.total - stale, population: row.total,
        firstSeq: row.firstId!, lastSeq: row.lastId!, firstSeen: row.firstSeen!, lastSeen: row.lastSeen!,
        summary: `${table} holds ${stale} rows past its retention window and nothing is ${table === "queue_transitions" ? "archiving" : "deleting"} them: retention.enabled is false.`,
        threshold: `retention.enabled is false AND at least ${threshold} ${table} rows are past the retention window (${windowText})`,
        explanation: `${stale} of ${row.total} ${table} rows are rows the retention sweep would ${table === "queue_transitions" ? "archive" : "delete"} now: ${partitionText([["past retention", stale], ["within retention", row.total - stale]])}. The sweep is off, so the table grows without bound (defaults: usage_samples ${defaults.usageSamplesRetentionDays} d, watchdog_history ${defaults.watchdogRetentionDays} d, queue_transitions ${defaults.transitionsRetentionDays} d).`,
        suggestedInspection: "Inspect retention.enabled and whether turning the retention sweep back on is acceptable; the setting is read once, at daemon start.",
      });
    }
    return { findings: specs.slice(0, limit), total: specs.length, unit: "tables", order: "table name" };
  }
}
