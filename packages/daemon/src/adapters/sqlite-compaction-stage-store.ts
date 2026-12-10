import type Database from "better-sqlite3";
import type { SessionName } from "../domain/session-name.js";
import type { CompactionStageStore, PersistedCompactionSeat } from "../domain/compaction-stage-store.js";

// workspaces-pocg.9 U4a: the SQLite side of the compaction-stage port (domain/compaction-stage-store.ts), the compaction_stages table (migration 122).
// A row that cannot be read is skipped with a warning: a lost stage is the old behaviour, and one damaged row must not stop the daemon's boot or
// another seat's restore.

export class SqliteCompactionStageStore implements CompactionStageStore {
  private readonly db: Database.Database;
  private readonly available: boolean;

  constructor(db: Database.Database) {
    this.db = db;
    this.available = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'compaction_stages'").get() !== undefined;
  }

  save(seat: PersistedCompactionSeat): void {
    if (!this.available) return;
    this.db.prepare(`INSERT INTO compaction_stages (session_name, state, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(session_name) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`)
      .run(seat.sessionName, JSON.stringify(seat), new Date().toISOString());
  }

  remove(sessionName: string): void {
    if (!this.available) return;
    this.db.prepare("DELETE FROM compaction_stages WHERE session_name = ?").run(sessionName);
  }

  loadAll(): PersistedCompactionSeat[] {
    if (!this.available) return [];
    const rows = this.db.prepare("SELECT session_name, state FROM compaction_stages").all() as Array<{ session_name: SessionName; state: string }>;
    return rows.flatMap((row) => {
      try {
        return [JSON.parse(row.state) as PersistedCompactionSeat];
      } catch {
        console.warn(`[compaction] the saved stage of ${row.session_name} is not readable; that seat starts with none`);
        return [];
      }
    });
  }
}
