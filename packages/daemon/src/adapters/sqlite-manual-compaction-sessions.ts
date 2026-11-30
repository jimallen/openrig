import type Database from "better-sqlite3";
import type { SessionRecords } from "../domain/session-records.js";
import type { ManualCompactionSession, ManualCompactionSessions } from "../domain/manual-compaction-sessions.js";
import type { NodeId } from "../domain/node-id.js";

export class SqliteManualCompactionSessions implements ManualCompactionSessions {
  constructor(private readonly db: Database.Database, private readonly sessions: Pick<SessionRecords, "sessionByName">) {}
  find(sessionName: string): ManualCompactionSession | null {
    const latest = this.sessions.sessionByName(sessionName);
    const row = latest ? this.db.prepare("SELECT id, runtime, cwd FROM nodes WHERE id = ?").get(latest.node_id) as
      { id: NodeId; runtime: string | null; cwd: string | null } | undefined : undefined;
    return row ? { nodeId: row.id, runtime: row.runtime, cwd: row.cwd } : null;
  }
}
