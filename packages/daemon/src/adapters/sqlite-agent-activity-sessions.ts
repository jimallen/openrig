import type Database from "better-sqlite3";
import type { ActivitySession, AgentActivitySessions } from "../domain/agent-activity-sessions.js";
import type { NodeId } from "../domain/node-id.js";
import type { RigId } from "../domain/rig-id.js";
import type { SessionName } from "../domain/session-name.js";
import type { SessionNameLookup } from "../domain/session-name-lookup.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";

interface SessionRow {
  session_id: string;
  rig_id: RigId;
  node_id: NodeId;
  session_name: SessionName | null;
  runtime: string | null;
}

function activitySession(row: SessionRow & { session_name: SessionName }): ActivitySession {
  return { sessionId: row.session_id, rigId: row.rig_id, nodeId: row.node_id,
    sessionName: row.session_name, runtime: row.runtime };
}

export class SqliteAgentActivitySessions implements AgentActivitySessions {
  private readonly db: Database.Database;
  private readonly sessionNames: SessionNameLookup;
  constructor(db: Database.Database, sessionNames: SessionNameLookup) {
    this.db = db;
    this.sessionNames = sessionNames;
    if (!sqliteConnectionOf(sessionNames).sharesConnectionWith(db)) throw new Error("AgentActivityStore: session names must share the same database connection");
  }

  resolve(input: { sessionName?: string | null; nodeId?: NodeId | null }): ActivitySession | null {
    if (input.nodeId) {
      const row = this.db.prepare(`
        SELECT s.id AS session_id, n.rig_id, n.id AS node_id, s.session_name, n.runtime
        FROM nodes n
        LEFT JOIN sessions s ON s.node_id = n.id
          AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
        WHERE n.id = ?
        LIMIT 1
      `).get(input.nodeId) as SessionRow | undefined;
      if (row?.session_name) return activitySession({ ...row, session_name: row.session_name });
    }
    if (!input.sessionName) return null;
    const latest = this.sessionNames.latest(input.sessionName);
    if (!latest) return null;
    const row = this.db.prepare(`
      SELECT s.id AS session_id, n.rig_id, n.id AS node_id, s.session_name, n.runtime
      FROM sessions s
      JOIN nodes n ON n.id = s.node_id
      WHERE s.id = ?
    `).get(latest.id) as SessionRow | undefined;
    return row ? activitySession(row as SessionRow & { session_name: SessionName }) : null;
  }

  newestIdOnNode(sessionName: SessionName, nodeId: NodeId): string | null {
    const row = this.db.prepare("SELECT id FROM sessions WHERE session_name = ? AND node_id = ? ORDER BY id DESC LIMIT 1")
      .get(sessionName, nodeId) as { id: string } | undefined;
    return row?.id ?? null;
  }
}
