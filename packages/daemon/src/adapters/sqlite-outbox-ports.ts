import type Database from "better-sqlite3";
import type { OutboxPorts } from "../domain/outbox-ports.js";
import type { SeatDirectory } from "../domain/seat-messaging/pump-ports.js";
import { MessageStore, OutboxHandler } from "./sqlite-outbox-entries.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";

/** Compose the SQLite outbox and seat-message ports over one connection. */
export function composeOutboxPorts(db: Database.Database, seatDirectory: SeatDirectory): OutboxPorts {
  return {
    outbox: new OutboxHandler(db),
    seatMessages: new MessageStore(db),
    seatDirectory,
  };
}

/** Refuse a SQLite outbox bundle whose outbox or seat-message lane writes on another database connection than `db`. */
export function assertSqliteOutboxPortsShare(db: Database.Database, ports: OutboxPorts, owner: string): void {
  if (!sqliteConnectionOf(ports.outbox).sharesConnectionWith(db) || !sqliteConnectionOf(ports.seatMessages).sharesConnectionWith(db)) {
    throw new Error(`${owner} requires outboxPorts bound to the SAME database connection as its own db: a split DB breaks the atomic outbox writes`);
  }
}
