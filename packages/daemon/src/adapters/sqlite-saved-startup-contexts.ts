// The SQLite adapter of the saved startup contexts port (domain/saved-startup-contexts.ts): reads node_startup_context and
// decodes its resolved-files JSON column. SQL and the column format stay here, at the edge. Read-only.

import type Database from "better-sqlite3";
import type { NodeId } from "../domain/node-id.js";
import { InvalidTimeValueError, parseSqliteUtcInstant, type Instant } from "../domain/time-values.js";
import type { SavedResolvedFiles, SavedStartupContexts } from "../domain/saved-startup-contexts.js";

export class SqliteSavedStartupContexts implements SavedStartupContexts {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }

  resolvedFilesOf(nodeId: NodeId): SavedResolvedFiles | null {
    const row = this.db.prepare("SELECT resolved_files_json, created_at FROM node_startup_context WHERE node_id = ?")
      .get(nodeId) as { resolved_files_json: string; created_at: string } | undefined;
    if (!row) return null;
    // A record that does not decode throws; the port's contract hands that to the caller.
    return { entries: JSON.parse(row.resolved_files_json) as unknown, recordedAt: instantOrNull(row.created_at), recordedAtText: row.created_at };
  }
}

/** The Instant of a stored created_at, or null when the text is not SQLite's UTC form: a malformed row is printed as written, never thrown or hidden. */
function instantOrNull(text: string): Instant | null {
  try {
    return parseSqliteUtcInstant(text, "node_startup_context.created_at");
  } catch (error) {
    if (error instanceof InvalidTimeValueError) return null;
    throw error;
  }
}
