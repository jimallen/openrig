import type Database from "better-sqlite3";
import type { RunningNameFacts, RunningSessionFact } from "../domain/running-name-guard.js";
import type { RigId } from "../domain/rig-id.js";

/** SQLite facts used by the running-name and stopped-generation decisions. */
export class SqliteRunningNameFacts implements RunningNameFacts {
  private readonly db: Database.Database;
  constructor(db: Database.Database, owner: Database.Database) {
    this.db = db;
    if (db !== owner) throw new Error("running-name facts must share the owning database connection");
  }

  countStoredRunningSessions(rigId: RigId): number {
    return (this.db.prepare(
      "SELECT COUNT(*) AS c FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE n.rig_id = ? AND s.status = 'running'",
    ).get(rigId) as { c: number }).c;
  }

  runningSessions(rigId: RigId): RunningSessionFact[] {
    return this.db.prepare(
      `SELECT s.id AS id, s.node_id AS nodeId,
              (SELECT s2.id FROM sessions s2 WHERE s2.node_id = s.node_id ORDER BY s2.id DESC LIMIT 1) AS newestId
         FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE n.rig_id = ? AND s.status = 'running'`,
    ).all(rigId) as RunningSessionFact[];
  }

  sessionNames(rigId: RigId): string[] {
    return (this.db.prepare(`
      SELECT b.tmux_session AS name FROM bindings b JOIN nodes n ON n.id = b.node_id WHERE n.rig_id = ? AND b.tmux_session IS NOT NULL
      UNION SELECT s.session_name FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE n.rig_id = ?
    `).all(rigId, rigId) as Array<{ name: string }>).map((row) => row.name);
  }
}
