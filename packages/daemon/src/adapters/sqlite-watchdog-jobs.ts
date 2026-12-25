import type Database from "better-sqlite3";
import { ulid } from "ulid";
import { WatchdogJobsError, type WatchdogJob, type WatchdogPolicyName, type WatchdogJobState, type RegisterWatchdogJobInput, type EnsureAutoRegistrationInput } from "../domain/watchdog-jobs-repository.js";
import { storedInstantOf, storedTimeOf, type Clock } from "../domain/time-values.js";
import type { StopWatchdogJobResult, WatchdogJobs } from "../domain/watchdog-jobs.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";
import { appendEventInTransaction } from "./sqlite-rig-event-log.js";
import { assertKnownWatchdogPolicy, assertWatchdogInterval, assertWatchdogTarget, assertWatchdogContextRegistration, assertWatchdogRequirement, selectAutoRegistration, planWatchdogStop, watchdogTerminalDecision, watchdogBindingState, watchdogRequiresThreshold } from "../domain/watchdog-registration.js";

interface JobRow {
  job_id: string;
  policy: string;
  spec_yaml: string;
  target_session: string;
  interval_seconds: number;
  active_wake_interval_seconds: number | null;
  scan_interval_seconds: number | null;
  last_evaluation_at: string | null;
  last_fire_at: string | null;
  delivery_retry_due_at?: string | null;
  delivery_retry_count?: number | null;
  delivery_retry_anchor?: string | null;
  actionable: number;
  last_actionable_at: string | null;
  state: string;
  registered_by_session: string;
  registered_at: string;
  terminal_reason: string | null;
  registered_by_generation_uuid?: string | null;
  target_generation_uuid?: string | null;
  watched_file_path?: string | null;
  watched_file_generation_uuid?: string | null;
  threshold_bytes?: number | null;
  requires_job_id?: string | null;
  last_fired_generation_uuid?: string | null;
}

/** Match SQLite's one-level array display for invalid cadence diagnostics. */
function cadenceText(value: unknown, seen: WeakSet<object> = new WeakSet()): string {
  if (Array.isArray(value)) {
    const values: unknown[] = value;
    if (seen.has(values)) return "";
    seen.add(values);
    const text = values.map((item) => item == null ? "" : cadenceText(item, seen)).join(",");
    seen.delete(values);
    return text;
  }
  if (value === null || value === undefined) return String(value);
  if (typeof value === "object") return Object.prototype.toString.call(value);
  if (typeof value === "function") return value.toString();
  if (typeof value === "string") return value;
  if (typeof value === "symbol") return value.toString();
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number" || typeof value === "bigint") return value.toString();
  return "";
}

/** Preserve optional cadence conversion while rejecting an uncomputable scan. */
function validateCadences(input: RegisterWatchdogJobInput): void {
  assertWatchdogInterval(input.intervalSeconds);
  if (input.activeWakeIntervalSeconds != null && !Number.isSafeInteger(input.activeWakeIntervalSeconds)) {
    throw new WatchdogJobsError("interval_invalid", "active_wake_interval_seconds must be a safe integer",
      { field: "active_wake_interval_seconds", intervalSeconds: input.activeWakeIntervalSeconds });
  }
  const scan: unknown = input.scanIntervalSeconds;
  // better-sqlite3 flattens one array level in positional arguments. Preserve
  // successful single-value arrays, but refuse values that cannot bind one cell.
  const boundScan: unknown = Array.isArray(scan) ? (scan.length === 1 ? scan[0] : undefined) : scan;
  if (scan != null && (typeof boundScan !== "number" || !Number.isSafeInteger(boundScan) || boundScan <= 0)) {
    const display = cadenceText(scan);
    throw new WatchdogJobsError("interval_invalid", `scan_interval_seconds cannot be turned into a cadence (got ${display})`,
      { field: "scan_interval_seconds", intervalSeconds: scan });
  }
}

/** Defensive additive-column detect (mirrors queue-repository's detectQueueColumn): a harness whose
 *  db predates migration 063 lacks the generation columns, so writers degrade instead of throwing. */
function detectWatchdogColumn(db: Database.Database, columnName: string): boolean {
  try {
    return db.prepare("PRAGMA table_info(watchdog_jobs)").all()
      .some((row) => (row as { name?: string }).name === columnName);
  } catch {
    return false;
  }
}

function detectWatchdogTable(db: Database.Database, tableName: string): boolean {
  try {
    return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName) !== undefined;
  } catch {
    return false;
  }
}

export class SqliteWatchdogJobs implements WatchdogJobs {
  private readonly db: Database.Database;
  private readonly clock: Clock;
  // GHOST-STAGE (e/Class-B): resolve the ARMING occupant's atom-B generation so a job carries the
  // generation that registered it. null/absent ⇒ UNKNOWN → the column stays NULL and the swap-time
  // gen predicate never matches it (never dropped on unknown). Injected in startup (SessionRegistry).
  private readonly resolveOccupantGeneration: ((sessionName: string) => string | null) | undefined;
  private readonly hasGenColumn: boolean;
  private readonly hasTargetGenColumn: boolean;
  private readonly hasContextUsageColumns: boolean;
  private readonly hasWatchedFileGenerationColumn: boolean;
  private readonly hasDeliveryRetryColumns: boolean;
  private readonly hasEventsTable: boolean;
  constructor(
    db: Database.Database,
    clock: Clock,
    resolveOccupantGeneration?: (sessionName: string) => string | null,
  ) {
    this.db = db;
    this.clock = clock;
    this.resolveOccupantGeneration = resolveOccupantGeneration;
    bindSqliteConnection(this, db);
    this.hasGenColumn = detectWatchdogColumn(db, "registered_by_generation_uuid");
    this.hasTargetGenColumn = detectWatchdogColumn(db, "target_generation_uuid");
    this.hasContextUsageColumns = detectWatchdogColumn(db, "last_fired_generation_uuid");
    this.hasWatchedFileGenerationColumn = detectWatchdogColumn(db, "watched_file_generation_uuid");
    this.hasDeliveryRetryColumns = detectWatchdogColumn(db, "delivery_retry_due_at") && detectWatchdogColumn(db, "delivery_retry_count") && detectWatchdogColumn(db, "delivery_retry_anchor");
    this.hasEventsTable = detectWatchdogTable(db, "events");
  }

  scheduleOf(jobId: string): ReturnType<WatchdogJobs["scheduleOf"]> {
    return this.db.transaction(() => {
      const exists = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get("watchdog_jobs");
      if (!exists) return null;
      const row = this.db.prepare("SELECT policy, interval_seconds, last_evaluation_at FROM watchdog_jobs WHERE job_id = ?")
        .get(jobId) as { policy: string; interval_seconds: number; last_evaluation_at: string | null } | undefined;
      const invalid = row !== undefined && (!Number.isSafeInteger(row.interval_seconds) || row.interval_seconds <= 0);
      return row ? { policy: row.policy, intervalSeconds: invalid ? null : row.interval_seconds,
        ...(invalid ? { numericUnavailable: "stored_numeric_unavailable" as const } : {}),
        lastEvaluationAt: row.last_evaluation_at === null ? null : storedTimeOf(row.last_evaluation_at) } : null;
    })();
  }

  registeredAtOf(jobId: string): ReturnType<WatchdogJobs["registeredAtOf"]> {
    const row = this.db.prepare("SELECT registered_at FROM watchdog_jobs WHERE job_id = ?").get(jobId) as { registered_at: string } | undefined;
    return row ? storedTimeOf(row.registered_at) : null;
  }

  hasConditionReceipts(): boolean { return detectWatchdogColumn(this.db, "last_fired_condition"); }

  conditionReceiptOf(jobId: string): string | null {
    return (this.db.prepare("SELECT last_fired_condition AS c FROM watchdog_jobs WHERE job_id = ?")
      .get(jobId) as { c: string | null } | undefined)?.c ?? null;
  }

  activePeriodicReminders(page: Parameters<WatchdogJobs["activePeriodicReminders"]>[0]): ReturnType<WatchdogJobs["activePeriodicReminders"]> {
    const rows = this.db.prepare("SELECT rowid AS position, job_id, CASE WHEN state = 'active' AND policy = 'periodic-reminder' THEN spec_yaml END AS spec_yaml FROM watchdog_jobs WHERE rowid > ? ORDER BY rowid LIMIT ?")
      .all(page.after ?? 0, page.limit) as { position: number; job_id: string; spec_yaml: string | null }[];
    return {
      rows: rows.flatMap((row) => (row.spec_yaml === null ? [] : [{ jobId: row.job_id, specYaml: row.spec_yaml }])),
      next: rows.length === page.limit ? rows.at(-1)?.position ?? null : null,
    };
  }


  register(input: RegisterWatchdogJobInput): WatchdogJob {
    assertKnownWatchdogPolicy(input);
    validateCadences(input);
    assertWatchdogTarget(input);
    const isContextUsageThreshold = watchdogRequiresThreshold(input.policy);
    if (isContextUsageThreshold && !this.hasContextUsageColumns) {
      throw new WatchdogJobsError("context_usage_schema_missing", "context-usage-threshold requires migration 074_context_usage_watchdog");
    }
    assertWatchdogContextRegistration(input);
    return this.db.transaction(() => {
      if (isContextUsageThreshold && input.requiresJobId) {
        assertWatchdogRequirement(input.requiresJobId, this.getById(input.requiresJobId) !== null);
      }
      const jobId = ulid();
      const registeredAt = this.clock.now();
      // (e/Class-B): stamp the ARMING occupant's generation so a swap can drop THIS gen's armed jobs
      // (a stale wake firing into the successor's context is the ghost). NULL when unresolved/pre-063.
      const registeredByGeneration = this.hasGenColumn
        ? (this.resolveOccupantGeneration?.(input.registeredBySession) ?? null)
        : null;
      // (i-c) opt-in TARGET generation: caller-supplied (NULL = role-bound). Stored only when the 066
      // column exists; pre-066 dbs silently degrade the opt-in to role-bound. 066 ⟹ 063 (additive order).
      const targetGenerationUuid = this.hasTargetGenColumn ? (input.targetGenerationUuid ?? null) : null;
      const watchedFileGeneration = isContextUsageThreshold && input.watchedFilePath
        ? (this.resolveOccupantGeneration?.(input.targetSession) ?? null)
        : null;
      const columns = [
        "job_id", "policy", "spec_yaml", "target_session", "interval_seconds",
        "active_wake_interval_seconds", "scan_interval_seconds", "state",
        "registered_by_session", "registered_at",
      ];
      const values: unknown[] = [
        jobId, input.policy, input.specYaml, input.targetSession, input.intervalSeconds,
        input.activeWakeIntervalSeconds ?? null, input.scanIntervalSeconds ?? null, "active",
        input.registeredBySession, registeredAt,
      ];
      if (this.hasGenColumn) {
        columns.push("registered_by_generation_uuid");
        values.push(registeredByGeneration);
      }
      if (this.hasTargetGenColumn) {
        columns.push("target_generation_uuid");
        values.push(targetGenerationUuid);
      }
      if (this.hasContextUsageColumns) {
        columns.push(
          "watched_file_path",
          "threshold_bytes",
          "requires_job_id",
          "last_fired_generation_uuid",
        );
        values.push(
          isContextUsageThreshold ? input.watchedFilePath : null,
          isContextUsageThreshold ? input.thresholdBytes : null,
          isContextUsageThreshold ? (input.requiresJobId ?? null) : null,
          null,
        );
      }
      if (this.hasWatchedFileGenerationColumn) {
        columns.push("watched_file_generation_uuid");
        values.push(watchedFileGeneration);
      }
      this.db
        .prepare(
          `INSERT INTO watchdog_jobs (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
        )
        .run(...values);
      return this.getByIdOrThrow(jobId);
    }).immediate();
  }

  recordWatchedFileBinding(jobId: string, watchedFilePath: string, occupantGeneration: string): void {
    if (!this.hasWatchedFileGenerationColumn) {
      throw new WatchdogJobsError(
        "context_usage_generation_schema_missing",
        "context-usage-threshold generation binding requires migration 075_context_usage_watchdog_generation",
      );
    }
    this.db
      .prepare(
        `UPDATE watchdog_jobs
            SET watched_file_path = ?, watched_file_generation_uuid = ?
          WHERE job_id = ?`,
      )
      .run(watchedFilePath, occupantGeneration, jobId);
  }

  recordThresholdFire(jobId: string, occupantGeneration: string, firedAt: string): void {
    if (!this.hasContextUsageColumns) {
      throw new WatchdogJobsError(
        "context_usage_schema_missing",
        "context-usage-threshold requires migration 074_context_usage_watchdog",
      );
    }
    this.db
      .prepare(
        `UPDATE watchdog_jobs
         SET last_fired_generation_uuid = ?, last_evaluation_at = ?, last_fire_at = ?
         WHERE job_id = ?`,
      )
      .run(occupantGeneration, firedAt, firedAt, jobId);
  }

  /**
   * Ensure the daemon-owned, role-bound auto-registration tuple has exactly
   * one nonterminal row. Stopped is an operator opt-out and is therefore as
   * durable as active; terminal-only history is replaced. The table has no
   * uniqueness constraint, so every matching row must be inspected.
   */
  ensureAutoRegistration(
    input: EnsureAutoRegistrationInput,
    historicalTargetSessions: string[] = [input.targetSession],
  ): WatchdogJob {
    assertKnownWatchdogPolicy(input);
    validateCadences(input);
    return this.db.transaction(() => {
      const existing = this.findAutoRegistration(
        input.policy,
        input.targetSession,
        input.targetGenerationUuid ?? null,
        historicalTargetSessions,
      );
      if (existing) {
        this.db.prepare(
          `UPDATE watchdog_jobs
              SET spec_yaml = ?, target_session = ?, interval_seconds = ?,
                  active_wake_interval_seconds = ?, scan_interval_seconds = ?
            WHERE job_id = ?`,
        ).run(
          input.specYaml,
          input.targetSession,
          input.intervalSeconds,
          input.activeWakeIntervalSeconds ?? null,
          input.scanIntervalSeconds ?? null,
          existing.jobId,
        );
        return this.getByIdOrThrow(existing.jobId);
      }
      return this.register(input);
    }).immediate();
  }

  /**
   * Resolve the one active/stopped role-bound row across every historical
   * session alias for a node. Persisted states are intentionally closed:
   * unknown values are neither runnable jobs nor operator opt-outs.
   */
  findAutoRegistration(
    policy: string,
    targetSession: string,
    targetGenerationUuid: string | null,
    historicalTargetSessions: string[] = [targetSession],
  ): WatchdogJob | null {
    const rows = this.listAliasTuples(policy, historicalTargetSessions, targetGenerationUuid);
    return selectAutoRegistration(rows, policy, targetSession, targetGenerationUuid);
  }

  /** All rows for the exact policy/seat/generation tuple, including history. */
  listExactTuple(
    policy: string,
    targetSession: string,
    targetGenerationUuid: string | null,
  ): WatchdogJob[] {
    const targetClause = this.hasTargetGenColumn
      ? "target_generation_uuid IS ?"
      : targetGenerationUuid === null
        ? "1 = 1"
        : "0 = 1";
    const params = this.hasTargetGenColumn
      ? [policy, targetSession, targetGenerationUuid]
      : [policy, targetSession];
    const rows = this.db.prepare(
      `SELECT * FROM watchdog_jobs
       WHERE policy = ? AND target_session = ? AND ${targetClause}
       ORDER BY registered_at ASC, job_id ASC`,
    ).all(...params) as JobRow[];
    return rows.map(rowToJob);
  }

  private listAliasTuples(
    policy: string,
    targetSessions: string[],
    targetGenerationUuid: string | null,
  ): WatchdogJob[] {
    const aliases = [...new Set(targetSessions)];
    if (aliases.length === 0) return [];
    const targetClause = this.hasTargetGenColumn
      ? "target_generation_uuid IS ?"
      : targetGenerationUuid === null
        ? "1 = 1"
        : "0 = 1";
    const placeholders = aliases.map(() => "?").join(", ");
    const params = this.hasTargetGenColumn
      ? [policy, ...aliases, targetGenerationUuid]
      : [policy, ...aliases];
    const rows = this.db.prepare(
      `SELECT * FROM watchdog_jobs
       WHERE policy = ? AND target_session IN (${placeholders}) AND ${targetClause}
       ORDER BY registered_at ASC, job_id ASC`,
    ).all(...params) as JobRow[];
    return rows.map(rowToJob);
  }

  getById(jobId: string): WatchdogJob | null {
    const row = this.db
      .prepare(`SELECT * FROM watchdog_jobs WHERE job_id = ?`)
      .get(jobId) as JobRow | undefined;
    return row ? rowToJob(row) : null;
  }

  getByIdOrThrow(jobId: string): WatchdogJob {
    const job = this.getById(jobId);
    if (!job) {
      throw new WatchdogJobsError(
        "job_not_found",
        `watchdog job ${jobId} not found`,
        { jobId },
      );
    }
    return job;
  }

  listAll(): WatchdogJob[] {
    const rows = this.db
      .prepare(`SELECT * FROM watchdog_jobs ORDER BY registered_at ASC`)
      .all() as JobRow[];
    return rows.map(rowToJob);
  }

  listActive(): WatchdogJob[] {
    const rows = this.db
      .prepare(`SELECT * FROM watchdog_jobs WHERE state = 'active' ORDER BY registered_at ASC`)
      .all() as JobRow[];
    return rows.map(rowToJob);
  }

  recordEvaluation(jobId: string, evaluatedAt: string, fired: boolean): void {
    if (fired) {
      this.db
        .prepare(
          `UPDATE watchdog_jobs SET last_evaluation_at = ?, last_fire_at = ? WHERE job_id = ?`,
        )
        .run(evaluatedAt, evaluatedAt, jobId);
    } else {
      const clearRetry = this.hasDeliveryRetryColumns ? ", delivery_retry_anchor = NULL, delivery_retry_due_at = NULL, delivery_retry_count = NULL" : "";
      this.db
        .prepare(`UPDATE watchdog_jobs SET last_evaluation_at = ?${clearRetry} WHERE job_id = ?`)
        .run(evaluatedAt, jobId);
    }
  }

  recordDeliveryRetry(jobId: string, anchor: string | null, dueAt: string, count: number): void {
    if (!this.hasDeliveryRetryColumns) return;
    if (!Number.isSafeInteger(count)) throw new WatchdogJobsError("interval_invalid", "delivery_retry_count must be a safe integer", { field: "delivery_retry_count" });
    this.db.prepare(`UPDATE watchdog_jobs SET delivery_retry_anchor = ?, delivery_retry_due_at = ?, delivery_retry_count = ?
      WHERE job_id = ? AND state = 'active' AND last_fire_at IS ?`).run(anchor, dueAt, count, jobId, anchor);
  }

  clearDeliveryRetry(jobId: string): void {
    if (!this.hasDeliveryRetryColumns) return;
    this.db.prepare(`UPDATE watchdog_jobs SET delivery_retry_anchor = NULL, delivery_retry_due_at = NULL, delivery_retry_count = NULL WHERE job_id = ?`).run(jobId);
  }

  /** Preserve job identity while its owner adjusts a durable reminder schedule. */
  updateSchedule(jobId: string, specYaml: string, intervalSeconds: number, lastEvaluationAt: string | null | undefined): void {
    assertWatchdogInterval(intervalSeconds);
    const clearRetry = this.hasDeliveryRetryColumns ? ", delivery_retry_anchor = NULL, delivery_retry_due_at = NULL, delivery_retry_count = NULL" : "";
    if (lastEvaluationAt === undefined) {
      this.db.prepare(`UPDATE watchdog_jobs SET spec_yaml = ?, interval_seconds = ?${clearRetry} WHERE job_id = ? AND state = 'active'`).run(specYaml, intervalSeconds, jobId);
      return;
    }
    this.db.prepare(`UPDATE watchdog_jobs SET spec_yaml = ?, interval_seconds = ?, last_evaluation_at = ?${clearRetry}
      WHERE job_id = ? AND state = 'active'`).run(specYaml, intervalSeconds, lastEvaluationAt, jobId);
  }

  /**
   * R1 fix: write the actionable-state machine columns. Mirrors POC
   * engine's `state.actionable` + `state.last_actionable_at`. Called
   * by the policy engine after every meaningful evaluation:
   *   - newActionable=false (skip): clears actionable + last_actionable_at.
   *   - newActionable=true with no preserveLastActionableAt: stamps
   *     last_actionable_at to evaluatedAt (newly actionable).
   *   - newActionable=true with preserveLastActionableAt set: keeps the
   *     existing first-actionable timestamp (continued actionable window).
   */
  setActionable(
    jobId: string,
    newActionable: boolean,
    evaluatedAt: string,
    preserveLastActionableAt: string | null = null,
  ): void {
    if (!newActionable) {
      this.db
        .prepare(
          `UPDATE watchdog_jobs SET actionable = 0, last_actionable_at = NULL WHERE job_id = ?`,
        )
        .run(jobId);
      return;
    }
    if (preserveLastActionableAt === "preserve") {
      this.db.prepare(`UPDATE watchdog_jobs SET actionable = 1, last_actionable_at = COALESCE(last_actionable_at, ?) WHERE job_id = ?`).run(evaluatedAt, jobId);
      return;
    }
    const stamp = preserveLastActionableAt ?? evaluatedAt;
    this.db
      .prepare(
        `UPDATE watchdog_jobs SET actionable = 1, last_actionable_at = ? WHERE job_id = ?`,
      )
      .run(stamp, jobId);
  }

  /**
   * OPR.0.5.8.1 S2 — record the CONDITION a job last successfully woke about.
   *
   * Called by the engine only after a delivery that returned `ok`. A policy that
   * suppresses on "already told them" needs its receipt tied to evidence the
   * telling happened; recording it on the ATTEMPT turns one transport failure
   * into indefinite silence. One overwritten value per job, never appended to.
   */
  recordConditionReceipt(jobId: string, receipt: string): void {
    this.db
      .prepare(`UPDATE watchdog_jobs SET last_fired_condition = ? WHERE job_id = ?`)
      .run(receipt, jobId);
  }

  /** Forget the banked condition receipt: the job's next qualifying evaluation wakes as if it had never woken. */
  clearConditionReceipt(jobId: string): void {
    this.db.prepare(`UPDATE watchdog_jobs SET last_fired_condition = NULL WHERE job_id = ?`).run(jobId);
  }

  markTerminal(jobId: string, reason: string): void {
    const existing = this.getById(jobId);
    if (!existing || watchdogTerminalDecision(existing) === "unchanged") return;
    const clearRetry = this.hasDeliveryRetryColumns ? ", delivery_retry_anchor = NULL, delivery_retry_due_at = NULL, delivery_retry_count = NULL" : "";
    this.db
      .prepare(
        `UPDATE watchdog_jobs SET state = 'terminal', terminal_reason = ?${clearRetry} WHERE job_id = ? AND state = ?`,
      )
      .run(reason, jobId, existing.state);
  }

  stop(jobId: string, reason = "operator_stopped"): StopWatchdogJobResult {
    return this.db.transaction(() => {
      const existing = this.getByIdOrThrow(jobId);
      const transition = planWatchdogStop(existing, reason);
      if (transition.decision === "already-stopped") return { job: existing, changed: false };
      this.db
        .prepare(`UPDATE watchdog_jobs SET state = 'stopped', terminal_reason = ? WHERE job_id = ?`)
        .run(reason, jobId);
      const job = this.getByIdOrThrow(jobId);
      const event = transition.event && this.hasEventsTable
        ? appendEventInTransaction(this.db, transition.event)
        : undefined;
      return { job, changed: true, ...(event ? { event } : {}) };
    }).immediate();
  }

  /**
   * GHOST-STAGE (e/Class-B): at a seat swap, stop every ARMED (state='active') job registered by the
   * RETIRING generation — a stale wake firing into the successor's context is the specimen; the
   * successor re-arms its own. Gen-scoped, NEVER name-scoped (the successor shares the seat name, so a
   * name-scoped stop would kill the successor's own jobs). A NULL/empty generation never matches
   * (UNKNOWN ≠ retired — note-2). Returns the count stopped. Auditable (terminal_reason), not a hard
   * delete — the row stays for forensics. Pre-063 dbs no-op. `keepJobIds` are left running: the queue's
   * current park timers wake the seat that owns a still-blocked row, which the successor inherits.
   */
  dropArmedByRegisteringGeneration(generationUuid: string, keepJobIds: readonly string[] = []): number {
    if (!this.hasGenColumn || !generationUuid) return 0;
    const keep = keepJobIds.length > 0 ? ` AND job_id NOT IN (${keepJobIds.map(() => "?").join(", ")})` : "";
    const res = this.db
      .prepare(
        `UPDATE watchdog_jobs SET state = 'stopped', terminal_reason = 'registering generation retired (seat handover)'
         WHERE state = 'active' AND registered_by_generation_uuid = ?${keep}`,
      )
      .run(generationUuid, ...keepJobIds);
    return res.changes;
  }
}

function rowToJob(row: JobRow): WatchdogJob {
  const invalidInterval = !Number.isSafeInteger(row.interval_seconds) || row.interval_seconds <= 0;
  const invalidScan = row.scan_interval_seconds !== null &&
    (!Number.isSafeInteger(row.scan_interval_seconds) || row.scan_interval_seconds <= 0);
  const invalidActiveWake = row.active_wake_interval_seconds !== null &&
    !Number.isSafeInteger(row.active_wake_interval_seconds);
  const invalidRetry = row.delivery_retry_count != null && !Number.isSafeInteger(row.delivery_retry_count);
  const invalidField = invalidInterval ? "interval_seconds" : invalidScan ? "scan_interval_seconds" :
    invalidActiveWake ? "active_wake_interval_seconds" : invalidRetry ? "delivery_retry_count" : null;
  return {
    jobId: row.job_id,
    policy: row.policy as WatchdogPolicyName,
    specYaml: row.spec_yaml,
    targetSession: row.target_session,
    intervalSeconds: invalidInterval ? null : row.interval_seconds,
    activeWakeIntervalSeconds: invalidActiveWake ? null : row.active_wake_interval_seconds,
    scanIntervalSeconds: invalidScan ? null : row.scan_interval_seconds,
    ...(invalidField ? { numericUnavailable: { field: invalidField, reason: "stored_numeric_unavailable" as const } } : {}),
    lastEvaluationAt: row.last_evaluation_at === null ? null : storedInstantOf(row.last_evaluation_at),
    lastEvaluationAtText: row.last_evaluation_at,
    lastEvaluationUnreadable: row.last_evaluation_at !== null && storedInstantOf(row.last_evaluation_at) === null,
    lastEvaluationMatchesLastFire: row.last_evaluation_at === row.last_fire_at,
    lastFireAt: row.last_fire_at === null ? null : storedInstantOf(row.last_fire_at),
    lastFireAtText: row.last_fire_at,
    deliveryRetryDueAt: row.delivery_retry_due_at ? storedInstantOf(row.delivery_retry_due_at) : null,
    deliveryRetryCount: invalidRetry ? null : row.delivery_retry_count ?? null,
    deliveryRetryAnchor: row.delivery_retry_anchor ?? null,
    actionable: row.actionable !== 0,
    lastActionableAt: row.last_actionable_at === null ? null : storedInstantOf(row.last_actionable_at),
    lastActionableAtText: row.last_actionable_at,
    state: row.state as WatchdogJobState,
    registeredBySession: row.registered_by_session,
    registeredAt: storedInstantOf(row.registered_at),
    registeredAtText: row.registered_at,
    terminalReason: row.terminal_reason,
    registeredByGeneration: row.registered_by_generation_uuid ?? null,
    targetGeneration: row.target_generation_uuid ?? null,
    watchedFilePath: row.watched_file_path ?? null,
    watchedFileGeneration: row.watched_file_generation_uuid ?? null,
    bindingState: watchdogBindingState(row.policy, row.watched_file_path, row.watched_file_generation_uuid),
    thresholdBytes: row.threshold_bytes == null
      ? watchdogRequiresThreshold(row.policy) ? { kind: "unavailable", reason: "required stored threshold is missing" } : null
      : Number.isSafeInteger(row.threshold_bytes) ? row.threshold_bytes
      : { kind: "unavailable", reason: "stored threshold is not a safe integer" },
    requiresJobId: row.requires_job_id ?? null,
    lastFiredGeneration: row.last_fired_generation_uuid ?? null,
  };
}
