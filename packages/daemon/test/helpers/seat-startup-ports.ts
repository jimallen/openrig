import type Database from "better-sqlite3";
import { SqliteSeatStartupRecords } from "../../src/adapters/sqlite-seat-startup-records.js";
import { SqliteStartupRigNames } from "../../src/adapters/sqlite-startup-rig-names.js";

/** Build the startup read ports on the same in-memory connection as a test's other services. */
export function testSeatStartupPorts(db: Database.Database) {
  return { startupRecords: new SqliteSeatStartupRecords(db), rigNames: new SqliteStartupRigNames(db) };
}
