import type Database from "better-sqlite3";
import { SqliteSessionNameLookup } from "./sqlite-session-name-lookup.js";
import type { QueuePorts } from "../domain/queue-ports.js";
import { isHumanSeatSessionRef } from "../domain/session-name.js";
import { SqliteQueueItems } from "./sqlite-queue-items.js";
import { SqliteQueueTransitionTelemetry } from "./sqlite-queue-telemetry.js";
import { SqliteQueueTransitions } from "./sqlite-queue-transitions.js";
import { SqliteQueueWakes } from "./sqlite-queue-wakes.js";
import { SqliteSeatReader } from "./sqlite-seat-reader.js";
import { SqliteWatchdogJobs } from "./sqlite-watchdog-jobs.js";
import { nodeProofFs } from "./node-proof-fs.js";
import { SqliteWaitingRecoveryOwner } from "./sqlite-waiting-recovery-owner.js";

const QUEUE_ITEMS_DB = new WeakMap<object, Database.Database>();

/** Adapter-side lookup for composition helpers that need the backing handle of a SQLite-backed QueueRepository. */
export function sqliteDbForQueueRepo(repo: { itemReads: object }): Database.Database {
  const db = QUEUE_ITEMS_DB.get(repo.itemReads);
  if (!db) throw new Error("sqliteDbForQueueRepo: queue repository is not backed by sqliteQueuePorts");
  return db;
}

/** The Queue aggregate's persistence ports over one connection (pocg.9.10 Q1): what startup hands to QueueRepository, and what a test fixture builds from its own db. */
export function sqliteQueuePorts(db: Database.Database): QueuePorts {
  // OPR.0.3.2.20 / OPR.0.4.4.19: register the single-source human-seat predicate as a SQLite function
  // so attention queries apply the strict check before LIMIT. Idempotent at construction.
  db.function("is_human_seat_session", { deterministic: true }, (value: unknown) =>
    typeof value === "string" && isHumanSeatSessionRef(value) ? 1 : 0
  );
  const items = new SqliteQueueItems(db);
  QUEUE_ITEMS_DB.set(items, db);
  return {
    sessionNames: new SqliteSessionNameLookup(db),
    items,
    transitions: new SqliteQueueTransitions(db),
    wakes: new SqliteQueueWakes(db),
    telemetry: new SqliteQueueTransitionTelemetry(db),
    seats: new SqliteSeatReader(db),
    watchdogJobs: new SqliteWatchdogJobs(db),
    recoveryOwner: new SqliteWaitingRecoveryOwner(db),
    proofFs: nodeProofFs,
    runInTransaction: <T>(fn: () => T): T => db.transaction(fn)(),
    sharesConnectionWith: (handle: unknown): boolean => handle === db,
    isConnectionSharedBy: (collaborator) => collaborator.sharesConnectionWith(db),
  };
}
