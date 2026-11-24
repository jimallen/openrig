// SeatReader: the inbound query port of the seat context (workspaces-pocg.23). Reads answer a Seat SNAPSHOT (immutable, consistent at read
// time), in the seat's words: no row, no node id, no snake_case. Adapters implement it (src/adapters/sqlite-seat-reader.ts); the domain
// holds the port and never the adapter.

import type { RigId } from "../rig-id.js";
import type { LogicalId } from "../logical-id.js";
import type { Seat, SeatId, SeatIdentity, SeatSession } from "./seat.js";

export interface SeatReader {
  /** The seat at this position, or null when the rig has none. */
  seat(id: SeatId): Seat | null;
  /** Every seat of the rig, ordered by logical id. */
  seatsOfRig(rig: RigId): readonly Seat[];
  /** SEAT-INV-1's current occupant, or null when the seat is unknown or never ran. */
  currentOccupant(id: SeatId): SeatSession | null;
  /** The identity observation of every seat of the rig that has one, by logical id (a seat never observed is absent). One read, no per-seat query. */
  identityOfRig(rig: RigId): ReadonlyMap<LogicalId, SeatIdentity>;
  /** `identityOfRig` for every rig at once (one read), by rig id; a rig whose seats have no observation is absent (U12d-3a: the fleet inventory). */
  identityOfAllRigs(): ReadonlyMap<RigId, ReadonlyMap<LogicalId, SeatIdentity>>;
}
