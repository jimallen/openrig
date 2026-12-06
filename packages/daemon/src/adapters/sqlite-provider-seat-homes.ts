import type Database from "better-sqlite3";
import type { NodeId } from "../domain/node-id.js";

/** A node's own Claude config home (migration 129), or null; a database without the column has none. */
export function sqliteProviderSeatClaudeHome(db: Database.Database): (nodeId: NodeId) => string | null {
  let hasClaudeHomeColumn: boolean | undefined;
  return (nodeId: NodeId): string | null => {
    if (hasClaudeHomeColumn === undefined) {
      hasClaudeHomeColumn = db.prepare("SELECT 1 FROM pragma_table_info('nodes') WHERE name = 'claude_config_dir'").get() !== undefined;
    }
    if (!hasClaudeHomeColumn) return null;
    return (db.prepare("SELECT claude_config_dir AS dir FROM nodes WHERE id = ?").get(nodeId) as { dir: string | null } | undefined)?.dir ?? null;
  };
}
