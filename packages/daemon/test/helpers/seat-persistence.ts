import type Database from "better-sqlite3";
import { sqliteSeatHandoverPersistence } from "../../src/adapters/sqlite-seat-handover-persistence.js";
import { sqliteSeatLifecyclePorts } from "../../src/adapters/sqlite-seat-lifecycle-ports.js";
import type { SeatLifecyclePorts, SeatLifecyclePortsFactory } from "../../src/domain/seat-lifecycle-ports.js";

/** Compose the seat persistence ports from the same test connection: the one construction path for tests (pocg.9.25a (d), 9.25b1). */
export function seatPersistence(db: Database.Database) {
  return { seatHandoverPersistence: sqliteSeatHandoverPersistence(db), seatLifecyclePorts: sqliteSeatLifecyclePorts(db) };
}

/** For a fixture with no store at all (a refusal that must not touch one): every port refuses loudly, as UNAVAILABLE_SESSION_RECORDS does. */
export function unavailableSeatPersistence(): { seatLifecyclePorts: SeatLifecyclePortsFactory } {
  const refuse = (what: string) => (): never => { throw new Error(`seat lifecycle ports are not wired: ${what} was asked of a fixture built without a store`); };
  const seats = new Proxy({}, { get: (_target, name) => refuse(`seats.${String(name)}`) }) as SeatLifecyclePorts["seats"];
  // No store, so no same-connection question to ask: every port refuses instead.
  return { seatLifecyclePorts: () => ({
    seats,
    paneIdentity: { rebindAndVerify: refuse("paneIdentity.rebindAndVerify") },
    inPlaceRestart: { restarter: refuse("inPlaceRestart.restarter") },
    startupContext: { record: refuse("startupContext.record") },
  }) };
}
