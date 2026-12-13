import type Database from "better-sqlite3";
import type { BootstrapActionRecord, BootstrapRecords, BootstrapRunRecord, BootstrapRunSettlement } from "../domain/bootstrap-repository.js";
import type { PersistedEvent, RigEvent } from "../domain/rig-event-types.js";
import type { ActionKind, ActionStatus, BootstrapStatus } from "../domain/bootstrap-types.js";
import type { RigId } from "../domain/rig-id.js";
import { timeTextOf, type Instant } from "../domain/time-values.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";
import { appendEventInTransaction } from "./sqlite-rig-event-log.js";

interface BootstrapRunSqlRow {
  id: string;
  source_kind: string;
  source_ref: string;
  status: string;
  rig_id: RigId | null;
  created_at: string;
  applied_at: string | null;
}

interface BootstrapActionSqlRow {
  id: string;
  bootstrap_id: string;
  seq: number;
  action_kind: string;
  subject_type: string | null;
  subject_name: string | null;
  provider: string | null;
  command_preview: string | null;
  status: string;
  detail_json: string | null;
  created_at: string;
}

function toBootstrapRunRecord(row: BootstrapRunSqlRow): BootstrapRunRecord {
  return {
    id: row.id,
    sourceKind: row.source_kind,
    sourceRef: row.source_ref,
    status: row.status,
    rigId: row.rig_id,
    createdAt: timeTextOf(row.created_at),
    appliedAt: row.applied_at === null ? null : timeTextOf(row.applied_at),
  };
}

function toBootstrapActionRecord(row: BootstrapActionSqlRow): BootstrapActionRecord {
  return {
    id: row.id,
    bootstrapId: row.bootstrap_id,
    seq: row.seq,
    actionKind: row.action_kind,
    subjectType: row.subject_type,
    subjectName: row.subject_name,
    provider: row.provider,
    commandPreview: row.command_preview,
    status: row.status,
    detailJson: row.detail_json,
    createdAt: timeTextOf(row.created_at),
  };
}

export class SqliteBootstrapRecords implements BootstrapRecords {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
  }

  insertRun(id: string, sourceKind: string, sourceRef: string): void {
    this.db.prepare(
      "INSERT INTO bootstrap_runs (id, source_kind, source_ref) VALUES (?, ?, ?)",
    ).run(id, sourceKind, sourceRef);
  }

  startRun(id: string, sourceKind: string, sourceRef: string, started: RigEvent): PersistedEvent {
    return this.db.transaction((): PersistedEvent => {
      this.db.prepare("INSERT INTO bootstrap_runs (id, source_kind, source_ref, status) VALUES (?, ?, ?, 'running')")
        .run(id, sourceKind, sourceRef);
      return appendEventInTransaction(this.db, started);
    })();
  }

  settleRun(id: string, settlement: BootstrapRunSettlement): PersistedEvent | null {
    return this.db.transaction((): PersistedEvent | null => {
      const row = this.db.prepare("SELECT settled_event_seq FROM bootstrap_runs WHERE id = ?").get(id) as { settled_event_seq: number | null } | undefined;
      if (!row) throw new Error(`bootstrap run ${id} does not exist`);
      if (row.settled_event_seq !== null) return null;
      const event = appendEventInTransaction(this.db, settlement.event);
      // A planned run is not applied; every other outcome records when it was reached, as updateRunStatus does.
      const appliedAt = settlement.status === "planned" ? null : new Date().toISOString();
      this.db.prepare(
        "UPDATE bootstrap_runs SET status = ?, rig_id = COALESCE(?, rig_id), applied_at = COALESCE(?, applied_at), settled_event_seq = ? WHERE id = ?",
      ).run(settlement.status, settlement.rigId, appliedAt, event.seq, id);
      return event;
    })();
  }

  findRun(id: string): BootstrapRunRecord | undefined {
    const row = this.db.prepare("SELECT * FROM bootstrap_runs WHERE id = ?").get(id) as BootstrapRunSqlRow | undefined;
    return row ? toBootstrapRunRecord(row) : undefined;
  }

  listRuns(): BootstrapRunRecord[] {
    const rows = this.db.prepare("SELECT * FROM bootstrap_runs ORDER BY created_at DESC, rowid DESC").all() as BootstrapRunSqlRow[];
    return rows.map(toBootstrapRunRecord);
  }

  updateRunStatus(id: string, status: BootstrapStatus, opts?: { rigId?: RigId; appliedAt?: Instant }): void {
    if (opts?.rigId) {
      this.db.prepare("UPDATE bootstrap_runs SET status = ?, rig_id = ?, applied_at = ? WHERE id = ?")
        .run(status, opts.rigId, opts.appliedAt ?? new Date().toISOString(), id);
    } else if (status === "completed" || status === "failed" || status === "partial") {
      this.db.prepare("UPDATE bootstrap_runs SET status = ?, applied_at = ? WHERE id = ?")
        .run(status, opts?.appliedAt ?? new Date().toISOString(), id);
    } else {
      this.db.prepare("UPDATE bootstrap_runs SET status = ? WHERE id = ?")
        .run(status, id);
    }
  }

  insertAction(
    id: string,
    bootstrapId: string,
    seq: number,
    actionKind: ActionKind,
    subjectType: string | null,
    subjectName: string | null,
    status: ActionStatus,
    opts?: { provider?: string; commandPreview?: string; detailJson?: string },
  ): void {
    this.db.prepare(
      `INSERT INTO bootstrap_actions (id, bootstrap_id, seq, action_kind, subject_type, subject_name, provider, command_preview, status, detail_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      bootstrapId,
      seq,
      actionKind,
      subjectType,
      subjectName,
      opts?.provider ?? null,
      opts?.commandPreview ?? null,
      status,
      opts?.detailJson ?? null,
    );
  }

  listRunActions(bootstrapId: string): BootstrapActionRecord[] {
    const rows = this.db.prepare(
      "SELECT * FROM bootstrap_actions WHERE bootstrap_id = ? ORDER BY seq ASC",
    ).all(bootstrapId) as BootstrapActionSqlRow[];
    return rows.map(toBootstrapActionRecord);
  }

  findAction(id: string): BootstrapActionRecord | undefined {
    const row = this.db.prepare("SELECT * FROM bootstrap_actions WHERE id = ?").get(id) as BootstrapActionSqlRow | undefined;
    return row ? toBootstrapActionRecord(row) : undefined;
  }
}
