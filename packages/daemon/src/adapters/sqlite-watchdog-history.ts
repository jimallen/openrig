import type Database from "better-sqlite3";
import { ulid } from "ulid";
import { RowColumnReader } from "../domain/unreadable-row.js";
import { storedTimeOf } from "../domain/time-values.js";
import type { WatchdogHistory, WatchdogHistoryRecordInput, WatchdogHistoryEntry, WatchdogOutcome } from "../domain/watchdog-history-log.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";

interface HistoryRow {
  history_id: string;
  job_id: string;
  evaluated_at: string;
  outcome: string;
  skip_reason: string | null;
  delivery_target_session: string | null;
  delivery_status: string | null;
  delivery_message: string | null;
  evaluation_notes: string | null;
}

export class SqliteWatchdogHistory implements WatchdogHistory {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
  }

  /**
   * Append a meaningful evaluation outcome. Returns the persisted entry.
   * Caller MUST NOT invoke this for `not_due` pure-skip outcomes — those
   * are not recorded (per POC + IMPL guidance).
   */
  record(input: WatchdogHistoryRecordInput): WatchdogHistoryEntry {
    const historyId = ulid();
    this.db
      .prepare(
        `INSERT INTO watchdog_history (
          history_id, job_id, evaluated_at, outcome,
          skip_reason, delivery_target_session, delivery_status,
          delivery_message, evaluation_notes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        historyId,
        input.jobId,
        input.evaluatedAt,
        input.outcome,
        input.skipReason ?? null,
        input.deliveryTargetSession ?? null,
        input.deliveryStatus ?? null,
        input.deliveryMessage ?? null,
        input.evaluationNotes ? JSON.stringify(input.evaluationNotes) : null,
      );
    return {
      historyId,
      jobId: input.jobId,
      evaluatedAt: storedTimeOf(input.evaluatedAt),
      outcome: input.outcome,
      skipReason: input.skipReason ?? null,
      deliveryTargetSession: input.deliveryTargetSession ?? null,
      deliveryStatus: input.deliveryStatus ?? null,
      deliveryMessage: input.deliveryMessage ?? null,
      evaluationNotes: input.evaluationNotes ?? null,
    };
  }

  listForJob(jobId: string, limit = 50, damage: "refuse" | "mark" = "refuse"): WatchdogHistoryEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM watchdog_history WHERE job_id = ?
         ORDER BY evaluated_at DESC, history_id DESC LIMIT ?`,
      )
      .all(jobId, limit) as HistoryRow[];
    return rows.map((row) => rowToEntry(row, damage));
  }

  listAll(limit = 100, damage: "refuse" | "mark" = "refuse"): WatchdogHistoryEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM watchdog_history
         ORDER BY evaluated_at DESC, history_id DESC LIMIT ?`,
      )
      .all(limit) as HistoryRow[];
    return rows.map((row) => rowToEntry(row, damage));
  }

  countForJob(jobId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM watchdog_history WHERE job_id = ?`)
      .get(jobId) as { n: number };
    return row.n;
  }
}

function rowToEntry(row: HistoryRow, damage: "refuse" | "mark"): WatchdogHistoryEntry {
  const columns = new RowColumnReader("watchdog_history", row.history_id);
  const evaluationNotes = columns.json<Record<string, unknown>>("evaluation_notes", row.evaluation_notes);
  if (damage === "refuse") columns.refuseIfDamaged();
  return {
    historyId: row.history_id,
    jobId: row.job_id,
    evaluatedAt: storedTimeOf(row.evaluated_at),
    outcome: row.outcome as WatchdogOutcome,
    skipReason: row.skip_reason,
    deliveryTargetSession: row.delivery_target_session,
    deliveryStatus: row.delivery_status,
    deliveryMessage: row.delivery_message,
    evaluationNotes,
    ...(columns.unreadable.length > 0 ? { unreadable: columns.unreadable } : {}),
  };
}
