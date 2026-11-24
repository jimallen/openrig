// RigDirectory (workspaces-pocg.9 U12d-2): the rig's topology, asked by reference, in the domain's words.
//
// Four read questions the lifecycle service used to answer with SQL over its own handle: which seat does this reference name, which pod, who is in a pod,
// and what would releasing a rig let go of. Each is one read; nothing here writes, so no caller composes it into a transaction and no
// same-connection guard is needed (the adapter holds its own handle). Anchored on the rig; the session and queue questions the lifecycle service still
// asks (older live rows, active qitems, the owner of a name) belong to their own aggregates' ports and stay with U12c and the queue.
import type { LogicalId } from "./logical-id.js";
import type { NodeId } from "./node-id.js";
import type { RigId } from "./rig-id.js";
import type { SessionName } from "./session-name.js";

/** A seat with its latest session row, as the lifecycle operations (remove, shrink) need it. */
export interface SeatLifecycleRow {
  node_id: NodeId;
  rig_id: RigId;
  logical_id: LogicalId;
  pod_id: string | null;
  tmux_session: SessionName | null;
  latest_session_id: string | null;
  latest_session_name: SessionName | null;
  latest_session_status: string | null;
  latest_session_origin: string | null;
}

/** A seat of a rig with its newest session, as releasing the rig reads it (a launched session refuses the release). */
export interface SeatReleaseRow {
  node_id: NodeId;
  logical_id: LogicalId;
  session_id: string | null;
  session_name: SessionName | null;
  session_origin: string | null;
}

export interface PodRef { id: string; namespace: string }

/** A member of a pod: the seat and the name and id of its newest session. */
export interface PodMember {
  id: NodeId;
  logical_id: LogicalId;
  latest_session_name: SessionName | null;
  latest_session_id: string | null;
}

export interface RigDirectory {
  /** The seat of this rig that `ref` names: by node id first, then by logical id. Null when neither matches. */
  resolveSeat(rigId: RigId, ref: string): SeatLifecycleRow | null;
  /** The pod of this rig that `ref` names: by pod id first, then by namespace. Null when neither matches. */
  resolvePod(rigId: RigId, ref: string): PodRef | null;
  /** The seats of one pod, ordered by logical id. */
  podMembers(rigId: RigId, podId: string): PodMember[];
  /** Every seat of the rig with its newest session, ordered by logical id. */
  releaseRows(rigId: RigId): SeatReleaseRow[];
}
