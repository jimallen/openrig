import type Database from "better-sqlite3";
import { SqliteSeatInventoryFacts } from "../../src/adapters/sqlite-seat-inventory-facts.js";
import { SqliteSeatReader } from "../../src/adapters/sqlite-seat-reader.js";

/** A test composition bound to the fixture's own connection. */
export function testSeatInventoryFacts(db: Database.Database): SqliteSeatInventoryFacts {
  return new SqliteSeatInventoryFacts(db, new SqliteSeatReader(db));
}
