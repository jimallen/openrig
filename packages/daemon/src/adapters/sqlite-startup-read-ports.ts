import { SqliteRehydrateSnapshotFacts } from "./sqlite-rehydrate-snapshot-facts.js";
import { SqliteCeremonyEvidence } from "./sqlite-ceremony-evidence.js";
import type Database from "better-sqlite3";
import type { StartupReadPorts } from "../domain/seat-startup-records.js";
import { SqliteSeatStartupRecords } from "./sqlite-seat-startup-records.js";
import { SqliteStartupRigNames } from "./sqlite-startup-rig-names.js";
import { sqliteConsentStateReader } from "./sqlite-seat-consent-reader.js";
import { StartupOperations } from "../domain/startup-operations.js";

/** The startup readers are bound to the instance's one database at composition; the startup operations are this instance's own. */
export function sqliteRehydrateSnapshotFacts(db: Database.Database): SqliteRehydrateSnapshotFacts {
  return new SqliteRehydrateSnapshotFacts(db);
}

export function sqliteStartupReadPorts(db: Database.Database): StartupReadPorts {
  return { rehydrateSnapshotFacts: sqliteRehydrateSnapshotFacts(db), startupRecords: new SqliteSeatStartupRecords(db), rigNames: new SqliteStartupRigNames(db), ceremonyEvidence: new SqliteCeremonyEvidence(db),
    consentState: sqliteConsentStateReader(db), operations: new StartupOperations() };
}
