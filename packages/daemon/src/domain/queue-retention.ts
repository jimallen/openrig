import type Database from "better-sqlite3";
import { TERMINAL_QUEUE_STATES } from "./queue-repository.js";
import type { QitemId } from "./qitem-id.js";
import { instantOf, storedInstantMs, type Instant } from "./time-values.js";
import { storedDayCeiling } from "./sqlite-time.js";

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
export const DEFAULT_TERMINAL_STATES = TERMINAL_QUEUE_STATES;

/** How often the daemon runs the retention sweep (index.ts schedules `setInterval` with it).
 *  RSI D10 (rsi/usage-sources.ts) derives its "expected lag" line from this same constant. */
export const RETENTION_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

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
function cutoffIso(nowIso: string, days: number): Instant {
  const now = new Date(nowIso);
  if (Number.isNaN(now.getTime())) {
    throw new Error(`queue-retention: invalid nowIso ${JSON.stringify(nowIso)}`);
  }
  return instantOf(new Date(now.getTime() - days * 24 * 60 * 60 * 1000));
}

/** Cooperative yield between bounded batches so a large prune cannot starve the
 *  event loop (better-sqlite3 is synchronous — each batch runs to completion,
 *  the yield is what keeps the loop responsive across batches). */
function yieldToLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export interface ArchiveBatchResult {
  /** distinct terminal qitems whose transitions were archived this batch */
  archivedQitems: number;
  /** transition rows moved this batch */
  archivedRows: number;
}

/**
 * The CANDIDATES for the archive pass: terminal, newest stored transition text before the day after the cutoff, and not on a live
 * workflow frontier (P2 below). A superset, never the decision (workspaces-hxz2 S20): a stored time's text starts with its UTC day in both
 * stored forms, so MAX(ts) as text has the newest Instant's day, and a qitem whose newest Instant predates the cutoff always passes. The
 * MAX(ts) rides idx_queue_transitions_qitem as one seek per terminal qitem, and the frontier test runs only for qitems that passed it.
 * Each candidate carries its trail (every transition id and stored time, as JSON) from the same index, so the decision reads no other
 * statement. Parameters, in order: the terminal states, then storedDayCeiling(cutoff).
 */
function archiveCandidatesSql(terminalStateCount: number): string {
  const placeholders = Array.from({ length: terminalStateCount }, () => "?").join(", ");
  return `SELECT q.qitem_id AS qitemId,
              (SELECT json_group_array(json_array(t.transition_id, t.ts)) FROM queue_transitions t WHERE t.qitem_id = q.qitem_id) AS trail
         FROM queue_items q
        WHERE q.state IN (${placeholders})
          AND (
            SELECT MAX(t.ts) FROM queue_transitions t WHERE t.qitem_id = q.qitem_id
          ) < ?
          AND NOT EXISTS (
            SELECT 1 FROM workflow_instances wi
             WHERE wi.status IN ('active','waiting')
               AND wi.current_frontier_json LIKE '%"' || q.qitem_id || '"%'
          )`;
}

/** One archivable qitem and its transitions, as the count reads them. */
interface ArchivableQitem {
  qitemId: QitemId;
  transitions: Array<{ transitionId: number; ts: string; at: number }>;
}

/**
 * The age rule (workspaces-hxz2 S20), pure: a trail has aged out when it is not empty, the mint reads every transition time in it, and every
 * Instant is before the cutoff. A transition time the mint cannot read keeps its qitem: the pass cannot show the qitem has aged out, and a
 * move is not undone by a later read. Returns the trail with its Instants when it has aged out, else null.
 */
function agedOutTrail(trail: ReadonlyArray<{ transitionId: number; ts: string }>, cutoffMs: number): ArchivableQitem["transitions"] | null {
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
function archivableQitems(db: Database.Database, terminalStates: readonly string[], cutoff: Instant, limit: number): ArchivableQitem[] {
  const cutoffMs = Date.parse(cutoff);
  const candidates = db.prepare(archiveCandidatesSql(terminalStates.length));
  const archivable: ArchivableQitem[] = [];
  if (limit < 1) return archivable;
  // Leaving the loop early releases the statement (better-sqlite3 closes the iterator).
  for (const { qitemId, trail } of candidates.iterate(...terminalStates, storedDayCeiling(cutoff)) as Iterable<{ qitemId: QitemId; trail: string }>) {
    const rows = (JSON.parse(trail) as Array<[number, string]>).map(([transitionId, ts]) => ({ transitionId, ts }));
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
export function countArchivableTransitions(db: Database.Database, opts: RetentionOptions): ArchivableTransitionCount {
  const terminalStates = opts.terminalStates ?? DEFAULT_TERMINAL_STATES;
  const cutoff = cutoffIso(opts.nowIso, opts.transitionsRetentionDays ?? RETENTION_DEFAULTS.transitionsRetentionDays);
  const { total } = db.prepare("SELECT count(*) AS total FROM queue_transitions").get() as { total: number };
  const count: ArchivableTransitionCount = { total, stale: 0, firstId: null, lastId: null, firstSeen: null, lastSeen: null };
  let first = Infinity;
  let last = -Infinity;
  for (const { transitions } of archivableQitems(db, terminalStates, cutoff, Infinity)) {
    for (const t of transitions) {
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

/**
 * ONE bounded batch: move (archive-then-delete, single txn per qitem) the
 * transitions of up to `batchSize` TERMINAL qitems whose LAST transition is
 * older than the cutoff. Returns the counts so the orchestrator can loop until
 * a batch is empty. Non-terminal qitems are never selected (active-frontier
 * invariant, structural).
 */
export function archiveAgedTerminalTransitions(
  db: Database.Database,
  opts: RetentionOptions,
): ArchiveBatchResult {
  const terminalStates = opts.terminalStates ?? DEFAULT_TERMINAL_STATES;
  const batchSize = opts.batchSize ?? RETENTION_DEFAULTS.batchSize;
  const cutoff = cutoffIso(
    opts.nowIso,
    opts.transitionsRetentionDays ?? RETENTION_DEFAULTS.transitionsRetentionDays,
  );

  // Eligible = terminal qitems whose newest transition Instant predates the cutoff (archivableQitems: SQL candidates driven off
  // queue_items with a correlated MAX(ts) on idx_queue_transitions_qitem, decided on the Instants, bounded by batchSize).
  //
  // P2 (arch, frontier-liveness exclusion): the AND NOT EXISTS below NEVER
  // archives a terminal qitem still referenced by a LIVE (active/waiting)
  // workflow instance's current frontier. It MIRRORS the queue-CLOSE-path
  // sibling `createWorkflowFrontierPredicate` (workflow-frontier-guard.ts,
  // WF3 FR-6) — same invariant (`status IN ('active','waiting')` +
  // `current_frontier_json LIKE '%"<qitemId>"%'`), enforced here at the
  // ARCHIVAL-SELECTION seam instead of the close seam (orch ruling: keep this
  // maintenance module standalone/DB-scoped rather than threading the injected
  // predicate). It now protects packet-addressed parallel frontiers as well as
  // the legacy serial case. `workflow_instances` is a core
  // migrated table (always present when the tick runs post-migration).
  // workspaces-hxz2 S20: SQL selects the candidates; archivableQitems decides on the Instants and bounds the batch.
  const eligible = archivableQitems(db, terminalStates, cutoff, batchSize);

  if (eligible.length === 0) {
    return { archivedQitems: 0, archivedRows: 0 };
  }

  const activeColumns = new Set(
    (db.prepare("PRAGMA table_info(queue_transitions)").all() as Array<{ name: string }>).map((row) => row.name),
  );
  const archiveColumns = new Set(
    (db.prepare("PRAGMA table_info(queue_transitions_archive)").all() as Array<{ name: string }>).map((row) => row.name),
  );
  if (activeColumns.has("identity_provenance") && !archiveColumns.has("identity_provenance")) {
    throw new Error("queue-retention: archive lacks identity_provenance; apply migrations before archiving");
  }
  const identityColumn = activeColumns.has("identity_provenance") ? ", identity_provenance" : "";
  const carriesOwnerNotification = ["owner_notification_kind", "owner_notification_level"]
    .every((column) => activeColumns.has(column) && archiveColumns.has(column));
  const ownerInsert = carriesOwnerNotification ? ", owner_notification_kind, owner_notification_level" : "";
  const ownerSelect = carriesOwnerNotification ? ", owner_notification_kind, owner_notification_level" : "";
  const selectRows = db.prepare(
    `INSERT INTO queue_transitions_archive (
       transition_id, qitem_id, ts, state, transition_note,
       actor_session, closure_reason, closure_target${identityColumn}${ownerInsert}, archived_at
     )
     SELECT transition_id, qitem_id, ts, state, transition_note,
            actor_session, closure_reason, closure_target${identityColumn}${ownerSelect}, ?
       FROM queue_transitions
      WHERE qitem_id = ?`,
  );
  const deleteRows = db.prepare(`DELETE FROM queue_transitions WHERE qitem_id = ?`);

  // One transaction PER qitem: the move for a given qitem is all-or-nothing, and
  // a batch that fails partway leaves already-moved qitems durably archived.
  const moveOne = db.transaction((qitemId: QitemId): number => {
    const inserted = selectRows.run(opts.nowIso, qitemId).changes;
    deleteRows.run(qitemId);
    return inserted;
  });

  let archivedRows = 0;
  for (const { qitemId } of eligible) {
    archivedRows += moveOne(qitemId);
  }
  return { archivedQitems: eligible.length, archivedRows };
}

export interface PruneBatchResult {
  /** watchdog_history rows deleted this batch */
  deletedRows: number;
}

/**
 * ONE bounded batch: DELETE up to `batchSize` watchdog_history rows that are
 * older than the cutoff AND outside the most-recent-K per job. The per-job
 * recency rank rides idx_watchdog_history_job_recent (job_id, evaluated_at DESC).
 * Count strictly newer rows so exact-timestamp ties at the keep boundary
 * over-KEEP (never over-delete) — the safe direction.
 */
export function pruneWatchdogHistory(
  db: Database.Database,
  opts: RetentionOptions,
): PruneBatchResult {
  const batchSize = opts.batchSize ?? RETENTION_DEFAULTS.batchSize;
  const keepPerJob = opts.watchdogKeepPerJob ?? RETENTION_DEFAULTS.watchdogKeepPerJob;
  const cutoff = cutoffIso(
    opts.nowIso,
    opts.watchdogRetentionDays ?? RETENTION_DEFAULTS.watchdogRetentionDays,
  );

  const result = db
    .prepare(
      // "Rows strictly newer in the same job" is rank() - 1 over the job, newest first: ties share
      // a rank, so a tie at the keep boundary is kept, exactly as the strict `>` count kept it.
      // One ordered pass over the index per batch. The correlated count this replaces recounted
      // every newer row for each candidate, and with a long retention-off backlog the planner
      // scans oldest-first, so the first sweep after it took quadratic time (22 s for 50,000 rows).
      // The RSI D15 source (rsi/retention-growth-source.ts) counts with the same predicate.
      `DELETE FROM watchdog_history
        WHERE history_id IN (
          SELECT history_id
            FROM (
              SELECT history_id, evaluated_at,
                     rank() OVER (PARTITION BY job_id ORDER BY evaluated_at DESC) - 1 AS newer
                FROM watchdog_history
            )
           WHERE evaluated_at < ?
             AND newer >= ?
           LIMIT ?
        )`,
    )
    .run(cutoff, keepPerJob, batchSize);

  return { deletedRows: result.changes };
}

/**
 * 51-08 A2 — ONE bounded batch: DELETE up to `batchSize` usage_samples rows
 * whose captured_at predates the retention cutoff (PM-ruled default 14d,
 * tunable). usage_samples is TELEMETRY under the watchdog_history contract —
 * plain delete, no audit archive. A seat idle past the window loses its rows;
 * the query surfaces render honest-unknown, never a preserved stale value.
 * `<` semantics: an exact-cutoff row survives (over-keep, the safe direction).
 */
export function pruneUsageSamples(
  db: Database.Database,
  opts: RetentionOptions,
): PruneBatchResult {
  const batchSize = opts.batchSize ?? RETENTION_DEFAULTS.batchSize;
  const cutoff = cutoffIso(
    opts.nowIso,
    opts.usageSamplesRetentionDays ?? RETENTION_DEFAULTS.usageSamplesRetentionDays,
  );
  const result = db
    .prepare(
      `DELETE FROM usage_samples
        WHERE id IN (
          SELECT id FROM usage_samples WHERE captured_at < ? LIMIT ?
        )`,
    )
    .run(cutoff, batchSize);
  return { deletedRows: result.changes };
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

/**
 * The boot-sweep / daily-tick entry point: drain both retention passes in
 * bounded batches, yielding to the event loop between batches so a large
 * backlog can never wedge the daemon. Idempotent and safe to run on every boot.
 * Each pass stops when a batch is empty or the safety batch-cap is hit.
 */
export async function runQueueRetentionSweep(
  db: Database.Database,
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
    const batch = archiveAgedTerminalTransitions(db, opts);
    if (batch.archivedQitems === 0) break;
    summary.archivedQitems += batch.archivedQitems;
    summary.archivedRows += batch.archivedRows;
    summary.transitionBatches++;
    await yieldToLoop();
  }

  for (let i = 0; i < maxBatches; i++) {
    const batch = pruneWatchdogHistory(db, opts);
    if (batch.deletedRows === 0) break;
    summary.watchdogDeleted += batch.deletedRows;
    summary.watchdogBatches++;
    await yieldToLoop();
  }

  for (let i = 0; i < maxBatches; i++) {
    const batch = pruneUsageSamples(db, opts);
    if (batch.deletedRows === 0) break;
    summary.usageSamplesDeleted += batch.deletedRows;
    summary.usageSamplesBatches++;
    await yieldToLoop();
  }

  return summary;
}
