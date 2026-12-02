import type Database from "better-sqlite3";
import { SqliteQueueTransitions } from "./sqlite-queue-transitions.js";
import {
  archiveAgedTerminalTransitions,
  countArchivableTransitions,
} from "../domain/queue-retention.js";
import {
  NON_ACTIVITY_EPHEMERAL_EVENT_TYPES,
  type RetentionCutoffPlan,
} from "../domain/retention/retention-policy.js";
import type {
  LanePrunableCount,
  RetentionArchiveBatchResult,
  RetentionPruneBatchResult,
  StoragePrunableCounts,
  StorageRetentionPort,
} from "../domain/retention/storage-retention-port.js";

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
    const sign = zone[0] === "-" ? -1 : 1;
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

/**
 * SQLite adapter for StorageRetentionPort (workspaces-vxhz).
 * Every delete and count rides existing indexes (migrations 032, 047, 062, 084, 094, 114)
 * with zero TEMP B-TREE sorts.
 */
export class SqliteStorageRetentionAdapter implements StorageRetentionPort {
  constructor(private readonly db: Database.Database) {}

  private hasTable(table: string): boolean {
    const row = this.db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table) as { ok: number } | undefined;
    return row !== undefined;
  }

  private hasWatchdogQuietSkipColumns(): boolean {
    if (!this.hasTable("watchdog_history")) return false;
    const cols = new Set(
      (this.db.prepare("PRAGMA table_info(watchdog_history)").all() as Array<{ name: string }>).map((r) => r.name),
    );
    return cols.has("outcome") && cols.has("skip_reason") && cols.has("evaluation_notes");
  }

  /** Loose index scan of distinct job_ids in watchdog_history via idx_watchdog_history_job_recent (no TEMP B-TREE). */
  private distinctWatchdogJobIds(): string[] {
    const rows = this.db
      .prepare(
        `WITH RECURSIVE jobs(j) AS (
           SELECT MIN(job_id) FROM watchdog_history
           UNION ALL
           SELECT (SELECT MIN(job_id) FROM watchdog_history WHERE job_id > j) FROM jobs WHERE j IS NOT NULL
         )
         SELECT j FROM jobs WHERE j IS NOT NULL`,
      )
      .all() as Array<{ j: string }>;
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
      .get(jobId, keepPerJob - 1) as { evaluated_at: string } | undefined;
    if (!kth) return null;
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
      .all() as Array<{ n: string }>;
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

  /** Distinct lanes in usage_samples via loose index scan on idx_usage_samples_lane_captured_at (no TEMP B-TREE). */
  private distinctUsageLanes(): string[] {
    const rows = this.db
      .prepare(
        `WITH RECURSIVE lanes(l) AS (
           SELECT MIN(lane) FROM usage_samples
           UNION ALL
           SELECT (SELECT MIN(lane) FROM usage_samples WHERE lane > l) FROM lanes WHERE l IS NOT NULL
         )
         SELECT l FROM lanes WHERE l IS NOT NULL`,
      )
      .all() as Array<{ l: string }>;
    return rows.map((r) => r.l);
  }

  /**
   * Protected newest row IDs per lane (workspaces-vxhz N2):
   *  - lane='context': MAX(id) per seat_session via idx_usage_samples_context_latest;
   *  - lane='provider_window': MAX(id) per (seat_session, window, source) via idx_usage_samples_window_latest.
   */
  private usageKeptLatestIds(lane: string): Set<number> {
    const kept = new Set<number>();
    if (lane === "context") {
      const rows = this.db
        .prepare(
          `WITH RECURSIVE seats(s) AS (
             SELECT MIN(seat_session) FROM usage_samples WHERE lane = 'context'
             UNION ALL
             SELECT (SELECT MIN(seat_session) FROM usage_samples WHERE lane = 'context' AND seat_session > s)
               FROM seats WHERE s IS NOT NULL
           )
           SELECT (SELECT MAX(id) FROM usage_samples WHERE lane = 'context' AND seat_session = seats.s) AS id
             FROM seats WHERE s IS NOT NULL`,
        )
        .all() as Array<{ id: number | null }>;
      for (const r of rows) if (r.id !== null) kept.add(r.id);
      return kept;
    }
    if (lane === "provider_window") {
      const seats = this.db
        .prepare(
          `WITH RECURSIVE seats(s) AS (
             SELECT MIN(seat_session) FROM usage_samples WHERE lane = 'provider_window'
             UNION ALL
             SELECT (SELECT MIN(seat_session) FROM usage_samples WHERE lane = 'provider_window' AND seat_session > s)
               FROM seats WHERE s IS NOT NULL
           )
           SELECT s FROM seats WHERE s IS NOT NULL`,
        )
        .all() as Array<{ s: string }>;
      const windowsStmt = this.db.prepare(
        `WITH RECURSIVE wins(w) AS (
           SELECT MIN(window) FROM usage_samples WHERE lane = 'provider_window' AND seat_session = ? AND window IS NOT NULL
           UNION ALL
           SELECT (SELECT MIN(window) FROM usage_samples WHERE lane = 'provider_window' AND seat_session = ? AND window > w)
             FROM wins WHERE w IS NOT NULL
         )
         SELECT w FROM wins WHERE w IS NOT NULL`,
      );
      const rowsDescStmt = this.db.prepare(
        `SELECT id, source FROM usage_samples
          WHERE lane = 'provider_window' AND seat_session = ? AND window = ?
          ORDER BY id DESC`,
      );
      for (const { s } of seats) {
        const windows = windowsStmt.all(s, s) as Array<{ w: string }>;
        for (const { w } of windows) {
          const seenSources = new Set<string>();
          for (const row of rowsDescStmt.iterate(s, w) as Iterable<{ id: number; source: string | null }>) {
            const srcKey = row.source ?? "\u0000null";
            if (!seenSources.has(srcKey)) {
              seenSources.add(srcKey);
              kept.add(row.id);
            }
          }
        }
      }
      return kept;
    }
    return kept;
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
    if (!this.hasTable("watchdog_history")) return EMPTY_COUNT;
    const { total } = this.db.prepare("SELECT count(*) AS total FROM watchdog_history").get() as { total: number };
    let prunable = 0;
    let firstId: number | null = null;
    let lastId: number | null = null;
    let firstSeen: string | null = null;
    let lastSeen: string | null = null;
    const hasAuditedCols = this.hasWatchdogQuietSkipColumns();
    const auditedJson = JSON.stringify(plan.policy.watchdogAuditedSkipReasons);
    const stmt = hasAuditedCols
      ? this.db.prepare(
        `SELECT count(*) AS c, min(rowid) AS first_id, max(rowid) AS last_id,
                min(evaluated_at) AS first_seen, max(evaluated_at) AS last_seen
           FROM watchdog_history
          WHERE job_id = ?
            AND evaluated_at < ?
            AND (
              evaluated_at < ?
              OR (
                (skip_reason IS NULL OR skip_reason NOT IN (SELECT value FROM json_each(?)))
                AND CASE WHEN json_valid(evaluation_notes) THEN coalesce(json_array_length(json_extract(evaluation_notes, '$.newlyBlind')), 0) ELSE 0 END = 0
              )
            )`,
      )
      : this.db.prepare(
        `SELECT count(*) AS c, min(rowid) AS first_id, max(rowid) AS last_id,
                min(evaluated_at) AS first_seen, max(evaluated_at) AS last_seen
           FROM watchdog_history
          WHERE job_id = ? AND evaluated_at < ?`,
      );
    for (const jobId of this.distinctWatchdogJobIds()) {
      const bound = this.watchdogJobEffectiveCutoff(jobId, plan.watchdogGeneralCutoffIso, plan.policy.watchdogKeepPerJob);
      if (bound === null) continue;
      const auditedBound = hasAuditedCols
        ? (this.watchdogJobEffectiveCutoff(jobId, plan.watchdogAuditedCutoffIso, plan.policy.watchdogKeepPerJob) ?? "")
        : "";
      const row = (hasAuditedCols ? stmt.get(jobId, bound, auditedBound, auditedJson) : stmt.get(jobId, bound)) as {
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

  private countWatchdogQuietSkips(plan: RetentionCutoffPlan): LanePrunableCount {
    if (!this.hasWatchdogQuietSkipColumns()) return EMPTY_COUNT;
    const { total } = this.db
      .prepare("SELECT count(*) AS total FROM watchdog_history WHERE outcome = 'skipped'")
      .get() as { total: number };
    const auditedJson = JSON.stringify(plan.policy.watchdogAuditedSkipReasons);
    const jobBounds = new Map<string, string | null>();
    for (const jobId of this.distinctWatchdogJobIds()) {
      jobBounds.set(jobId, this.watchdogJobEffectiveCutoff(jobId, plan.watchdogQuietSkipCutoffIso, plan.policy.watchdogQuietSkipKeepPerJob));
    }
    const stmt = this.db.prepare(
      `SELECT rowid AS rid, job_id, evaluated_at FROM watchdog_history
        WHERE outcome = 'skipped'
          AND evaluated_at < ?
          AND (skip_reason IS NULL OR skip_reason NOT IN (SELECT value FROM json_each(?)))
          AND CASE WHEN json_valid(evaluation_notes) THEN coalesce(json_array_length(json_extract(evaluation_notes, '$.newlyBlind')), 0) ELSE 0 END = 0`,
    );
    let prunable = 0;
    let firstId: number | null = null;
    let lastId: number | null = null;
    let firstSeen: string | null = null;
    let lastSeen: string | null = null;
    for (const row of stmt.iterate(plan.watchdogQuietSkipCutoffIso, auditedJson) as Iterable<{ rid: number; job_id: string; evaluated_at: string }>) {
      const bound = jobBounds.get(row.job_id) ?? null;
      if (bound === null || !(row.evaluated_at < bound)) continue;
      prunable += 1;
      firstId = minNum(firstId, row.rid);
      lastId = maxNum(lastId, row.rid);
      firstSeen = minStr(firstSeen, row.evaluated_at);
      lastSeen = maxStr(lastSeen, row.evaluated_at);
    }
    return { total, prunable, firstId, lastId, firstSeen, lastSeen };
  }

  private countUsageSamples(plan: RetentionCutoffPlan): LanePrunableCount {
    if (!this.hasTable("usage_samples")) return EMPTY_COUNT;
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

    const rowStmt = this.db.prepare(
      "SELECT id, captured_at FROM usage_samples WHERE lane = ? AND captured_at < ?",
    );
    for (const lane of this.distinctUsageLanes()) {
      const kept = this.usageKeptLatestIds(lane);
      for (const row of rowStmt.iterate(lane, bound) as Iterable<{ id: number; captured_at: string }>) {
        if (kept.has(row.id)) continue;
        prunable += 1;
        firstId = minNum(firstId, row.id);
        lastId = maxNum(lastId, row.id);
        firstSeen = minStr(firstSeen, row.captured_at);
        lastSeen = maxStr(lastSeen, row.captured_at);
      }
    }
    return { total, prunable, firstId, lastId, firstSeen, lastSeen };
  }

  private countAgentActivityEvents(plan: RetentionCutoffPlan): LanePrunableCount {
    if (!this.hasTable("events")) return EMPTY_COUNT;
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

  pruneWatchdogHistoryBatch(plan: RetentionCutoffPlan): RetentionPruneBatchResult {
    if (!this.hasTable("watchdog_history")) return { deletedRows: 0 };
    let remaining = plan.policy.batchSize;
    let deletedRows = 0;
    const hasAuditedCols = this.hasWatchdogQuietSkipColumns();
    const auditedJson = JSON.stringify(plan.policy.watchdogAuditedSkipReasons);
    const delStmt = hasAuditedCols
      ? this.db.prepare(
        `DELETE FROM watchdog_history
          WHERE history_id IN (
            SELECT history_id FROM watchdog_history
             WHERE job_id = ?
               AND evaluated_at < ?
               AND (
                 evaluated_at < ?
                 OR (
                   (skip_reason IS NULL OR skip_reason NOT IN (SELECT value FROM json_each(?)))
                   AND CASE WHEN json_valid(evaluation_notes) THEN coalesce(json_array_length(json_extract(evaluation_notes, '$.newlyBlind')), 0) ELSE 0 END = 0
                 )
               )
             LIMIT ?
          )`,
      )
      : this.db.prepare(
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
      const auditedBound = hasAuditedCols
        ? (this.watchdogJobEffectiveCutoff(jobId, plan.watchdogAuditedCutoffIso, plan.policy.watchdogKeepPerJob) ?? "")
        : "";
      const changes = (hasAuditedCols
        ? delStmt.run(jobId, bound, auditedBound, auditedJson, remaining)
        : delStmt.run(jobId, bound, remaining)).changes;
      deletedRows += changes;
      remaining -= changes;
    }
    return { deletedRows };
  }

  pruneWatchdogQuietSkipsBatch(plan: RetentionCutoffPlan): RetentionPruneBatchResult {
    if (!this.hasWatchdogQuietSkipColumns()) {
      return { deletedRows: 0 };
    }
    const auditedJson = JSON.stringify(plan.policy.watchdogAuditedSkipReasons);
    const jobBounds = new Map<string, string | null>();
    for (const jobId of this.distinctWatchdogJobIds()) {
      jobBounds.set(jobId, this.watchdogJobEffectiveCutoff(jobId, plan.watchdogQuietSkipCutoffIso, plan.policy.watchdogQuietSkipKeepPerJob));
    }
    const selectStmt = this.db.prepare(
      `SELECT history_id, job_id, evaluated_at FROM watchdog_history
        WHERE outcome = 'skipped'
          AND evaluated_at < ?
          AND (skip_reason IS NULL OR skip_reason NOT IN (SELECT value FROM json_each(?)))
          AND CASE WHEN json_valid(evaluation_notes) THEN coalesce(json_array_length(json_extract(evaluation_notes, '$.newlyBlind')), 0) ELSE 0 END = 0`,
    );
    const ids: string[] = [];
    for (const row of selectStmt.iterate(plan.watchdogQuietSkipCutoffIso, auditedJson) as Iterable<{ history_id: string; job_id: string; evaluated_at: string }>) {
      const bound = jobBounds.get(row.job_id) ?? null;
      if (bound === null || !(row.evaluated_at < bound)) continue;
      ids.push(row.history_id);
      if (ids.length >= plan.policy.batchSize) break;
    }
    if (ids.length === 0) return { deletedRows: 0 };
    const delStmt = this.db.prepare("DELETE FROM watchdog_history WHERE history_id = ?");
    const runTx = this.db.transaction((batch: readonly string[]): number => {
      let n = 0;
      for (const id of batch) n += delStmt.run(id).changes;
      return n;
    });
    return { deletedRows: runTx(ids) };
  }

  pruneUsageSamplesBatch(plan: RetentionCutoffPlan): RetentionPruneBatchResult {
    if (!this.hasTable("usage_samples")) return { deletedRows: 0 };
    const bound = capturedAtBound(plan.usageSamplesCutoffIso);
    let remaining = plan.policy.batchSize;
    let deletedRows = 0;

    if (!plan.policy.usageKeepLatestPerLane) {
      const delStmt = this.db.prepare(
        `DELETE FROM usage_samples
          WHERE id IN (
            SELECT id FROM usage_samples WHERE lane = ? AND captured_at < ? LIMIT ?
          )`,
      );
      for (const lane of this.distinctUsageLanes()) {
        if (remaining <= 0) break;
        const changes = delStmt.run(lane, bound, remaining).changes;
        deletedRows += changes;
        remaining -= changes;
      }
      return { deletedRows };
    }

    const selectStmt = this.db.prepare("SELECT id FROM usage_samples WHERE lane = ? AND captured_at < ?");
    const toDelete: number[] = [];
    for (const lane of this.distinctUsageLanes()) {
      if (toDelete.length >= remaining) break;
      const kept = this.usageKeptLatestIds(lane);
      for (const row of selectStmt.iterate(lane, bound) as Iterable<{ id: number }>) {
        if (kept.has(row.id)) continue;
        toDelete.push(row.id);
        if (toDelete.length >= remaining) break;
      }
    }
    if (toDelete.length === 0) return { deletedRows: 0 };
    const delById = this.db.prepare("DELETE FROM usage_samples WHERE id = ?");
    const runTx = this.db.transaction((ids: readonly number[]): number => {
      let n = 0;
      for (const id of ids) n += delById.run(id).changes;
      return n;
    });
    return { deletedRows: runTx(toDelete) };
  }

  pruneAgentActivityEventsBatch(plan: RetentionCutoffPlan): RetentionPruneBatchResult {
    if (!this.hasTable("events")) return { deletedRows: 0 };
    let remaining = plan.policy.batchSize;
    let deletedRows = 0;
    const delStmt = this.db.prepare(
      `DELETE FROM events
        WHERE seq IN (
          SELECT seq FROM events
           WHERE node_id = ? AND type = 'agent.activity' AND seq < ? AND created_at < datetime(?)
           LIMIT ?
        )`,
    );
    for (const nodeId of this.distinctActivityNodeIds()) {
      if (remaining <= 0) break;
      const kthSeq = this.agentActivityKthSeq(nodeId, plan.policy.agentActivityKeepPerNode);
      if (kthSeq === null) continue;
      const changes = delStmt.run(nodeId, kthSeq, plan.ephemeralEventsCutoffIso, remaining).changes;
      deletedRows += changes;
      remaining -= changes;
    }
    return { deletedRows };
  }

  pruneOtherEphemeralEventsBatch(plan: RetentionCutoffPlan): RetentionPruneBatchResult {
    if (!this.hasTable("events")) return { deletedRows: 0 };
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
