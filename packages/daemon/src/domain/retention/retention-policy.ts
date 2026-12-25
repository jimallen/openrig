import { ACTIVITY_SCAN_ROWS } from "../agent-activity-store.js";
import { TERMINAL_QUEUE_STATES } from "../queue/ports.js";
import { instantOf, timeTextOf, type Instant, type TimeText } from "../time-values.js";
import { MIN_USAGE_SAMPLES_RETENTION_DAYS } from "./retention-constants.js";

export { MIN_USAGE_SAMPLES_RETENTION_DAYS };

/** Audited skip reasons preserved for at least MIN_AUDITED_WATCHDOG_RETENTION_DAYS (8d),
 * even when the general watchdog window is configured shorter (workspaces-oxsk F2). */
export const MIN_AUDITED_WATCHDOG_RETENTION_DAYS = 8;
export const AUDITED_WATCHDOG_SKIP_REASONS = [
  "rsi_source_blind",
  "rsi_wake_budget_exhausted",
  "rsi_budget_brake",
] as const;

/**
 * Bounded context: Storage Retention (workspaces-vxhz).
 * Pure domain core: zero database, filesystem, or HTTP imports.
 */

/** Explicit allowlist of high-churn ephemeral telemetry event types eligible for retention pruning.
 * Every other event type (durable lifecycle/audit records) is fail-safe retained forever. */
export const EPHEMERAL_EVENT_TYPES = [
  "agent.activity",
  "seat.activity_changed",
  "watchdog.evaluation_skipped",
  "snapshot.created",
  "view.changed",
] as const;

export type EphemeralEventType = (typeof EPHEMERAL_EVENT_TYPES)[number];

export const NON_ACTIVITY_EPHEMERAL_EVENT_TYPES = [
  "seat.activity_changed",
  "watchdog.evaluation_skipped",
  "snapshot.created",
  "view.changed",
] as const;

export const DEFAULT_AGENT_ACTIVITY_KEEP_PER_NODE: typeof ACTIVITY_SCAN_ROWS = ACTIVITY_SCAN_ROWS;
export const DEFAULT_EPHEMERAL_EVENTS_RETENTION_HOURS = 48;
export const DEFAULT_WATCHDOG_QUIET_SKIP_RETENTION_HOURS = 24;
/** Hard floor for the 24h quiet-skip watchdog lane (workspaces-vxhz F1 / workspaces-32np):
 * even if retention.watchdog_keep_per_job is lowered below 50, the quiet-skip lane keeps at least 50 rows/job. */
export const MIN_WATCHDOG_QUIET_SKIP_KEEP_PER_JOB = 50;
/** Per-tick batch ceiling shared per physical table by the daemon's daily retention scheduler
 * (workspaces-vxhz Phase 2 / workspaces-e3hh). */
export const DEFAULT_DAEMON_MAX_BATCHES_PER_TABLE = 200;
/** Default multiplier deriving watchdogScanBudgetPerBatch from batchSize so per-batch candidate
 *  scanning stays strictly bounded regardless of how many rows are kept (workspaces-43k2.4.9 F1). */
export const DEFAULT_WATCHDOG_SCAN_BUDGET_MULTIPLIER = 4;
/** Default multiplier deriving agentActivityScanBudgetPerBatch from batchSize. It bounds how long one batch holds the daemon, not how far a sweep gets:
 *  looking at events that are kept does not count toward maxBatchesPerTable (workspaces-8uxot). */
export const DEFAULT_AGENT_ACTIVITY_SCAN_BUDGET_MULTIPLIER = 20;

/** Default multiplier deriving usageSamplesScanBudgetPerBatch from batchSize. Like the one above, it bounds how long one batch holds the daemon, not how
 *  far a sweep gets (workspaces-bh7w0). */
export const DEFAULT_USAGE_SAMPLES_SCAN_BUDGET_MULTIPLIER = 4;

/** The storage retention defaults, each value exactly as written below. */
export interface StorageRetentionDefaults {
  readonly transitionsRetentionDays: 30;
  readonly watchdogRetentionDays: 14;
  readonly watchdogKeepPerJob: 50;
  readonly watchdogQuietSkipHours: typeof DEFAULT_WATCHDOG_QUIET_SKIP_RETENTION_HOURS;
  readonly usageSamplesRetentionDays: 14;
  readonly ephemeralEventsHours: typeof DEFAULT_EPHEMERAL_EVENTS_RETENTION_HOURS;
  readonly agentActivityKeepPerNode: typeof DEFAULT_AGENT_ACTIVITY_KEEP_PER_NODE;
  readonly batchSize: 500;
  readonly maxBatchesPerTable: 10_000;
}

export const STORAGE_RETENTION_DEFAULTS: StorageRetentionDefaults = {
  transitionsRetentionDays: 30,
  watchdogRetentionDays: 14,
  watchdogKeepPerJob: 50,
  watchdogQuietSkipHours: DEFAULT_WATCHDOG_QUIET_SKIP_RETENTION_HOURS,
  usageSamplesRetentionDays: 14,
  ephemeralEventsHours: DEFAULT_EPHEMERAL_EVENTS_RETENTION_HOURS,
  agentActivityKeepPerNode: DEFAULT_AGENT_ACTIVITY_KEEP_PER_NODE,
  batchSize: 500,
  maxBatchesPerTable: 10_000,
} as const;

/** Value object representing a strictly positive retention duration in hours. */
export class RetentionWindow {
  readonly hours: number;
  readonly ms: number;

  private constructor(hours: number) {
    this.hours = hours;
    this.ms = hours * 3_600_000;
  }

  static hours(hours: number, label = "retention window"): RetentionWindow {
    if (!Number.isFinite(hours) || hours <= 0) {
      throw new Error(`Invalid ${label}: must be a positive finite number of hours, got ${String(hours)}`);
    }
    return new RetentionWindow(hours);
  }

  static days(days: number, label = "retention window"): RetentionWindow {
    if (!Number.isFinite(days) || days <= 0) {
      throw new Error(`Invalid ${label}: must be a positive finite number of days, got ${String(days)}`);
    }
    return new RetentionWindow(days * 24);
  }
}

export interface RetentionPolicyInput {
  terminalStates?: readonly string[];
  transitionsRetentionDays?: number;
  watchdogRetentionDays?: number;
  watchdogKeepPerJob?: number;
  watchdogQuietSkipHours?: number;
  watchdogAuditedSkipReasons?: readonly string[];
  usageSamplesRetentionDays?: number;
  /** Keep the newest row per lane (provider_window: (seat_session, window, source); context: seat_session).
   * Defaults false for Phase 1 byte-identical scheduler parity; enabled explicitly for Phase 2 / dry-run inspection. */
  usageKeepLatestPerLane?: boolean;
  ephemeralEventsHours?: number;
  agentActivityKeepPerNode?: number;
  batchSize?: number;
  /** Maximum watchdog_history candidate rows examined per pruning batch, independent of kept rows
   *  (defaults to batchSize * DEFAULT_WATCHDOG_SCAN_BUDGET_MULTIPLIER; workspaces-43k2.4.9 F1). */
  watchdogScanBudgetPerBatch?: number;
  /** Maximum aged agent.activity events examined per pruning batch, kept ones included
   *  (defaults to batchSize * DEFAULT_AGENT_ACTIVITY_SCAN_BUDGET_MULTIPLIER; workspaces-8uxot). */
  agentActivityScanBudgetPerBatch?: number;
  /** Maximum aged usage_samples examined per pruning batch while the newest of each series is kept, kept ones included
   *  (defaults to batchSize * DEFAULT_USAGE_SAMPLES_SCAN_BUDGET_MULTIPLIER; workspaces-bh7w0). */
  usageSamplesScanBudgetPerBatch?: number;
  maxBatchesPerTable?: number;
  /** Phase 1 default: false — scheduler does NOT prune events until Phase 2 go. */
  eventsLaneEnabled?: boolean;
  /** Phase 1 default: false — scheduler does NOT run 24h quiet-skip watchdog pruning until Phase 2 go. */
  watchdogQuietSkipLaneEnabled?: boolean;
}

/** Immutable retention policy aggregate carrying domain invariants by name. */
export class RetentionPolicy {
  readonly terminalStates: readonly string[];
  readonly transitionsRetention: RetentionWindow;
  readonly watchdogGeneralRetention: RetentionWindow;
  readonly watchdogAuditedRetention: RetentionWindow;
  readonly watchdogKeepPerJob: number;
  readonly watchdogQuietSkipKeepPerJob: number;
  readonly watchdogQuietSkipRetention: RetentionWindow;
  readonly watchdogAuditedSkipReasons: readonly string[];
  readonly usageSamplesRetention: RetentionWindow;
  readonly usageKeepLatestPerLane: boolean;
  readonly ephemeralEventsRetention: RetentionWindow;
  readonly ephemeralEventTypes: readonly EphemeralEventType[];
  readonly agentActivityKeepPerNode: number;
  readonly batchSize: number;
  readonly watchdogScanBudgetPerBatch: number;
  readonly agentActivityScanBudgetPerBatch: number;
  readonly usageSamplesScanBudgetPerBatch: number;
  readonly maxBatchesPerTable: number;
  readonly eventsLaneEnabled: boolean;
  readonly watchdogQuietSkipLaneEnabled: boolean;

  private constructor(fields: {
    terminalStates: readonly string[];
    transitionsRetention: RetentionWindow;
    watchdogGeneralRetention: RetentionWindow;
    watchdogAuditedRetention: RetentionWindow;
    watchdogKeepPerJob: number;
    watchdogQuietSkipKeepPerJob: number;
    watchdogQuietSkipRetention: RetentionWindow;
    watchdogAuditedSkipReasons: readonly string[];
    usageSamplesRetention: RetentionWindow;
    usageKeepLatestPerLane: boolean;
    ephemeralEventsRetention: RetentionWindow;
    ephemeralEventTypes: readonly EphemeralEventType[];
    agentActivityKeepPerNode: number;
    batchSize: number;
    watchdogScanBudgetPerBatch: number;
    agentActivityScanBudgetPerBatch: number;
    usageSamplesScanBudgetPerBatch: number;
    maxBatchesPerTable: number;
    eventsLaneEnabled: boolean;
    watchdogQuietSkipLaneEnabled: boolean;
  }) {
    this.terminalStates = fields.terminalStates;
    this.transitionsRetention = fields.transitionsRetention;
    this.watchdogGeneralRetention = fields.watchdogGeneralRetention;
    this.watchdogAuditedRetention = fields.watchdogAuditedRetention;
    this.watchdogKeepPerJob = fields.watchdogKeepPerJob;
    this.watchdogQuietSkipKeepPerJob = fields.watchdogQuietSkipKeepPerJob;
    this.watchdogQuietSkipRetention = fields.watchdogQuietSkipRetention;
    this.watchdogAuditedSkipReasons = fields.watchdogAuditedSkipReasons;
    this.usageSamplesRetention = fields.usageSamplesRetention;
    this.usageKeepLatestPerLane = fields.usageKeepLatestPerLane;
    this.ephemeralEventsRetention = fields.ephemeralEventsRetention;
    this.ephemeralEventTypes = fields.ephemeralEventTypes;
    this.agentActivityKeepPerNode = fields.agentActivityKeepPerNode;
    this.batchSize = fields.batchSize;
    this.watchdogScanBudgetPerBatch = fields.watchdogScanBudgetPerBatch;
    this.agentActivityScanBudgetPerBatch = fields.agentActivityScanBudgetPerBatch;
    this.usageSamplesScanBudgetPerBatch = fields.usageSamplesScanBudgetPerBatch;
    this.maxBatchesPerTable = fields.maxBatchesPerTable;
    this.eventsLaneEnabled = fields.eventsLaneEnabled;
    this.watchdogQuietSkipLaneEnabled = fields.watchdogQuietSkipLaneEnabled;
  }

  static create(input: RetentionPolicyInput = {}): RetentionPolicy {
    const terminalStates = input.terminalStates ?? TERMINAL_QUEUE_STATES;
    if (terminalStates.length === 0) {
      throw new Error("RetentionPolicy: terminalStates must be non-empty");
    }

    const transitionsRetention = RetentionWindow.days(
      input.transitionsRetentionDays ?? STORAGE_RETENTION_DEFAULTS.transitionsRetentionDays,
      "transitionsRetentionDays",
    );
    const watchdogGeneralRetention = RetentionWindow.days(
      input.watchdogRetentionDays ?? STORAGE_RETENTION_DEFAULTS.watchdogRetentionDays,
      "watchdogRetentionDays",
    );
    const watchdogKeepPerJob = input.watchdogKeepPerJob ?? STORAGE_RETENTION_DEFAULTS.watchdogKeepPerJob;
    if (!Number.isInteger(watchdogKeepPerJob) || watchdogKeepPerJob < 0) {
      throw new Error(`RetentionPolicy: watchdogKeepPerJob must be an integer >= 0, got ${String(watchdogKeepPerJob)}`);
    }

    const watchdogQuietSkipRetention = RetentionWindow.hours(
      input.watchdogQuietSkipHours ?? STORAGE_RETENTION_DEFAULTS.watchdogQuietSkipHours,
      "watchdogQuietSkipHours",
    );
    if (watchdogQuietSkipRetention.hours > watchdogGeneralRetention.hours) {
      throw new Error(
        `RetentionPolicy: watchdogQuietSkipHours (${String(watchdogQuietSkipRetention.hours)}h) must not exceed watchdogGeneralRetention (${String(watchdogGeneralRetention.hours)}h)`,
      );
    }

    const usageDays = input.usageSamplesRetentionDays ?? STORAGE_RETENTION_DEFAULTS.usageSamplesRetentionDays;
    if (!Number.isFinite(usageDays) || usageDays < MIN_USAGE_SAMPLES_RETENTION_DAYS) {
      throw new Error(
        `RetentionPolicy: usageSamplesRetentionDays must be >= ${String(MIN_USAGE_SAMPLES_RETENTION_DAYS)}, got ${String(usageDays)}`,
      );
    }
    const usageSamplesRetention = RetentionWindow.days(usageDays, "usageSamplesRetentionDays");

    const ephemeralEventsRetention = RetentionWindow.hours(
      input.ephemeralEventsHours ?? STORAGE_RETENTION_DEFAULTS.ephemeralEventsHours,
      "ephemeralEventsHours",
    );
    const agentActivityKeepPerNode =
      input.agentActivityKeepPerNode ?? STORAGE_RETENTION_DEFAULTS.agentActivityKeepPerNode;
    if (!Number.isInteger(agentActivityKeepPerNode) || agentActivityKeepPerNode < ACTIVITY_SCAN_ROWS) {
      throw new Error(
        `RetentionPolicy: agentActivityKeepPerNode must be an integer >= ACTIVITY_SCAN_ROWS (${String(ACTIVITY_SCAN_ROWS)}), got ${String(agentActivityKeepPerNode)}`,
      );
    }

    const batchSize = input.batchSize ?? STORAGE_RETENTION_DEFAULTS.batchSize;
    if (!Number.isInteger(batchSize) || batchSize < 1) {
      throw new Error(`RetentionPolicy: batchSize must be an integer >= 1, got ${String(batchSize)}`);
    }
    const watchdogScanBudgetPerBatch =
      input.watchdogScanBudgetPerBatch ?? batchSize * DEFAULT_WATCHDOG_SCAN_BUDGET_MULTIPLIER;
    if (!Number.isInteger(watchdogScanBudgetPerBatch) || watchdogScanBudgetPerBatch < batchSize) {
      throw new Error(
        `RetentionPolicy: watchdogScanBudgetPerBatch must be an integer >= batchSize (${String(batchSize)}), got ${String(watchdogScanBudgetPerBatch)}`,
      );
    }
    const agentActivityScanBudgetPerBatch =
      input.agentActivityScanBudgetPerBatch ?? batchSize * DEFAULT_AGENT_ACTIVITY_SCAN_BUDGET_MULTIPLIER;
    if (!Number.isInteger(agentActivityScanBudgetPerBatch) || agentActivityScanBudgetPerBatch < batchSize) {
      throw new Error(
        `RetentionPolicy: agentActivityScanBudgetPerBatch must be an integer >= batchSize (${String(batchSize)}), got ${String(agentActivityScanBudgetPerBatch)}`,
      );
    }
    const usageSamplesScanBudgetPerBatch =
      input.usageSamplesScanBudgetPerBatch ?? batchSize * DEFAULT_USAGE_SAMPLES_SCAN_BUDGET_MULTIPLIER;
    if (!Number.isInteger(usageSamplesScanBudgetPerBatch) || usageSamplesScanBudgetPerBatch < batchSize) {
      throw new Error(
        "RetentionPolicy: usageSamplesScanBudgetPerBatch must be an integer >= batchSize (" + String(batchSize) + "), got " + String(usageSamplesScanBudgetPerBatch),
      );
    }
    const maxBatchesPerTable = input.maxBatchesPerTable ?? STORAGE_RETENTION_DEFAULTS.maxBatchesPerTable;
    if (!Number.isInteger(maxBatchesPerTable) || maxBatchesPerTable < 1) {
      throw new Error(`RetentionPolicy: maxBatchesPerTable must be an integer >= 1, got ${String(maxBatchesPerTable)}`);
    }

    const watchdogAuditedSkipReasons = [...(input.watchdogAuditedSkipReasons ?? AUDITED_WATCHDOG_SKIP_REASONS)];
    for (const required of AUDITED_WATCHDOG_SKIP_REASONS) {
      if (!watchdogAuditedSkipReasons.includes(required)) {
        throw new Error(
          `RetentionPolicy: watchdogAuditedSkipReasons must retain every AUDITED_WATCHDOG_SKIP_REASONS member (missing "${required}")`,
        );
      }
    }

    const watchdogAuditedRetention = RetentionWindow.days(
      Math.max(watchdogGeneralRetention.hours / 24, MIN_AUDITED_WATCHDOG_RETENTION_DAYS),
      "watchdogAuditedRetentionDays",
    );
    const watchdogQuietSkipKeepPerJob = Math.max(watchdogKeepPerJob, MIN_WATCHDOG_QUIET_SKIP_KEEP_PER_JOB);

    return new RetentionPolicy({
      terminalStates: [...terminalStates],
      transitionsRetention,
      watchdogGeneralRetention,
      watchdogAuditedRetention,
      watchdogKeepPerJob,
      watchdogQuietSkipKeepPerJob,
      watchdogQuietSkipRetention,
      watchdogAuditedSkipReasons,
      usageSamplesRetention,
      usageKeepLatestPerLane: input.usageKeepLatestPerLane ?? false,
      ephemeralEventsRetention,
      ephemeralEventTypes: [...EPHEMERAL_EVENT_TYPES],
      agentActivityKeepPerNode,
      batchSize,
      watchdogScanBudgetPerBatch,
      agentActivityScanBudgetPerBatch,
      usageSamplesScanBudgetPerBatch,
      maxBatchesPerTable,
      eventsLaneEnabled: input.eventsLaneEnabled ?? false,
      watchdogQuietSkipLaneEnabled: input.watchdogQuietSkipLaneEnabled ?? false,
    });
  }
}

/** Format an Instant as SQLite's `datetime('now')` UTC text (`YYYY-MM-DD HH:MM:SS`).
 * Pure: avoids the ISO `'T'` vs SQLite `' '` text-comparison over-delete hazard on `events.created_at`. */
export function toSqliteUtcDatetime(iso: Instant): TimeText {
  const d = new Date(iso);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return timeTextOf(
    `${String(d.getUTCFullYear())}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
      `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`,
  );
}

export interface RetentionCutoffPlan {
  readonly policy: RetentionPolicy;
  readonly nowIso: Instant;
  readonly transitionsCutoffIso: Instant;
  readonly watchdogGeneralCutoffIso: Instant;
  readonly watchdogAuditedCutoffIso: Instant;
  readonly watchdogQuietSkipCutoffIso: Instant;
  readonly usageSamplesCutoffIso: Instant;
  readonly ephemeralEventsCutoffIso: Instant;
  /** SQLite UTC datetime text (`YYYY-MM-DD HH:MM:SS`) for comparing against `events.created_at`. */
  readonly ephemeralEventsCutoffSqlite: TimeText;
}

export type DaemonRetentionNumericKey =
  | "retention.transitions_days"
  | "retention.watchdog_days"
  | "retention.watchdog_keep_per_job"
  | "retention.usage_samples_days"
  | "retention.batch_size";

/**
 * Single policy factory shared by both `startQueueRetentionScheduler` (index.ts)
 * and `GET /api/db/prune/dry-run` (startup.ts), guaranteeing dry-run counts match
 * the scheduler's actual deletions identically (workspaces-vxhz F1).
 */
export function buildDaemonRetentionPolicy(
  readNumber: (key: DaemonRetentionNumericKey, fallback: number) => number,
): RetentionPolicy {
  return RetentionPolicy.create({
    transitionsRetentionDays: readNumber("retention.transitions_days", STORAGE_RETENTION_DEFAULTS.transitionsRetentionDays),
    watchdogRetentionDays: readNumber("retention.watchdog_days", STORAGE_RETENTION_DEFAULTS.watchdogRetentionDays),
    watchdogKeepPerJob: readNumber("retention.watchdog_keep_per_job", STORAGE_RETENTION_DEFAULTS.watchdogKeepPerJob),
    usageSamplesRetentionDays: readNumber("retention.usage_samples_days", STORAGE_RETENTION_DEFAULTS.usageSamplesRetentionDays),
    batchSize: readNumber("retention.batch_size", STORAGE_RETENTION_DEFAULTS.batchSize),
    maxBatchesPerTable: DEFAULT_DAEMON_MAX_BATCHES_PER_TABLE,
    // Phase 2 (workspaces-vxhz, Jim go 2026-11-30): enable 48h ephemeral events,
    // 24h non-audited watchdog quiet-skips, and per-lane keep-latest usage_samples.
    eventsLaneEnabled: true,
    watchdogQuietSkipLaneEnabled: true,
    usageKeepLatestPerLane: true,
  });
}

/** Pure planner: computes deterministic cutoff timestamps from the policy and injected clock. */
export function planRetentionCutoffs(policy: RetentionPolicy, nowIso: string): RetentionCutoffPlan {
  const nowDate = new Date(nowIso);
  if (Number.isNaN(nowDate.getTime())) {
    throw new Error(`retention: invalid nowIso ${JSON.stringify(nowIso)}`);
  }
  const nowMs = nowDate.getTime();
  const atOffset = (window: RetentionWindow): Instant => instantOf(new Date(nowMs - window.ms));
  const ephemeralEventsCutoffIso = atOffset(policy.ephemeralEventsRetention);
  return {
    policy,
    nowIso: instantOf(nowDate),
    transitionsCutoffIso: atOffset(policy.transitionsRetention),
    watchdogGeneralCutoffIso: atOffset(policy.watchdogGeneralRetention),
    watchdogAuditedCutoffIso: atOffset(policy.watchdogAuditedRetention),
    watchdogQuietSkipCutoffIso: atOffset(policy.watchdogQuietSkipRetention),
    usageSamplesCutoffIso: atOffset(policy.usageSamplesRetention),
    ephemeralEventsCutoffIso,
    ephemeralEventsCutoffSqlite: toSqliteUtcDatetime(ephemeralEventsCutoffIso),
  };
}
