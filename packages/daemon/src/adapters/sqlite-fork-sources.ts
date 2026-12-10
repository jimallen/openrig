import { SqliteResumeTokenFacts } from "./sqlite-resume-token-facts.js";
import { SqliteSessionNameLookup } from "./sqlite-session-name-lookup.js";
import type Database from "better-sqlite3";
import type { SessionRecords } from "../domain/session-records.js";
import { discoverResumeToken } from "../domain/agent-images/resume-token-discovery.js";
import type { DiscoveryOutcome, ForkSources, ForkSourceShape } from "../domain/agent-images/fork-sources.js";

export class SqliteForkSources implements ForkSources {
  private readonly db: Database.Database;
  private readonly sessions: Pick<SessionRecords, "sessionByName">;
  private readonly sessionNames: SqliteSessionNameLookup;
  private readonly resumeFacts: SqliteResumeTokenFacts;
  constructor(db: Database.Database, sessions: Pick<SessionRecords, "sessionByName">) {
    this.db = db;
    this.sessions = sessions;
    this.sessionNames = new SqliteSessionNameLookup(db);
    this.resumeFacts = new SqliteResumeTokenFacts(db, this.sessionNames);
  }
  source(sourceSession: string): ForkSourceShape | null {
    // SELECT * keeps older databases without newer optional columns readable.
    const latest = this.sessions.sessionByName(sourceSession);
    const row = latest ? this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(latest.nodeId) as Record<string, unknown> | undefined : undefined;
    if (!row) return null;
    return {
      runtime: (row["runtime"] as string | null) ?? null,
      agentRef: (row["agent_ref"] as string | null) ?? null,
      profile: (row["profile"] as string | null) ?? null,
      cwd: (row["cwd"] as string | null) ?? null,
      codexConfigProfile: (row["codex_config_profile"] as string | null) ?? null,
      permissionPolicy: (row["permission_policy"] as string | null) ?? null,
      model: (row["model"] as string | null) ?? null,
      role: (row["role"] as string | null) ?? null,
      restorePolicy: (row["restore_policy"] as string | null) ?? null,
      label: (row["label"] as string | null) ?? null,
    };
  }
  resumeToken(sessionName: string): DiscoveryOutcome { return discoverResumeToken(this.resumeFacts, sessionName); }
}
