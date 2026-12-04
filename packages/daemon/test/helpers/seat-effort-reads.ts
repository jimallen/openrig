import type Database from "better-sqlite3";
import { SqliteSeatReader } from "../../src/adapters/sqlite-seat-reader.js";

/** Test composition: give each aggregate the seat reader for its own database. */
export function withSeatEffortReads<T extends { db: Database.Database }>(deps: T, seatEffortReads = new SqliteSeatReader(deps.db)): T & { seatEffortReads: SqliteSeatReader } {
  return { ...deps, seatEffortReads };
}
