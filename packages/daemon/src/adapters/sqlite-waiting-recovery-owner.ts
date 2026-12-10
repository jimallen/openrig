import { SqliteSessionNameLookup } from "./sqlite-session-name-lookup.js";
import type Database from "better-sqlite3";
import { recoveryOwnerFromFacts, resolveSessionNodeId } from "../domain/queue-owner.js";
import type { WaitingRecoveryOwner } from "../domain/queue/queue-waiting.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";

/** Adapter for the existing topology-based recovery-owner lookup. */
export class SqliteWaitingRecoveryOwner implements WaitingRecoveryOwner {
  private readonly db: Database.Database;
  private readonly sessionNames: SqliteSessionNameLookup;
  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
    this.sessionNames = new SqliteSessionNameLookup(db);
  }
  resolve(destinationSession: string): string | null {
    const nodeId = resolveSessionNodeId(this.sessionNames, destinationSession);
    if (!nodeId) return recoveryOwnerFromFacts(null, null);
    const row = this.db
      .prepare(
        `SELECT s.session_name AS parentSession FROM edges e
           JOIN sessions s ON s.node_id = e.source_id
          WHERE e.target_id = ? AND e.kind = 'delegates_to'
          ORDER BY s.created_at DESC, s.id DESC
          LIMIT 1`,
      )
      .get(nodeId) as { parentSession: string } | undefined;
    return recoveryOwnerFromFacts(nodeId, row?.parentSession ?? null);
  }
}
