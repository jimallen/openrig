import { nodeMonotonicClock } from "./node-monotonic-clock.js";
import { systemClock } from "./system-clock.js";
import type Database from "better-sqlite3";
import type { EventBus } from "../domain/event-bus.js";
import type { OutboxCustody } from "../domain/outbox-handler.js";
import type { QueueEventJournal, QueuePorts } from "../domain/queue-ports.js";
import { QueueRepository, QueueRepositoryError, isHumanAttention, type QueueRepositoryOptions } from "../domain/queue-repository.js";
import type { SeatDirectory } from "../domain/seat-messaging/pump-ports.js";
import { isHumanSeatSessionRef } from "../domain/session-name.js";
import type { PersistedEvent, RigEvent } from "../domain/rig-event-types.js";
import type { WatchdogJobsRepository } from "../domain/watchdog-jobs-repository.js";
import { SqliteSessionNameLookup } from "./sqlite-session-name-lookup.js";
import { SqliteQueueItems } from "./sqlite-queue-items.js";
import { SqliteQueueTransitionTelemetry } from "./sqlite-queue-telemetry.js";
import { SqliteQueueTransitions } from "./sqlite-queue-transitions.js";
import { SqliteQueueWakes } from "./sqlite-queue-wakes.js";
import { SqliteSeatReader } from "./sqlite-seat-reader.js";
import { SqliteWatchdogJobs } from "./sqlite-watchdog-jobs.js";
import { nodeProofFs } from "./node-proof-fs.js";
import { appendEventInTransaction } from "./sqlite-rig-event-log.js";
import { bindSqliteConnection, sqliteConnectionOf, sqliteDbFor } from "./sqlite-connection-identity.js";
import { SqliteWaitingRecoveryOwner } from "./sqlite-waiting-recovery-owner.js";

/** Adapter-side lookup for composition helpers that need the backing handle of a SQLite-backed QueueRepository. */
export function sqliteDbForQueueRepo(repo: { itemReads: object }): Database.Database {
  const db = sqliteDbFor(repo.itemReads);
  if (!db) throw new Error("sqliteDbForQueueRepo: queue repository is not backed by sqliteQueuePorts");
  return db;
}

type QueueJournalEventBus = Pick<EventBus, "notifySubscribers" | "subscribe">;

/**
 * Production SQLite/EventBus adapter for `QueueEventJournal` (workspaces-pocg.9 U11 Slice 2 + S30).
 * Persists Queue domain events directly inside the active SQLite transaction via `appendEventInTransaction`
 * and drains committed rows to subscribers after commit via `eventBus.notifySubscribers`.
 */
export class SqliteQueueEventJournal implements QueueEventJournal {
  private readonly db: Database.Database;
  private readonly eventBus: QueueJournalEventBus;
  constructor(
    db: Database.Database,
    eventBus: QueueJournalEventBus,
  ) {
    this.db = db;
    this.eventBus = eventBus;
  }

  recordInTransaction(event: RigEvent): PersistedEvent {
    return appendEventInTransaction(this.db, event);
  }

  recordAutoRegisteredInTransaction(event: RigEvent): PersistedEvent {
    return appendEventInTransaction(this.db, event);
  }

  runWithEventEnvelope<T>(work: (record: (event: RigEvent) => PersistedEvent) => T): T {
    const persistedEvents: PersistedEvent[] = [];
    const result = this.db.transaction(() =>
      work((event) => {
        const persisted = appendEventInTransaction(this.db, event);
        persistedEvents.push(persisted);
        return persisted;
      }),
    )();
    for (const e of persistedEvents) this.eventBus.notifySubscribers(e);
    return result;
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
  if (!sqliteConnectionOf(ports.sessionNames).sharesConnectionWith(db)) {
    throw new Error("QueueRepository: queuePorts.sessionNames must share the repository's database connection");
  }
  if (!sqliteConnectionOf(ports.recoveryOwner).sharesConnectionWith(db)) {
    throw new Error("QueueRepository: queuePorts.recoveryOwner must share the repository's database connection");
  }
  if (!sqliteConnectionOf(ports.watchdogJobs).sharesConnectionWith(db)) {
    throw new Error("QueueRepository: watchdog jobs must use the same database connection as db");
  }
  if (!sqliteConnectionOf(ports.transitions).sharesConnectionWith(db)) {
    throw new Error("QueueRepository: queuePorts.transitions must share the repository's database connection");
  }
  if (!sqliteConnectionOf(ports.items).sharesConnectionWith(db)) {
    throw new Error("QueueRepository: queuePorts.items must share the repository's database connection");
  }
  if (!sqliteConnectionOf(ports.wakes).sharesConnectionWith(db)) {
    throw new Error("QueueRepository: queuePorts.wakes must share the repository's database connection");
  }
  if (ports.telemetry && !sqliteConnectionOf(ports.telemetry).sharesConnectionWith(db)) {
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
  // workspaces-43k2.13: the attention listing runs the domain rule itself, so SQL and the domain cannot drift.
  db.function("is_human_attention", { deterministic: true }, (destination: unknown, state: unknown, blockedOn: unknown, humanIntent: unknown) =>
    typeof destination === "string" && isHumanAttention({
      destinationSession: destination,
      state: typeof state === "string" ? state : "",
      blockedOn: typeof blockedOn === "string" ? blockedOn : null,
      humanIntent: typeof humanIntent === "string" ? humanIntent : null,
    }) ? 1 : 0
  );
  const items = new SqliteQueueItems(db);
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
      execute: <T>(work: () => T): T => db.transaction(work).immediate(),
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
  const repo = new QueueRepository(new SqliteQueueEventJournal(db, eventBus), queuePorts, { ...opts, clock: opts?.clock ?? systemClock, monotonicClock: opts?.monotonicClock ?? nodeMonotonicClock });
  const baseAttachWatchdog = repo.attachWatchdogJobsRepository.bind(repo);
  const baseAttachOutbox = repo.attachOutbox.bind(repo);
  const baseAttachReplacementReturns = repo.attachReplacementReturns.bind(repo);
  const composed: ComposedQueueRepository = Object.assign(repo, {
    sharesConnectionWith(handle: unknown): boolean {
      return handle === db;
    },
    isConnectionSharedBy(collaborator: { sharesConnectionWith(handle: unknown): boolean }): boolean {
      return collaborator.sharesConnectionWith(db);
    },
    attachWatchdogJobsRepository(watchdogRepo: WatchdogJobsRepository): void {
      if (!sqliteConnectionOf(watchdogRepo).sharesConnectionWith(db)) {
        throw new Error("QueueRepository: watchdog jobs must use the same database connection as db");
      }
      baseAttachWatchdog(watchdogRepo);
    },
    attachOutbox(outbox: OutboxCustody, seatDirectory: SeatDirectory): void {
      if (!sqliteConnectionOf(outbox).sharesConnectionWith(db)) {
        throw new QueueRepositoryError(
          "outbox_db_mismatch",
          "attachOutbox requires an OutboxHandler bound to the SAME database connection as the queue repository — a split DB breaks the atomic close+intent seam",
        );
      }
      baseAttachOutbox(outbox, seatDirectory);
    },
    attachReplacementReturns(returns: import("../domain/seat-messaging/replacement-returns.js").ReplacementReturns): void {
      if (!sqliteConnectionOf(returns).sharesConnectionWith(db)) throw new Error("QueueRepository: replacement returns must share the queue database connection");
      baseAttachReplacementReturns(returns);
    },
  });
  bindSqliteConnection(composed, db);
  return composed;
}

/** Compose the standard SQLite-backed `QueueRepository` over one connection. */
export function composeQueueRepository(
  db: Database.Database,
  eventBus: EventBus,
  opts?: QueueRepositoryOptions,
): ComposedQueueRepository {
  return composeQueueRepositoryFromPorts(db, eventBus, sqliteQueuePorts(db), opts);
}
