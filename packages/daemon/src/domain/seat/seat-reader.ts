// SeatReader: the inbound query port of the seat context (workspaces-pocg.23). Reads answer a Seat SNAPSHOT (immutable, consistent at read
// time), in the seat's words: no row, no node id, no snake_case. Adapters implement it (src/adapters/sqlite-seat-reader.ts); the domain
// holds the port and never the adapter.

import type { RigId } from "../rig-id.js";
import type { LogicalId } from "../logical-id.js";
import type { Seat, SeatId, SeatIdentity, SeatSession } from "./seat.js";
import type { NameAttachment } from "./name-attachment.js";

/** The one question the queue context asks the seat context (workspaces-egy6.14): which seat answers a destination name, and whether it is
 *  pane-bound. Its own interface so a consumer depends on this question alone, not on the whole reader. */
export interface SeatAttachmentQuery {
  /** The attachment of the seat that answers `name` (a session name, or a canonical `<member>@<rig>`), live rig before archived. */
  attachmentAnswering(name: string): NameAttachment;
}

export interface SeatReader extends SeatAttachmentQuery {
  /** Transcript observed for this seat occupant generation, or null when none was captured. */
  transcriptOfOccupant(sessionName: string, generation: string | null): string | null;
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
