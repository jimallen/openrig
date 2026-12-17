// workspaces-pocg.9 U9a: the SQLite side of the workflow step trail port (domain/workflow/workflow-step-trails.ts): the append-only workflow_step_trails table. It has no
// update and no delete method, so the domain boundary that keeps a trail append-only is also the adapter's.
import type Database from "better-sqlite3";
import { IDENTITY_PROVENANCES } from "../domain/identity-provenance.js";
import { RowColumnReader } from "../domain/unreadable-row.js";
import { qitemId, type QitemId } from "../domain/qitem-id.js";
import { storedTimeOf } from "../domain/time-values.js";
import type { NewStepTrail, StoredStepTrail, WorkflowStepTrails } from "../domain/workflow/workflow-step-trails.js";
import type { WorkflowExitKind } from "../domain/workflow/workflow-types.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";

interface TrailRow {
  trail_id: string;
  instance_id: string;
  step_id: string;
  step_role: string;
  closed_at: string;
  closure_reason: string;
  closure_evidence_json: string | null;
  actor_session: string;
  /** workspaces-81xl (migration 148): nullable provenance stamp; absent on pre-148 schemas -> null. */
  identity_provenance?: string | null;
  next_qitem_id: QitemId | null;
  prior_qitem_id: QitemId;
}

function detectTrailColumn(db: Database.Database, columnName: string): boolean {
  try {
    return db
      .prepare("PRAGMA table_info(workflow_step_trails)")
      .all()
      .some((row) => typeof row === "object" && row !== null && "name" in row && row.name === columnName);
  } catch {
    return false;
  }
}

export class SqliteWorkflowStepTrails implements WorkflowStepTrails {
  private readonly db: Database.Database;
  private readonly hasIdentityProvenanceColumn: boolean;

  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
    this.hasIdentityProvenanceColumn = detectTrailColumn(db, "identity_provenance");
  }

  append(entry: NewStepTrail): void {
    const hasProvenance = this.hasIdentityProvenanceColumn || detectTrailColumn(this.db, "identity_provenance");
    const provCol = hasProvenance ? ", identity_provenance" : "";
    const provVal = hasProvenance ? ", ?" : "";
    const params: unknown[] = [
      entry.trailId,
      entry.instanceId,
      entry.stepId,
      entry.stepRole,
      entry.closedAt,
      entry.closureReason,
      entry.closureEvidence ? JSON.stringify(entry.closureEvidence) : null,
      entry.actorSession,
      entry.nextQitemId,
      entry.priorQitemId,
    ];
    if (hasProvenance) params.push(entry.identityProvenance);
    this.db
      .prepare(
        `INSERT INTO workflow_step_trails (
           trail_id, instance_id, step_id, step_role, closed_at,
           closure_reason, closure_evidence_json, actor_session,
           next_qitem_id, prior_qitem_id${provCol}
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?${provVal})`,
      )
      .run(...params);
  }

  listNewestFirst(instanceId: string, limit: number): StoredStepTrail[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM workflow_step_trails WHERE instance_id = ?
         ORDER BY closed_at DESC, rowid DESC LIMIT ?`,
      )
      .all(instanceId, limit) as TrailRow[];
    return rows.map(rowToEntry);
  }

  /** Oldest first, in the order the rows were recorded. rowid follows inserts in this append-only table, so the order holds even when closed_at does not move forward. */
  listInAppendOrder(instanceId: string): StoredStepTrail[] {
    const rows = this.db.prepare(`SELECT * FROM workflow_step_trails WHERE instance_id = ? ORDER BY rowid`).all(instanceId) as TrailRow[];
    return rows.map(rowToEntry);
  }

  /** Empty ONLY when the trail table is absent (a store without the migration maps nothing: the story's events stay untagged). Any other
   *  failure (a locked or corrupt table) throws: a read that failed is not "no trail" (pocg9-rules: a fallback never pretends). */
  listPriorPacketSteps(instanceId: string): { priorQitemId: QitemId; stepId: string }[] {
    const present = this.db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workflow_step_trails'`).get() !== undefined;
    if (!present) return [];
    const rows = this.db
      .prepare(`SELECT step_id, prior_qitem_id FROM workflow_step_trails WHERE instance_id = ?`)
      .all(instanceId) as { step_id: string; prior_qitem_id: string }[];
    return rows.map((row) => ({ priorQitemId: qitemId(row.prior_qitem_id), stepId: row.step_id }));
  }

  listByPriorQitemId(priorQitemId: QitemId): StoredStepTrail[] {
    const present = this.db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workflow_step_trails'`).get() !== undefined;
    if (!present) return [];
    const rows = this.db
      .prepare(`SELECT * FROM workflow_step_trails WHERE prior_qitem_id = ? ORDER BY rowid DESC`)
      .all(priorQitemId) as TrailRow[];
    return rows.map(rowToEntry);
  }

  count(instanceId: string): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM workflow_step_trails WHERE instance_id = ?`).get(instanceId) as { n: number };
    return row.n;
  }
}

function rowToEntry(row: TrailRow): StoredStepTrail {
  // OF-117 (review-u06 N2): closure evidence is a decision reader's input (the idempotent waiting-replay absorption compares it), so a damaged column refuses by name (UnreadableRowError),
  // never reads as "no evidence" and never a bare SyntaxError.
  const rawTrailId: unknown = row.trail_id;
  const columns = new RowColumnReader("workflow_step_trails", String(rawTrailId));
  const closureEvidence = columns.json<Record<string, unknown>>("closure_evidence_json", row.closure_evidence_json);
  const identityProvenance = columns.oneOf("identity_provenance", IDENTITY_PROVENANCES, row.identity_provenance);
  columns.refuseIfDamaged();
  return {
    trailId: row.trail_id,
    instanceId: row.instance_id,
    stepId: row.step_id,
    stepRole: row.step_role,
    closedAt: storedTimeOf(row.closed_at),
    closureReason: row.closure_reason as WorkflowExitKind,
    closureEvidence,
    actorSession: row.actor_session,
    identityProvenance,
    nextQitemId: row.next_qitem_id,
    priorQitemId: row.prior_qitem_id,
  };
}
