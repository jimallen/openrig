// The seat inventory over a test database (workspaces-pocg.9 U12d-3a): the service the daemon builds at its composition root, built here over the
// connection a test already holds. One place, so a test never wires the facts adapter or the seat reader by hand.
import type Database from "better-sqlite3";
import { seatAttachCommand } from "../../src/adapters/tmux-server.js";
import { bindSqliteConnection, sqliteDbFor } from "../../src/adapters/sqlite-connection-identity.js";
import { SqliteSeatInventoryFacts } from "../../src/adapters/sqlite-seat-inventory-facts.js";
import { SqliteSeatReader } from "../../src/adapters/sqlite-seat-reader.js";
import { SeatInventoryService, type SeatInventory } from "../../src/domain/node-inventory.js";
import type { SeatWriter } from "../../src/domain/seat/seat-writer.js";

export function inventoryOver(db: Database.Database): SeatInventory {
  return new SeatInventoryService({ attachCommand: seatAttachCommand, facts: new SqliteSeatInventoryFacts(db, new SqliteSeatReader(db)) });
}

/** An inventory for a fixture that builds a route's context by hand and never reads seats: every call fails by name, so a test that starts to read one says so. */
export function refusingSeatInventory(db?: Database.Database): SeatInventory {
  const refuse = (what: string) => (): never => { throw new Error(`this fixture wired no seat inventory (${what} was called)`); };
  const inventory: SeatInventory = {
    ofRig: refuse("ofRig"), ofRigs: refuse("ofRigs"), ofAllRigs: refuse("ofAllRigs"), detail: refuse("detail"),
    ofRigWithContext: refuse("ofRigWithContext"), detailWithContext: refuse("detailWithContext"), nodeIdOf: refuse("nodeIdOf"), identityOfNode: refuse("identityOfNode"), assignedWorkBySession: refuse("assignedWorkBySession"),
  };
  if (db) bindSqliteConnection(inventory, db);
  return inventory;
}

/** Middleware that puts the inventory on a hand-built Hono app's context, as createApp does for the daemon's own. */
export function seatInventoryMiddleware(inventory: SeatInventory) {
  return async (c: { set(key: string, value: unknown): void }, next: () => Promise<void>): Promise<void> => {
    c.set("seatInventory", inventory);
    await next();
  };
}

/** Middleware that puts a seat writer on a hand-built Hono app's context, as createApp does for the daemon's own (workspaces-pocg.10.5.6). */
export function seatWriterMiddleware(writer: SeatWriter) {
  return async (c: { set(key: string, value: unknown): void }, next: () => Promise<void>): Promise<void> => {
    c.set("seatWriter", writer);
    await next();
  };
}

/** The same inventory, counting every `ofRigs` build: a test that pins how many inventory builds a request costs. */
export function countingOfRigs(inner: SeatInventory, onBuild: () => void): SeatInventory {
  const wrapped: SeatInventory = {
    ofRig: (...args: Parameters<SeatInventory["ofRig"]>) => inner.ofRig(...args),
    nodeIdOf: (...args: Parameters<SeatInventory["nodeIdOf"]>) => inner.nodeIdOf(...args),
    identityOfNode: (...args: Parameters<SeatInventory["identityOfNode"]>) => inner.identityOfNode(...args),
    ofRigs: (...args: Parameters<SeatInventory["ofRigs"]>) => { onBuild(); return inner.ofRigs(...args); },
    ofAllRigs: (...args: Parameters<SeatInventory["ofAllRigs"]>) => inner.ofAllRigs(...args),
    detail: (...args: Parameters<SeatInventory["detail"]>) => inner.detail(...args),
    ofRigWithContext: (...args: Parameters<SeatInventory["ofRigWithContext"]>) => inner.ofRigWithContext(...args),
    detailWithContext: (...args: Parameters<SeatInventory["detailWithContext"]>) => inner.detailWithContext(...args),
    assignedWorkBySession: (...args: Parameters<SeatInventory["assignedWorkBySession"]>) => inner.assignedWorkBySession(...args),
  };
  const db = sqliteDbFor(inner instanceof SeatInventoryService ? inner.inventoryFacts : inner);
  if (db) bindSqliteConnection(wrapped, db);
  return wrapped;
}
