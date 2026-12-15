import { TERMINAL_QUEUE_STATES } from "./queue-states.js";
import type { QitemId } from "../qitem-id.js";
import type { QueueTransitions } from "../queue-transition-log.js";
import { instantOf, storedInstantMs, type Instant } from "../time-values.js";
import { storedDayCeiling } from "../sqlite-time.js";

/**
 * OPR.0.4.6 FS-1 (daemon read-path hardening) — W2 retention/prune runner.
 *
 * Two tables, two CONTRACTS (arch D3 — never collapsed into one policy):
 *
 *  1. `queue_transitions` = an AUDIT surface with product meaning (chain of
 *     record; `rig queue resolve` decision text). Contract: ARCHIVE, never
 *     plain-delete. A terminal qitem whose LAST transition is older than the
 *     retention window is MOVED (INSERT..SELECT + DELETE in ONE txn) into the
 *     `queue_transitions_archive` sibling (migration 054) — the trail is
 *     preserved, queryable in place, never lost.
 *     THE ACTIVE-FRONTIER INVARIANT (binding, testable): transitions of any
 *     NON-terminal qitem are NEVER touched, at any age. Enforced structurally —
 *     only qitems whose `queue_items.state` is terminal are ever selected.
 *
 *  2b. `usage_samples` (51-08 A2) = telemetry, same contract as watchdog_history:
 *     plain bounded DELETE past the PM-ruled 14d default (`retention.usage_samples_days`).
 *  2. `watchdog_history` = telemetry, no audit contract. Contract: plain DELETE
 *     older than the window, PLUS keep the most recent K per job regardless of
 *     age (respects `idx_watchdog_history_job_recent`, the recent-per-job reader).
 *
 * Runner mechanics: a boot-time sweep + a daily in-daemon maintenance tick (NOT
 * a watchdog policy). Every DB pass is a BOUNDED batch (LIMIT-ed) and the async
 * orchestrator yields to the event loop between batches, so the prune itself can
 * NEVER wedge the loop — the fix must not carry the disease it cures. `nowIso` is
 * injectable for deterministic VM seeding.
 *
 * HONESTY LINE (arch F3): this bounds DB growth, backup size, and any
 * transitions-reading surface. It does NOT move `/api/ps` latency (that is W1's
 * sessions index + N+1 collapse). Kept separate so the ship-gate credits the
 * right fix.
 *
 * ── REBASE-RECONCILE (this module is greenfield-authored on worktree 384e60f1;
 *    the following land against the merged tip, per PLAN §J/§K, NOT this stale
 *    checkout) ──
 *  • P1 — ONE SHARED TERMINAL PREDICATE. Today `queue-repository.ts` has the
 *    terminal set only as INLINE literals (`state === "done" || state ===
 *    "handed-off"` at :522/:663 here; arch cites :550/:691/:1058 at the merged
 *    tip a6c27e74). At rebase, export a single named `TERMINAL_QUEUE_STATES`
 *    from queue-repository, refactor those inline sites to consume it, and
 *    replace this module's local `DEFAULT_TERMINAL_STATES` with that import — a
 *    pure-naming, byte-identical change swept by FUNCTION not line#. Until then
 *    the local default IS the code's terminal set (`['done','handed-off']`), so
 *    behavior is identical; only the SSOT wiring is deferred.
 *  • P2 — FRONTIER-LIVENESS EXCLUSION. Add one WHERE clause (+ one named test)
 *    excluding any qitem referenced in a NON-terminal workflow instance's
 *    current frontier, regardless of state/age. This is active protection for
 *    packet-addressed parallel frontiers; serial close mechanics remain covered
 *    by the same predicate.
 *  • WIRING — register the retention settings keys in `SETTINGS_VALID_KEYS`
 *    (settings-store) and call `runQueueRetentionSweep` from the daemon's
 *    maintenance scheduler (where the watchdog runner is started, index.ts/
 *    server.ts) at boot + on a daily tick. Both integration points live at the
 *    merged tip; wired there.
 */

/**
 * The queue's terminal state set — P1 LANDED: sourced from the SINGLE shared
 * `TERMINAL_QUEUE_STATES` SSOT exported by queue-repository (the same predicate
 * the queue's own closure guards consume via `isTerminalState`), so a future
 * terminal-state addition can never silently diverge the archiver from the queue
 * (arch D3-REFINEMENT P1; widen-never-sibling). `['done','handed-off']` is the
 * full terminal set — done-only would exempt the highest-volume class (workflow
 * step closures exit `handoff -> state=handed-off`).
 */
export const DEFAULT_TERMINAL_STATES: typeof TERMINAL_QUEUE_STATES = TERMINAL_QUEUE_STATES;

/** How often the daemon runs the retention sweep (index.ts schedules `setInterval` with it).
 *  RSI D10 (rsi/usage-sources.ts) derives its "expected lag" line from this same constant. */
export const RETENTION_SWEEP_INTERVAL_MS: number = 24 * 60 * 60 * 1000;

/** Retention defaults (arch D3). BAKED closed-set knobs — registered as settings
 *  keys at rebase; no free-form config. */
export const RETENTION_DEFAULTS = {
  /** archive terminal transitions whose last transition is older than this */
  transitionsRetentionDays: 30,
  /** delete watchdog_history older than this ... */
  watchdogRetentionDays: 14,
  /** ... EXCEPT always keep this many most-recent rows per job */
  watchdogKeepPerJob: 50,
  /** delete usage_samples telemetry older than this (51-08 A2, PM decision 2) */
  usageSamplesRetentionDays: 14,
  /** rows/qitems touched per bounded batch (the anti-wedge bound) */
  batchSize: 500,
  /** safety cap on batches per table per sweep (defense-in-depth vs a runaway loop) */
  maxBatchesPerTable: 10_000,
} as const;

export interface RetentionOptions {
  /** injected clock (ISO-8601); deterministic for VM seeding */
  nowIso: string;
  terminalStates?: readonly string[];
  transitionsRetentionDays?: number;
  watchdogRetentionDays?: number;
  watchdogKeepPerJob?: number;
  usageSamplesRetentionDays?: number;
  batchSize?: number;
  maxBatchesPerTable?: number;
}

/** ISO cutoff = now minus `days`. Pure; derived from the injected `nowIso` so
 *  the same seed always yields the same boundary (no ambient Date). */
export function cutoffIso(nowIso: string, days: number): Instant {
  const now = new Date(nowIso);
  if (Number.isNaN(now.getTime())) {
    throw new Error(`queue-retention: invalid nowIso ${JSON.stringify(nowIso)}`);
  }
  return instantOf(new Date(now.getTime() - days * 24 * 60 * 60 * 1000));
}

export interface ArchiveBatchResult {
  /** distinct terminal qitems whose transitions were archived this batch */
  archivedQitems: number;
  /** transition rows moved this batch */
  archivedRows: number;
}

/** Whether a workflow instance in a stored status still holds its frontier. The workflow owns the answer; the composition gives it to the
 *  queue, which does not import the workflow domain. */
export interface WorkflowFrontierLiveness { isLiveWorkflowStatus(status: string): boolean }

/** Queue history used by both archive and its would-archive count, with the workflow liveness the active-frontier invariant asks. */
export type RetentionTransitions = Pick<QueueTransitions, "retentionCandidates" | "retentionTransitionCount"> & WorkflowFrontierLiveness;

/** One archivable qitem and its transitions, as the count reads them. */
interface ArchivableQitem {
  qitemId: QitemId;
  transitions: { transitionId: number; ts: string; at: number }[];
}

/**
 * The age rule (workspaces-hxz2 S20), pure: a trail has aged out when it is not empty, the mint reads every transition time in it, and every
 * Instant is before the cutoff. A transition time the mint cannot read keeps its qitem: the pass cannot show the qitem has aged out, and a
 * move is not undone by a later read. Returns the trail with its Instants when it has aged out, else null.
 */
function agedOutTrail(trail: readonly { transitionId: number; ts: string }[], cutoffMs: number): ArchivableQitem["transitions"] | null {
  const aged: ArchivableQitem["transitions"] = [];
  for (const row of trail) {
    const at = storedInstantMs(row.ts);
    if (at === null || at >= cutoffMs) return null;
    aged.push({ ...row, at });
  }
  return aged.length > 0 ? aged : null;
}

/**
 * The qitems the archive pass may move, in candidate order, up to `limit`: the candidates whose trail agedOutTrail finds aged out. ONE
 * function behind the sweep and RSI D15's would-archive count (countArchivableTransitions), so the count cannot drift from the sweep.
 */
export function archivableQitems(transitions: RetentionTransitions, terminalStates: readonly string[], cutoff: Instant, limit: number): ArchivableQitem[] {
  const cutoffMs = Date.parse(cutoff);
  const archivable: ArchivableQitem[] = [];
  const candidates = transitions.retentionCandidates(terminalStates, storedDayCeiling(cutoff));
  if (limit < 1) return archivable;
  const liveness: WorkflowFrontierLiveness = transitions;
  // Leaving the loop early releases the candidate iterator.
  for (const { qitemId, trail, frontierHolderStatuses } of candidates) {
    // P2, the live-frontier exclusion (workspaces-pocg.34 F615), decided here: a qitem a live workflow instance still holds is never archived, at any age.
    if (frontierHolderStatuses.some((status) => liveness.isLiveWorkflowStatus(status))) continue;
    const rows = trail.map(([transitionId, ts]) => ({ transitionId, ts }));
    const transitions = agedOutTrail(rows, cutoffMs);
    if (transitions === null) continue;
    archivable.push({ qitemId, transitions });
    if (archivable.length >= limit) break;
  }
  return archivable;
}

export interface ArchivableTransitionCount {
  /** every queue_transitions row */
  total: number;
  /** rows the archive pass would move now */
  stale: number;
  firstId: number | null;
  lastId: number | null;
  firstSeen: string | null;
  lastSeen: string | null;
}

/**
 * How many queue_transitions rows the archive pass would move now (all batches), under the same
 * options the sweep takes. Read-only; one pass: the eligible qitems are resolved once, then their
 * transitions counted. A qitem's eligibility does not depend on another's archival, so the batch
 * size cannot change the total.
 */
export function countArchivableTransitionRows(opts: RetentionOptions, transitions: RetentionTransitions): ArchivableTransitionCount {
  const terminalStates = opts.terminalStates ?? DEFAULT_TERMINAL_STATES;
  const cutoff = cutoffIso(opts.nowIso, opts.transitionsRetentionDays ?? RETENTION_DEFAULTS.transitionsRetentionDays);
  const total = transitions.retentionTransitionCount();
  const count: ArchivableTransitionCount = { total, stale: 0, firstId: null, lastId: null, firstSeen: null, lastSeen: null };
  let first = Infinity;
  let last = -Infinity;
  for (const { transitions: trail } of archivableQitems(transitions, terminalStates, cutoff, Infinity)) {
    for (const t of trail) {
      count.stale += 1;
      count.firstId = count.firstId === null ? t.transitionId : Math.min(count.firstId, t.transitionId);
      count.lastId = count.lastId === null ? t.transitionId : Math.max(count.lastId, t.transitionId);
      // The earliest and latest by Instant, shown as stored.
      if (t.at < first) { first = t.at; count.firstSeen = t.ts; }
      if (t.at > last) { last = t.at; count.lastSeen = t.ts; }
    }
  }
  return count;
}

export interface PruneBatchResult {
  /** watchdog_history rows deleted this batch */
  deletedRows: number;
}

export interface RetentionSweepSummary {
  archivedQitems: number;
  archivedRows: number;
  watchdogDeleted: number;
  usageSamplesDeleted: number;
  transitionBatches: number;
  watchdogBatches: number;
  usageSamplesBatches: number;
}

/** Outbound operations for the legacy queue-retention sweep; each call performs one bounded batch. */
export interface QueueRetentionBatches {
  archive(opts: RetentionOptions): ArchiveBatchResult;
  pruneWatchdog(opts: RetentionOptions): PruneBatchResult;
  pruneUsage(opts: RetentionOptions): PruneBatchResult;
  yieldToLoop(): Promise<void>;
}

/**
 * The boot-sweep / daily-tick entry point: drain both retention passes in
 * bounded batches, yielding to the event loop between batches so a large
 * backlog can never wedge the daemon. Idempotent and safe to run on every boot.
 * Each pass stops when a batch is empty or the safety batch-cap is hit.
 */
export async function runQueueRetentionSweepWithBatches(
  batches: QueueRetentionBatches,
  opts: RetentionOptions,
): Promise<RetentionSweepSummary> {
  const maxBatches = opts.maxBatchesPerTable ?? RETENTION_DEFAULTS.maxBatchesPerTable;
  const summary: RetentionSweepSummary = {
    archivedQitems: 0,
    archivedRows: 0,
    watchdogDeleted: 0,
    usageSamplesDeleted: 0,
    transitionBatches: 0,
    watchdogBatches: 0,
    usageSamplesBatches: 0,
  };

  for (let i = 0; i < maxBatches; i++) {
    const batch = batches.archive(opts);
    if (batch.archivedQitems === 0) break;
    summary.archivedQitems += batch.archivedQitems;
    summary.archivedRows += batch.archivedRows;
    summary.transitionBatches++;
    await batches.yieldToLoop();
  }

  for (let i = 0; i < maxBatches; i++) {
    const batch = batches.pruneWatchdog(opts);
    if (batch.deletedRows === 0) break;
    summary.watchdogDeleted += batch.deletedRows;
    summary.watchdogBatches++;
    await batches.yieldToLoop();
  }

  for (let i = 0; i < maxBatches; i++) {
    const batch = batches.pruneUsage(opts);
    if (batch.deletedRows === 0) break;
    summary.usageSamplesDeleted += batch.deletedRows;
    summary.usageSamplesBatches++;
    await batches.yieldToLoop();
  }

  return summary;
}
