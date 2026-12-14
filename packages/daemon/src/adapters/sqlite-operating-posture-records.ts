import type Database from "better-sqlite3";
import type { OperatingPostureRecords } from "../domain/rig-mode/operating-posture.js";
import type { QueueItems } from "../domain/queue-items.js";
import type { SessionNameLookup } from "../domain/session-name-lookup.js";
import type { WorkflowInstances } from "../domain/workflow/workflow-instances.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";
import { dbRigLookup } from "./sqlite-rig-ref-lookup.js";
import { seatRefRigs } from "../domain/rig-ref.js";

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
    return seatRefRigs(dbRigLookup(this.db), value).map((rig) => rig.id);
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
