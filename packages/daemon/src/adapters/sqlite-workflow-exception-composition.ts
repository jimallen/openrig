import type Database from "better-sqlite3";
import {
  makeEnsureStuckExceptionItem,
  type EnsureStuckExceptionItem,
  type StuckExceptionDeps,
} from "../domain/workflow/workflow-exception-escalation.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";

export interface StuckExceptionCompositionDeps extends StuckExceptionDeps {
  db: Database.Database;
}

/**
 * Composes the stuck-overdue workflow exception ensurer over one SQLite connection, checking that
 * `queueRepo.itemReads` shares `db` at the composition edge so the domain helper holds no DB handle.
 */
export function composeEnsureStuckExceptionItem(deps: StuckExceptionCompositionDeps): EnsureStuckExceptionItem {
  if (!sqliteConnectionOf(deps.queueRepo.itemReads).sharesConnectionWith(deps.db)) {
    throw new Error("Stuck exception: Queue items must share the exception database connection");
  }
  return makeEnsureStuckExceptionItem({
    workflowInstances: deps.workflowInstances,
    queueRepo: deps.queueRepo,
    resolveRoute: deps.resolveRoute,
    humanFallbackSeat: deps.humanFallbackSeat,
    log: deps.log,
  });
}
