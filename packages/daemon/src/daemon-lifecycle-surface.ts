import type Database from "better-sqlite3";
import { SqliteDaemonLifecycle } from "./adapters/sqlite-daemon-lifecycle.js";
import type { DaemonLifecycleRecord } from "./domain/daemon-lifecycle.js";

// workspaces-egy6.15: the NARROW `@openrig/daemon/daemon-lifecycle` public surface. `rig status` reads the daemon's record of its own life
// (boot epoch, heartbeat, clean stop) through the daemon's adapter, which validates the stored values, instead of its own SQL. This is the
// crash-surviving read path: a dead daemon answers no HTTP, but the row persists. Read side only; the writes stay inside the daemon.
export type { DaemonLifecycleRecord } from "./domain/daemon-lifecycle.js";

/** The lifecycle record, or null before any boot was recorded. Throws when the table is absent or a stored value is not valid. */
export function readDaemonLifecycleRecord(db: Database.Database): DaemonLifecycleRecord | null {
  return new SqliteDaemonLifecycle(db).get();
}
