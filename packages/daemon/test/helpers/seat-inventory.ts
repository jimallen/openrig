// The seat inventory over a test database (workspaces-pocg.9 U12d-3a): the service the daemon builds at its composition root, built here over the
// connection a test already holds. One place, so a test never wires the facts adapter or the seat reader by hand.
import type Database from "better-sqlite3";
import { SqliteSeatInventoryFacts } from "../../src/adapters/sqlite-seat-inventory-facts.js";
import { SqliteSeatReader } from "../../src/adapters/sqlite-seat-reader.js";
import { SeatInventoryService, type SeatInventory } from "../../src/domain/node-inventory.js";

export function inventoryOver(db: Database.Database): SeatInventory {
  return new SeatInventoryService({ facts: new SqliteSeatInventoryFacts(db), seats: new SqliteSeatReader(db) });
}
