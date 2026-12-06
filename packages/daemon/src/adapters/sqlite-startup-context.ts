import type Database from "better-sqlite3";
import {
  serializeStartupContext,
  type StartupContextWriteInput,
  type StartupContextWriter,
} from "../domain/startup-orchestrator.js";

/**
 * The one writer of a node's saved startup context. With `provenance` (a context re-read from the agent spec),
 * the node's resolved_spec_* columns are written in the same transaction, so the two never disagree.
 */
export function writeStartupContext(db: Database.Database, input: StartupContextWriteInput): void {
  const row = serializeStartupContext(input.entries, input.resolvedStartupFiles, input.startupActions);
  db.transaction(() => {
    db.prepare(
      "INSERT OR REPLACE INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)"
    ).run(input.nodeId, row.projectionEntriesJson, row.resolvedFilesJson, row.startupActionsJson, input.runtime);
    if (input.provenance) {
      db.prepare("UPDATE nodes SET resolved_spec_name = ?, resolved_spec_version = ?, resolved_spec_hash = ? WHERE id = ?")
        .run(input.provenance.name, input.provenance.version, input.provenance.hash, input.nodeId);
    }
  })();
}

export class SqliteStartupContextWriter implements StartupContextWriter {
  constructor(private readonly db: Database.Database) {}

  record(input: StartupContextWriteInput): void {
    writeStartupContext(this.db, input);
  }

  sharesConnectionWith(handle: unknown): boolean {
    return handle === this.db;
  }

  isConnectionSharedBy(collaborator: { sharesConnectionWith(handle: unknown): boolean }): boolean {
    return collaborator.sharesConnectionWith(this.db);
  }
}
