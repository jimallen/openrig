import { ulid } from "ulid";
import type { BootstrapRun, BootstrapAction, BootstrapStatus, ActionKind, ActionStatus } from "./bootstrap-types.js";
import type { RigId } from "./rig-id.js";
import type { TimeText } from "./time-values.js";
import type { PersistedEvent, RigEvent } from "./rig-event-types.js";

export interface BootstrapRunRecord {
  id: string;
  sourceKind: string;
  sourceRef: string;
  status: string;
  rigId: RigId | null;
  createdAt: TimeText;
  appliedAt: TimeText | null;
}

export interface BootstrapActionRecord {
  id: string;
  bootstrapId: string;
  seq: number;
  actionKind: string;
  subjectType: string | null;
  subjectName: string | null;
  provider: string | null;
  commandPreview: string | null;
  status: string;
  detailJson: string | null;
  createdAt: TimeText;
}

/** A run's settled outcome: the status and the event that publishes it, committed together (workspaces-43k2.43). */
export interface BootstrapRunSettlement {
  status: BootstrapStatus;
  rigId: RigId | null;
  /** Whether the outcome applied the run (a plan did not): the adapter stamps when it was applied. */
  applied: boolean;
  event: RigEvent;
}

export interface BootstrapRecords {
  insertRun(id: string, sourceKind: string, sourceRef: string): void;
  /** Records a run as running together with its `bootstrap.started` event, in one commit. */
  startRun(id: string, sourceKind: string, sourceRef: string, started: RigEvent): PersistedEvent;
  /** Records a run's outcome together with its event, in one commit, unless the run is already settled: then nothing is written and
   *  null is returned. A run is settled at most once. */
  settleRun(id: string, settlement: BootstrapRunSettlement): PersistedEvent | null;
  findRun(id: string): BootstrapRunRecord | undefined;
  listRuns(): BootstrapRunRecord[];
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
  listRunActions(bootstrapId: string): BootstrapActionRecord[];
  findAction(id: string): BootstrapActionRecord | undefined;
}

export class BootstrapRepository {
  private readonly records: BootstrapRecords;
  constructor(records: BootstrapRecords) {
    this.records = records;
  }

  get bootstrapRecords(): BootstrapRecords {
    return this.records;
  }

  createRun(sourceKind: string, sourceRef: string): BootstrapRun {
    const id = ulid();
    this.records.insertRun(id, sourceKind, sourceRef);
    const run = this.getRun(id);
    if (!run) throw new Error(`Bootstrap run missing after insert: ${id}`);
    return run;
  }

  getRun(id: string): BootstrapRun | null {
    const record = this.records.findRun(id);
    return record ? this.toRun(record) : null;
  }

  listRuns(): BootstrapRun[] {
    return this.records.listRuns().map((r) => this.toRun(r));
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
    const action = this.getAction(id);
    if (!action) throw new Error(`Bootstrap action missing after insert: ${id}`);
    return action;
  }

  getRunActions(bootstrapId: string): BootstrapAction[] {
    return this.records.listRunActions(bootstrapId).map((r) => this.toAction(r));
  }

  private getAction(id: string): BootstrapAction | null {
    const record = this.records.findAction(id);
    return record ? this.toAction(record) : null;
  }

  private toRun(record: BootstrapRunRecord): BootstrapRun {
    return {
      ...record,
      status: record.status as BootstrapStatus,
    };
  }

  private toAction(record: BootstrapActionRecord): BootstrapAction {
    return {
      ...record,
      actionKind: record.actionKind as ActionKind,
      status: record.status as ActionStatus,
    };
  }
}
