import type Database from "better-sqlite3";
import { OPEN } from "../domain/seat-messaging/message-store.js";

/** The ids of the open messages (those the pump still owes a delivery) addressed to any of these seat names, oldest first. */
export function openMessageIdsFor(db: Database.Database, seats: readonly string[]): string[] {
  if (seats.length === 0) return [];
  const marks = seats.map(() => "?").join(", ");
  try {
    return (db.prepare(`SELECT outbox_id AS id FROM outbox_entries WHERE destination_session IN (${marks}) AND ${OPEN} ORDER BY rowid`).all(...seats) as Array<{ id: string }>).map((r) => r.id);
  } catch (error) {
    // A curated schema with no outbox has no messages to report (as currentConversationOfSeat reads a missing table); anything else is a real fault.
    if ((error as Error).message.includes("no such table: outbox_entries")) return [];
    throw error;
  }
}

/** The ids of the messages the typing guard still holds for these seat names (retained, hold not released; commands are the guard's own), oldest first. */
export function heldMessageIdsFor(db: Database.Database, seats: readonly string[]): string[] {
  if (seats.length === 0) return [];
  const marks = seats.map(() => "?").join(", ");
  try {
    return (db.prepare(`SELECT outbox_id AS id FROM outbox_entries WHERE destination_session IN (${marks}) AND delivery_state = 'retained' AND message_hold_released_at IS NULL AND class IS NOT 'command' ORDER BY rowid`).all(...seats) as Array<{ id: string }>).map((r) => r.id);
  } catch (error) {
    if ((error as Error).message.includes("no such table: outbox_entries")) return [];
    throw error;
  }
}
