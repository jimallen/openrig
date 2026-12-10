// SQLite adapter for ParkedOwnerRigSource (domain/policies/parked-owner-lifecycle.ts) and the
// parked-owner consumer's running-seat query. Keeps one definition of a running seat on an
// unarchived rig (`r.archived_at IS NULL` + latest session on the node has `status = 'running'`).
import type Database from "better-sqlite3";
import type { NodeId } from "../domain/node-id.js";
import type { SessionName } from "../domain/session-name.js";
import type { ParkedOwnerRigSource } from "../domain/policies/parked-owner-lifecycle.js";

export interface RunningRigSeatRow {
  node_id: NodeId;
  session_name: SessionName;
}

export function listRunningSeatsOfRig(db: Database.Database, rigName: string): RunningRigSeatRow[] {
  return db
    .prepare(
      `SELECT n.id AS node_id, s.session_name AS session_name
         FROM nodes n
         JOIN rigs r ON r.id = n.rig_id
         JOIN sessions s ON s.node_id = n.id
          AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
        WHERE r.archived_at IS NULL
          AND s.status = 'running'
          AND s.session_name IS NOT NULL
          AND r.name = ?`,
    )
    .all(rigName) as RunningRigSeatRow[];
}

export class SqliteParkedOwnerRigSource implements ParkedOwnerRigSource {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }

  listRunningRigNames(): readonly string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT r.name AS name
           FROM rigs r
           JOIN nodes n ON n.rig_id = r.id
           JOIN sessions s ON s.node_id = n.id
            AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
          WHERE r.archived_at IS NULL
            AND s.status = 'running'
            AND s.session_name IS NOT NULL
          ORDER BY r.name`,
      )
      .all() as Array<{ name: string }>;
    return rows.map((row) => row.name);
  }
}
