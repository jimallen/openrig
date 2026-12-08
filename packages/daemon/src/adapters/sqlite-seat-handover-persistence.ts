import type Database from "better-sqlite3";
import type { SeatHandoverPersistenceFactory } from "../domain/seat-handover-persistence.js";
import { SqliteSeatHandoverFacts } from "./sqlite-seat-handover-facts.js";
import { SqliteSeatHandoverTransitions } from "./sqlite-seat-handover-transitions.js";
import { sqliteConnectionForEventBus } from "./sqlite-rig-event-log.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";
import { sqliteConnectionForOccupantInvalidator } from "./occupant-invalidator-ports.js";

export function sqliteSeatHandoverPersistence(db: Database.Database): SeatHandoverPersistenceFactory & { sharesConnectionWith(handle: unknown): boolean } {
  const persistence: SeatHandoverPersistenceFactory = (deps) => {
    if (!sqliteConnectionOf(deps.sessionRegistry.sessionRecords).sharesConnectionWith(db)) throw new Error("SeatHandoverService: sessionRegistry must share the same db handle");
    if (!sqliteConnectionOf(deps.sessionRecords).sharesConnectionWith(db)) throw new Error("SeatHandoverService: sessionRecords must share the same db handle");
    if (!sqliteConnectionOf(deps.discoveryRepo).sharesConnectionWith(db)) throw new Error("SeatHandoverService: discoveryRepo must share the same db handle");
    if (!sqliteConnectionForEventBus(deps.eventBus).sharesConnectionWith(db)) throw new Error("SeatHandoverService: eventBus must share the same db handle");
    if (!sqliteConnectionOf(deps.launchGenerations.records).sharesConnectionWith(db)) throw new Error("SeatHandoverService: launchGenerations must share the same db handle");
    if (deps.occupantInvalidator && !sqliteConnectionForOccupantInvalidator(deps.occupantInvalidator).sharesConnectionWith(db)) throw new Error("SeatHandoverService: occupantInvalidator must share the same db handle");
    return { facts: new SqliteSeatHandoverFacts(db), transitions: new SqliteSeatHandoverTransitions(db, deps) };
  };
  return Object.assign(persistence, { sharesConnectionWith: (handle: unknown) => handle === db });
}
