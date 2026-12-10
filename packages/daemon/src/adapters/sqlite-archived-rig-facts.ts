import type Database from "better-sqlite3";
import type { ArchivedRigFacts } from "../domain/archived-rig-facts.js";
import type { RigId } from "../domain/rig-id.js";

export class SqliteArchivedRigFacts implements ArchivedRigFacts {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }
  archivedRigIds(): ReadonlySet<RigId> {
    const rows = this.db.prepare("SELECT id FROM rigs WHERE archived_at IS NOT NULL").all() as Array<{ id: RigId }>;
    return new Set(rows.map((row) => row.id));
  }
}
