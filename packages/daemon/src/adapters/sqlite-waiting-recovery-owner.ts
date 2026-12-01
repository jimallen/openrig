import type Database from "better-sqlite3";
import { recoveryOwnerFromFacts, resolveSessionNodeId } from "../domain/queue-owner.js";
import type { WaitingRecoveryOwner } from "../domain/queue-waiting.js";

/** Adapter for the existing topology-based recovery-owner lookup. */
export class SqliteWaitingRecoveryOwner implements WaitingRecoveryOwner {
  constructor(private readonly db: Database.Database) {}
  sharesConnectionWith(handle: unknown): boolean { return handle === this.db; }
  resolve(destinationSession: string): string | null {
    const nodeId = resolveSessionNodeId(this.db, destinationSession);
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
