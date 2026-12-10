import type Database from "better-sqlite3";
import type { ExecutionViewSessions } from "../domain/execution-view.js";
import type { SessionName } from "../domain/session-name.js";

export class SqliteExecutionViewSessions implements ExecutionViewSessions {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }

  listDistinctSessionNames(): SessionName[] {
    const roster = this.db
      .prepare(`SELECT DISTINCT session_name FROM sessions`)
      .all() as Array<{ session_name: SessionName }>;
    return roster.map((row) => row.session_name);
  }
}
