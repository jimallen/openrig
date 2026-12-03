import type Database from "better-sqlite3";
import type { Rig } from "../domain/types.js";
import type { RigId } from "../domain/rig-id.js";
import type { RigRefLookup } from "../domain/rig-ref.js";
import { timeTextOf } from "../domain/time-values.js";

/** Read rig references from SQLite, including stores from before migration 042. */
export function dbRigLookup(db: Database.Database): RigRefLookup {
  const archivedColumn = () => db.prepare("SELECT 1 FROM pragma_table_info('rigs') WHERE name = 'archived_at'").get() !== undefined;
  const toRig = (row: { id: RigId; name: string; created_at: string; updated_at: string }): Rig =>
    ({ id: row.id, name: row.name, createdAt: timeTextOf(row.created_at), updatedAt: timeTextOf(row.updated_at) });
  return {
    findRigById: (id) => {
      const archived = archivedColumn();
      const row = db.prepare(`SELECT id, name, created_at, updated_at${archived ? ", archived_at" : ""} FROM rigs WHERE id = ?`).get(id) as
        { id: RigId; name: string; created_at: string; updated_at: string; archived_at?: string | null } | undefined;
      return row ? { rig: toRig(row), archived: archived && row.archived_at != null } : null;
    },
    findUnarchivedRigsByName: (name) => (db.prepare(
      `SELECT id, name, created_at, updated_at FROM rigs WHERE name = ?${archivedColumn() ? " AND archived_at IS NULL" : ""} ORDER BY created_at`,
    ).all(name) as Array<{ id: RigId; name: string; created_at: string; updated_at: string }>).map(toRig),
  };
}
