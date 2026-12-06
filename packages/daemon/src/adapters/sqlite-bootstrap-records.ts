import type Database from "better-sqlite3";
import type { BootstrapActionRow, BootstrapRecords, BootstrapRunRow } from "../domain/bootstrap-repository.js";
import type { ActionKind, ActionStatus, BootstrapStatus } from "../domain/bootstrap-types.js";
import type { RigId } from "../domain/rig-id.js";
import type { Instant } from "../domain/time-values.js";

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
    return this.db.prepare("SELECT * FROM bootstrap_runs WHERE id = ?").get(id) as BootstrapRunRow | undefined;
  }

  listRuns(): BootstrapRunRow[] {
    return this.db.prepare("SELECT * FROM bootstrap_runs ORDER BY created_at DESC, rowid DESC").all() as BootstrapRunRow[];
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
    return this.db.prepare(
      "SELECT * FROM bootstrap_actions WHERE bootstrap_id = ? ORDER BY seq ASC",
    ).all(bootstrapId) as BootstrapActionRow[];
  }

  findAction(id: string): BootstrapActionRow | undefined {
    return this.db.prepare("SELECT * FROM bootstrap_actions WHERE id = ?").get(id) as BootstrapActionRow | undefined;
  }
}
