import type Database from "better-sqlite3";
import { makeIdleGateQitemPolicy, type IdleGateQitemDeps } from "../domain/policies/idle-gate-qitem.js";
import { makeWorkflowKeepalivePolicy, type WorkflowKeepaliveDeps } from "../domain/policies/workflow-keepalive.js";
import type { Policy } from "../domain/policies/types.js";
import type { QueueItems } from "../domain/queue-items.js";
import type { QueueTransitions } from "../domain/queue-transition-log.js";
import type { WatchdogJobs } from "../domain/watchdog-jobs.js";
import type { WorkflowInstances } from "../domain/workflow/workflow-instances.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";

export interface IdleGateQitemCompositionDeps extends Omit<IdleGateQitemDeps, "queueItems" | "queueTransitions" | "watchdogJobs"> {
  db: Database.Database;
  queueItems: Pick<QueueItems, "idleGateCandidates" | "idleGateItemFacts">;
  queueTransitions: Pick<QueueTransitions, "idleGateSubstantiveMarker">;
  watchdogJobs: Pick<WatchdogJobs, "conditionReceiptOf">;
}

/**
 * Composes the idle-gate-qitem policy over one SQLite connection at the composition edge
 * so the domain policy holds no `better-sqlite3` handle.
 */
export function composeIdleGateQitemPolicy(deps: IdleGateQitemCompositionDeps): Policy {
  const { db } = deps;
  if (!sqliteConnectionOf(deps.watchdogJobs).sharesConnectionWith(db)) throw new Error("makeIdleGateQitemPolicy: watchdog jobs must use the same database connection as db");
  if (!sqliteConnectionOf(deps.queueItems).sharesConnectionWith(db)) throw new Error("makeIdleGateQitemPolicy: Queue items must use the same database connection as db");
  if (!sqliteConnectionOf(deps.queueTransitions).sharesConnectionWith(db)) throw new Error("makeIdleGateQitemPolicy: Queue transitions must use the same database connection as db");
  return makeIdleGateQitemPolicy({
    queueItems: deps.queueItems,
    queueTransitions: deps.queueTransitions,
    watchdogJobs: deps.watchdogJobs,
    seatActivity: deps.seatActivity,
    ...(deps.seatDirectory ? { seatDirectory: deps.seatDirectory } : {}),
  });
}

export interface WorkflowKeepaliveCompositionDeps extends Omit<WorkflowKeepaliveDeps, "queueItems" | "watchdogJobs" | "workflowInstances"> {
  db: Database.Database;
  queueItems: Pick<QueueItems, "keepaliveFrontierOf">;
  watchdogJobs: Pick<WatchdogJobs, "conditionReceiptOf" | "hasConditionReceipts">;
  workflowInstances: WorkflowInstances;
}

/**
 * Composes the workflow-keepalive policy over one SQLite connection at the composition edge
 * so the domain policy holds no `better-sqlite3` handle.
 */
export function composeWorkflowKeepalivePolicy(deps: WorkflowKeepaliveCompositionDeps): Policy {
  const { db, workflowInstances } = deps;
  if (!sqliteConnectionOf(workflowInstances).sharesConnectionWith(db)) {
    throw new Error("makeWorkflowKeepalivePolicy: workflowInstances must read the same database connection as db");
  }
  if (!sqliteConnectionOf(deps.queueItems).sharesConnectionWith(db)) throw new Error("makeWorkflowKeepalivePolicy: Queue items must share the same database connection as db");
  if (!sqliteConnectionOf(deps.watchdogJobs).sharesConnectionWith(db)) throw new Error("makeWorkflowKeepalivePolicy: watchdog jobs must use the same database connection as db");
  return makeWorkflowKeepalivePolicy({
    clock: deps.clock,
    queueItems: deps.queueItems,
    watchdogJobs: deps.watchdogJobs,
    workflowInstances: deps.workflowInstances,
    ensureStuckExceptionItem: deps.ensureStuckExceptionItem,
    reconcileStuckExceptions: deps.reconcileStuckExceptions,
  });
}
