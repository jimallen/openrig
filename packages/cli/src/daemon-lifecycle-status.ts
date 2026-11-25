import type Database from "better-sqlite3";
import { sqlite } from "./sqlite-binding.js";
import { readDaemonLifecycleRecord } from "@openrig/daemon/daemon-lifecycle";
import { resolveLocalDaemonDbPath } from "./local-db-path.js";

/** The daemon's lifecycle record (mig-061), read CLI-side for the status render. */
export interface DaemonLifecycleRecord {
  bootEpoch: string;
  startedAt: string;
  lastHeartbeatAt: string | null;
  stoppedAt: string | null;
}

export interface LifecycleDescription {
  /** clean-shutdown = stopped_at was written; no-clean-shutdown = it wasn't (crash/
   *  kill-9/power-loss); unknown = no record at all (pre-P7 daemon or never booted). */
  kind: "clean-shutdown" | "no-clean-shutdown" | "unknown";
  /** best last-seen: stopped_at if clean, else last heartbeat, else boot time. */
  lastSeen: string | null;
  stoppedAt: string | null;
}

/**
 * P7 render classification — pure. A stopped_at means the daemon marked a clean
 * shutdown; its ABSENCE (with a boot record present) is the money case: the daemon
 * died without recording a clean stop, so we render "no clean shutdown recorded,
 * last-seen T" instead of a bare "not running".
 */
export function describeLifecycle(record: DaemonLifecycleRecord | null): LifecycleDescription {
  if (!record) return { kind: "unknown", lastSeen: null, stoppedAt: null };
  if (record.stoppedAt) {
    return { kind: "clean-shutdown", lastSeen: record.stoppedAt, stoppedAt: record.stoppedAt };
  }
  return {
    kind: "no-clean-shutdown",
    lastSeen: record.lastHeartbeatAt ?? record.startedAt,
    stoppedAt: null,
  };
}

/**
 * Read the daemon_lifecycle singleton directly from the daemon's SQLite db,
 * READ-ONLY. This is the crash-surviving read path: on a dead pid the daemon
 * isn't answering HTTP and daemon.json is deleted, but the SQLite row persists.
 * Returns null if the db/table is absent or unreadable (→ "unknown").
 */
/** Read + classify the lifecycle record from the database the local daemon runs on (crash-surviving). The path is the one `rig start` hands
 *  the daemon (workspaces-egy6.15: it used to ignore a configured `db.path`); a launch record the credential rule refuses reads as unknown. */
export function readLifecycleDescription(): LifecycleDescription {
  const resolved = resolveLocalDaemonDbPath();
  return describeLifecycle(resolved.ok ? readDaemonLifecycle(resolved.path) : null);
}

export function readDaemonLifecycle(dbPath: string): DaemonLifecycleRecord | null {
  let db: Database.Database | null = null;
  try {
    db = new (sqlite())(dbPath, { readonly: true, fileMustExist: true });
    // The daemon's own adapter reads and validates the row; this file owns the open and the render only.
    return readDaemonLifecycleRecord(db);
  } catch {
    return null; // no db / no table / locked / a stored value the daemon would not accept → unknown, never a crash of `rig status`
  } finally {
    try {
      db?.close();
    } catch {
      /* best-effort */
    }
  }
}
