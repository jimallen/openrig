// SQLite binding of SeatLifecycleService's outbound ports (workspaces-pocg.9.25b1, b2): the seat reader over this connection, and the lifecycle
// helpers that still take a raw database, bound to the same one. The factory holds the service's same-connection guards (b5j3 PR5): each
// collaborator the service writes beside these ports must be on this store, refused at construction with the service's own error text.
import type Database from "better-sqlite3";
import type { SeatLifecyclePortsFactory } from "../domain/seat-lifecycle-ports.js";
import { rebindAndVerifyPaneIdentity } from "../domain/seat-attention-reconciler.js";
import { CodexInPlaceRestart } from "../domain/seat-restart-in-place.js";
import { writeStartupContext } from "../domain/startup-orchestrator.js";
import { SqliteSeatReader } from "./sqlite-seat-reader.js";

export function sqliteSeatLifecyclePorts(db: Database.Database): SeatLifecyclePortsFactory {
  return (deps) => {
    if (db !== deps.rigRepo.db) throw new Error("SeatLifecycleService: rigRepo must share the same db handle");
    if (!deps.sessionRecords.sharesConnectionWith(db)) throw new Error("SeatLifecycleService: sessionRecords must share the same db handle");
    if (db !== deps.eventBus.db) throw new Error("SeatLifecycleService: eventBus must share the same db handle");
    // b2: the writer now runs the lifecycle's transactions and composes its session and event writes, so it must be on this store too.
    if (!deps.seatWriter.sharesConnectionWith(db)) throw new Error("SeatLifecycleService: seatWriter must share the same db handle");
    return {
      seats: new SqliteSeatReader(db),
      paneIdentity: { rebindAndVerify: (input) => rebindAndVerifyPaneIdentity({ ...input, db }) },
      // The process-table readers are named at the construction, not carried in the spread: process-table-wiring.test.ts reads them here.
      inPlaceRestart: { restarter: (restartDeps) => new CodexInPlaceRestart({ ...restartDeps, db, listProcesses: restartDeps.listProcesses, resolveHomeDirByPid: restartDeps.resolveHomeDirByPid }) },
      startupContext: { record: (input) => writeStartupContext(db, input) },
    };
  };
}
