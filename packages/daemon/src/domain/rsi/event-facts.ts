import type { RigId } from "../rig-id.js";
import type { NodeId } from "../node-id.js";

/** The bounded event questions answered inside the source's existing snapshot. */
export type RsiEventQuestion = "compactions" | "permission-stalls" | "watchdog-failures";
export interface RsiEventGroup {
  k: string; cls: string; hit: number; n: number; first_seq: number; last_seq: number;
  first_seen: string; last_seen: string; rig_id: RigId | null; node_id: NodeId | null;
}
export interface RsiUnjudgedEvents { n: number; first_seq: number | null; last_seq: number | null }
export interface RsiExemptSeat { seat: string | null; n: number }
export interface RsiBlindSeat { name: string }
export interface RsiEventFacts {
  sharesSnapshotWith(connection: object): boolean;
  groups(question: RsiEventQuestion, since: string): RsiEventGroup[];
  unjudged(type: string, since: string): RsiUnjudgedEvents;
  hookIdentities(since: string): number;
  unreadableIdentities(since: string): number;
  exemptSeats(since: string): RsiExemptSeat[];
  blindSeats(): RsiBlindSeat[];
}
