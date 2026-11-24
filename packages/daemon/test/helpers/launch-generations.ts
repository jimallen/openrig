// U12c-4c: the in-flight launch ledger's service for a test, built the way startup.ts builds it: over the SAME database and registry the launcher under test uses, with a fresh in-memory ledger and a UUID id source.
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { SqliteSessionRecords } from "../../src/adapters/sqlite-session-records.js";
import { InMemoryLaunchLedger, LaunchGenerations, type LaunchIdSource } from "../../src/domain/launch-ledger.js";
import type { SessionRegistry } from "../../src/domain/session-registry.js";

export function newLaunchLedger(): InMemoryLaunchLedger {
  return new InMemoryLaunchLedger();
}

export function testLaunchGenerations(db: Database.Database, registry: SessionRegistry, ids: LaunchIdSource = { next: () => randomUUID() }): LaunchGenerations {
  return new LaunchGenerations({ records: new SqliteSessionRecords(db, registry), ledger: newLaunchLedger(), ids });
}
