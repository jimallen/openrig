import { join } from "node:path";
import type { RsiEventFacts } from "./event-facts.js";
import type { RsiReadOnlyConnection } from "./finding-builder.js";
import type { RsiA2aFacts } from "./a2a-facts.js";
import type { HealthObservationSource } from "../health/health-detectors.js";
import type { StorageRetentionOf } from "./retention-growth-source.js";
import { createA2bSources } from "./a2b-sources.js";
import type { OutboxQuestionsOf } from "./outbox-source.js";
import { BOOTSTRAP_FAILURE_DETECTOR, EventClassHealthSource, STARTUP_FAILURE_DETECTOR } from "./event-class-source.js";
import { OrphanedParkedOwnerJobSource } from "./orphaned-job-source.js";
import { BudgetedRsiSource, type RsiReadBudgetOptions } from "./read-budget.js";
import { SlowOpFileSource } from "./slow-op-file-source.js";
import { TelemetryHealthSource } from "./telemetry-source.js";

/** Where the known-fix anchors live, under the daemon's own state directory. */
export const knownFixesPath = (openrigHome: string): string => join(openrigHome, "rsi", "known-fixes.json");

export interface RsiSourceContext {
  dbPath: string;
  a2aFactsOf: () => RsiA2aFacts;
  eventFactsOf(connection: RsiReadOnlyConnection): RsiEventFacts;
  /** OPENRIG_HOME: where the anchors live, AND the instance id of every instance-scoped finding. */
  openrigHome: string;
  /** The slow-operation log D13 reads. Defaults to `<openrigHome>/logs/slow-operations.jsonl`. */
  slowOpLogPath?: string;
  /** The slow-op recorder's liveness (SlowOperationInstrumentation.lastAliveAt). Absent: D13 anchors at the newest record only. */
  slowOpRecorderAliveAt?: () => number | null;
  /** False when the daemon runs no retention sweep: D10 still registers and reads as a complete zero
   * noted `retention disabled` (usage-sources.ts). Default true. */
  retentionEnabled?: boolean;
  /** Live `retention.usage_samples_days`, read on every D10 scan. */
  retentionDays?: () => number;
  /** Live `retention.transitions_days`, read on every D15 scan. */
  transitionsRetention?: () => number;
  /** Live watchdog retention window and keep-per-job, read on every D15 scan. */
  watchdogRetention?: () => { days: number; keepPerJob: number };
  /** The per-source time budget (read-budget.ts), applied to every source. */
  budget?: RsiReadBudgetOptions;
  /** The sources' wall clock, also the budget wrapper's (review N7). Default: the system clock. */
  now?: () => Date;
  /** D8's outbox questions over its read-only connection: handed in by the composition root. */
  outboxQuestionsOf: OutboxQuestionsOf;
  /** D15's storage retention port over its read-only connection: handed in by the composition root. */
  storageRetentionOf: StorageRetentionOf;
}

/**
 * THE ONE RSI source list. startup.ts hands this single array to BOTH the health projection and
 * the health-finding wake, so a detector `rig health` serves is always one the wake can attribute
 * (rsi-health-finding-wake.test.ts pins every RSI_DETECTORS id to a source in both, with retention
 * on and off). It returns D4, D1-D3, D13 (the slow-op file) and the A2b detectors (D5-D10, D12, D14), each
 * wrapped in the per-source time budget. A stage that adds a detector adds it here.
 * Every database source reads through its own read-only handle, so an in-memory database has none.
 */
export function createRsiSources(ctx: RsiSourceContext): HealthObservationSource[] {
  if (ctx.dbPath === ":memory:") return [];
  const anchors = knownFixesPath(ctx.openrigHome);
  const instanceId = ctx.openrigHome;
  const now = ctx.now;
  const sources: HealthObservationSource[] = [
    new TelemetryHealthSource({ dbPath: ctx.dbPath, now }),
    new EventClassHealthSource(STARTUP_FAILURE_DETECTOR, { facts: ctx.a2aFactsOf(), knownFixesPath: anchors, instanceId, now, budget: ctx.budget }),
    new EventClassHealthSource(BOOTSTRAP_FAILURE_DETECTOR, { facts: ctx.a2aFactsOf(), knownFixesPath: anchors, instanceId, now, budget: ctx.budget }),
    new OrphanedParkedOwnerJobSource({ facts: ctx.a2aFactsOf(), knownFixesPath: anchors, instanceId, now, budget: ctx.budget }),
    new SlowOpFileSource({ logPath: ctx.slowOpLogPath ?? join(ctx.openrigHome, "logs", "slow-operations.jsonl"), instanceId, now, lastAliveAt: ctx.slowOpRecorderAliveAt }),
    ...createA2bSources({ dbPath: ctx.dbPath, eventFactsOf: (connection) => ctx.eventFactsOf(connection), instanceId, now, retentionEnabled: ctx.retentionEnabled ?? true, retentionDays: ctx.retentionDays, transitionsRetention: ctx.transitionsRetention, watchdogRetention: ctx.watchdogRetention, outboxQuestionsOf: ctx.outboxQuestionsOf, storageRetentionOf: ctx.storageRetentionOf }),
  ];
  return sources.map((source) => new BudgetedRsiSource(source, { ...ctx.budget, now }));
}
