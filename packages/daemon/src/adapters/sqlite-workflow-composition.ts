// workspaces-pocg.9.52 (Hex T2f S9): where the workflow runtime is composed over one SQLite connection. Connection identity is a composition fact,
// not a property of the domain service (the 9.51 rule): the runtime and its projector hold no handle. This function checks, in the order the
// runtime's constructor checked them, that every store the runtime runs inside its own transaction reads this connection, then builds the
// rig directory over it and constructs the runtime.
import type Database from "better-sqlite3";
import { WorkflowProjector } from "../domain/workflow-projector.js";
import { WorkflowRuntime, type WorkflowRuntimeDeps } from "../domain/workflow-runtime.js";
import { SqliteWorkflowRigDirectory } from "./sqlite-workflow-rig-directory.js";
import { nodeWorkflowGuidanceFiles } from "./node-workflow-guidance-files.js";
import { nodeLifecycleFiles } from "./node-lifecycle-files.js";

export type WorkflowCompositionDeps = Omit<WorkflowRuntimeDeps, "rigDirectory" | "buildProjector" | "guidanceFiles" | "lifecycleFiles"> & {
  /** The connection the runtime's transaction runs on (eventBus.withNotifyEnvelope). */
  db: Database.Database;
  guidanceFiles?: WorkflowRuntimeDeps["guidanceFiles"];
  lifecycleFiles?: WorkflowRuntimeDeps["lifecycleFiles"];
};

/**
 * workspaces-fs3h: the projector composed over one connection. The projector runs role resolution and the keepalive arming inside the
 * transaction on db (eventBus.withNotifyEnvelope), so its session names, watchdog jobs and inventory must read that connection. These are
 * the projector constructor's own checks before workspaces-pocg.9.52, moved here with their texts unchanged; the runtime composition below
 * builds its projector through this function.
 */
export function composeWorkflowProjector(db: Database.Database, ...parts: ConstructorParameters<typeof WorkflowProjector>): WorkflowProjector {
  const [rigDirectory, sessionNames, inventory, eventBus, queueRepo, instanceStore, trailLog, specCache, now, workspaceRepository, watchdogJobsRepo,
    exceptionDial, guidanceLibrary, ambient, guidanceFiles = nodeWorkflowGuidanceFiles] = parts;
  if (!sessionNames.sharesConnectionWith(db)) {
    throw new Error("WorkflowProjector: session names must read the same database connection as db");
  }
  if (watchdogJobsRepo && !watchdogJobsRepo.sharesConnectionWith(db)) {
    throw new Error("WorkflowProjector: watchdog jobs must use the same database connection as db");
  }
  // Role resolution reads the inventory's assigned work inside this projector's own transaction (eventBus.withNotifyEnvelope): an inventory on another connection would choose the next owner from pre-transaction counts.
  if (!inventory.sharesConnectionWith(db)) {
    throw new Error("WorkflowProjector: inventory must read the same database connection as db (role resolution reads assigned work inside the projector's transaction)");
  }
  // The one construction of the projector in src, with its arguments named: workspace-repository-wiring.test.ts reads the repository here.
  return new WorkflowProjector(rigDirectory, sessionNames, inventory, eventBus, queueRepo, instanceStore, trailLog, specCache, now, workspaceRepository,
    watchdogJobsRepo, exceptionDial, guidanceLibrary, ambient, guidanceFiles);
}

export function composeWorkflowRuntime(deps: WorkflowCompositionDeps): WorkflowRuntime {
  const { db, ...runtimeDeps } = deps;
  if (!deps.sessionNames.sharesConnectionWith(db)) {
    throw new Error("WorkflowRuntime: session names must read the same database connection as db");
  }
  if (!deps.queueRepo.itemReads.sharesConnectionWith(db)) {
    throw new Error("WorkflowRuntime: Queue items must share the runtime database connection");
  }
  if (deps.watchdogJobsRepo && !deps.watchdogJobsRepo.sharesConnectionWith(db)) {
    throw new Error("WorkflowRuntime: watchdog jobs must use the same database connection as db");
  }
  // The spec store reads workflow_instances (which versions unfinished work pins) beside workflow_specs: it must be this runtime's connection.
  if (!deps.workflowSpecs.sharesConnectionWith(db)) {
    throw new Error("WorkflowRuntime: workflowSpecs must read the same database connection as db (the spec cache reads workflow_instances to see which versions unfinished work pins)");
  }
  // The projector and the lifecycle revision run these stores' calls inside the runtime's own transaction on db: a store on another connection would commit outside it.
  if (!deps.workflowInstances.sharesConnectionWith(db)) {
    throw new Error("WorkflowRuntime: workflowInstances must be the store of the runtime's own connection (it runs the instance writes inside its transaction on that connection)");
  }
  if (!deps.workflowStepTrails.sharesConnectionWith(db)) {
    throw new Error("WorkflowRuntime: workflowStepTrails must be the store of the runtime's own connection (it runs the trail appends inside its transaction on that connection)");
  }
  // Role resolution reads the inventory's assigned work inside the runtime's own transaction (eventBus.withNotifyEnvelope): an inventory on another connection would choose the next owner from pre-transaction counts.
  if (!deps.inventory.sharesConnectionWith(db)) {
    throw new Error("WorkflowRuntime: inventory must read the same database connection as db (role resolution reads assigned work inside the runtime's transaction)");
  }
  // workspaceRepository is named, not only spread, so the wiring census (workspace-repository-wiring.test.ts) reads the real repository at
  // this one construction, as composeBootstrapOrchestrator does.
  return new WorkflowRuntime({ ...runtimeDeps, guidanceFiles: runtimeDeps.guidanceFiles ?? nodeWorkflowGuidanceFiles, lifecycleFiles: runtimeDeps.lifecycleFiles ?? nodeLifecycleFiles, workspaceRepository: runtimeDeps.workspaceRepository, rigDirectory: new SqliteWorkflowRigDirectory(db),
    buildProjector: (...parts) => composeWorkflowProjector(db, ...parts) });
}
