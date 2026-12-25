import type Database from "better-sqlite3";
import { SqliteQueueTransitions } from "./sqlite-queue-transitions.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";
import {
  archivableQitems, countArchivableTransitionRows, cutoffIso, DEFAULT_TERMINAL_STATES, RETENTION_DEFAULTS, runQueueRetentionSweepWithBatches,
  type ArchivableTransitionCount, type ArchiveBatchResult, type PruneBatchResult, type RetentionOptions,
  type RetentionSweepSummary, type RetentionTransitions as DomainRetentionTransitions,
} from "../domain/queue/queue-retention.js";
import type { QueueTransitions } from "../domain/queue-transition-log.js";
import { timeTextOf } from "../domain/time-values.js";
import {
  NON_ACTIVITY_EPHEMERAL_EVENT_TYPES,
  type RetentionCutoffPlan,
} from "../domain/retention/retention-policy.js";
import {
  decideWatchdogHistoryGeneral,
  decideWatchdogQuietSkip,
} from "../domain/retention/watchdog-history-retention.js";
import { RetentionNumericUnavailableError } from "../domain/retention/storage-retention-port.js";
import type {
  LanePrunableCount,
  RetentionArchiveBatchResult,
  RetentionPruneBatchResult,
  RetentionScanCursor,
  StoragePrunableCounts,
  StorageRetentionPort,
} from "../domain/retention/storage-retention-port.js";


type RetentionTransitions = DomainRetentionTransitions;
type ArchiveTransitions = RetentionTransitions & Pick<QueueTransitions, "archiveSelected">;

function assertRetentionConnection(db: Database.Database, transitions: RetentionTransitions): void {
  if (!sqliteConnectionOf(transitions).sharesConnectionWith(db)) throw new Error("queue-retention: transition reader uses a different connection");
}

/** Count using a transition reader on the same connection as the archive writer. */
export function countArchivableTransitions(db: Database.Database, opts: RetentionOptions, transitions: RetentionTransitions): ArchivableTransitionCount {
  assertRetentionConnection(db, transitions);
  return countArchivableTransitionRows(opts, transitions);
}

/** Cooperative yield between bounded batches so a large prune cannot starve the
 *  event loop (better-sqlite3 is synchronous — each batch runs to completion,
 *  the yield is what keeps the loop responsive across batches). */
function yieldToLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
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
  transitions: ArchiveTransitions,
): ArchiveBatchResult {
  assertRetentionConnection(db, transitions);
  const terminalStates = opts.terminalStates ?? DEFAULT_TERMINAL_STATES;
  const batchSize = opts.batchSize ?? RETENTION_DEFAULTS.batchSize;
  const cutoff = cutoffIso(
    opts.nowIso,
    opts.transitionsRetentionDays ?? RETENTION_DEFAULTS.transitionsRetentionDays,
  );

  // Eligible = terminal qitems whose newest transition Instant predates the cutoff (archivableQitems: SQL candidates driven off
  // queue_items with a correlated MAX(ts) on idx_queue_transitions_qitem, decided on the Instants, bounded by batchSize).
  //
  // P2 (arch, frontier-liveness exclusion): archivableQitems NEVER archives a terminal qitem still held in a LIVE workflow instance's
  // current frontier. The candidates carry the holders' statuses and the queue domain decides on the workflow's liveness rule (the same
  // rule the queue-CLOSE-path sibling `createWorkflowFrontierPredicate` reads through findLiveFrontierHolder), workspaces-pocg.34 F615.
  // It protects packet-addressed parallel frontiers as well as the legacy serial case. `workflow_instances` is a core migrated table.
  // workspaces-hxz2 S20: SQL selects the candidates; archivableQitems decides on the Instants and bounds the batch.
  const eligible = archivableQitems(transitions, terminalStates, cutoff, batchSize);

  if (eligible.length === 0) {
    return { archivedQitems: 0, archivedRows: 0 };
  }

  const archivedRows = transitions.archiveSelected(eligible.map(({ qitemId }) => qitemId), timeTextOf(opts.nowIso));

  return { archivedQitems: eligible.length, archivedRows };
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

function assertSafeUsageSampleIds(db: Database.Database): void {
  const unsafe = db.prepare("SELECT 1 FROM usage_samples WHERE id > ? OR id < ? LIMIT 1")
    .get(Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER);
  if (unsafe) throw new RetentionNumericUnavailableError("usage_samples.id");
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
  return db.transaction(() => {
    assertSafeUsageSampleIds(db);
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
  })();
}

/** Legacy API backed by the same domain batch orchestration and this SQLite connection. */
export function runQueueRetentionSweep(
  db: Database.Database,
  opts: RetentionOptions,
  transitions: ArchiveTransitions,
): Promise<RetentionSweepSummary> {
  return runQueueRetentionSweepWithBatches({
    archive: (options) => archiveAgedTerminalTransitions(db, options, transitions),
    pruneWatchdog: (options) => pruneWatchdogHistory(db, options),
    pruneUsage: (options) => pruneUsageSamples(db, options),
    yieldToLoop,
  }, opts);
}

const EMPTY_COUNT: LanePrunableCount = {
  total: 0,
  prunable: 0,
  firstId: null,
  lastId: null,
  firstSeen: null,
  lastSeen: null,
};

/** Same UTC millisecond bound used by SqliteUsageSampleStore (adapters/sqlite-usage-samples.ts). */
function capturedAtBound(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) return value;
  const [year = NaN, month = NaN, day = NaN, hour = NaN, minute = NaN, second = NaN] = match.slice(1, 7).map(Number);
  const local = new Date(0);
  local.setUTCFullYear(year, month - 1, day);
  local.setUTCHours(hour, minute, second, 0);
  const fraction = match[7] ?? "";
  const ms = Number(fraction.slice(0, 3).padEnd(3, "0"));
  const extra = fraction.length > 3 && /[1-9]/.test(fraction.slice(3)) ? 1 : 0;
  let offsetMinutes = 0;
  const zone = value.slice(match[0].length - (value.endsWith("Z") ? 1 : 6));
  if (zone !== "Z") {
    const sign = zone.startsWith("-") ? -1 : 1;
    offsetMinutes = sign * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6)));
  }
  return new Date(local.getTime() + ms + extra - offsetMinutes * 60_000).toISOString();
}

function minStr(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return a < b ? a : b;
}

function maxStr(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return a > b ? a : b;
}

function minNum(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return a < b ? a : b;
}

function maxNum(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return a > b ? a : b;
}

type SqliteScanAt = string | number | Uint8Array;
interface EncodedScanAt {
  readonly k: "s" | "n" | "b";
  readonly v: string | number;
}
interface GeneralWatchdogCursor {
  readonly jobId: string;
  readonly at: SqliteScanAt;
  readonly rid: number;
}
interface QuietSkipWatchdogCursor {
  readonly at: SqliteScanAt;
  readonly rid: number;
}

function toSqliteScanAt(raw: unknown): SqliteScanAt {
  if (typeof raw === "string" || typeof raw === "number") return raw;
  if (raw instanceof Uint8Array) return raw;
  throw new Error(`sqlite-storage-retention: unexpected evaluated_at SQLite type (${typeof raw})`);
}

function encodeScanAt(at: SqliteScanAt): EncodedScanAt {
  if (typeof at === "string") return { k: "s", v: at };
  if (typeof at === "number") return { k: "n", v: at };
  return { k: "b", v: Buffer.from(at).toString("base64") };
}

function decodeScanAt(raw: unknown): SqliteScanAt {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("sqlite-storage-retention: malformed retention cursor timestamp");
  }
  const rec = raw as Record<string, unknown>;
  if (rec["k"] === "s" && typeof rec["v"] === "string") return rec["v"];
  if (rec["k"] === "n" && typeof rec["v"] === "number" && Number.isFinite(rec["v"])) return rec["v"];
  if (rec["k"] === "b" && typeof rec["v"] === "string") return Buffer.from(rec["v"], "base64");
  throw new Error("sqlite-storage-retention: malformed retention cursor timestamp");
}

function encodeGeneralCursor(pos: GeneralWatchdogCursor): RetentionScanCursor {
  return JSON.stringify({ lane: "general", jobId: pos.jobId, at: encodeScanAt(pos.at), rid: pos.rid });
}

function decodeGeneralCursor(cursor: RetentionScanCursor): GeneralWatchdogCursor {
  const parsed: unknown = JSON.parse(cursor);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("sqlite-storage-retention: malformed general watchdog cursor");
  }
  const rec = parsed as Record<string, unknown>;
  if (rec["lane"] !== "general" || typeof rec["jobId"] !== "string" || typeof rec["rid"] !== "number" || !Number.isInteger(rec["rid"])) {
    throw new Error("sqlite-storage-retention: malformed general watchdog cursor");
  }
  return { jobId: rec["jobId"], at: decodeScanAt(rec["at"]), rid: rec["rid"] };
}

function encodeQuietSkipCursor(pos: QuietSkipWatchdogCursor): RetentionScanCursor {
  return JSON.stringify({ lane: "quiet_skip", at: encodeScanAt(pos.at), rid: pos.rid });
}

function decodeQuietSkipCursor(cursor: RetentionScanCursor): QuietSkipWatchdogCursor {
  const parsed: unknown = JSON.parse(cursor);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("sqlite-storage-retention: malformed quiet-skip watchdog cursor");
  }
  const rec = parsed as Record<string, unknown>;
  if (rec["lane"] !== "quiet_skip" || typeof rec["rid"] !== "number" || !Number.isInteger(rec["rid"])) {
    throw new Error("sqlite-storage-retention: malformed quiet-skip watchdog cursor");
  }
  return { at: decodeScanAt(rec["at"]), rid: rec["rid"] };
}

interface UsageSeriesRow {
  readonly id: number;
  readonly seat_session: string;
  readonly window: string | null;
  readonly source: string | null;
}

interface AgedUsageRow extends UsageSeriesRow {
  readonly lane: string;
  readonly captured_at: string;
}
interface UsageSampleCursor {
  readonly usageLane: string;
  readonly at: string;
  readonly id: number;
}

function encodeUsageSampleCursor(pos: UsageSampleCursor): RetentionScanCursor {
  return JSON.stringify({ lane: "usage_samples", usageLane: pos.usageLane, at: pos.at, id: pos.id });
}

function decodeUsageSampleCursor(cursor: RetentionScanCursor): UsageSampleCursor {
  const parsed: unknown = JSON.parse(cursor);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("sqlite-storage-retention: malformed usage sample cursor");
  }
  const rec = parsed as Record<string, unknown>;
  if (rec["lane"] !== "usage_samples" || typeof rec["usageLane"] !== "string" || typeof rec["at"] !== "string" || typeof rec["id"] !== "number" || !Number.isSafeInteger(rec["id"])) {
    throw new Error("sqlite-storage-retention: malformed usage sample cursor");
  }
  return { usageLane: rec["usageLane"], at: rec["at"], id: rec["id"] };
}

interface AgedActivityRow {
  readonly seq: number;
  readonly node_id: string | null;
  readonly created_at: string;
}
interface AgentActivityCursor {
  readonly at: string;
  readonly seq: number;
}

function encodeAgentActivityCursor(pos: AgentActivityCursor): RetentionScanCursor {
  return JSON.stringify({ lane: "agent_activity", at: pos.at, seq: pos.seq });
}

function decodeAgentActivityCursor(cursor: RetentionScanCursor): AgentActivityCursor {
  const parsed: unknown = JSON.parse(cursor);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("sqlite-storage-retention: malformed agent activity cursor");
  }
  const rec = parsed as Record<string, unknown>;
  if (rec["lane"] !== "agent_activity" || typeof rec["at"] !== "string" || typeof rec["seq"] !== "number" || !Number.isInteger(rec["seq"])) {
    throw new Error("sqlite-storage-retention: malformed agent activity cursor");
  }
  return { at: rec["at"], seq: rec["seq"] };
}

/**
 * SQLite adapter for StorageRetentionPort (workspaces-vxhz).
 * Every delete and count rides existing indexes (migrations 032, 047, 062, 084, 094, 114)
 * with zero TEMP B-TREE sorts.
 */
export class SqliteStorageRetentionAdapter implements StorageRetentionPort {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }

  private hasTable(table: string): boolean {
    const row = this.db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table) as { ok: number } | undefined;
    return row !== undefined;
  }

  private hasWatchdogQuietSkipColumns(): boolean {
    if (!this.hasTable("watchdog_history")) return false;
    const cols = new Set(
      (this.db.prepare("PRAGMA table_info(watchdog_history)").all() as { name: string }[]).map((r) => r.name),
    );
    return cols.has("outcome") && cols.has("skip_reason") && cols.has("evaluation_notes");
  }

  /** Loose index scan of distinct job_ids in watchdog_history via idx_watchdog_history_job_recent (no TEMP B-TREE). */
  private distinctWatchdogJobIds(fromJobId?: string): string[] {
    const rows = fromJobId === undefined
      ? (this.db
          .prepare(
            `WITH RECURSIVE jobs(j) AS (
               SELECT MIN(job_id) FROM watchdog_history
               UNION ALL
               SELECT (SELECT MIN(job_id) FROM watchdog_history WHERE job_id > j) FROM jobs WHERE j IS NOT NULL
             )
             SELECT j FROM jobs WHERE j IS NOT NULL`,
          )
          .all() as { j: string }[])
      : (this.db
          .prepare(
            `WITH RECURSIVE jobs(j) AS (
               SELECT MIN(job_id) FROM watchdog_history WHERE job_id >= ?
               UNION ALL
               SELECT (SELECT MIN(job_id) FROM watchdog_history WHERE job_id > j) FROM jobs WHERE j IS NOT NULL
             )
             SELECT j FROM jobs WHERE j IS NOT NULL`,
          )
          .all(fromJobId) as { j: string }[]);
    return rows.map((r) => r.j);
  }

  /**
   * Effective exclusive upper bound on `evaluated_at` for one job that guarantees
   * (a) age < cutoff AND (b) at least `keepPerJob` strictly-newer rows survive (preserving
   * exact-timestamp ties at the Kth boundary — mathematically identical to rank() - 1 >= keepPerJob).
   * Returns null if fewer than `keepPerJob` rows exist for the job.
   */
  private watchdogJobEffectiveCutoff(jobId: string, cutoffIso: string, keepPerJob: number): string | null {
    if (keepPerJob === 0) return cutoffIso;
    const kth = this.db
      .prepare(
        "SELECT evaluated_at FROM watchdog_history WHERE job_id = ? ORDER BY evaluated_at DESC LIMIT 1 OFFSET ?",
      )
      .get(jobId, keepPerJob - 1) as { evaluated_at: unknown } | undefined;
    if (!kth || typeof kth.evaluated_at !== "string") return null;
    return kth.evaluated_at < cutoffIso ? kth.evaluated_at : cutoffIso;
  }

  /** Distinct node_ids that have `agent.activity` rows, via loose index scan on idx_events_node_type_seq. */
  private distinctActivityNodeIds(): string[] {
    const rows = this.db
      .prepare(
        `WITH RECURSIVE nodes(n) AS (
           SELECT MIN(node_id) FROM events WHERE node_id IS NOT NULL
           UNION ALL
           SELECT (SELECT MIN(node_id) FROM events WHERE node_id > n) FROM nodes WHERE n IS NOT NULL
         )
         SELECT n FROM nodes WHERE n IS NOT NULL`,
      )
      .all() as { n: string }[];
    return rows.map((r) => r.n);
  }

  /** The `keepPerNode`-th newest `seq` for a node's `agent.activity` rows via idx_events_node_type_seq. */
  private agentActivityKthSeq(nodeId: string, keepPerNode: number): number | null {
    const row = this.db
      .prepare(
        "SELECT seq FROM events WHERE node_id = ? AND type = 'agent.activity' ORDER BY seq DESC LIMIT 1 OFFSET ?",
      )
      .get(nodeId, keepPerNode - 1) as { seq: number } | undefined;
    return row ? row.seq : null;
  }

  /** Distinct lanes in usage_samples, from the given one on, via loose index scan on idx_usage_samples_lane_captured_at (no TEMP B-TREE). */
  private distinctUsageLanes(from = ""): string[] {
    const rows = this.db
      .prepare(
        `WITH RECURSIVE lanes(l) AS (
           SELECT MIN(lane) FROM usage_samples WHERE lane >= ?
           UNION ALL
           SELECT (SELECT MIN(lane) FROM usage_samples WHERE lane > l) FROM lanes WHERE l IS NOT NULL
         )
         SELECT l FROM lanes WHERE l IS NOT NULL`,
      )
      .all(from) as { l: string }[];
    return rows.map((r) => r.l);
  }

  /**
   * Whether a sample is the newest of its series, which keep-latest protects (workspaces-vxhz N2):
   *  - lane='context': one series per seat_session, via idx_usage_samples_context_latest;
   *  - lane='provider_window': one per (seat_session, window, source), via idx_usage_samples_window_latest; a sample without a window is in none.
   * Asked of the aged samples only, once for each series: listing the newest of every series read both lanes whole, for each batch (workspaces-bh7w0).
   */
  private newestUsageSample(): (lane: string, row: UsageSeriesRow) => boolean {
    const ofSeat = this.db.prepare<[string], number>(
      "SELECT id FROM usage_samples WHERE lane = 'context' AND seat_session = ? ORDER BY id DESC LIMIT 1",
    ).pluck();
    const ofWindow = this.db.prepare<[string, string, string | null], number>(
      `SELECT id FROM usage_samples
        WHERE lane = 'provider_window' AND seat_session = ? AND window = ? AND source IS ?
        ORDER BY id DESC LIMIT 1`,
    ).pluck();
    const newest: Map<string, number | undefined> = new Map();
    const newestOf = (series: readonly (string | null)[], read: () => number | undefined): number | undefined => {
      const key = JSON.stringify(series);
      if (!newest.has(key)) newest.set(key, read());
      return newest.get(key);
    };
    return (lane, { id, seat_session: seat, window, source }) => {
      if (lane === "context") return newestOf([lane, seat], () => ofSeat.get(seat)) === id;
      if (lane !== "provider_window" || window === null) return false;
      return newestOf([lane, seat, window, source], () => ofWindow.get(seat, window, source)) === id;
    };
  }

  countPrunable(plan: RetentionCutoffPlan): StoragePrunableCounts {
    return {
      queueTransitions: this.countTransitions(plan),
      watchdogHistory: this.countWatchdogGeneral(plan),
      watchdogQuietSkips: this.countWatchdogQuietSkips(plan),
      usageSamples: this.countUsageSamples(plan),
      eventsAgentActivity: this.countAgentActivityEvents(plan),
      eventsOtherEphemeral: this.countOtherEphemeralEvents(plan),
    };
  }

  private countTransitions(plan: RetentionCutoffPlan): LanePrunableCount {
    if (!this.hasTable("queue_transitions") || !this.hasTable("queue_items")) return EMPTY_COUNT;
    const transitionsRetentionDays = Math.max(
      0,
      (Date.parse(plan.nowIso) - Date.parse(plan.transitionsCutoffIso)) / 86_400_000,
    );
    const c = countArchivableTransitions(this.db, {
      nowIso: plan.nowIso,
      terminalStates: plan.policy.terminalStates,
      transitionsRetentionDays,
    }, new SqliteQueueTransitions(this.db));
    return {
      total: c.total,
      prunable: c.stale,
      firstId: c.firstId,
      lastId: c.lastId,
      firstSeen: c.firstSeen,
      lastSeen: c.lastSeen,
    };
  }

  private countWatchdogGeneral(plan: RetentionCutoffPlan): LanePrunableCount {
    if (!this.hasTable("watchdog_history")) return { ...EMPTY_COUNT, unreadable: 0 };
    const { total } = this.db.prepare("SELECT count(*) AS total FROM watchdog_history").get() as { total: number };
    let prunable = 0;
    let unreadable = 0;
    let firstId: number | null = null;
    let lastId: number | null = null;
    let firstSeen: string | null = null;
    let lastSeen: string | null = null;
    const hasAuditedCols = this.hasWatchdogQuietSkipColumns();
    if (!hasAuditedCols) {
      const legacyStmt = this.db.prepare(
        `SELECT count(*) AS c, min(rowid) AS first_id, max(rowid) AS last_id,
                min(evaluated_at) AS first_seen, max(evaluated_at) AS last_seen
           FROM watchdog_history
          WHERE job_id = ? AND evaluated_at < ?`,
      );
      for (const jobId of this.distinctWatchdogJobIds()) {
        const bound = this.watchdogJobEffectiveCutoff(jobId, plan.watchdogGeneralCutoffIso, plan.policy.watchdogKeepPerJob);
        if (bound === null) continue;
        const row = legacyStmt.get(jobId, bound) as {
          c: number; first_id: number | null; last_id: number | null; first_seen: string | null; last_seen: string | null;
        };
        if (row.c === 0) continue;
        prunable += row.c;
        firstId = minNum(firstId, row.first_id);
        lastId = maxNum(lastId, row.last_id);
        firstSeen = minStr(firstSeen, row.first_seen);
        lastSeen = maxStr(lastSeen, row.last_seen);
      }
      return { total, prunable, unreadable: 0, firstId, lastId, firstSeen, lastSeen };
    }

    // Stream aged candidates per job via idx_watchdog_history_job_recent (zero TEMP B-TREE, no full-table load);
    // the domain decides prunable vs audited vs unreadable evidence (workspaces-43k2.4.9).
    const candidateStmt = this.db.prepare(
      `SELECT rowid AS rid, evaluated_at, skip_reason, evaluation_notes
         FROM watchdog_history
        WHERE job_id = ? AND evaluated_at < ?`,
    );
    for (const jobId of this.distinctWatchdogJobIds()) {
      const bound = this.watchdogJobEffectiveCutoff(jobId, plan.watchdogGeneralCutoffIso, plan.policy.watchdogKeepPerJob);
      if (bound === null) continue;
      const auditedBound = this.watchdogJobEffectiveCutoff(jobId, plan.watchdogAuditedCutoffIso, plan.policy.watchdogKeepPerJob);
      for (const row of candidateStmt.iterate(jobId, bound) as Iterable<{
        rid: number; evaluated_at: unknown; skip_reason: unknown; evaluation_notes: unknown;
      }>) {
        const outcome = decideWatchdogHistoryGeneral({
          row: { evaluatedAt: row.evaluated_at, skipReason: row.skip_reason, evaluationNotes: row.evaluation_notes },
          generalBoundIso: bound,
          auditedBoundIso: auditedBound,
          policy: plan.policy,
        });
        if (outcome === "keep_unreadable") {
          unreadable += 1;
          continue;
        }
        if (outcome !== "prune") continue;
        prunable += 1;
        firstId = minNum(firstId, row.rid);
        lastId = maxNum(lastId, row.rid);
        if (typeof row.evaluated_at === "string") {
          firstSeen = minStr(firstSeen, row.evaluated_at);
          lastSeen = maxStr(lastSeen, row.evaluated_at);
        }
      }
    }
    return { total, prunable, unreadable, firstId, lastId, firstSeen, lastSeen };
  }

  private countWatchdogQuietSkips(plan: RetentionCutoffPlan): LanePrunableCount {
    if (!this.hasWatchdogQuietSkipColumns()) return { ...EMPTY_COUNT, unreadable: 0 };
    const { total } = this.db
      .prepare("SELECT count(*) AS total FROM watchdog_history WHERE outcome = 'skipped'")
      .get() as { total: number };
    const jobBounds: Map<string, string | null> = new Map();
    for (const jobId of this.distinctWatchdogJobIds()) {
      jobBounds.set(jobId, this.watchdogJobEffectiveCutoff(jobId, plan.watchdogQuietSkipCutoffIso, plan.policy.watchdogQuietSkipKeepPerJob));
    }
    // Stream aged skipped candidates via idx_watchdog_history_outcome_recent; domain decides prune vs audited vs unreadable.
    const stmt = this.db.prepare(
      `SELECT rowid AS rid, job_id, evaluated_at, skip_reason, evaluation_notes
         FROM watchdog_history
        WHERE outcome = 'skipped' AND evaluated_at < ?`,
    );
    let prunable = 0;
    let unreadable = 0;
    let firstId: number | null = null;
    let lastId: number | null = null;
    let firstSeen: string | null = null;
    let lastSeen: string | null = null;
    for (const row of stmt.iterate(plan.watchdogQuietSkipCutoffIso) as Iterable<{
      rid: number; job_id: string; evaluated_at: unknown; skip_reason: unknown; evaluation_notes: unknown;
    }>) {
      const bound = jobBounds.get(row.job_id) ?? null;
      if (bound === null) continue;
      const outcome = decideWatchdogQuietSkip({
        row: { evaluatedAt: row.evaluated_at, skipReason: row.skip_reason, evaluationNotes: row.evaluation_notes },
        quietSkipBoundIso: bound,
        policy: plan.policy,
      });
      if (outcome === "keep_unreadable") {
        unreadable += 1;
        continue;
      }
      if (outcome !== "prune") continue;
      prunable += 1;
      firstId = minNum(firstId, row.rid);
      lastId = maxNum(lastId, row.rid);
      if (typeof row.evaluated_at === "string") {
        firstSeen = minStr(firstSeen, row.evaluated_at);
        lastSeen = maxStr(lastSeen, row.evaluated_at);
      }
    }
    return { total, prunable, unreadable, firstId, lastId, firstSeen, lastSeen };
  }

  private countUsageSamples(plan: RetentionCutoffPlan): LanePrunableCount {
    if (!this.hasTable("usage_samples")) return EMPTY_COUNT;
    assertSafeUsageSampleIds(this.db);
    const { total } = this.db.prepare("SELECT count(*) AS total FROM usage_samples").get() as { total: number };
    const bound = capturedAtBound(plan.usageSamplesCutoffIso);
    let prunable = 0;
    let firstId: number | null = null;
    let lastId: number | null = null;
    let firstSeen: string | null = null;
    let lastSeen: string | null = null;

    if (!plan.policy.usageKeepLatestPerLane) {
      const stmt = this.db.prepare(
        `SELECT count(*) AS c, min(id) AS first_id, max(id) AS last_id,
                min(captured_at) AS first_seen, max(captured_at) AS last_seen
           FROM usage_samples WHERE lane = ? AND captured_at < ?`,
      );
      for (const lane of this.distinctUsageLanes()) {
        const row = stmt.get(lane, bound) as {
          c: number; first_id: number | null; last_id: number | null; first_seen: string | null; last_seen: string | null;
        };
        if (row.c === 0) continue;
        prunable += row.c;
        firstId = minNum(firstId, row.first_id);
        lastId = maxNum(lastId, row.last_id);
        firstSeen = minStr(firstSeen, row.first_seen);
        lastSeen = maxStr(lastSeen, row.last_seen);
      }
      return { total, prunable, firstId, lastId, firstSeen, lastSeen };
    }

    const rowStmt = this.db.prepare<[string, string], UsageSeriesRow & { readonly captured_at: string }>(
      "SELECT id, seat_session, window, source, captured_at FROM usage_samples WHERE lane = ? AND captured_at < ?",
    );
    const isNewest = this.newestUsageSample();
    for (const lane of this.distinctUsageLanes()) {
      for (const row of rowStmt.iterate(lane, bound)) {
        if (isNewest(lane, row)) continue;
        prunable += 1;
        firstId = minNum(firstId, row.id);
        lastId = maxNum(lastId, row.id);
        firstSeen = minStr(firstSeen, row.captured_at);
        lastSeen = maxStr(lastSeen, row.captured_at);
      }
    }
    return { total, prunable, firstId, lastId, firstSeen, lastSeen };
  }

  private assertSafeEventSeqs(): void {
    const unsafe = this.db.prepare("SELECT 1 FROM events WHERE seq > ? OR seq < ? LIMIT 1")
      .get(Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER);
    if (unsafe) throw new RetentionNumericUnavailableError("events.seq");
  }

  private countAgentActivityEvents(plan: RetentionCutoffPlan): LanePrunableCount {
    if (!this.hasTable("events")) return EMPTY_COUNT;
    this.assertSafeEventSeqs();
    const { total } = this.db
      .prepare("SELECT count(*) AS total FROM events WHERE type = 'agent.activity'")
      .get() as { total: number };
    const stmt = this.db.prepare(
      `SELECT count(*) AS c, min(seq) AS first_id, max(seq) AS last_id,
              min(created_at) AS first_seen, max(created_at) AS last_seen
         FROM events
        WHERE node_id = ? AND type = 'agent.activity' AND seq < ? AND created_at < datetime(?)`,
    );
    let prunable = 0;
    let firstId: number | null = null;
    let lastId: number | null = null;
    let firstSeen: string | null = null;
    let lastSeen: string | null = null;
    for (const nodeId of this.distinctActivityNodeIds()) {
      const kthSeq = this.agentActivityKthSeq(nodeId, plan.policy.agentActivityKeepPerNode);
      if (kthSeq === null) continue;
      const row = stmt.get(nodeId, kthSeq, plan.ephemeralEventsCutoffIso) as {
        c: number; first_id: number | null; last_id: number | null; first_seen: string | null; last_seen: string | null;
      };
      if (row.c === 0) continue;
      prunable += row.c;
      firstId = minNum(firstId, row.first_id);
      lastId = maxNum(lastId, row.last_id);
      firstSeen = minStr(firstSeen, row.first_seen);
      lastSeen = maxStr(lastSeen, row.last_seen);
    }
    return { total, prunable, firstId, lastId, firstSeen, lastSeen };
  }

  private countOtherEphemeralEvents(plan: RetentionCutoffPlan): LanePrunableCount {
    if (!this.hasTable("events")) return EMPTY_COUNT;
    this.assertSafeEventSeqs();
    const totalStmt = this.db.prepare("SELECT count(*) AS c FROM events WHERE type = ?");
    const staleStmt = this.db.prepare(
      `SELECT count(*) AS c, min(seq) AS first_id, max(seq) AS last_id,
              min(created_at) AS first_seen, max(created_at) AS last_seen
         FROM events WHERE type = ? AND created_at < datetime(?)`,
    );
    let total = 0;
    let prunable = 0;
    let firstId: number | null = null;
    let lastId: number | null = null;
    let firstSeen: string | null = null;
    let lastSeen: string | null = null;
    for (const eventType of NON_ACTIVITY_EPHEMERAL_EVENT_TYPES) {
      total += (totalStmt.get(eventType) as { c: number }).c;
      const row = staleStmt.get(eventType, plan.ephemeralEventsCutoffIso) as {
        c: number; first_id: number | null; last_id: number | null; first_seen: string | null; last_seen: string | null;
      };
      if (row.c === 0) continue;
      prunable += row.c;
      firstId = minNum(firstId, row.first_id);
      lastId = maxNum(lastId, row.last_id);
      firstSeen = minStr(firstSeen, row.first_seen);
      lastSeen = maxStr(lastSeen, row.last_seen);
    }
    return { total, prunable, firstId, lastId, firstSeen, lastSeen };
  }

  archiveTerminalTransitionsBatch(plan: RetentionCutoffPlan): RetentionArchiveBatchResult {
    if (!this.hasTable("queue_transitions") || !this.hasTable("queue_items")) {
      return { archivedQitems: 0, archivedRows: 0 };
    }
    return archiveAgedTerminalTransitions(this.db, {
      nowIso: plan.nowIso,
      terminalStates: plan.policy.terminalStates,
      transitionsRetentionDays: plan.policy.transitionsRetention.hours / 24,
      batchSize: plan.policy.batchSize,
    }, new SqliteQueueTransitions(this.db));
  }

  pruneWatchdogHistoryBatch(plan: RetentionCutoffPlan, cursor?: RetentionScanCursor): RetentionPruneBatchResult {
    if (!this.hasTable("watchdog_history")) {
      return { deletedRows: 0, scannedRows: 0, keptUnreadableRows: 0, nextCursor: null };
    }
    const hasAuditedCols = this.hasWatchdogQuietSkipColumns();
    if (!hasAuditedCols) {
      let remaining = plan.policy.batchSize;
      let deletedRows = 0;
      const legacyDel = this.db.prepare(
        `DELETE FROM watchdog_history
          WHERE history_id IN (
            SELECT history_id FROM watchdog_history
             WHERE job_id = ? AND evaluated_at < ?
             LIMIT ?
          )`,
      );
      for (const jobId of this.distinctWatchdogJobIds()) {
        if (remaining <= 0) break;
        const bound = this.watchdogJobEffectiveCutoff(jobId, plan.watchdogGeneralCutoffIso, plan.policy.watchdogKeepPerJob);
        if (bound === null) continue;
        const changes = legacyDel.run(jobId, bound, remaining).changes;
        deletedRows += changes;
        remaining -= changes;
      }
      return { deletedRows };
    }

    // Every query rides idx_watchdog_history_job_recent (job_id, evaluated_at DESC[, rowid ASC]) with zero TEMP B-TREE.
    // Bounded by watchdogScanBudgetPerBatch and resumed via cursor so kept rows are never re-scanned (workspaces-43k2.4.9 F1).
    const initialStmt = this.db.prepare(
      `SELECT rowid AS rid, history_id, evaluated_at, skip_reason, evaluation_notes
         FROM watchdog_history
        WHERE job_id = ? AND evaluated_at < ?
        ORDER BY evaluated_at DESC, rowid ASC`,
    );
    const sameTsStmt = this.db.prepare(
      `SELECT rowid AS rid, history_id, evaluated_at, skip_reason, evaluation_notes
         FROM watchdog_history
        WHERE job_id = ? AND evaluated_at = ? AND rowid > ?
        ORDER BY rowid ASC`,
    );
    const olderTsStmt = this.db.prepare(
      `SELECT rowid AS rid, history_id, evaluated_at, skip_reason, evaluation_notes
         FROM watchdog_history
        WHERE job_id = ? AND evaluated_at < ?
        ORDER BY evaluated_at DESC, rowid ASC`,
    );

    const parsedCursor = cursor !== undefined ? decodeGeneralCursor(cursor) : null;
    const scanBudget = plan.policy.watchdogScanBudgetPerBatch;
    const ids: string[] = [];
    let scannedRows = 0;
    let keptUnreadableRows = 0;
    let lastPos: GeneralWatchdogCursor | null = null;
    let stoppedEarly = false;

    interface GeneralCandidateRow {
      rid: number;
      history_id: string;
      evaluated_at: unknown;
      skip_reason: unknown;
      evaluation_notes: unknown;
    }

    for (const jobId of this.distinctWatchdogJobIds(parsedCursor?.jobId)) {
      if (stoppedEarly) break;
      const bound = this.watchdogJobEffectiveCutoff(jobId, plan.watchdogGeneralCutoffIso, plan.policy.watchdogKeepPerJob);
      if (bound === null) continue;
      const auditedBound = this.watchdogJobEffectiveCutoff(jobId, plan.watchdogAuditedCutoffIso, plan.policy.watchdogKeepPerJob);

      const openStreams: (() => Iterable<GeneralCandidateRow>)[] = [];
      if (parsedCursor !== null && jobId === parsedCursor.jobId) {
        const cursorAtIsPastBound = typeof parsedCursor.at === "string" && parsedCursor.at >= bound;
        if (!cursorAtIsPastBound) {
          openStreams.push(() => sameTsStmt.iterate(jobId, parsedCursor.at, parsedCursor.rid) as Iterable<GeneralCandidateRow>);
        }
        const olderUpper: SqliteScanAt = cursorAtIsPastBound ? bound : parsedCursor.at;
        openStreams.push(() => olderTsStmt.iterate(jobId, olderUpper) as Iterable<GeneralCandidateRow>);
      } else {
        openStreams.push(() => initialStmt.iterate(jobId, bound) as Iterable<GeneralCandidateRow>);
      }

      for (const openStream of openStreams) {
        if (stoppedEarly) break;
        for (const row of openStream()) {
          scannedRows += 1;
          lastPos = { jobId, at: toSqliteScanAt(row.evaluated_at), rid: row.rid };
          const outcome = decideWatchdogHistoryGeneral({
            row: { evaluatedAt: row.evaluated_at, skipReason: row.skip_reason, evaluationNotes: row.evaluation_notes },
            generalBoundIso: bound,
            auditedBoundIso: auditedBound,
            policy: plan.policy,
          });
          if (outcome === "keep_unreadable") {
            keptUnreadableRows += 1;
          } else if (outcome === "prune") {
            ids.push(row.history_id);
          }
          if (ids.length >= plan.policy.batchSize || scannedRows >= scanBudget) {
            stoppedEarly = true;
            break;
          }
        }
      }
    }

    const nextCursor = stoppedEarly && lastPos !== null ? encodeGeneralCursor(lastPos) : null;
    if (ids.length === 0) {
      return { deletedRows: 0, scannedRows, keptUnreadableRows, nextCursor };
    }
    const delStmt = this.db.prepare("DELETE FROM watchdog_history WHERE history_id = ?");
    const runTx = this.db.transaction((batch: readonly string[]): number => {
      let n = 0;
      for (const id of batch) n += delStmt.run(id).changes;
      return n;
    });
    return { deletedRows: runTx(ids), scannedRows, keptUnreadableRows, nextCursor };
  }

  pruneWatchdogQuietSkipsBatch(plan: RetentionCutoffPlan, cursor?: RetentionScanCursor): RetentionPruneBatchResult {
    if (!this.hasWatchdogQuietSkipColumns()) {
      return { deletedRows: 0, scannedRows: 0, keptUnreadableRows: 0, nextCursor: null };
    }
    const jobBounds: Map<string, string | null> = new Map();
    for (const jobId of this.distinctWatchdogJobIds()) {
      jobBounds.set(jobId, this.watchdogJobEffectiveCutoff(jobId, plan.watchdogQuietSkipCutoffIso, plan.policy.watchdogQuietSkipKeepPerJob));
    }

    // Every query rides idx_watchdog_history_outcome_recent (outcome, evaluated_at DESC[, rowid ASC]) with zero TEMP B-TREE.
    // Bounded by watchdogScanBudgetPerBatch and resumed via cursor so kept rows are never re-scanned (workspaces-43k2.4.9 F1).
    const initialStmt = this.db.prepare(
      `SELECT rowid AS rid, history_id, job_id, evaluated_at, skip_reason, evaluation_notes
         FROM watchdog_history
        WHERE outcome = 'skipped' AND evaluated_at < ?
        ORDER BY evaluated_at DESC, rowid ASC`,
    );
    const sameTsStmt = this.db.prepare(
      `SELECT rowid AS rid, history_id, job_id, evaluated_at, skip_reason, evaluation_notes
         FROM watchdog_history
        WHERE outcome = 'skipped' AND evaluated_at = ? AND rowid > ?
        ORDER BY rowid ASC`,
    );
    const olderTsStmt = this.db.prepare(
      `SELECT rowid AS rid, history_id, job_id, evaluated_at, skip_reason, evaluation_notes
         FROM watchdog_history
        WHERE outcome = 'skipped' AND evaluated_at < ?
        ORDER BY evaluated_at DESC, rowid ASC`,
    );

    const parsedCursor = cursor !== undefined ? decodeQuietSkipCursor(cursor) : null;
    const scanBudget = plan.policy.watchdogScanBudgetPerBatch;
    const ids: string[] = [];
    let scannedRows = 0;
    let keptUnreadableRows = 0;
    let lastPos: QuietSkipWatchdogCursor | null = null;
    let stoppedEarly = false;

    interface QuietCandidateRow {
      rid: number;
      history_id: string;
      job_id: string;
      evaluated_at: unknown;
      skip_reason: unknown;
      evaluation_notes: unknown;
    }

    const openStreams: (() => Iterable<QuietCandidateRow>)[] = [];
    if (parsedCursor !== null) {
      const cursorAtIsPastCutoff = typeof parsedCursor.at === "string" && parsedCursor.at >= plan.watchdogQuietSkipCutoffIso;
      if (!cursorAtIsPastCutoff) {
        openStreams.push(() => sameTsStmt.iterate(parsedCursor.at, parsedCursor.rid) as Iterable<QuietCandidateRow>);
      }
      const olderUpper: SqliteScanAt = cursorAtIsPastCutoff ? plan.watchdogQuietSkipCutoffIso : parsedCursor.at;
      openStreams.push(() => olderTsStmt.iterate(olderUpper) as Iterable<QuietCandidateRow>);
    } else {
      openStreams.push(() => initialStmt.iterate(plan.watchdogQuietSkipCutoffIso) as Iterable<QuietCandidateRow>);
    }

    for (const openStream of openStreams) {
      if (stoppedEarly) break;
      for (const row of openStream()) {
        scannedRows += 1;
        lastPos = { at: toSqliteScanAt(row.evaluated_at), rid: row.rid };
        const bound = jobBounds.get(row.job_id) ?? null;
        if (bound !== null) {
          const outcome = decideWatchdogQuietSkip({
            row: { evaluatedAt: row.evaluated_at, skipReason: row.skip_reason, evaluationNotes: row.evaluation_notes },
            quietSkipBoundIso: bound,
            policy: plan.policy,
          });
          if (outcome === "keep_unreadable") {
            keptUnreadableRows += 1;
          } else if (outcome === "prune") {
            ids.push(row.history_id);
          }
        }
        if (ids.length >= plan.policy.batchSize || scannedRows >= scanBudget) {
          stoppedEarly = true;
          break;
        }
      }
    }

    const nextCursor = stoppedEarly && lastPos !== null ? encodeQuietSkipCursor(lastPos) : null;
    if (ids.length === 0) {
      return { deletedRows: 0, scannedRows, keptUnreadableRows, nextCursor };
    }
    const delStmt = this.db.prepare("DELETE FROM watchdog_history WHERE history_id = ?");
    const runTx = this.db.transaction((batch: readonly string[]): number => {
      let n = 0;
      for (const id of batch) n += delStmt.run(id).changes;
      return n;
    });
    return { deletedRows: runTx(ids), scannedRows, keptUnreadableRows, nextCursor };
  }

  pruneUsageSamplesBatch(plan: RetentionCutoffPlan, cursor?: RetentionScanCursor): RetentionPruneBatchResult {
    if (!this.hasTable("usage_samples")) return { deletedRows: 0 };
    return this.db.transaction(() => {
      assertSafeUsageSampleIds(this.db);
      return this.pruneSafeUsageSamplesBatch(plan, cursor);
    })();
  }

  private pruneSafeUsageSamplesBatch(plan: RetentionCutoffPlan, cursor?: RetentionScanCursor): RetentionPruneBatchResult {
    const bound = capturedAtBound(plan.usageSamplesCutoffIso);
    if (plan.policy.usageKeepLatestPerLane) return this.pruneUsageSamplesExceptNewest(plan, bound, cursor);
    let remaining = plan.policy.batchSize;
    let deletedRows = 0;
    const delStmt = this.db.prepare(
      "DELETE FROM usage_samples WHERE id IN (SELECT id FROM usage_samples WHERE lane = ? AND captured_at < ? LIMIT ?)",
    );
    for (const lane of this.distinctUsageLanes()) {
      if (remaining <= 0) break;
      const changes = delStmt.run(lane, bound, remaining).changes;
      deletedRows += changes;
      remaining -= changes;
    }
    return { deletedRows };
  }

  /** Looks at a bounded number of aged samples, kept ones included: every seat ever seen leaves one that is kept, so a batch bounded by its deletions
   *  alone read all of those at once (workspaces-bh7w0, review 377 F1). The cursor passes over them for the rest of the sweep. */
  private pruneUsageSamplesExceptNewest(plan: RetentionCutoffPlan, bound: string, cursor?: RetentionScanCursor): RetentionPruneBatchResult {
    const { batchSize, usageSamplesScanBudgetPerBatch } = plan.policy;
    const isNewest = this.newestUsageSample();
    const prunable: number[] = [];
    let scannedRows = 0;
    let last: UsageSampleCursor | null = null;
    let exhausted = true;
    for (const row of this.agedUsageRows(bound, cursor)) {
      if (prunable.length >= batchSize || scannedRows >= usageSamplesScanBudgetPerBatch) {
        exhausted = false;
        break;
      }
      scannedRows += 1;
      last = { usageLane: row.lane, at: row.captured_at, id: row.id };
      if (!isNewest(row.lane, row)) prunable.push(row.id);
    }
    const delStmt = this.db.prepare("DELETE FROM usage_samples WHERE id = ?");
    let deletedRows = 0;
    for (const id of prunable) deletedRows += delStmt.run(id).changes;
    return { deletedRows, scannedRows, nextCursor: exhausted || last === null ? null : encodeUsageSampleCursor(last) };
  }

  /** Aged samples after the cursor, in (lane, captured_at, id) order: the order of idx_usage_samples_lane_captured_at, so nothing is sorted. */
  private *agedUsageRows(bound: string, cursor?: RetentionScanCursor): Generator<AgedUsageRow, void, undefined> {
    const select = "SELECT id, lane, seat_session, window, source, captured_at FROM usage_samples WHERE lane = ?";
    const after = cursor === undefined ? null : decodeUsageSampleCursor(cursor);
    if (after !== null) {
      yield* this.db.prepare<[string, string, number, string], AgedUsageRow>(
        select + " AND captured_at = ? AND id > ? AND captured_at < ? ORDER BY id",
      ).iterate(after.usageLane, after.at, after.id, bound);
      yield* this.db.prepare<[string, string, string], AgedUsageRow>(
        select + " AND captured_at > ? AND captured_at < ? ORDER BY captured_at, id",
      ).iterate(after.usageLane, after.at, bound);
    }
    const ofLane = this.db.prepare<[string, string], AgedUsageRow>(select + " AND captured_at < ? ORDER BY captured_at, id");
    for (const lane of this.distinctUsageLanes(after?.usageLane)) {
      if (lane !== after?.usageLane) yield* ofLane.iterate(lane, bound);
    }
  }

  pruneAgentActivityEventsBatch(plan: RetentionCutoffPlan, cursor?: RetentionScanCursor): RetentionPruneBatchResult {
    if (!this.hasTable("events")) return { deletedRows: 0, scannedRows: 0, nextCursor: null };
    return this.db.transaction(() => {
      this.assertSafeEventSeqs();
      return this.pruneSafeAgentActivityEventsBatch(plan, cursor);
    })();
  }

  /** Looks at aged events only, oldest first, through idx_events_type_created_at: a scan by node reads every recent event of a node to find each too
   *  young, at every batch (workspaces-8uxot). Aged events among a node's newest are kept, and the cursor passes over them for the rest of the sweep. */
  private pruneSafeAgentActivityEventsBatch(plan: RetentionCutoffPlan, cursor?: RetentionScanCursor): RetentionPruneBatchResult {
    const { batchSize, agentActivityKeepPerNode, agentActivityScanBudgetPerBatch } = plan.policy;
    const cutoff = plan.ephemeralEventsCutoffIso;
    const oldestKept: Map<string, number | null> = new Map();
    const isPrunable = (row: AgedActivityRow): boolean => {
      if (row.node_id === null) return false;
      let kthSeq = oldestKept.get(row.node_id);
      if (kthSeq === undefined) {
        kthSeq = this.agentActivityKthSeq(row.node_id, agentActivityKeepPerNode);
        oldestKept.set(row.node_id, kthSeq);
      }
      return kthSeq !== null && row.seq < kthSeq;
    };
    const prunable: number[] = [];
    let scannedRows = 0;
    let last: AgentActivityCursor | null = null;
    let exhausted = true;
    for (const row of this.agedActivityRows(cutoff, cursor)) {
      if (prunable.length >= batchSize || scannedRows >= agentActivityScanBudgetPerBatch) {
        exhausted = false;
        break;
      }
      scannedRows += 1;
      last = { at: row.created_at, seq: row.seq };
      if (isPrunable(row)) prunable.push(row.seq);
    }
    const delStmt = this.db.prepare("DELETE FROM events WHERE seq = ?");
    let deletedRows = 0;
    for (const seq of prunable) deletedRows += delStmt.run(seq).changes;
    return { deletedRows, scannedRows, nextCursor: exhausted || last === null ? null : encodeAgentActivityCursor(last) };
  }

  /** Aged agent.activity events after the cursor, in (created_at, seq) order: the order of the index, so nothing is sorted. */
  private *agedActivityRows(cutoffIso: string, cursor?: RetentionScanCursor): Generator<AgedActivityRow, void, undefined> {
    if (cursor === undefined) {
      yield* this.db.prepare<[string], AgedActivityRow>(
        "SELECT seq, node_id, created_at FROM events WHERE type = 'agent.activity' AND created_at < datetime(?) ORDER BY created_at, seq",
      ).iterate(cutoffIso);
      return;
    }
    const after = decodeAgentActivityCursor(cursor);
    yield* this.db.prepare<[string, number, string], AgedActivityRow>(
      "SELECT seq, node_id, created_at FROM events WHERE type = 'agent.activity' AND created_at = ? AND seq > ? AND created_at < datetime(?) ORDER BY seq",
    ).iterate(after.at, after.seq, cutoffIso);
    yield* this.db.prepare<[string, string], AgedActivityRow>(
      "SELECT seq, node_id, created_at FROM events WHERE type = 'agent.activity' AND created_at > ? AND created_at < datetime(?) ORDER BY created_at, seq",
    ).iterate(after.at, cutoffIso);
  }

  pruneOtherEphemeralEventsBatch(plan: RetentionCutoffPlan): RetentionPruneBatchResult {
    if (!this.hasTable("events")) return { deletedRows: 0 };
    return this.db.transaction(() => {
      this.assertSafeEventSeqs();
      return this.pruneSafeOtherEphemeralEventsBatch(plan);
    })();
  }

  private pruneSafeOtherEphemeralEventsBatch(plan: RetentionCutoffPlan): RetentionPruneBatchResult {
    let remaining = plan.policy.batchSize;
    let deletedRows = 0;
    const delStmt = this.db.prepare(
      `DELETE FROM events
        WHERE seq IN (
          SELECT seq FROM events
           WHERE type = ? AND created_at < datetime(?)
           LIMIT ?
        )`,
    );
    for (const eventType of NON_ACTIVITY_EPHEMERAL_EVENT_TYPES) {
      if (remaining <= 0) break;
      const changes = delStmt.run(eventType, plan.ephemeralEventsCutoffIso, remaining).changes;
      deletedRows += changes;
      remaining -= changes;
    }
    return { deletedRows };
  }
}
