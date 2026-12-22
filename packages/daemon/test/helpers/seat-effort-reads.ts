import { SqliteRunningNameFacts } from "../../src/adapters/sqlite-running-name-facts.js";
import type Database from "better-sqlite3";
import { SqliteSeatReader } from "../../src/adapters/sqlite-seat-reader.js";
import { systemClock } from "../../src/adapters/system-clock.js";
import type { Clock } from "../../src/domain/time-values.js";

/** Test composition: give each aggregate the seat reader for its own database. */
export function withSeatEffortReads<T extends { db: Database.Database }>(deps: T, seatEffortReads: SqliteSeatReader = new SqliteSeatReader(deps.db)): T & { clock: Clock; seatEffortReads: SqliteSeatReader; runningNameFacts: SqliteRunningNameFacts } {
  return { clock: systemClock, ...deps, seatEffortReads, runningNameFacts: new SqliteRunningNameFacts(deps.db, deps.db) };
}
