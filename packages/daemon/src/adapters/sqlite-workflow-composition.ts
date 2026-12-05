// workspaces-pocg.9.52 (Hex T2f S9): where the workflow runtime is composed over one SQLite connection. Connection identity is a composition fact,
// not a property of the domain service (the 9.51 rule): the runtime and its projector hold no handle. This function checks, in the order the
// runtime's constructor checked them, that every store the runtime runs inside its own transaction reads this connection, then builds the
// rig directory over it and constructs the runtime.
import type Database from "better-sqlite3";
import { WorkflowRuntime, type WorkflowRuntimeDeps } from "../domain/workflow-runtime.js";
import { SqliteWorkflowRigDirectory } from "./sqlite-workflow-rig-directory.js";

export type WorkflowCompositionDeps = Omit<WorkflowRuntimeDeps, "rigDirectory"> & {
  /** The connection the runtime's transaction runs on (eventBus.withNotifyEnvelope). */
  db: Database.Database;
};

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
  return new WorkflowRuntime({ ...runtimeDeps, workspaceRepository: runtimeDeps.workspaceRepository, rigDirectory: new SqliteWorkflowRigDirectory(db) });
}
