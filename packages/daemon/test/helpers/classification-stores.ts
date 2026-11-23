import type Database from "better-sqlite3";
import type { EventBus } from "../../src/domain/event-bus.js";
import { SqliteClassifierLeases } from "../../src/adapters/sqlite-classifier-leases.js";
import { SqliteClassificationAttempts } from "../../src/adapters/sqlite-classification-attempts.js";
import { SqliteProjectClassifications } from "../../src/adapters/sqlite-project-classifications.js";

// workspaces-pocg.9 U5: the classification services take ports now; these build the SQLite adapters over one handle, as startup.ts does.
export const leasesOn = (db: Database.Database, bus: EventBus): SqliteClassifierLeases => new SqliteClassifierLeases(db, bus);
export const attemptsOn = (db: Database.Database, bus: EventBus): SqliteClassificationAttempts =>
  new SqliteClassificationAttempts(db, leasesOn(db, bus));
export const classificationsOn = (db: Database.Database, bus: EventBus): SqliteProjectClassifications =>
  new SqliteProjectClassifications(db, bus, leasesOn(db, bus), attemptsOn(db, bus));
