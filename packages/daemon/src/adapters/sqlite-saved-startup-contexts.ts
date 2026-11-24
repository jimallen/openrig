// The SQLite adapter of the saved startup contexts port (domain/saved-startup-contexts.ts): reads node_startup_context and
// decodes its resolved-files JSON column. SQL and the column format stay here, at the edge. Read-only.

import type Database from "better-sqlite3";
import type { NodeId } from "../domain/node-id.js";
import type { SavedResolvedFiles, SavedStartupContexts } from "../domain/saved-startup-contexts.js";

export class SqliteSavedStartupContexts implements SavedStartupContexts {
  constructor(private readonly db: Database.Database) {}

  resolvedFilesOf(nodeId: NodeId): SavedResolvedFiles | null {
    const row = this.db.prepare("SELECT resolved_files_json, created_at FROM node_startup_context WHERE node_id = ?")
      .get(nodeId) as { resolved_files_json: string; created_at: string } | undefined;
    if (!row) return null;
    // A record that does not decode throws; the port's contract hands that to the caller.
    return { entries: JSON.parse(row.resolved_files_json) as unknown, recordedAt: row.created_at };
  }
}
