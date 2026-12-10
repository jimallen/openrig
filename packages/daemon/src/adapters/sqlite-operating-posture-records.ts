import type Database from "better-sqlite3";
import type { OperatingPostureRecords } from "../domain/rig-mode/operating-posture.js";
import type { QueueItems } from "../domain/queue-items.js";
import type { SessionNameLookup } from "../domain/session-name-lookup.js";
import type { WorkflowInstances } from "../domain/workflow/workflow-instances.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";

export class SqliteOperatingPostureRecords implements OperatingPostureRecords {
  private readonly db: Database.Database;
  constructor(
    db: Database.Database,
    collaborators?: {
      sessionNames: SessionNameLookup;
      items: QueueItems;
      workflowInstances: WorkflowInstances;
    },
  ) {
    this.db = db;
    if (collaborators) {
      if (!sqliteConnectionOf(collaborators.sessionNames).sharesConnectionWith(db)) throw new Error("OperatingPostureService: session names must read the same database connection as db");
      if (!sqliteConnectionOf(collaborators.items).sharesConnectionWith(db)) throw new Error("OperatingPostureService: items must read the same database connection as db");
      if (!sqliteConnectionOf(collaborators.workflowInstances).sharesConnectionWith(db)) throw new Error("OperatingPostureService: workflowInstances must read the same database connection as db");
    }
  }

  findRigIdsByIdOrName(value: string): string[] {
    const rows = this.db.prepare("SELECT id FROM rigs WHERE id = ? OR name = ?").all(value, value) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  getNodeCwd(nodeId: string): string | null {
    const seat = this.db.prepare("SELECT cwd FROM nodes WHERE id = ?").get(nodeId) as { cwd: string | null } | undefined;
    return seat?.cwd ?? null;
  }

  getRigName(rigId: string): string | null {
    const rig = this.db.prepare("SELECT name FROM rigs WHERE id = ?").get(rigId) as { name: string } | undefined;
    return rig?.name ?? null;
  }
}
