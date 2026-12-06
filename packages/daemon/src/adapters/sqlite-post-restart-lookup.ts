import type Database from "better-sqlite3";
import { sqliteUtcToIso, type PostRestartLookup } from "../domain/post-restart-wiring.js";
import type { SessionName } from "../domain/session-name.js";

export function sqlitePostRestartLookup(db: Database.Database): PostRestartLookup {
  return {
    sessionOf(nodeId) {
      const row = db
        .prepare("SELECT session_name AS name, created_at AS createdAt FROM sessions WHERE node_id = ? AND status = 'running' ORDER BY rowid DESC LIMIT 1")
        .get(nodeId) as { name: SessionName; createdAt: string } | undefined;
      return row ? { name: row.name, startedAt: sqliteUtcToIso(row.createdAt) } : null;
    },
    rigNameOf(rigId) {
      return (db.prepare("SELECT name FROM rigs WHERE id = ?").get(rigId) as { name: string } | undefined)?.name ?? null;
    },
  };
}
