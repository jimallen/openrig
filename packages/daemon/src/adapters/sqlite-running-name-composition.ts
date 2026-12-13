import type Database from "better-sqlite3";
import type { ComposedRigRepository } from "./compose-rig-repository.js";
import type { ComposedNodeLauncher } from "./sqlite-lifecycle-a-composition.js";
import type { ComposedPackageInstallService } from "./sqlite-install-repository.js";
import type { ComposedRigSpecPreflight } from "./sqlite-rigspec-composition.js";
import { RigInstantiator, PodRigInstantiator } from "../domain/rigspec-instantiator.js";
import { BootstrapOrchestrator, type BootstrapSpecFile } from "../domain/bootstrap-orchestrator.js";
import { nodeBootstrapSpecFile } from "./node-bootstrap-spec-file.js";
import { SqliteRunningNameFacts } from "./sqlite-running-name-facts.js";
import { nodeProjectRigFiles } from "./node-project-rig-files.js";
import { nodeCwdFs } from "./node-cwd-fs.js";
import { nodeRigSpecInstantiatorFiles } from "./sqlite-rigspec-instantiator.js";
import { SqliteRigMaterializationStore } from "./sqlite-rig-materialization-store.js";
import { SqliteRigRecords } from "./sqlite-rig-records.js";
import { rigRecordTransitionsOver } from "../domain/rig-record-lifecycle.js";
import { SqliteSessionRecords } from "./sqlite-session-records.js";
import { SqliteSeatWriter } from "./sqlite-seat-writer.js";
import type { RigImportReservations } from "../domain/rig-import-reservations.js";
import { sqliteConnectionForEventBus } from "./sqlite-rig-event-log.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";
import { sqliteConnectionForSeatInventory } from "./sqlite-seat-inventory-facts.js";

const reservationsByConnection: WeakMap<Database.Database, RigImportReservations> = new WeakMap();
function reservationsFor(db: Database.Database): RigImportReservations {
  let reservations = reservationsByConnection.get(db);
  if (!reservations) {
    const names: Set<string> = new Set();
    reservations = { tryReserve(name) { if (names.has(name)) return false; names.add(name); return true; }, release(name) { names.delete(name); } };
    reservationsByConnection.set(db, reservations);
  }
  return reservations;
}

/** Connection identity belongs to the composition edge, not the domain service. */
class ComposedRigInstantiator extends RigInstantiator {
  readonly db: Database.Database;
  constructor(deps: ConstructorParameters<typeof RigInstantiator>[0], db: Database.Database) {
    super(deps);
    this.db = db;
  }

  sharesConnectionWith(handle: unknown): boolean {
    return this.db === handle;
  }

  isConnectionSharedBy(peer: { sharesConnectionWith(handle: unknown): boolean }): boolean {
    return peer.sharesConnectionWith(this.db);
  }
}
export type { ComposedRigInstantiator };

/** Bind each running-name reader to the database owned by its service. */
export function composeRigInstantiator(
  deps: Omit<ConstructorParameters<typeof RigInstantiator>[0], "runningNameFacts" | "materialization" | "restorePolicyWriter" | "preflight" | "rigRepo" | "rigRecordTransitions" | "nodeLauncher"> & { db: Database.Database; composedRigRepo: ComposedRigRepository; preflight: ComposedRigSpecPreflight; nodeLauncher: ComposedNodeLauncher },
): ComposedRigInstantiator {
  if (!deps.composedRigRepo.connection.sharesConnectionWith(deps.db)) {
    throw new Error("RigInstantiator: rigRepo must share the same db handle");
  }
  if (!sqliteConnectionOf(deps.sessionRegistry.sessionRecords).sharesConnectionWith(deps.db)) {
    throw new Error("RigInstantiator: sessionRegistry must share the same db handle");
  }
  if (!sqliteConnectionForEventBus(deps.eventBus).sharesConnectionWith(deps.db)) {
    throw new Error("RigInstantiator: eventBus must share the same db handle");
  }
  if (!deps.nodeLauncher.sharesConnectionWith(deps.db)) {
    throw new Error("RigInstantiator: nodeLauncher must share the same db handle");
  }
  if (!deps.preflight.sharesConnectionWith(deps.db)) {
    throw new Error("RigInstantiator: preflight must share the same db handle");
  }
  const { db, composedRigRepo, preflight, ...domainDeps } = deps;
  // workspaces-43k2.15: one RigRecords for the materialization and the failed rig up's delete.
  const rigRecords = new SqliteRigRecords(db, composedRigRepo);
  return new ComposedRigInstantiator(
    {
      ...domainDeps,
      rigRepo: composedRigRepo.repository,
      rigRecordTransitions: rigRecordTransitionsOver(rigRecords),
      preflight: preflight.service,
      runningNameFacts: new SqliteRunningNameFacts(db, db),
      materialization: new SqliteRigMaterializationStore(db, composedRigRepo, rigRecords),
      restorePolicyWriter: new SqliteSessionRecords(db),
    },
    db,
  );
}

/** The server's connection guard is an edge concern, not part of the domain port. */
export type ComposedPodRigInstantiator = PodRigInstantiator & {
  readonly db: Database.Database;
  sharesConnectionWith(handle: unknown): boolean;
  isConnectionSharedBy(peer: { sharesConnectionWith(handle: unknown): boolean }): boolean;
};

export function composePodRigInstantiator(
  deps: Omit<ConstructorParameters<typeof PodRigInstantiator>[0], "runningNameFacts" | "materialization" | "importReservations" | "files" | "cwdFs" | "rigRepo" | "nodeLauncher" | "rigRecordTransitions" | "seatWriter"> & { db: Database.Database; composedRigRepo: ComposedRigRepository; nodeLauncher: ComposedNodeLauncher },
): ComposedPodRigInstantiator {
  if (!sqliteConnectionOf(deps.seatEffortReads).sharesConnectionWith(deps.db)) throw new Error("PodRigInstantiator: seatEffortReads must share the same db handle");
  if (!sqliteConnectionOf(deps.projectionManifest).sharesConnectionWith(deps.db)) throw new Error("PodRigInstantiator: projectionManifest must share the same db handle");
  if (!deps.composedRigRepo.connection.sharesConnectionWith(deps.db)) throw new Error("PodRigInstantiator: rigRepo must share the same db handle");
  if (!sqliteConnectionOf(deps.sessionRegistry.sessionRecords).sharesConnectionWith(deps.db)) throw new Error("PodRigInstantiator: sessionRegistry must share the same db handle");
  if (!sqliteConnectionForEventBus(deps.eventBus).sharesConnectionWith(deps.db)) throw new Error("PodRigInstantiator: eventBus must share the same db handle");
  if (!deps.nodeLauncher.sharesConnectionWith(deps.db)) throw new Error("PodRigInstantiator: nodeLauncher must share the same db handle");
  if (!sqliteConnectionForSeatInventory(deps.inventory).sharesConnectionWith(deps.db)) throw new Error("PodRigInstantiator: inventory must read the same database connection as db (the running-session count runs inside the create transaction)");
  if (!sqliteConnectionOf(deps.podRepo).sharesConnectionWith(deps.db)) throw new Error("PodRigInstantiator: podRepo must share the same db handle");
  const { db, composedRigRepo, ...domainDeps } = deps;
  // workspaces-7qaq N2: one RigRecords for the generation swap's archive and the rollback's unarchive.
  const rigRecords = new SqliteRigRecords(db, composedRigRepo);
  return Object.assign(
    new PodRigInstantiator({
      ...domainDeps,
      rigRepo: composedRigRepo.repository,
      seatWriter: new SqliteSeatWriter(db, deps.sessionRegistry),
      files: nodeRigSpecInstantiatorFiles,
      cwdFs: nodeCwdFs,
      host: deps.host,
      fsOps: deps.fsOps,
      catalogGitReads: deps.catalogGitReads,
      importReservations: reservationsFor(db),
      materialization: new SqliteRigMaterializationStore(db, composedRigRepo, rigRecords, deps.podRepo, deps.eventBus),
      rigRecordTransitions: rigRecordTransitionsOver(rigRecords),
      runningNameFacts: new SqliteRunningNameFacts(db, db),
    }),
    {
      db,
      sharesConnectionWith(handle: unknown): boolean {
        return handle === db;
      },
      isConnectionSharedBy(peer: { sharesConnectionWith(handle: unknown): boolean }): boolean {
        return peer.sharesConnectionWith(db);
      },
    },
  );
}

export function composeBootstrapOrchestrator(
  deps: Omit<ConstructorParameters<typeof BootstrapOrchestrator>[0], "runningNameFacts" | "rigRepo" | "packageInstallService" | "specFile"> & { specFile?: BootstrapSpecFile; db: Database.Database; composedRigRepo: ComposedRigRepository; packageInstallService: ComposedPackageInstallService },
): BootstrapOrchestrator {
  if (!sqliteConnectionOf(deps.bootstrapRepo.bootstrapRecords).sharesConnectionWith(deps.db)) throw new Error("BootstrapOrchestrator: bootstrapRepo must share the same db handle");
  if (!sqliteConnectionOf(deps.runtimeVerifier.verificationStore).sharesConnectionWith(deps.db)) throw new Error("BootstrapOrchestrator: runtimeVerifier must share the same db handle");
  if (!sqliteConnectionOf(deps.installExecutor.installJournal).sharesConnectionWith(deps.db)) throw new Error("BootstrapOrchestrator: installExecutor must share the same db handle");
  if (!deps.packageInstallService.sharesConnectionWith(deps.db)) throw new Error("BootstrapOrchestrator: packageInstallService must share the same db handle");
  if (!deps.composedRigRepo.connection.sharesConnectionWith(deps.db)) throw new Error("BootstrapOrchestrator: rigRepo must share the same db handle");
  const { db, composedRigRepo, ...domainDeps } = deps;
  return new BootstrapOrchestrator({ ...domainDeps, rigRepo: composedRigRepo.repository, host: deps.host, workspaceRepository: deps.workspaceRepository, projectRigFiles: deps.projectRigFiles ?? nodeProjectRigFiles, specFile: deps.specFile ?? nodeBootstrapSpecFile, runningNameFacts: new SqliteRunningNameFacts(db, db) });
}
