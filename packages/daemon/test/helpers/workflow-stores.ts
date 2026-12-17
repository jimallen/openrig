import { clockFrom } from "./clock-from.js";
// workspaces-pocg.9 U9a: the SQLite workflow instance and step trail stores a test hands to the runtime, the store classes, the projector and the views.
import type Database from "better-sqlite3";
import { SqliteSessionNameLookup } from "../../src/adapters/sqlite-session-name-lookup.js";
import { SqliteWorkflowInstances } from "../../src/adapters/sqlite-workflow-instances.js";
import { SqliteWorkflowStepTrails } from "../../src/adapters/sqlite-workflow-step-trails.js";
import { WorkflowInstanceStore } from "../../src/domain/workflow/workflow-instance-store.js";
import { WorkflowStepTrailLog } from "../../src/domain/workflow/workflow-step-trail-log.js";

/** The workflow stores and session-name lookup on one connection, as the runtime asks for them. */
export function workflowStores(db: Database.Database): { workflowInstances: SqliteWorkflowInstances; workflowStepTrails: SqliteWorkflowStepTrails; sessionNames: SqliteSessionNameLookup } {
  return { workflowInstances: new SqliteWorkflowInstances(db), workflowStepTrails: new SqliteWorkflowStepTrails(db), sessionNames: new SqliteSessionNameLookup(db) };
}

/** The domain store class over a connection's SQLite store (what tests used to build as `new WorkflowInstanceStore(db, now)`). */
export function instanceStoreOf(db: Database.Database, now?: () => Date): WorkflowInstanceStore {
  return new WorkflowInstanceStore(new SqliteWorkflowInstances(db), clockFrom(now ?? (() => new Date())));
}

export function trailLogOf(db: Database.Database): WorkflowStepTrailLog {
  return new WorkflowStepTrailLog(new SqliteWorkflowStepTrails(db));
}

/** Puts the two stores of `db` on a Hono request context, where the attention route reads them (`c.get("workflowInstances")`). */
export function provideWorkflowStores(c: { set: (key: string, value: unknown) => void }, db: Database.Database): void {
  const stores = workflowStores(db);
  c.set("workflowInstances", stores.workflowInstances);
  c.set("workflowStepTrails", stores.workflowStepTrails);
}
