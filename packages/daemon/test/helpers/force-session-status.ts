// workspaces-pocg.6: a FIXTURE setter. SessionRegistry no longer has a bare status setter: production writes go through
// transition() (the SessionStatus table) and restoreStatus() (the one named backward path). A test that must put a session row in an
// arbitrary state (a status the table would not reach from the row's current one, or a word outside the vocabulary, as some
// presence rows do) uses this: raw SQL, no table, stop intent cleared, exactly what the old setter did. Production code must never
// import it; test/session-status-census.test.ts fails if src does.
import Database from "better-sqlite3";
import type { SessionRegistry } from "../../src/domain/session-registry.js";

export function forceSessionStatus(registry: SessionRegistry, sessionId: string, status: string): void {
  const db: unknown = Reflect.get(registry.sessionRecords, "db");
  if (!(db instanceof Database)) throw new Error("forceSessionStatus: the registry has no better-sqlite3 handle");
  db.prepare("UPDATE sessions SET status = ?, intentionally_stopped = 0, last_seen_at = datetime('now') WHERE id = ?").run(status, sessionId);
}
