import type Database from "better-sqlite3";
import { SqliteSeatHistoryFacts } from "../../src/adapters/sqlite-seat-history-facts.js";
import type { SeatHistory } from "../../src/domain/seat-messaging/seat-history-port.js";

/** A test composition uses the same database as its other seat ports. */
export function testSeatHistory(db: Database.Database): SeatHistory {
  return new SqliteSeatHistoryFacts(db);
}
