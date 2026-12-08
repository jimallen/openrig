import { DefaultOccupantInvalidator, type OccupantInvalidator, type OccupantInvalidatorDeps } from "../domain/occupant-invalidator.js";
import { UNAVAILABLE_SESSION_RECORDS } from "../domain/session-records.js";
import type { WatchdogJobs } from "../domain/watchdog-jobs.js";
import type { ComposedQueueRepository } from "./sqlite-queue-ports.js";
import { bindSqliteConnection, sqliteConnectionOf, sqliteDbFor, type SqliteConnectionHandle } from "./sqlite-connection-identity.js";

/** Bind the composed queue repository to the invalidator's durable participant port. */
export function occupantInvalidatorQueue(
  queue: Pick<ComposedQueueRepository, "releaseClaimsByGeneration" | "currentParkTimerIds">,
): NonNullable<OccupantInvalidatorDeps["queue"]> {
  const port: NonNullable<OccupantInvalidatorDeps["queue"]> = {
    releaseClaimsByGeneration: (generation) => queue.releaseClaimsByGeneration(generation),
    currentParkTimerIds: () => queue.currentParkTimerIds(),
  };
  const db = sqliteDbFor(queue);
  if (db) bindSqliteConnection(port, db);
  return port;
}

/** Bind WatchdogJobs to the invalidator's durable participant port. */
export function occupantInvalidatorWatchdog(
  watchdog: Pick<WatchdogJobs, "dropArmedByRegisteringGeneration">,
): NonNullable<OccupantInvalidatorDeps["watchdog"]> {
  const port: NonNullable<OccupantInvalidatorDeps["watchdog"]> = {
    dropArmedByRegisteringGeneration: (generationUuid, keepJobIds) => watchdog.dropArmedByRegisteringGeneration(generationUuid, keepJobIds),
  };
  const db = sqliteDbFor(watchdog);
  if (db) bindSqliteConnection(port, db);
  return port;
}

/**
 * Adapter-edge SQLite connection identity for an OccupantInvalidator.
 * - For `DefaultOccupantInvalidator`: every present durable participant (`watchdog`, `queue`) must share one bound SQLite db;
 *   any unbound participant or split-DB pair fails closed. When neither durable participant is present, it touches no DB.
 * - For any other `OccupantInvalidator`: fails closed unless explicitly registered with `bindSqliteConnection`.
 */
export function sqliteConnectionForOccupantInvalidator(invalidator: OccupantInvalidator): SqliteConnectionHandle {
  if (invalidator instanceof DefaultOccupantInvalidator) {
    const { watchdog, queue } = invalidator.durableParticipants;
    if (watchdog === undefined && queue === undefined) {
      return sqliteConnectionOf(UNAVAILABLE_SESSION_RECORDS);
    }
    const watchdogDb = watchdog ? sqliteDbFor(watchdog) : undefined;
    const queueDb = queue ? sqliteDbFor(queue) : undefined;
    if ((watchdog !== undefined && watchdogDb === undefined) || (queue !== undefined && queueDb === undefined)) {
      return sqliteConnectionOf(undefined);
    }
    if (watchdogDb !== undefined && queueDb !== undefined && watchdogDb !== queueDb) {
      return sqliteConnectionOf(undefined);
    }
    const sharedDb = watchdogDb ?? queueDb;
    if (!sharedDb) return sqliteConnectionOf(undefined);
    const token = {};
    bindSqliteConnection(token, sharedDb);
    return sqliteConnectionOf(token);
  }
  return sqliteConnectionOf(invalidator);
}
