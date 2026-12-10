import type Database from "better-sqlite3";
import type { NodeId } from "../domain/node-id.js";
import type { RigId } from "../domain/rig-id.js";
import type { RehydrateActiveSession, RehydrateSessionRow, RehydrateSnapshotFacts } from "../domain/rehydrate-snapshot-facts.js";
import { storedTimeOf } from "../domain/time-values.js";

/** SQLite reads only stored facts; the domain decides whether those facts permit rehydrate. */
export class SqliteRehydrateSnapshotFacts implements RehydrateSnapshotFacts {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }
  sessionsOfRig(rigId: RigId): RehydrateSessionRow[] {
    const rows = this.db.prepare(`SELECT s.id, s.node_id AS nodeId, s.status, s.resume_type AS resumeType, s.resume_token AS resumeToken,
      s.startup_status AS startupStatus, s.startup_completed_at AS startupCompletedAt, s.fresh_start AS freshStart,
      s.restore_policy AS restorePolicy, s.intentionally_stopped AS stopMark
      FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE n.rig_id = ?`).all(rigId) as Array<Omit<RehydrateSessionRow, "startupCompletedAt"> & { startupCompletedAt: string | null }>;
    return rows.map((row) => ({ ...row, startupCompletedAt: row.startupCompletedAt === null ? null : storedTimeOf(row.startupCompletedAt) }));
  }
  activeSessionsOfNodes(nodeIds: readonly NodeId[]): RehydrateActiveSession[] {
    return this.db.prepare(`SELECT node_id AS nodeId, resume_token AS resumeToken FROM sessions
      WHERE node_id IN (${nodeIds.map(() => "?").join(",") || "NULL"})
      AND status NOT IN ('superseded', 'exited') ORDER BY id DESC`).all(...nodeIds) as RehydrateActiveSession[];
  }
  hasStartupContext(nodeId: NodeId): boolean {
    return !!this.db.prepare("SELECT 1 FROM node_startup_context WHERE node_id = ? LIMIT 1").get(nodeId);
  }
}
