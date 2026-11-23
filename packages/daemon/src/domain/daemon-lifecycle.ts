import type { BootEpoch, Instant } from "./time-values.js";

/** The daemon's lifecycle record (mig-061 singleton) — started / last-seen /
 *  stopped for the current boot epoch. Distinct from the identity record (059). */
export interface DaemonLifecycleRecord {
  bootEpoch: BootEpoch;
  startedAt: Instant;
  lastHeartbeatAt: Instant | null;
  stoppedAt: Instant | null;
}

/**
 * P7 — what the daemon process asks of the record of its own life (workspaces-pocg.9 U1: the port, in the domain's words; the SQLite side is
 * adapters/sqlite-daemon-lifecycle.ts). Each write is one atomic move. The heartbeat guards not-stopped and the stop is terminal per epoch,
 * so a stray post-stop tick can never advance last-seen (the binding write-order pin).
 */
export interface DaemonLifecycle {
  /** A new boot: mint a new epoch, set started_at, and CLEAR the prior run's heartbeat + stopped_at (a fresh epoch never shows the
   *  previous run's stop). */
  recordBoot(bootEpoch: BootEpoch, at: Instant): void;
  /** Advance last-seen — ONLY while not stopped (a stray tick after stopped_at must never move last-seen; stopped_at is terminal per epoch). */
  recordHeartbeat(at: Instant): void;
  /** Clean-shutdown mark — set stopped_at ONLY for the matching epoch and only if not already stopped (terminal per epoch). */
  recordStop(bootEpoch: BootEpoch, at: Instant): void;
  /** The current record, or null before any boot was recorded. */
  get(): DaemonLifecycleRecord | null;
}
