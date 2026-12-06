import type Database from "better-sqlite3";
import type { SliceDetailRigs } from "../domain/slices/slice-detail-projector.js";

export class SqliteSliceDetailRigs implements SliceDetailRigs {
  constructor(
    private readonly db: Database.Database,
    collaborators?: {
      workflowInstances?: { sharesConnectionWith(handle: unknown): boolean };
      workflowStepTrails?: { sharesConnectionWith(handle: unknown): boolean };
      items: { sharesConnectionWith(handle: unknown): boolean };
    },
  ) {
    if (collaborators) {
      if (collaborators.workflowInstances && !collaborators.workflowInstances.sharesConnectionWith(db)) {
        throw new Error("SliceDetailProjector: workflowInstances must read the same database connection as db");
      }
      if (collaborators.workflowStepTrails && !collaborators.workflowStepTrails.sharesConnectionWith(db)) {
        throw new Error("SliceDetailProjector: workflowStepTrails must read the same database connection as db");
      }
      if (!collaborators.items.sharesConnectionWith(db)) {
        throw new Error("SliceDetailProjector: items must read the same database connection as db");
      }
    }
  }

  listRigNameIds(): Map<string, string> {
    const rigNames = new Map<string, string>();
    try {
      const rigRows = this.db.prepare(`SELECT id, name FROM rigs`).all() as Array<{ id: string; name: string }>;
      for (const r of rigRows) rigNames.set(r.name, r.id);
    } catch {
      // rigs table unavailable — fall back to parsed key as both id and name.
    }
    return rigNames;
  }
}
