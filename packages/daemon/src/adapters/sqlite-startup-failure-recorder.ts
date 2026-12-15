import { seatWriteAllowsEvent } from "../domain/seat/seat-writer.js";
import type Database from "better-sqlite3";
import type { EventBus } from "../domain/event-bus.js";
import type { StartupFailureRecorder } from "../domain/startup-failure-recorder.js";
import type { SeatWriter } from "../domain/seat/ports.js";
import { appendEventInTransaction } from "./sqlite-rig-event-log.js";

/** Commit the seat state and its startup failure evidence before notifying observers. */
export class SqliteStartupFailureRecorder implements StartupFailureRecorder {
  private readonly db: Database.Database;
  private readonly seats: SeatWriter;
  private readonly events: EventBus;

  constructor(db: Database.Database, seats: SeatWriter, events: EventBus) {
    this.db = db;
    this.seats = seats;
    this.events = events;
  }

  record(...[seat, status, event]: Parameters<StartupFailureRecorder["record"]>): void {
    const persisted = this.db.transaction(() => {
      if (!seatWriteAllowsEvent(this.seats.markStartup(seat, status), "change")) return null;
      return appendEventInTransaction(this.db, event);
    })();
    if (persisted) this.events.notifySubscribers(persisted);
  }
}
