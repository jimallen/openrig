import type Database from "better-sqlite3";
import { RigEdgeService } from "../domain/rig-edge-service.js";
import { RigLifecycleService, type RigLifecycleStorage } from "../domain/rig-lifecycle-service.js";
import { RigTeardownOrchestrator, type RigTeardownFiles, type RigTeardownStorage } from "../domain/rig-teardown.js";
import type { RigRecords } from "../domain/rig-records.js";
import type { ComposedRigRepository } from "./compose-rig-repository.js";
import { heldMessageIdsFor, openMessageIdsFor } from "./sqlite-message-queries.js";
import { SqliteRigTeardownStorage, nodeRigTeardownFiles } from "./sqlite-rig-teardown.js";

type CheckedRigRecords = RigRecords & { sharesConnectionWith(handle: unknown): boolean };
type EdgeDeps = Omit<ConstructorParameters<typeof RigEdgeService>[0], "rigRecords"> & {
  db: Database.Database;
  rigRecords: CheckedRigRecords;
};
type LifecycleDeps = Omit<ConstructorParameters<typeof RigLifecycleService>[0], "storage" | "rigRepo" | "rigRecords"> & {
  db: Database.Database;
  rigRecords: CheckedRigRecords;
};
type TeardownDeps = Omit<ConstructorParameters<typeof RigTeardownOrchestrator>[0], "storage" | "files" | "rigRepo" | "rigRecords"> & {
  db: Database.Database;
  rigRecords: CheckedRigRecords;
  storage?: RigTeardownStorage;
  files?: RigTeardownFiles;
};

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

/** Guard the SQLite records used for a rig's atomic edge writes. */
export function composeRigEdgeService(deps: EdgeDeps): RigEdgeService {
  if (!deps.rigRecords.sharesConnectionWith(deps.db)) throw new Error("RigEdgeService: rigRecords must share the same db handle");
  return new RigEdgeService({ rigRepo: deps.rigRepo, eventBus: deps.eventBus, rigRecords: deps.rigRecords });
}

/** Guard each collaborator in its original refusal order. */
export function composeRigLifecycleService(rig: ComposedRigRepository, deps: LifecycleDeps): RigLifecycleService {
  if (!rig.connection.sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: rigRepo must share the same db handle");
  if (deps.sessionRecords && !deps.sessionRecords.sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: sessionRecords must share the same db handle");
  if (!deps.discoveryRepo.sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: discoveryRepo must share the same db handle");
  if (!deps.eventBus.sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: eventBus must share the same db handle");
  if (!deps.queueRepo.sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: queueRepo must share the same db handle");
  if (!deps.queueRepo.itemReads.sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: Queue items must share the same db handle");
  if (!deps.rigRecords.sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: rigRecords must share the same db handle");
  const { db, ...rest } = deps;
  return new RigLifecycleService({ ...rest, rigRepo: rig.repository, host: deps.host, sessionRecords: deps.sessionRecords, rigDirectory: deps.rigDirectory, storage: new SqliteRigLifecycleStorage(db) });
}

/** Guard teardown's collaborators before starting the service. */
export function composeRigTeardownOrchestrator(rig: ComposedRigRepository, deps: TeardownDeps): RigTeardownOrchestrator {
  if (!rig.connection.sharesConnectionWith(deps.db)) throw new Error("RigTeardownOrchestrator: rigRepo must share the same db handle");
  if (deps.sessionRecords && !deps.sessionRecords.sharesConnectionWith(deps.db)) throw new Error("RigTeardownOrchestrator: sessionRecords must share the same db handle");
  if (!deps.eventBus.sharesConnectionWith(deps.db)) throw new Error("RigTeardownOrchestrator: eventBus must share the same db handle");
  if (!deps.snapshotCapture.sharesConnectionWith(deps.db)) throw new Error("RigTeardownOrchestrator: snapshotCapture must share the same db handle");
  if (!deps.rigRecords.sharesConnectionWith(deps.db)) throw new Error("RigTeardownOrchestrator: rigRecords must share the same db handle");
  const { db, storage, files, ...rest } = deps;
  return new RigTeardownOrchestrator({ ...rest, rigRepo: rig.repository, sessionRecords: deps.sessionRecords, storage: storage ?? new SqliteRigTeardownStorage(db), files: files ?? nodeRigTeardownFiles });
}
