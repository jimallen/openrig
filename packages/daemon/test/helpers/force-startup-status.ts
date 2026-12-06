// workspaces-pocg.11: a FIXTURE setter. SessionRegistry no longer has a bare startup_status setter: production writes go through
// transitionStartup() (the StartupStatus table). A test that must put a session row in a given startup state (one the table would not
// reach from the row's current state, or one it reaches only by driving a whole launch) uses this: raw SQL, no table, exactly what the old
// setter did. Production code must never import it; test/startup-status-census.test.ts fails if src does.
import Database from "better-sqlite3";
import type { SessionRegistry } from "../../src/domain/session-registry.js";
import type { StartupStatus } from "../../src/domain/startup-status.js";

export function forceStartupStatus(registry: SessionRegistry, sessionId: string, status: StartupStatus, completedAt?: string): void {
  const db: unknown = Reflect.get(registry.sessionRecords, "db");
  if (!(db instanceof Database)) throw new Error("forceStartupStatus: the registry has no better-sqlite3 handle");
  if (completedAt) db.prepare("UPDATE sessions SET startup_status = ?, startup_completed_at = ? WHERE id = ?").run(status, completedAt, sessionId);
  else db.prepare("UPDATE sessions SET startup_status = ? WHERE id = ?").run(status, sessionId);
}
