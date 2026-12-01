import type Database from "better-sqlite3";
import { SqliteSessionNameLookup } from "./sqlite-session-name-lookup.js";
import type { QueuePorts } from "../domain/queue-ports.js";
import { SqliteQueueItems } from "./sqlite-queue-items.js";
import { SqliteQueueTransitionTelemetry } from "./sqlite-queue-telemetry.js";
import { SqliteQueueTransitions } from "./sqlite-queue-transitions.js";
import { SqliteQueueWakes } from "./sqlite-queue-wakes.js";
import { SqliteSeatReader } from "./sqlite-seat-reader.js";
import { SqliteWatchdogJobs } from "./sqlite-watchdog-jobs.js";
import { SqliteWaitingRecoveryOwner } from "./sqlite-waiting-recovery-owner.js";

/** The Queue aggregate's persistence ports over one connection (pocg.9.10 Q1): what startup hands to QueueRepository, and what a test fixture builds from its own db. */
export function sqliteQueuePorts(db: Database.Database): QueuePorts {
  return { sessionNames: new SqliteSessionNameLookup(db), items: new SqliteQueueItems(db), transitions: new SqliteQueueTransitions(db), wakes: new SqliteQueueWakes(db), telemetry: new SqliteQueueTransitionTelemetry(db), seats: new SqliteSeatReader(db), watchdogJobs: new SqliteWatchdogJobs(db), recoveryOwner: new SqliteWaitingRecoveryOwner(db) };
}
