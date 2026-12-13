import Database from "better-sqlite3";
import type { ReviewRecords, ReviewWorkflowInstances } from "../domain/review/review-records.js";
import type { QueueItems } from "../domain/queue-items.js";
import type { QueueTransitions } from "../domain/queue-transition-log.js";
import type { SessionName } from "../domain/session-name.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";

export class SqliteReviewRecords implements ReviewRecords {
  private readonly db: Database.Database;
  constructor(
    db: Database.Database,
    collaborators?: {
      queueItems: QueueItems;
      queueTransitions: QueueTransitions;
    },
  ) {
    this.db = db;
    if (collaborators) {
      if (!sqliteConnectionOf(collaborators.queueItems).sharesConnectionWith(db)) throw new Error("ReviewGatherer: Queue items must share the same db handle");
      if (!sqliteConnectionOf(collaborators.queueTransitions).sharesConnectionWith(db)) throw new Error("ReviewGatherer: Queue transitions must share the same db handle");
    }
  }

  private tableExists(name: string): boolean {
    try {
      const row = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);
      return row !== undefined;
    } catch {
      return false;
    }
  }

  classifyWorkflowReadFailure(error: unknown): "schema_absent" | "other" {
    if (error instanceof Database.SqliteError && error.code === "SQLITE_ERROR" &&
      (error.message === "no such table: workflow_instances" || error.message === "no such table: queue_items")) {
      return "schema_absent";
    }
    return "other";
  }

  listActiveWorkflowInstances(): ReviewWorkflowInstances {
    try {
      const rows = this.db
        .prepare(
          `SELECT instance_id, workflow_name, status, current_step_id, current_frontier_json
           FROM workflow_instances WHERE status IN ('failed','active','waiting')`,
        )
        .all() as Array<{
        instance_id: string;
        workflow_name: string;
        status: string;
        current_step_id: string | null;
        current_frontier_json: string;
      }>;
      return { kind: "available", instances: rows.map((row) => ({
        instanceId: row.instance_id,
        workflowName: row.workflow_name,
        status: row.status,
        currentStepId: row.current_step_id,
        currentFrontierJson: row.current_frontier_json,
      })) };
    } catch (error) {
      if (this.classifyWorkflowReadFailure(error) === "schema_absent") return { kind: "schema_absent" };
      throw error;
    }
  }

  listSessionRuntimes(): Map<string, string> {
    const out = new Map<string, string>();
    if (!this.tableExists("sessions") || !this.tableExists("nodes")) return out;
    try {
      const rows = this.db
        .prepare(
          `SELECT s.session_name AS session_name, n.runtime AS runtime
           FROM sessions s JOIN nodes n ON n.id = s.node_id
           WHERE s.session_name IS NOT NULL`,
        )
        .all() as Array<{ session_name: SessionName; runtime: string | null }>;
      for (const r of rows) if (r.runtime) out.set(r.session_name, r.runtime);
    } catch {
      /* degrade to unknown runtimes */
    }
    return out;
  }
}
