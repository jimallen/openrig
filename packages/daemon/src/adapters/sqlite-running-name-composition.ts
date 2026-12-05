import { RigInstantiator, PodRigInstantiator } from "../domain/rigspec-instantiator.js";
import { BootstrapOrchestrator } from "../domain/bootstrap-orchestrator.js";
import { SqliteRunningNameFacts } from "./sqlite-running-name-facts.js";

/** Bind each running-name reader to the database owned by its service. */
export function composeRigInstantiator(deps: Omit<ConstructorParameters<typeof RigInstantiator>[0], "runningNameFacts">): RigInstantiator {
  return new RigInstantiator({ ...deps, runningNameFacts: new SqliteRunningNameFacts(deps.db, deps.db) });
}

export function composePodRigInstantiator(deps: Omit<ConstructorParameters<typeof PodRigInstantiator>[0], "runningNameFacts">): PodRigInstantiator {
  return new PodRigInstantiator({ ...deps, host: deps.host, fsOps: deps.fsOps, catalogGitReads: deps.catalogGitReads, runningNameFacts: new SqliteRunningNameFacts(deps.db, deps.db) });
}

export function composeBootstrapOrchestrator(deps: Omit<ConstructorParameters<typeof BootstrapOrchestrator>[0], "runningNameFacts">): BootstrapOrchestrator {
  return new BootstrapOrchestrator({ ...deps, host: deps.host, workspaceRepository: deps.workspaceRepository, runningNameFacts: new SqliteRunningNameFacts(deps.db, deps.db) });
}
