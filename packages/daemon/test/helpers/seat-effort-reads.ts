import { SqliteRunningNameFacts } from "../../src/adapters/sqlite-running-name-facts.js";
import type Database from "better-sqlite3";
import { SqliteSeatReader } from "../../src/adapters/sqlite-seat-reader.js";

/** Test composition: give each aggregate the seat reader for its own database. */
export function withSeatEffortReads<T extends { db: Database.Database }>(deps: T, seatEffortReads = new SqliteSeatReader(deps.db)): T & { seatEffortReads: SqliteSeatReader; runningNameFacts: SqliteRunningNameFacts } {
  return { ...deps, seatEffortReads, runningNameFacts: new SqliteRunningNameFacts(deps.db, deps.db) };
}
