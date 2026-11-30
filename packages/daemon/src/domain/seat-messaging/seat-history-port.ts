import type { RigId } from "../rig-id.js";

/** History used to tell a removed seat from one that belonged only to an archived rig. */
export interface SeatHistory {
  liveRigsNamedBy(seat: string): Array<{ id: RigId; name: string }>;
  rigHadSeat(rigId: RigId, seat: string): boolean;
}
