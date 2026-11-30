import { SqliteRehydrateSnapshotFacts } from "./sqlite-rehydrate-snapshot-facts.js";
import { SqliteCeremonyEvidence } from "./sqlite-ceremony-evidence.js";
import type Database from "better-sqlite3";
import type { StartupReadPorts } from "../domain/seat-startup-records.js";
import { SqliteSeatStartupRecords } from "./sqlite-seat-startup-records.js";
import { SqliteStartupRigNames } from "./sqlite-startup-rig-names.js";

/** Both startup readers are bound to the instance's one database at composition. */
export function sqliteStartupReadPorts(db: Database.Database): StartupReadPorts {
  return { rehydrateSnapshotFacts: new SqliteRehydrateSnapshotFacts(db), startupRecords: new SqliteSeatStartupRecords(db), rigNames: new SqliteStartupRigNames(db), ceremonyEvidence: new SqliteCeremonyEvidence(db) };
}
