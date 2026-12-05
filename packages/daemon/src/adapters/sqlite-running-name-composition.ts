import type { ComposedRigRepository } from "./compose-rig-repository.js";
import type { ComposedRigSpecPreflight } from "./sqlite-rigspec-composition.js";
import { RigInstantiator, PodRigInstantiator } from "../domain/rigspec-instantiator.js";
import { BootstrapOrchestrator } from "../domain/bootstrap-orchestrator.js";
import { SqliteRunningNameFacts } from "./sqlite-running-name-facts.js";
import { SqliteRigMaterializationStore } from "./sqlite-rig-materialization-store.js";
import { SqliteSessionRecords } from "./sqlite-session-records.js";
import type Database from "better-sqlite3";

/** Connection identity belongs to the composition edge, not the domain service. */
class ComposedRigInstantiator extends RigInstantiator {
  constructor(deps: ConstructorParameters<typeof RigInstantiator>[0], readonly db: Database.Database) {
    super(deps);
  }
}
export type { ComposedRigInstantiator };

/** Bind each running-name reader to the database owned by its service. */
export function composeRigInstantiator(deps: Omit<ConstructorParameters<typeof RigInstantiator>[0], "runningNameFacts" | "materialization" | "restorePolicyWriter" | "preflight"> & { db: Database.Database; preflight: ComposedRigSpecPreflight }): ComposedRigInstantiator {
  if (!deps.rigRepo.sharesConnectionWith(deps.db)) {
    throw new Error("RigInstantiator: rigRepo must share the same db handle");
  }
  if (deps.db !== deps.sessionRegistry.db) {
    throw new Error("RigInstantiator: sessionRegistry must share the same db handle");
  }
  if (deps.db !== deps.eventBus.db) {
    throw new Error("RigInstantiator: eventBus must share the same db handle");
  }
  if (deps.db !== deps.nodeLauncher.db) {
    throw new Error("RigInstantiator: nodeLauncher must share the same db handle");
  }
  if (!deps.preflight.sharesConnectionWith(deps.db)) {
    throw new Error("RigInstantiator: preflight must share the same db handle");
  }
  const { db, preflight, ...domainDeps } = deps;
  return new ComposedRigInstantiator({ ...domainDeps, preflight: preflight.service, runningNameFacts: new SqliteRunningNameFacts(db, db), materialization: new SqliteRigMaterializationStore(db, deps.rigRepo), restorePolicyWriter: new SqliteSessionRecords(db) }, db);
}

export function composePodRigInstantiator(deps: Omit<ConstructorParameters<typeof PodRigInstantiator>[0], "runningNameFacts">): PodRigInstantiator {
  return new PodRigInstantiator({ ...deps, host: deps.host, fsOps: deps.fsOps, catalogGitReads: deps.catalogGitReads, runningNameFacts: new SqliteRunningNameFacts(deps.db, deps.db) });
}

export function composeBootstrapOrchestrator(deps: Omit<ConstructorParameters<typeof BootstrapOrchestrator>[0], "runningNameFacts" | "rigRepo"> & { composedRigRepo: ComposedRigRepository }): BootstrapOrchestrator {
  if (deps.bootstrapRepo.db !== deps.db) throw new Error("BootstrapOrchestrator: bootstrapRepo must share the same db handle");
  if (!deps.runtimeVerifier.sharesConnectionWith(deps.db)) throw new Error("BootstrapOrchestrator: runtimeVerifier must share the same db handle");
  if (deps.installExecutor.db !== deps.db) throw new Error("BootstrapOrchestrator: installExecutor must share the same db handle");
  if (!deps.packageInstallService.sharesConnectionWith(deps.db)) throw new Error("BootstrapOrchestrator: packageInstallService must share the same db handle");
  if (!deps.composedRigRepo.connection.sharesConnectionWith(deps.db)) throw new Error("BootstrapOrchestrator: rigRepo must share the same db handle");
  const { composedRigRepo, ...domainDeps } = deps;
  return new BootstrapOrchestrator({ ...domainDeps, rigRepo: composedRigRepo.repository, host: deps.host, workspaceRepository: deps.workspaceRepository, runningNameFacts: new SqliteRunningNameFacts(deps.db, deps.db) });
}
