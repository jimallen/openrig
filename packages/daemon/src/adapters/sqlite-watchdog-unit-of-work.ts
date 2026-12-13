// Production SQLite/EventBus adapter for `WatchdogEvaluationUnitOfWork` (workspaces-43k2.33, F214).
// Mirrors `SqliteQueueEventJournal.runWithEventEnvelope` + `QueueUnitOfWork`: wraps all synchronous
// evaluation writes (`jobsRepo` + `historyLog` + `appendEventInTransaction`) in one SQLite transaction
// on the shared database connection and notifies `EventBus` subscribers strictly after commit.

import type Database from "better-sqlite3";
import type { EventBus } from "../domain/event-bus.js";
import type { PersistedEvent, RigEvent } from "../domain/rig-event-types.js";
import type { WatchdogEvaluationUnitOfWork } from "../domain/watchdog-evaluation-unit-of-work.js";
import type { WatchdogHistory } from "../domain/watchdog-history-log.js";
import type { WatchdogJobsRepository } from "../domain/watchdog-jobs-repository.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";
import { appendEventInTransaction, sqliteConnectionForEventBus } from "./sqlite-rig-event-log.js";

export interface SqliteWatchdogEvaluationUnitOfWorkDeps {
  jobsRepo: WatchdogJobsRepository;
  historyLog: WatchdogHistory;
  eventBus: EventBus;
}

export class SqliteWatchdogEvaluationUnitOfWork implements WatchdogEvaluationUnitOfWork {
  private readonly db: Database.Database;
  private readonly eventBus: Pick<EventBus, "notifySubscribers">;

  constructor(db: Database.Database, deps: SqliteWatchdogEvaluationUnitOfWorkDeps) {
    if (!sqliteConnectionOf(deps.jobsRepo).sharesConnectionWith(db)) {
      throw new Error("WatchdogEvaluationUnitOfWork: jobsRepo must share the same database connection");
    }
    if (!sqliteConnectionOf(deps.historyLog).sharesConnectionWith(db)) {
      throw new Error("WatchdogEvaluationUnitOfWork: historyLog must share the same database connection");
    }
    if (!sqliteConnectionForEventBus(deps.eventBus).sharesConnectionWith(db)) {
      throw new Error("WatchdogEvaluationUnitOfWork: eventBus must share the same database connection");
    }
    this.db = db;
    this.eventBus = deps.eventBus;
  }

  runAtomic<T>(work: (recordEvent: (event: RigEvent) => PersistedEvent) => T): T {
    const persistedEvents: PersistedEvent[] = [];
    const result = this.db.transaction(() =>
      work((event) => {
        const persisted = appendEventInTransaction(this.db, event);
        persistedEvents.push(persisted);
        return persisted;
      }),
    )();
    for (const event of persistedEvents) {
      this.eventBus.notifySubscribers(event);
    }
    return result;
  }
}
