import type Database from "better-sqlite3";
import type { NodeId } from "../domain/node-id.js";
import type { ReconcilerRecords, ArchivedActiveSessionRow } from "../domain/reconciler.js";
import type { RigId } from "../domain/rig-id.js";
import type { SessionName } from "../domain/session-name.js";
import { INACTIVE_SESSION_STATUSES, sqlStatusList } from "../domain/session-status.js";

/** Production SQLite adapter for Reconciler queries and transactions. */
export class SqliteReconcilerRecords implements ReconcilerRecords {
  constructor(private readonly db: Database.Database) {}

  sharesConnectionWith(handle: unknown): boolean {
    return handle === this.db;
  }

  isConnectionSharedBy(peer: { sharesConnectionWith(handle: unknown): boolean }): boolean {
    return peer.sharesConnectionWith(this.db);
  }

  runTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  listActiveArchivedSessions(rigId?: RigId): ArchivedActiveSessionRow[] {
    return this.db.prepare(
      `SELECT s.id AS id, s.node_id AS node_id, s.session_name AS session_name, n.rig_id AS rig_id
         FROM sessions s JOIN nodes n ON n.id = s.node_id JOIN rigs r ON r.id = n.rig_id
        WHERE r.archived_at IS NOT NULL AND s.status NOT IN (${sqlStatusList(INACTIVE_SESSION_STATUSES)})
          AND (? IS NULL OR r.id = ?)
        ORDER BY s.created_at, s.id`,
    ).all(rigId ?? null, rigId ?? null) as Array<{
      id: string;
      node_id: NodeId;
      session_name: SessionName;
      rig_id: RigId;
    }>;
  }

  isArchivedSessionStillActive(sessionId: string): boolean {
    return Boolean(this.db.prepare(
      `SELECT 1 FROM sessions s JOIN nodes n ON n.id = s.node_id JOIN rigs r ON r.id = n.rig_id
        WHERE s.id = ? AND r.archived_at IS NOT NULL AND s.status NOT IN (${sqlStatusList(INACTIVE_SESSION_STATUSES)})`,
    ).get(sessionId));
  }
}
