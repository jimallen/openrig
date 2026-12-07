import { ulid } from "ulid";
import type { BootstrapRun, BootstrapAction, BootstrapStatus, ActionKind, ActionStatus } from "./bootstrap-types.js";
import type { RigId } from "./rig-id.js";
import type { Instant, TimeText } from "./time-values.js";

export interface BootstrapRunRow {
  id: string;
  source_kind: string;
  source_ref: string;
  status: string;
  rig_id: RigId | null;
  created_at: TimeText;
  applied_at: TimeText | null;
}

export interface BootstrapActionRow {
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
  created_at: TimeText;
}

export interface BootstrapRecords {
  sharesConnectionWith(handle: unknown): boolean;
  isConnectionSharedBy(peer: { sharesConnectionWith(handle: unknown): boolean }): boolean;
  insertRun(id: string, sourceKind: string, sourceRef: string): void;
  findRun(id: string): BootstrapRunRow | undefined;
  listRuns(): BootstrapRunRow[];
  updateRunStatus(id: string, status: BootstrapStatus, opts?: { rigId?: RigId; appliedAt?: Instant }): void;
  insertAction(
    id: string,
    bootstrapId: string,
    seq: number,
    actionKind: ActionKind,
    subjectType: string | null,
    subjectName: string | null,
    status: ActionStatus,
    opts?: { provider?: string; commandPreview?: string; detailJson?: string },
  ): void;
  listRunActions(bootstrapId: string): BootstrapActionRow[];
  findAction(id: string): BootstrapActionRow | undefined;
}

export class BootstrapRepository {
  constructor(private readonly records: BootstrapRecords) {}

  sharesConnectionWith(handle: unknown): boolean {
    return this.records.sharesConnectionWith(handle);
  }

  isConnectionSharedBy(peer: { sharesConnectionWith(handle: unknown): boolean }): boolean {
    return this.records.isConnectionSharedBy(peer);
  }

  createRun(sourceKind: string, sourceRef: string): BootstrapRun {
    const id = ulid();
    this.records.insertRun(id, sourceKind, sourceRef);
    return this.getRun(id)!;
  }

  getRun(id: string): BootstrapRun | null {
    const row = this.records.findRun(id);
    return row ? this.rowToRun(row) : null;
  }

  listRuns(): BootstrapRun[] {
    return this.records.listRuns().map((r) => this.rowToRun(r));
  }

  updateRunStatus(id: string, status: BootstrapStatus, opts?: { rigId?: RigId; appliedAt?: Instant }): void {
    this.records.updateRunStatus(id, status, opts);
  }

  journalAction(
    bootstrapId: string,
    seq: number,
    actionKind: ActionKind,
    subjectType: string | null,
    subjectName: string | null,
    status: ActionStatus,
    opts?: { provider?: string; commandPreview?: string; detailJson?: string },
  ): BootstrapAction {
    const id = ulid();
    this.records.insertAction(id, bootstrapId, seq, actionKind, subjectType, subjectName, status, opts);
    return this.getAction(id)!;
  }

  getRunActions(bootstrapId: string): BootstrapAction[] {
    return this.records.listRunActions(bootstrapId).map((r) => this.rowToAction(r));
  }

  private getAction(id: string): BootstrapAction | null {
    const row = this.records.findAction(id);
    return row ? this.rowToAction(row) : null;
  }

  private rowToRun(row: BootstrapRunRow): BootstrapRun {
    return {
      id: row.id,
      sourceKind: row.source_kind,
      sourceRef: row.source_ref,
      status: row.status as BootstrapStatus,
      rigId: row.rig_id,
      createdAt: row.created_at,
      appliedAt: row.applied_at,
    };
  }

  private rowToAction(row: BootstrapActionRow): BootstrapAction {
    return {
      id: row.id,
      bootstrapId: row.bootstrap_id,
      seq: row.seq,
      actionKind: row.action_kind as ActionKind,
      subjectType: row.subject_type,
      subjectName: row.subject_name,
      provider: row.provider,
      commandPreview: row.command_preview,
      status: row.status as ActionStatus,
      detailJson: row.detail_json,
      createdAt: row.created_at,
    };
  }
}
