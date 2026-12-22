import type Database from "better-sqlite3";
import { sqliteStartupReadPorts } from "../../src/adapters/sqlite-startup-read-ports.js";
import { SqliteContinuityStates } from "../../src/adapters/sqlite-continuity-states.js";
import type { StartupReadPorts } from "../../src/domain/seat-startup-records.js";

/** Build both readers on the test instance's database. */
export function testSeatStartupPorts(db: Database.Database): Pick<StartupReadPorts, "startupRecords" | "rigNames"> & { startupStore: StartupReadPorts; continuityStates: SqliteContinuityStates } { const startupStore = sqliteStartupReadPorts(db); return { startupRecords: startupStore.startupRecords, rigNames: startupStore.rigNames, startupStore, continuityStates: new SqliteContinuityStates(db) }; }
