import type Database from "better-sqlite3";
import type { BootstrapActionRow, BootstrapRecords, BootstrapRunRow } from "../domain/bootstrap-repository.js";
import type { ActionKind, ActionStatus, BootstrapStatus } from "../domain/bootstrap-types.js";
import type { RigId } from "../domain/rig-id.js";
import { timeTextOf, type Instant } from "../domain/time-values.js";

type RawBootstrapRunRow = Omit<BootstrapRunRow, "created_at" | "applied_at"> & { created_at: string; applied_at: string | null };
type RawBootstrapActionRow = Omit<BootstrapActionRow, "created_at"> & { created_at: string };

function toBootstrapRunRow(row: RawBootstrapRunRow): BootstrapRunRow {
  return { ...row, created_at: timeTextOf(row.created_at), applied_at: row.applied_at === null ? null : timeTextOf(row.applied_at) };
}

function toBootstrapActionRow(row: RawBootstrapActionRow): BootstrapActionRow {
  return { ...row, created_at: timeTextOf(row.created_at) };
}

export class SqliteBootstrapRecords implements BootstrapRecords {
  constructor(private readonly db: Database.Database) {}

  sharesConnectionWith(handle: unknown): boolean {
    return handle === this.db;
  }

  isConnectionSharedBy(peer: { sharesConnectionWith(handle: unknown): boolean }): boolean {
    return peer.sharesConnectionWith(this.db);
  }

  insertRun(id: string, sourceKind: string, sourceRef: string): void {
    this.db.prepare(
      "INSERT INTO bootstrap_runs (id, source_kind, source_ref) VALUES (?, ?, ?)",
    ).run(id, sourceKind, sourceRef);
  }

  findRun(id: string): BootstrapRunRow | undefined {
    const row = this.db.prepare("SELECT * FROM bootstrap_runs WHERE id = ?").get(id) as RawBootstrapRunRow | undefined;
    return row ? toBootstrapRunRow(row) : undefined;
  }

  listRuns(): BootstrapRunRow[] {
    const rows = this.db.prepare("SELECT * FROM bootstrap_runs ORDER BY created_at DESC, rowid DESC").all() as RawBootstrapRunRow[];
    return rows.map(toBootstrapRunRow);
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

  listRunActions(bootstrapId: string): BootstrapActionRow[] {
    const rows = this.db.prepare(
      "SELECT * FROM bootstrap_actions WHERE bootstrap_id = ? ORDER BY seq ASC",
    ).all(bootstrapId) as RawBootstrapActionRow[];
    return rows.map(toBootstrapActionRow);
  }

  findAction(id: string): BootstrapActionRow | undefined {
    const row = this.db.prepare("SELECT * FROM bootstrap_actions WHERE id = ?").get(id) as RawBootstrapActionRow | undefined;
    return row ? toBootstrapActionRow(row) : undefined;
  }
}
