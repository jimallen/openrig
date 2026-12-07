import type Database from "better-sqlite3";
import type { EventBus } from "../domain/event-bus.js";
import type { OutboxCustody } from "../domain/outbox-handler.js";
import type { QueueEventJournal, QueuePorts } from "../domain/queue-ports.js";
import { QueueRepository, QueueRepositoryError, type QueueRepositoryOptions } from "../domain/queue-repository.js";
import type { SeatDirectory } from "../domain/seat-messaging/pump-ports.js";
import { isHumanSeatSessionRef } from "../domain/session-name.js";
import type { PersistedEvent, RigEvent } from "../domain/types.js";
import type { WatchdogJobsRepository } from "../domain/watchdog-jobs-repository.js";
import { SqliteSessionNameLookup } from "./sqlite-session-name-lookup.js";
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

/**
 * Production SQLite/EventBus adapter for `QueueEventJournal` (workspaces-pocg.9 U11 Slice 2).
 * Keeps `EventBus.persistWithinTransaction`, `withNotifyEnvelope`, and `registerPersistedWithinActiveEnvelope`
 * at the adapter edge to preserve W2b notify-envelope parity for outer U9/U13 callers until the planned final
 * pocg.9 slice retires the transitional EventBus seam.
 */
export class SqliteQueueEventJournal implements QueueEventJournal {
  constructor(private readonly eventBus: EventBus) {}

  recordInTransaction(event: RigEvent): PersistedEvent {
    return this.eventBus.persistWithinTransaction(event);
  }

  recordAutoRegisteredInTransaction(event: RigEvent): PersistedEvent {
    const persisted = this.eventBus.persistWithinTransaction(event);
    this.eventBus.registerPersistedWithinActiveEnvelope(persisted);
    return persisted;
  }

  runWithEventEnvelope<T>(work: (record: (event: RigEvent) => PersistedEvent) => T): T {
    return this.eventBus.withNotifyEnvelope((register) =>
      work((event) => {
        const persisted = this.eventBus.persistWithinTransaction(event);
        register(persisted);
        return persisted;
      }),
    );
  }

  publishCommitted(event: PersistedEvent): void {
    this.eventBus.notifySubscribers(event);
  }

  subscribe(listener: (event: PersistedEvent) => void): () => void {
    return this.eventBus.subscribe(listener);
  }
}

/** Refuse a QueuePorts bundle whose SQLite sub-ports do not share `db`, preserving exact refusal order and text. */
export function assertSqliteQueuePortsShare(db: Database.Database, ports: QueuePorts): void {
  if (!ports.sessionNames.sharesConnectionWith(db)) {
    throw new Error("QueueRepository: queuePorts.sessionNames must share the repository's database connection");
  }
  if (!ports.recoveryOwner.sharesConnectionWith(db)) {
    throw new Error("QueueRepository: queuePorts.recoveryOwner must share the repository's database connection");
  }
  if (!ports.watchdogJobs.sharesConnectionWith(db)) {
    throw new Error("QueueRepository: watchdog jobs must use the same database connection as db");
  }
  if (!ports.transitions.sharesConnectionWith(db)) {
    throw new Error("QueueRepository: queuePorts.transitions must share the repository's database connection");
  }
  if (!ports.items.sharesConnectionWith(db)) {
    throw new Error("QueueRepository: queuePorts.items must share the repository's database connection");
  }
  if (!ports.wakes.sharesConnectionWith(db)) {
    throw new Error("QueueRepository: queuePorts.wakes must share the repository's database connection");
  }
  if (ports.telemetry && !ports.telemetry.sharesConnectionWith(db)) {
    throw new Error("QueueRepository: queuePorts.telemetry must share the repository's database connection");
  }
}

/**
 * Adapter-edge type for a SQLite-composed `QueueRepository` (preserves `instanceof QueueRepository` with zero casts
 * while keeping connection identity and connection-guarded late attachments off the domain class).
 */
export type ComposedQueueRepository = QueueRepository & {
  sharesConnectionWith(handle: unknown): boolean;
  isConnectionSharedBy(collaborator: { sharesConnectionWith(handle: unknown): boolean }): boolean;
};

/** The Queue aggregate's persistence ports over one connection (pocg.9.10 Q1 / U11 Slice 2). */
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
    unitOfWork: {
      execute: <T>(work: () => T): T => db.transaction(work)(),
      executeSavepoint: <T>(work: () => T): T => db.transaction(work)(),
    },
  };
}

/** Compose a SQLite-backed `QueueRepository` from an explicit `QueuePorts` bundle after enforcing all 7 same-connection guards. */
export function composeQueueRepositoryFromPorts(
  db: Database.Database,
  eventBus: EventBus,
  queuePorts: QueuePorts,
  opts?: QueueRepositoryOptions,
): ComposedQueueRepository {
  assertSqliteQueuePortsShare(db, queuePorts);
  const repo = new QueueRepository(new SqliteQueueEventJournal(eventBus), queuePorts, opts);
  const baseAttachWatchdog = repo.attachWatchdogJobsRepository.bind(repo);
  const baseAttachOutbox = repo.attachOutbox.bind(repo);
  return Object.assign(repo, {
    sharesConnectionWith(handle: unknown): boolean {
      return handle === db;
    },
    isConnectionSharedBy(collaborator: { sharesConnectionWith(handle: unknown): boolean }): boolean {
      return collaborator.sharesConnectionWith(db);
    },
    attachWatchdogJobsRepository(watchdogRepo: WatchdogJobsRepository): void {
      if (!watchdogRepo.sharesConnectionWith(db)) {
        throw new Error("QueueRepository: watchdog jobs must use the same database connection as db");
      }
      baseAttachWatchdog(watchdogRepo);
    },
    attachOutbox(outbox: OutboxCustody, seatDirectory: SeatDirectory): void {
      if (!outbox.sharesConnectionWith(db)) {
        throw new QueueRepositoryError(
          "outbox_db_mismatch",
          "attachOutbox requires an OutboxHandler bound to the SAME database connection as the queue repository — a split DB breaks the atomic close+intent seam",
        );
      }
      baseAttachOutbox(outbox, seatDirectory);
    },
  });
}

/** Compose the standard SQLite-backed `QueueRepository` over one connection. */
export function composeQueueRepository(
  db: Database.Database,
  eventBus: EventBus,
  opts?: QueueRepositoryOptions,
): ComposedQueueRepository {
  return composeQueueRepositoryFromPorts(db, eventBus, sqliteQueuePorts(db), opts);
}
