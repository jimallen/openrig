import type Database from "better-sqlite3";
import { sqliteSeatHandoverPersistence } from "../../src/adapters/sqlite-seat-handover-persistence.js";

/** Compose the seat persistence ports from the same test connection. */
export function seatPersistence(db: Database.Database) {
  return { seatHandoverPersistence: sqliteSeatHandoverPersistence(db) };
}
