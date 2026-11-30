// SQLite binding of SeatLifecycleService's outbound ports (workspaces-pocg.9.25b1): the seat reader over this connection, and the two
// lifecycle helpers that still take a raw database, bound to the same one.
import type Database from "better-sqlite3";
import type { SeatLifecyclePorts } from "../domain/seat-lifecycle-ports.js";
import { rebindAndVerifyPaneIdentity } from "../domain/seat-attention-reconciler.js";
import { CodexInPlaceRestart } from "../domain/seat-restart-in-place.js";
import { SqliteSeatReader } from "./sqlite-seat-reader.js";

export function sqliteSeatLifecyclePorts(db: Database.Database): SeatLifecyclePorts {
  return {
    seats: new SqliteSeatReader(db),
    paneIdentity: { rebindAndVerify: (input) => rebindAndVerifyPaneIdentity({ ...input, db }) },
    // The process-table readers are named at the construction, not carried in the spread: process-table-wiring.test.ts reads them here.
    inPlaceRestart: { restarter: (deps) => new CodexInPlaceRestart({ ...deps, db, listProcesses: deps.listProcesses, resolveHomeDirByPid: deps.resolveHomeDirByPid }) },
    sharesConnectionWith: (handle) => handle === db,
  };
}
