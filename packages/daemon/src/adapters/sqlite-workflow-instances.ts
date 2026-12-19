// workspaces-pocg.9 U9a: the SQLite side of the workflow instance port (domain/workflow/workflow-instances.ts): workflow_instances (and its later columns, migrations 049, 051 and
// 052), workflow_frontier_bindings and workflow_failure_occurrences (079), plus the reads of workflow_step_trails and queue_items that are asked from an instance.
// It stores and finds; every judgement (the named error for a refused write, which instance is the slice's primary) stays in the domain.
import type Database from "better-sqlite3";
import { safeSqliteInteger } from "./sqlite-safe-integer.js";
import { IDENTITY_PROVENANCES, isIdentityProvenance } from "../domain/identity-provenance.js";
import { RowColumnReader, UnreadableRowError } from "../domain/unreadable-row.js";
import { qitemId, type QitemId } from "../domain/qitem-id.js";
import type {
  CommitLifecycleRevisionInput,
  CommitLifecycleRevisionOutcome,
  DamagePolicy,
  FailureResolution,
  FrontierChange,
  FrontierChangeOutcome,
  InstanceTouchingPackets,
  LifecycleObligationFacts,
  LiveFrontierHolder,
  NewFailureOccurrence,
  NewFrontierBinding,
  NewWorkflowInstance,
  StoredFailureOccurrence,
  StoredFrontierBinding,
  StoredWorkflowInstance,
  WorkflowInstances,
} from "../domain/workflow/workflow-instances.js";
import { storedTimeOf, type Instant } from "../domain/time-values.js";
import { LIVE_WORKFLOW_INSTANCE_STATUSES, type WorkflowInstanceStatus } from "../domain/workflow/workflow-types.js";
import { appendEventInTransaction } from "./sqlite-rig-event-log.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";
import { SqliteWorkflowSpecs } from "./sqlite-workflow-specs.js";

interface InstanceRow {
  instance_id: string;
  workflow_name: string;
  workflow_version: string;
  created_by_session: string;
  /** workspaces-81xl (migration 148): nullable provenance stamp; absent on pre-148 schemas -> null. */
  created_by_provenance?: string | null;
  created_at: string;
  status: string;
  current_frontier_json: string;
  current_step_id: string | null;
  hop_count: number;
  fallback_synthesis: string | null;
  last_continuation_decision_json: string | null;
  completed_at: string | null;
  /** OPR.0.4.6.WF1 FR-5 — optimistic-concurrency version (migration 049). Optional at the row layer: legacy fixtures without the migration read undefined and map to 0. */
  version?: unknown;
  /** OPR.0.4.6.WF5 FR-4 (migration 051) — optional at the row layer like version: legacy fixtures map to 0. */
  resume_count?: number;
  hops_baseline?: number;
  /** OPR.0.4.6.FAC1 (migration 052) — optional at the row layer like version: legacy fixtures map to null (unbound). */
  bound_rig?: string | null;
  lifecycle_operation_key?: string | null;
  compiled_input_digest?: string | null;
  lifecycle_binding_json?: string | null;
}

interface FrontierBindingRow {
  instance_id: string;
  packet_id: QitemId;
  step_id: string;
  branch_drive: number;
  hop_count: number;
  hops_baseline: number;
  created_at: string;
}

interface FailureOccurrenceRow {
  occurrence_id: string;
  instance_id: string;
  failed_packet_id: QitemId;
  step_id: string;
  branch_drive: number;
  hop_count: number;
  hops_baseline: number;
  failure_reason: string | null;
  status: "unresolved" | "resolved";
  redrive_packet_id: QitemId | null;
  resume_decision: string | null;
  failed_at: string;
  resolved_at: string | null;
}

interface TouchingRow {
  instance_id: string;
  workflow_name: string;
  workflow_version: string;
  status: string;
  current_frontier_json: string;
  current_step_id: string | null;
  hop_count: number;
  created_at: string;
  completed_at: string | null;
}

/** Defensive column probe (the detectQueueColumn house pattern) — older test fixtures bypass the canonical migration list, so a later column may be absent; the guard degrades to legacy unguarded updates there. Production always migrates. */
function detectInstanceColumn(db: Database.Database, columnName: string): boolean {
  try {
    return db
      .prepare("PRAGMA table_info(workflow_instances)")
      .all()
      .some((row) => (row as { name?: string }).name === columnName);
  } catch {
    return false;
  }
}

function tableExists(db: Database.Database, tableName: string): boolean {
  try {
    return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(tableName) !== undefined;
  } catch {
    return false;
  }
}

export class SqliteWorkflowInstances implements WorkflowInstances {
  private readonly db: Database.Database;
  private readonly hasVersionColumn: boolean;
  private readonly hasResumeColumns: boolean;
  private readonly hasBoundRigColumn: boolean;
  private readonly hasLifecycleColumns: boolean;
  private readonly hasCreatedByProvenanceColumn: boolean;
  readonly frontierBindingsAvailable: boolean;
  readonly failureOccurrencesAvailable: boolean;

  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
    this.hasVersionColumn = detectInstanceColumn(db, "version");
    this.hasResumeColumns = detectInstanceColumn(db, "resume_count");
    this.hasBoundRigColumn = detectInstanceColumn(db, "bound_rig");
    this.hasLifecycleColumns = detectInstanceColumn(db, "lifecycle_operation_key");
    this.hasCreatedByProvenanceColumn = detectInstanceColumn(db, "created_by_provenance");
    this.frontierBindingsAvailable = tableExists(db, "workflow_frontier_bindings");
    this.failureOccurrencesAvailable = tableExists(db, "workflow_failure_occurrences");
  }

  insert(instance: NewWorkflowInstance): void {
    // OPR.0.4.6.FAC1: bound_rig rides the same defensive column probe as version/resume (legacy fixtures without migration 052 keep the legacy INSERT; production always migrates).
    const boundRigCol = this.hasBoundRigColumn ? ", bound_rig" : "";
    const boundRigVal = this.hasBoundRigColumn ? ", ?" : "";
    const lifecycleCols = this.hasLifecycleColumns ? ", lifecycle_operation_key, compiled_input_digest, lifecycle_binding_json" : "";
    const lifecycleVals = this.hasLifecycleColumns ? ", ?, ?, ?" : "";
    const hasProvenance = this.hasCreatedByProvenanceColumn || detectInstanceColumn(this.db, "created_by_provenance");
    const provenanceCol = hasProvenance ? ", created_by_provenance" : "";
    const provenanceVal = hasProvenance ? ", ?" : "";
    const params: unknown[] = [
      instance.instanceId,
      instance.workflowName,
      instance.workflowVersion,
      instance.createdBySession,
      instance.createdAt,
      JSON.stringify(instance.initialFrontier),
      instance.currentStepId,
    ];
    if (this.hasBoundRigColumn) params.push(instance.boundRig);
    if (this.hasLifecycleColumns) {
      params.push(
        instance.lifecycle?.operationKey ?? null,
        instance.lifecycle?.compiledInputDigest ?? null,
        instance.lifecycle ? JSON.stringify(instance.lifecycle.binding) : null,
      );
    }
    if (hasProvenance) params.push(instance.createdByProvenance);
    this.db
      .prepare(
        `INSERT INTO workflow_instances (
           instance_id, workflow_name, workflow_version, created_by_session,
           created_at, status, current_frontier_json, current_step_id, hop_count${boundRigCol}${lifecycleCols}${provenanceCol}
         ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, 0${boundRigVal}${lifecycleVals}${provenanceVal})`,
      )
      .run(...params);
  }

  findById(instanceId: string, damage: DamagePolicy = "refuse"): StoredWorkflowInstance | null {
    const row = this.db.prepare(`SELECT * FROM workflow_instances WHERE instance_id = ?`).get(instanceId) as InstanceRow | undefined;
    return row ? rowToInstance(row, damage) : null;
  }

  findByLifecycleOperationKey(operationKey: string): StoredWorkflowInstance | null {
    if (!this.hasLifecycleColumns) return null;
    const row = this.db.prepare(`SELECT * FROM workflow_instances WHERE lifecycle_operation_key = ?`).get(operationKey) as InstanceRow | undefined;
    return row ? rowToInstance(row, "refuse") : null;
  }

  listByStatus(status: WorkflowInstanceStatus, damage: DamagePolicy): StoredWorkflowInstance[] {
    const rows = this.db
      .prepare(`SELECT * FROM workflow_instances WHERE status = ? ORDER BY created_at ASC`)
      .all(status) as InstanceRow[];
    return rows.map((row) => rowToInstance(row, damage));
  }

  listAll(damage: DamagePolicy): StoredWorkflowInstance[] {
    const rows = this.db.prepare(`SELECT * FROM workflow_instances ORDER BY created_at ASC`).all() as InstanceRow[];
    return rows.map((row) => rowToInstance(row, damage));
  }

  reviseLifecycle(instanceId: string, expectedVersion: number, workflowVersion: string, digest: string, binding: Record<string, unknown>): boolean {
    return this.db.transaction(() => {
      if (!Number.isSafeInteger(expectedVersion)) return false;
      const current = this.db.prepare("SELECT version FROM workflow_instances WHERE instance_id = ?").get(instanceId) as { version: number } | undefined;
      if (!current || !Number.isSafeInteger(current.version) || current.version !== expectedVersion) return false;
      safeSqliteInteger(current.version + 1, "workflow_instances.version");
      const result = this.db
        .prepare("UPDATE workflow_instances SET workflow_version = ?, compiled_input_digest = ?, lifecycle_binding_json = ?, version = version + 1 WHERE instance_id = ? AND version = ?")
        .run(workflowVersion, digest, JSON.stringify(binding), instanceId, expectedVersion);
      return result.changes === 1;
    })();
  }

  commitLifecycleRevision(input: CommitLifecycleRevisionInput): CommitLifecycleRevisionOutcome {
    const specs = new SqliteWorkflowSpecs(this.db);
    return this.db.transaction((): CommitLifecycleRevisionOutcome => {
      if (this.findByLifecycleOperationKey(input.operationKey) || this.findRevisionReceipt(input.operationKey)) {
        return { outcome: "concurrent_operation" };
      }
      const damaged = this.findDamagedBindingNamingOperation(input.operationKey);
      if (damaged) throw new UnreadableRowError("workflow_instances", damaged, ["lifecycle_binding_json"]);

      const current = this.findById(input.instanceId);
      if (!current) return { outcome: "not_found" };
      if (current.version !== input.expectedVersion) {
        return { outcome: "version_conflict", actualVersion: typeof current.version === "number" ? current.version : null };
      }

      const existingSpec = specs.findByNameVersion(input.generatedSpec.write.name, input.generatedSpec.write.version);
      if (existingSpec && existingSpec.sourceHash !== input.generatedSpec.write.sourceHash) {
        return {
          outcome: "spec_identity_collision",
          cachedSourcePath: existingSpec.sourcePath,
          cachedSourceHash: existingSpec.sourceHash,
        };
      }

      const revised = this.reviseLifecycle(
        input.instanceId,
        input.expectedVersion,
        input.workflowVersion,
        input.compiledInputDigest,
        input.binding,
      );
      if (!revised) {
        return { outcome: "version_conflict", actualVersion: typeof current.version === "number" ? current.version : null };
      }

      if (!existingSpec) {
        specs.add(input.generatedSpec.specId, input.generatedSpec.write);
      }

      const event = appendEventInTransaction(this.db, input.event);
      const instance = this.findById(input.instanceId);
      if (!instance) throw new Error(`Workflow instance missing after lifecycle revision: ${input.instanceId}`);
      return { outcome: "committed", event, instance };
    })();
  }

  applyFrontierChange(instanceId: string, change: FrontierChange): FrontierChangeOutcome {
    return this.db.transaction(() => {
      const stored = this.db.prepare(`SELECT hop_count${this.hasVersionColumn ? ", version" : ""} FROM workflow_instances WHERE instance_id = ?`)
        .get(instanceId) as { hop_count: number; version?: number } | undefined;
      if (stored) {
        const hop = safeSqliteInteger(stored.hop_count, "workflow_instances.hop_count");
        if (change.bumpHopCount) safeSqliteInteger(hop + 1, "workflow_instances.hop_count");
        if (change.expectedVersion !== undefined && this.hasVersionColumn) {
          const version = stored.version;
          if (!Number.isSafeInteger(change.expectedVersion) || typeof version !== "number" || !Number.isSafeInteger(version)) return "version_conflict";
          if (version === change.expectedVersion) safeSqliteInteger(version + 1, "workflow_instances.version");
        }
      }
      if (change.resumeStamp && this.hasResumeColumns) {
        safeSqliteInteger(change.resumeStamp.resumeCount, "workflow_instances.resume_count");
        safeSqliteInteger(change.resumeStamp.hopsBaseline, "workflow_instances.hops_baseline");
      }
      const setHop = change.bumpHopCount ? "hop_count = hop_count + 1, " : "";
      const setResume =
        change.resumeStamp && this.hasResumeColumns
          ? `resume_count = ${String(change.resumeStamp.resumeCount)}, hops_baseline = ${String(change.resumeStamp.hopsBaseline)}, `
          : "";
      const guardVersion = change.expectedVersion !== undefined && this.hasVersionColumn;
      const setVersion = guardVersion ? "version = version + 1, " : "";
      const versionWhere = guardVersion ? " AND version = ?" : "";
      const currentStepClause = change.currentStep === "preserve" ? "" : change.currentStep === "clear" ? "current_step_id = NULL, " : "current_step_id = ?, ";
      const currentStepValue = typeof change.currentStep === "object" ? change.currentStep.set : undefined;
      const sql = `UPDATE workflow_instances SET
             ${setVersion}${setHop}${setResume}${currentStepClause}status = ?, current_frontier_json = ?,
             last_continuation_decision_json = COALESCE(?, last_continuation_decision_json),
             fallback_synthesis = COALESCE(?, fallback_synthesis),
             completed_at = COALESCE(?, completed_at)
           WHERE instance_id = ?${versionWhere}`;
      const stmt = this.db.prepare(sql);
      const params: unknown[] = [];
      if (currentStepValue !== undefined) params.push(currentStepValue);
      params.push(
        change.nextStatus,
        JSON.stringify(change.nextFrontier),
        change.lastContinuationDecision ? JSON.stringify(change.lastContinuationDecision) : null,
        change.fallbackSynthesis,
        change.completedAt,
        instanceId,
      );
      if (guardVersion) params.push(change.expectedVersion);
      const info = stmt.run(...params);
      return guardVersion && info.changes === 0 ? "version_conflict" : "applied";
    })();
  }

  insertFrontierBinding(binding: NewFrontierBinding): void {
    safeSqliteInteger(binding.branchDrive, "workflow_frontier_bindings.branch_drive");
    safeSqliteInteger(binding.hopCount, "workflow_frontier_bindings.hop_count");
    safeSqliteInteger(binding.hopsBaseline, "workflow_frontier_bindings.hops_baseline");
    this.db
      .prepare(
        `INSERT INTO workflow_frontier_bindings
       (instance_id, packet_id, step_id, branch_drive, hop_count, hops_baseline, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(binding.instanceId, binding.packetId, binding.stepId, binding.branchDrive, binding.hopCount, binding.hopsBaseline, binding.createdAt);
  }

  removeFrontierBinding(instanceId: string, packetId: QitemId): void {
    if (!this.frontierBindingsAvailable) return;
    this.db.prepare(`DELETE FROM workflow_frontier_bindings WHERE instance_id = ? AND packet_id = ?`).run(instanceId, packetId);
  }

  findFrontierBinding(instanceId: string, packetId: QitemId): StoredFrontierBinding | null {
    if (!this.frontierBindingsAvailable) return null;
    const row = this.db
      .prepare(`SELECT * FROM workflow_frontier_bindings WHERE instance_id = ? AND packet_id = ?`)
      .get(instanceId, packetId) as FrontierBindingRow | undefined;
    return row ? rowToFrontierBinding(row) : null;
  }

  listFrontierBindings(instanceId: string): StoredFrontierBinding[] {
    if (!this.frontierBindingsAvailable) return [];
    const rows = this.db
      .prepare(`SELECT * FROM workflow_frontier_bindings WHERE instance_id = ? ORDER BY created_at, packet_id`)
      .all(instanceId) as FrontierBindingRow[];
    return rows.map(rowToFrontierBinding);
  }

  insertFailureOccurrence(occurrence: NewFailureOccurrence): void {
    safeSqliteInteger(occurrence.branchDrive, "workflow_failure_occurrences.branch_drive");
    safeSqliteInteger(occurrence.hopCount, "workflow_failure_occurrences.hop_count");
    safeSqliteInteger(occurrence.hopsBaseline, "workflow_failure_occurrences.hops_baseline");
    this.db
      .prepare(
        `INSERT INTO workflow_failure_occurrences
       (occurrence_id, instance_id, failed_packet_id, step_id, branch_drive,
        hop_count, hops_baseline, failure_reason, status, failed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unresolved', ?)`,
      )
      .run(
        occurrence.failedPacketId,
        occurrence.instanceId,
        occurrence.failedPacketId,
        occurrence.stepId,
        occurrence.branchDrive,
        occurrence.hopCount,
        occurrence.hopsBaseline,
        occurrence.failureReason,
        occurrence.failedAt,
      );
  }

  findFailureOccurrence(instanceId: string, occurrenceId: string): StoredFailureOccurrence | null {
    if (!this.failureOccurrencesAvailable) return null;
    const row = this.db
      .prepare(`SELECT * FROM workflow_failure_occurrences WHERE instance_id = ? AND occurrence_id = ?`)
      .get(instanceId, occurrenceId) as FailureOccurrenceRow | undefined;
    return row ? rowToFailureOccurrence(row) : null;
  }

  listFailureOccurrences(instanceId: string, status: "unresolved" | "resolved" | undefined): StoredFailureOccurrence[] {
    if (!this.failureOccurrencesAvailable) return [];
    const rows = status
      ? this.db.prepare(`SELECT * FROM workflow_failure_occurrences WHERE instance_id = ? AND status = ? ORDER BY failed_at, occurrence_id`).all(instanceId, status)
      : this.db.prepare(`SELECT * FROM workflow_failure_occurrences WHERE instance_id = ? ORDER BY failed_at, occurrence_id`).all(instanceId);
    return (rows as FailureOccurrenceRow[]).map(rowToFailureOccurrence);
  }

  resolveFailureOccurrence(instanceId: string, occurrenceId: string, redrivePacketId: QitemId, resumeDecision: string | null, resolvedAt: Instant): FailureResolution {
    if (!this.failureOccurrencesAvailable) return "unavailable";
    const info = this.db
      .prepare(
        `UPDATE workflow_failure_occurrences
       SET status = 'resolved', redrive_packet_id = ?, resume_decision = ?, resolved_at = ?
       WHERE instance_id = ? AND occurrence_id = ? AND status = 'unresolved'`,
      )
      .run(redrivePacketId, resumeDecision, resolvedAt, instanceId, occurrenceId);
    return info.changes === 0 ? "not_unresolved" : "resolved";
  }

  findLiveFrontierHolder(packetId: QitemId): LiveFrontierHolder | null {
    // current_frontier is a JSON array column; a frontier membership check is a containment probe on the serialized id. Scoped to LIVE instances only — terminal instances hold no frontier.
    // Live is the workflow domain's list (workspaces-pocg.34 F615), bound here, never restated.
    let row: { instance_id?: string; workflow_name?: string } | undefined;
    const live = LIVE_WORKFLOW_INSTANCE_STATUSES.map(() => "?").join(", ");
    try {
      row = this.db
        .prepare(
          `SELECT instance_id, workflow_name FROM workflow_instances
           WHERE status IN (${live}) AND current_frontier_json LIKE ?
           LIMIT 1`,
        )
        .get(...LIVE_WORKFLOW_INSTANCE_STATUSES, `%"${packetId}"%`) as typeof row;
    } catch (err) {
      // Pre-workflow schemas (no workflow_instances table): nothing to guard — identical to the predicate-absent posture. ONLY that case is tolerated: any other SQL error (e.g. a renamed column)
      // must fail LOUD — a swallowed error here silently disables a correctness guard (VM-caught: the first draft ate its own wrong-column error and the guard never fired).
      if (err instanceof Error && /no such table/i.test(err.message)) return null;
      throw err;
    }
    if (!row?.instance_id) return null;
    return { instanceId: row.instance_id, workflowName: row.workflow_name ?? "(unknown)" };
  }

  findBoundRig(instanceId: string): string | null {
    const row = this.db.prepare(`SELECT bound_rig FROM workflow_instances WHERE instance_id = ?`).get(instanceId) as { bound_rig: string | null } | undefined;
    return row?.bound_rig ?? null;
  }

  findInstancesTouchingPackets(packetIds: string[]): InstanceTouchingPackets[] {
    if (packetIds.length === 0) return [];
    const instanceIds: Set<string> = new Set();

    // Signal 1: trails referencing the packets via prior_qitem_id or next_qitem_id.
    try {
      const placeholders = packetIds.map(() => "?").join(",");
      const trailRows = this.db
        .prepare(
          `SELECT DISTINCT instance_id FROM workflow_step_trails
       WHERE prior_qitem_id IN (${placeholders})
          OR next_qitem_id  IN (${placeholders})`,
        )
        .all(...packetIds, ...packetIds) as { instance_id: string }[];
      for (const r of trailRows) instanceIds.add(r.instance_id);
    } catch {
      // workflow_step_trails absent — skip
    }

    // Signal 2: live frontier on a packet (active step packet). current_frontier_json is a JSON array of strings; LIKE '%"qitem"%' is a cheap heuristic that matches the JSON-encoded form.
    // False positives possible if a qitem id appears as a substring of an unrelated id, but ULID prefix discipline makes collisions astronomically unlikely at single-host MVP scale.
    try {
      for (const qid of packetIds) {
        const liveRows = this.db.prepare(`SELECT instance_id FROM workflow_instances WHERE current_frontier_json LIKE ?`).all(`%${qid}%`) as { instance_id: string }[];
        for (const r of liveRows) instanceIds.add(r.instance_id);
      }
    } catch {
      // workflow_instances absent — skip
    }

    if (instanceIds.size === 0) return [];

    const idList = Array.from(instanceIds);
    const idPlaceholders = idList.map(() => "?").join(",");
    let rows: TouchingRow[];
    try {
      rows = this.db
        .prepare(
          `SELECT instance_id, workflow_name, workflow_version, status,
              current_frontier_json, current_step_id, hop_count,
              created_at, completed_at
         FROM workflow_instances
         WHERE instance_id IN (${idPlaceholders})
         ORDER BY created_at DESC, instance_id DESC`,
        )
        .all(...idList) as TouchingRow[];
    } catch {
      return [];
    }
    return rows.map((row) => ({
      instanceId: row.instance_id,
      workflowName: row.workflow_name,
      workflowVersion: row.workflow_version,
      status: row.status,
      currentStepId: row.current_step_id,
      currentFrontierJson: row.current_frontier_json,
      hopCount: safeSqliteInteger(row.hop_count, "workflow_instances.hop_count"),
      createdAt: storedTimeOf(row.created_at),
      completedAt: row.completed_at === null ? null : storedTimeOf(row.completed_at),
    }));
  }

  listLifecycleBound(): StoredWorkflowInstance[] {
    if (!this.hasLifecycleColumns) return [];
    const rows = this.db
      .prepare(`SELECT * FROM workflow_instances WHERE lifecycle_binding_json IS NOT NULL ORDER BY created_at, instance_id`)
      .all() as InstanceRow[];
    return rows.map((row) => rowToInstance(row, "mark"));
  }

  findRevisionReceipt(operationKey: string): { instanceId: string; receiptJson: string } | null {
    const match = this.db
      .prepare("SELECT wi.instance_id, revision.value AS receipt FROM workflow_instances wi, json_each(CASE WHEN json_valid(wi.lifecycle_binding_json) THEN wi.lifecycle_binding_json ELSE '{}' END, '$.revisionHistory') revision WHERE json_extract(revision.value, '$.operationKey') = ?")
      .get(operationKey) as { instance_id: string; receipt: string } | undefined;
    return match ? { instanceId: match.instance_id, receiptJson: match.receipt } : null;
  }

  findDamagedBindingNamingOperation(operationKey: string): string | null {
    const damaged = this.db
      .prepare(`SELECT instance_id FROM workflow_instances WHERE lifecycle_binding_json IS NOT NULL AND NOT json_valid(lifecycle_binding_json)
    AND instr(lifecycle_binding_json, ?) > 0 ORDER BY instance_id LIMIT 1`)
      .get(`"operationKey":${JSON.stringify(operationKey)}`) as { instance_id: string } | undefined;
    return damaged?.instance_id ?? null;
  }

  findFrontierMembership(packetId: QitemId): { stepId: string; instanceId: string; boundRig: string | null; lifecycleBindingJson: string | null }[] {
    const rows = this.db
      .prepare("SELECT f.step_id, i.instance_id, i.bound_rig, i.lifecycle_binding_json FROM workflow_frontier_bindings f JOIN workflow_instances i ON i.instance_id = f.instance_id WHERE f.packet_id = ?")
      .all(packetId) as { step_id: string; instance_id: string; bound_rig: string | null; lifecycle_binding_json: string | null }[];
    return rows.map((row) => ({ stepId: row.step_id, instanceId: row.instance_id, boundRig: row.bound_rig, lifecycleBindingJson: row.lifecycle_binding_json }));
  }

  private hasQueueTransitionProvenance(): boolean {
    const cols = this.db.prepare("PRAGMA table_info(queue_transitions)").all() as { name: string }[];
    return cols.some((col) => col.name === "identity_provenance");
  }

  private hasStepTrailProvenance(): boolean {
    const cols = this.db.prepare("PRAGMA table_info(workflow_step_trails)").all() as { name: string }[];
    return cols.some((col) => col.name === "identity_provenance");
  }

  readLifecycleObligationFacts(instanceId: string): LifecycleObligationFacts {
    const withTrailProvenance = this.hasStepTrailProvenance();
    const withQueueProvenance = this.hasQueueTransitionProvenance();
    interface TrailFactRow {
      step_id: string;
      closure_reason: string;
      closure_evidence_json: string | null;
      actor_session: string;
      closed_at: string;
      prior_qitem_id: string | null;
      identity_provenance: string | null;
    }
    interface TransitionFactRow {
      transition_id: number;
      qitem_id: string;
      state: string;
      actor_session: string | null;
      identity_provenance: string | null;
    }
    interface PacketFactRow {
      step_id: string;
      packet_id: string;
      state: string | null;
    }

    const trails = this.db
      .prepare<[string], TrailFactRow>(
        `SELECT t.step_id, t.closure_reason, t.closure_evidence_json, t.actor_session, t.closed_at,
                t.prior_qitem_id, ${withTrailProvenance ? "t.identity_provenance" : "NULL"} AS identity_provenance
           FROM workflow_step_trails t WHERE t.instance_id = ? ORDER BY t.closed_at, t.trail_id`,
      )
      .all(instanceId);

    const priorIds = [...new Set(trails.map((t) => t.prior_qitem_id).filter((id): id is string => id !== null))];
    const transitionRows: TransitionFactRow[] = withQueueProvenance && priorIds.length > 0
      ? this.db
          .prepare<string[], TransitionFactRow>(
            `SELECT qt.transition_id, qt.qitem_id, qt.state, qt.actor_session, qt.identity_provenance
               FROM queue_transitions qt
              WHERE qt.qitem_id IN (${priorIds.map(() => "?").join(", ")})
              ORDER BY qt.transition_id DESC`,
          )
          .all(...priorIds)
      : [];

    const packets = this.db
      .prepare<[string], PacketFactRow>(
        `SELECT b.step_id, b.packet_id, q.state FROM workflow_frontier_bindings b
    LEFT JOIN queue_items q ON q.qitem_id = b.packet_id WHERE b.instance_id = ?`,
      )
      .all(instanceId);

    return {
      closures: trails.map((t) => ({
        stepId: t.step_id,
        closureReason: t.closure_reason,
        closureEvidenceJson: t.closure_evidence_json,
        actorSession: t.actor_session,
        closedAt: storedTimeOf(t.closed_at),
        priorQitemId: t.prior_qitem_id !== null ? qitemId(t.prior_qitem_id) : null,
        trailIdentityProvenance:
          t.identity_provenance === null
            ? { kind: "absent" }
            : isIdentityProvenance(t.identity_provenance)
              ? { kind: "valid", value: t.identity_provenance }
              : { kind: "invalid" },
      })),
      transitions: transitionRows.map((qt) => ({
        transitionId: qt.transition_id,
        qitemId: qitemId(qt.qitem_id),
        state: qt.state,
        actorSession: qt.actor_session,
        identityProvenance:
          qt.identity_provenance !== null && isIdentityProvenance(qt.identity_provenance)
            ? qt.identity_provenance
            : null,
      })),
      packets: packets.map((p) => ({ stepId: p.step_id, packetId: qitemId(p.packet_id), queueState: p.state })),
    };
  }
}

function rowToInstance(row: InstanceRow, damage: DamagePolicy): StoredWorkflowInstance {
  const columns = new RowColumnReader("workflow_instances", row.instance_id);
  // A frontier is a list of ids. Unparseable text is damage that refuses (columns.json). Text that parses but is not a list of strings
  // (including "") reads as an empty list, as base's parseJsonStringList did, and is MARKED unreadable without refusing, so the view still
  // returns the row (verify-screen U9c-1 F1) while the keepalive skips it with workflow_frontier_unreadable (N2).
  const frontierParsed = row.current_frontier_json === "" ? null : columns.json("current_frontier_json", row.current_frontier_json);
  const frontierIsList = Array.isArray(frontierParsed) && frontierParsed.every((item) => typeof item === "string");
  const frontierWrongShape = row.current_frontier_json === "" || (frontierParsed !== null && !frontierIsList);
  const currentFrontier = frontierIsList ? frontierParsed.map((id) => qitemId(id)) : null;
  const lastContinuationDecision = columns.object("last_continuation_decision_json", row.last_continuation_decision_json);
  const lifecycleBinding = columns.object("lifecycle_binding_json", row.lifecycle_binding_json);
  const createdByProvenance = columns.oneOf("created_by_provenance", IDENTITY_PROVENANCES, row.created_by_provenance);
  if (damage === "refuse") columns.refuseIfDamaged();
  return {
    instanceId: row.instance_id,
    workflowName: row.workflow_name,
    workflowVersion: row.workflow_version,
    createdBySession: row.created_by_session,
    createdByProvenance,
    createdAt: storedTimeOf(row.created_at),
    status: row.status as WorkflowInstanceStatus,
    currentFrontier: currentFrontier ?? [],
    ...(columns.unreadable.length > 0 || frontierWrongShape ? { unreadable: [...columns.unreadable, ...(frontierWrongShape ? ["current_frontier_json"] : [])] } : {}),
    currentStepId: row.current_step_id,
    hopCount: safeSqliteInteger(row.hop_count, "workflow_instances.hop_count"),
    fallbackSynthesis: row.fallback_synthesis,
    lastContinuationDecision,
    completedAt: row.completed_at === null ? null : storedTimeOf(row.completed_at),
    version: row.version === undefined ? 0
      : typeof row.version === "number" && Number.isSafeInteger(row.version) ? row.version
      : { kind: "unavailable", reason: "stored value is not an integer" },
    resumeCount: row.resume_count === undefined ? 0 : safeSqliteInteger(row.resume_count, "workflow_instances.resume_count"),
    hopsBaseline: row.hops_baseline === undefined ? 0 : safeSqliteInteger(row.hops_baseline, "workflow_instances.hops_baseline"),
    boundRig: row.bound_rig ?? null,
    lifecycleOperationKey: row.lifecycle_operation_key ?? null,
    compiledInputDigest: row.compiled_input_digest ?? null,
    lifecycleBinding,
  };
}

function rowToFrontierBinding(row: FrontierBindingRow): StoredFrontierBinding {
  return {
    instanceId: row.instance_id,
    packetId: row.packet_id,
    stepId: row.step_id,
    branchDrive: safeSqliteInteger(row.branch_drive, "workflow_frontier_bindings.branch_drive"),
    hopCount: safeSqliteInteger(row.hop_count, "workflow_frontier_bindings.hop_count"),
    hopsBaseline: safeSqliteInteger(row.hops_baseline, "workflow_frontier_bindings.hops_baseline"),
    createdAt: storedTimeOf(row.created_at),
  };
}

function rowToFailureOccurrence(row: FailureOccurrenceRow): StoredFailureOccurrence {
  return {
    occurrenceId: row.occurrence_id,
    instanceId: row.instance_id,
    failedPacketId: row.failed_packet_id,
    stepId: row.step_id,
    branchDrive: safeSqliteInteger(row.branch_drive, "workflow_failure_occurrences.branch_drive"),
    hopCount: safeSqliteInteger(row.hop_count, "workflow_failure_occurrences.hop_count"),
    hopsBaseline: safeSqliteInteger(row.hops_baseline, "workflow_failure_occurrences.hops_baseline"),
    failureReason: row.failure_reason,
    status: row.status,
    redrivePacketId: row.redrive_packet_id,
    resumeDecision: row.resume_decision,
    failedAt: storedTimeOf(row.failed_at),
    resolvedAt: row.resolved_at === null ? null : storedTimeOf(row.resolved_at),
  };
}
