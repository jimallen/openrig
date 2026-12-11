import type Database from "better-sqlite3";
import type { SessionNameLookup } from "../domain/session-name-lookup.js";
import type { NodeId } from "../domain/node-id.js";
import type { ResumeTokenFacts } from "../domain/agent-images/resume-token-facts.js";
import { bindSqliteConnectionWhenShared, sqliteConnectionOf } from "./sqlite-connection-identity.js";

export class SqliteResumeTokenFacts implements ResumeTokenFacts {
  private readonly db: Database.Database;
  private readonly sessionNames: SessionNameLookup;
  constructor(db: Database.Database, sessionNames: SessionNameLookup) {
    this.db = db;
    this.sessionNames = sessionNames;
    bindSqliteConnectionWhenShared(this, db, sessionNames);
  }
  session(source: string): ReturnType<ResumeTokenFacts["session"]> {
    if (!sqliteConnectionOf(this.sessionNames).sharesConnectionWith(this.db)) throw new Error("resume-token discovery: session names must share the same database connection");
    const latest = this.sessionNames.latest(source);
    const row = latest ? this.db.prepare("SELECT id, node_id, resume_token FROM sessions WHERE id = ?").get(latest.id) as { node_id: NodeId; resume_token: string | null } | undefined : undefined;
    return row ? { nodeId: row.node_id, resumeToken: row.resume_token } : null;
  }
  node(nodeId: NodeId): ReturnType<ResumeTokenFacts["node"]> {
    return (this.db.prepare("SELECT runtime, cwd FROM nodes WHERE id = ?").get(nodeId) as { runtime: string | null; cwd: string | null } | undefined) ?? null;
  }
  claudeContext(nodeId: NodeId): ReturnType<ResumeTokenFacts["claudeContext"]> {
    const row = this.db.prepare(`
        SELECT session_id, session_name
        FROM context_usage
        WHERE node_id = ?
        LIMIT 1
      `).get(nodeId) as { session_id: string | null; session_name: string | null } | undefined;
    return row ? { sessionId: row.session_id, sessionName: row.session_name } : null;
  }
  binding(nodeId: NodeId): ReturnType<ResumeTokenFacts["binding"]> {
    const row = this.db.prepare("SELECT external_session_name, attachment_type FROM bindings WHERE node_id = ?").get(nodeId) as { external_session_name: string | null; attachment_type: string | null } | undefined;
    return row ? { externalSessionName: row.external_session_name, attachmentType: row.attachment_type } : null;
  }
}
