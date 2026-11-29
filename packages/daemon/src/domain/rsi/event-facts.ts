import type { CompactionPolicy, PermissionStallPolicy, RsiEventPolicy } from "./event-policy.js";
import type { RigId } from "../rig-id.js";
import type { NodeId } from "../node-id.js";

export interface RsiEventGroup {
  k: string; cls: string; hit: number; n: number; first_seq: number; last_seq: number;
  first_seen: string; last_seen: string; rig_id: RigId | null; node_id: NodeId | null;
}
export interface RsiUnjudgedEvents { n: number; first_seq: number | null; last_seq: number | null }
export interface RsiExemptSeat { seat: string | null; n: number }
export interface RsiBlindSeat { name: string }
export interface RsiEventFacts {
  sharesSnapshotWith(connection: object): boolean;
  groups(policy: RsiEventPolicy, since: string): RsiEventGroup[];
  unjudged(type: string, since: string): RsiUnjudgedEvents;
  hookIdentities(since: string, policy: CompactionPolicy): number;
  unreadableIdentities(since: string, policy: CompactionPolicy): number;
  exemptSeats(since: string, policy: PermissionStallPolicy): RsiExemptSeat[];
  blindSeats(policy: PermissionStallPolicy): RsiBlindSeat[];
}
