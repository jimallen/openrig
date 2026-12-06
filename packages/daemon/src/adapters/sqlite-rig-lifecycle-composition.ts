import type Database from "better-sqlite3";
import { RigLifecycleService, type RigLifecycleDeps, type RigLifecycleStorage } from "../domain/rig-lifecycle-service.js";
import { heldMessageIdsFor, openMessageIdsFor } from "./sqlite-message-queries.js";

export interface RigLifecycleCompositionDeps extends Omit<RigLifecycleDeps, "storage"> {
  db: Database.Database;
}

export class SqliteRigLifecycleStorage implements RigLifecycleStorage {
  constructor(private readonly db: Database.Database) {}

  runInTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  openMessageIdsFor(seats: readonly string[]): string[] {
    return openMessageIdsFor(this.db, seats);
  }

  heldMessageIdsFor(seats: readonly string[]): string[] {
    return heldMessageIdsFor(this.db, seats);
  }
}

/**
 * Composes `RigLifecycleService` over one SQLite connection, checking that every collaborating
 * repository and store shares `db` at the composition edge so the domain service holds no
 * `better-sqlite3` handle.
 */
export function composeRigLifecycleService(deps: RigLifecycleCompositionDeps): RigLifecycleService {
  if (!deps.rigRepo.sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: rigRepo must share the same db handle");
  if (deps.sessionRecords && !deps.sessionRecords.sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: sessionRecords must share the same db handle");
  if (!deps.discoveryRepo.sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: discoveryRepo must share the same db handle");
  if (!deps.eventBus.sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: eventBus must share the same db handle");
  if (!deps.queueRepo.sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: queueRepo must share the same db handle");
  if (!deps.queueRepo.itemReads.sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: Queue items must share the same db handle");
  if (!deps.rigRecords.sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: rigRecords must share the same db handle");
  const { db, ...rest } = deps;
  return new RigLifecycleService({ ...rest, host: deps.host, storage: new SqliteRigLifecycleStorage(db) });
}
