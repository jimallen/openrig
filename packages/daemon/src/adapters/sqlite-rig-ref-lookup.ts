import type Database from "better-sqlite3";
import type { Rig } from "../domain/types.js";
import type { RigId } from "../domain/rig-id.js";
import type { RigRefLookup } from "../domain/rig-ref.js";
import { timeTextOf } from "../domain/time-values.js";

/** Read rig references from SQLite, including stores from before migration 042 and minimal test schemas without timestamps. */
export function dbRigLookup(db: Database.Database): RigRefLookup {
  const rigCols = (): Set<string> => new Set(
    (db.prepare("SELECT name FROM pragma_table_info('rigs')").all() as { name: string }[]).map((c) => c.name),
  );
  const toRig = (row: { id: RigId; name: string; created_at?: string | null; updated_at?: string | null }): Rig =>
    ({ id: row.id, name: row.name, createdAt: timeTextOf(row.created_at ?? ""), updatedAt: timeTextOf(row.updated_at ?? "") });
  return {
    findRigById: (id) => {
      const cols = rigCols();
      const archived = cols.has("archived_at");
      const created = cols.has("created_at") ? ", created_at" : "";
      const updated = cols.has("updated_at") ? ", updated_at" : "";
      const row = db.prepare(`SELECT id, name${created}${updated}${archived ? ", archived_at" : ""} FROM rigs WHERE id = ?`).get(id) as
        { id: RigId; name: string; created_at?: string | null; updated_at?: string | null; archived_at?: string | null } | undefined;
      return row ? { rig: toRig(row), archived: archived && row.archived_at != null } : null;
    },
    findUnarchivedRigsByName: (name) => {
      const cols = rigCols();
      const archived = cols.has("archived_at");
      const created = cols.has("created_at") ? ", created_at" : "";
      const updated = cols.has("updated_at") ? ", updated_at" : "";
      const orderBy = cols.has("created_at") ? " ORDER BY created_at" : " ORDER BY rowid";
      return (db.prepare(
        `SELECT id, name${created}${updated} FROM rigs WHERE name = ?${archived ? " AND archived_at IS NULL" : ""}${orderBy}`,
      ).all(name) as { id: RigId; name: string; created_at?: string | null; updated_at?: string | null }[]).map(toRig);
    },
  };
}
