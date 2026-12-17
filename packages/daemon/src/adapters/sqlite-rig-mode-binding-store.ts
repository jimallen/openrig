// The SQLite adapter of the rig-mode store's binding port (domain/rig-mode/rig-mode-store.ts): the SQL and the snake_case row of
// operator_context_mode_bindings. HG-SAFE: ONE table; it never writes to permission allowlists, runtime configs, auth, tmux or lifecycle.
// Update authority is operator-only: the upsert hard-codes set_by = 'operator'.

import type Database from "better-sqlite3";
import type { RigModeBindingStore } from "../domain/rig-mode/rig-mode-store.js";
import { storedTimeOf, type Instant } from "../domain/time-values.js";
import { decodeRecord } from "../domain/rig-mode/rig-mode-validator.js";
import type {
  OperatorContextMode,
  OperatorContextModeBinding,
  OperatorContextModeRecord,
  OperatorContextScope,
} from "../domain/rig-mode/rig-mode-types.js";
import { RowColumnReader } from "../domain/unreadable-row.js";

interface BindingRow {
  id: string;
  scope: OperatorContextScope;
  qualifier: string | null;
  mode: OperatorContextMode;
  record_json: string;
  set_at: string;
  set_by: string;
}

function rowToBinding(row: BindingRow): OperatorContextModeBinding {
  // OF-117: a damaged record is a binding nobody can read, not "no binding" (callers read a missing one as `unknown_posture`,
  // and a mode's authority rides on its record): refuse by name (UnreadableRowError, HTTP 422), never a bare SyntaxError.
  const columns = new RowColumnReader("operator_context_mode_bindings", row.id);
  const record = columns.requiredDecoded("record_json", row.record_json, decodeRecord);
  columns.refuseIfDamaged();
  if (record === null) throw new Error("Required mode record was not marked damaged");
  return {
    id: row.id,
    mode: row.mode,
    record,
    qualifier: row.qualifier,
    setAt: storedTimeOf(row.set_at),
    setBy: "operator",
  };
}

export class SqliteRigModeBindingStore implements RigModeBindingStore {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }

  upsert(binding: { id: string; scope: OperatorContextScope; qualifier: string | null; mode: OperatorContextMode; record: OperatorContextModeRecord; setAt: Instant }): void {
    this.db.prepare(`
      INSERT INTO operator_context_mode_bindings (id, scope, qualifier, mode, record_json, set_at, set_by)
      VALUES (?, ?, ?, ?, ?, ?, 'operator')
      ON CONFLICT(id) DO UPDATE SET
        mode = excluded.mode,
        record_json = excluded.record_json,
        set_at = excluded.set_at
    `).run(binding.id, binding.scope, binding.qualifier, binding.mode, JSON.stringify(binding.record), binding.setAt);
  }

  get(id: string): OperatorContextModeBinding | null {
    const row = this.db.prepare(`
      SELECT id, scope, qualifier, mode, record_json, set_at, set_by
      FROM operator_context_mode_bindings
      WHERE id = ?
    `).get(id) as BindingRow | undefined;
    return row ? rowToBinding(row) : null;
  }

  list(): OperatorContextModeBinding[] {
    const rows = this.db.prepare(`
      SELECT id, scope, qualifier, mode, record_json, set_at, set_by
      FROM operator_context_mode_bindings
      ORDER BY scope, qualifier NULLS FIRST, id
    `).all() as BindingRow[];
    return rows.map(rowToBinding);
  }

  delete(id: string): boolean {
    const info = this.db.prepare(`
      DELETE FROM operator_context_mode_bindings WHERE id = ?
    `).run(id);
    return info.changes > 0;
  }
}
