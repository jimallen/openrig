// workspaces-pocg.9.3 (R1): the questions the activity routes ask about a seat's sessions and the rig it belongs to, in the domain's words.
// The routes used to read a raw database handle off the activity store or the rig repository and run SQL themselves; they now ask this port,
// and SqliteSeatLookup (adapters/sqlite-seat-lookup.ts) owns the SQL, unchanged. Narrow and consumer-driven: U12a (rig directory) and U12b
// (session lookup) may fold or rename these when they land.
import type { LogicalId } from "./logical-id.js";
import type { NodeId } from "./node-id.js";
import type { RigId } from "./rig-id.js";
import type { RigRefLookup } from "./rig-ref.js";
import type { SessionName } from "./session-name.js";

/** The newest session recorded for a seat (the highest session id), as the hook proof and the oracle's inventory guard read it. */
export interface LatestSession {
  id: string;
  sessionName: SessionName;
  status: string;
}

/** A running seat of a rig: its node, optional logical id, and the canonical session name of its newest, running session. */
export interface RunningSeat {
  nodeId: NodeId;
  sessionName: SessionName;
  logicalId?: LogicalId | undefined;
}

export interface SeatLookup {
  /** Canonical rig reference lookup (domain/rig-ref.ts: exact id first, unarchived only). */
  readonly rigRefs: RigRefLookup;
  /** The seat's newest session by id (any status), or undefined when the seat has none. */
  latestSessionOfSeat(nodeId: NodeId): LatestSession | undefined;
  /** Every unarchived rig's distinct name, ascending. */
  rigNames(): string[];
  /** The seats of the exact rig id whose newest session is running and named. */
  runningSeatsOfRigId(rigId: RigId): RunningSeat[];
}
