import type Database from "better-sqlite3";
import type { SliceDetailRigs } from "../domain/slices/slice-detail-projector.js";
import type { QueueItems } from "../domain/queue-items.js";
import type { WorkflowInstances } from "../domain/workflow/workflow-instances.js";
import type { WorkflowStepTrails } from "../domain/workflow/workflow-step-trails.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";

export class SqliteSliceDetailRigs implements SliceDetailRigs {
  private readonly db: Database.Database;
  constructor(
    db: Database.Database,
    collaborators?: {
      workflowInstances?: WorkflowInstances;
      workflowStepTrails?: WorkflowStepTrails;
      items: QueueItems;
    },
  ) {
    this.db = db;
    if (collaborators) {
      if (collaborators.workflowInstances && !sqliteConnectionOf(collaborators.workflowInstances).sharesConnectionWith(db)) {
        throw new Error("SliceDetailProjector: workflowInstances must read the same database connection as db");
      }
      if (collaborators.workflowStepTrails && !sqliteConnectionOf(collaborators.workflowStepTrails).sharesConnectionWith(db)) {
        throw new Error("SliceDetailProjector: workflowStepTrails must read the same database connection as db");
      }
      if (!sqliteConnectionOf(collaborators.items).sharesConnectionWith(db)) {
        throw new Error("SliceDetailProjector: items must read the same database connection as db");
      }
    }
  }

  listRigNameIds(): Map<string, string> {
    const rigNames: Map<string, string> = new Map();
    try {
      const rigRows = this.db.prepare(`SELECT id, name FROM rigs`).all() as { id: string; name: string }[];
      for (const r of rigRows) rigNames.set(r.name, r.id);
    } catch {
      // rigs table unavailable — fall back to parsed key as both id and name.
    }
    return rigNames;
  }
}
