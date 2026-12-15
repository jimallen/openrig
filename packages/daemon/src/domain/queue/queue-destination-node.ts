import type { NodeId } from "../node-id.js";
import type { SeatDirectory } from "../seat-messaging/pump-ports.js";
import { absentTargetWasReplaced, recordedTargetWasRemoved, type TargetNode } from "../seat-messaging/ports.js";

/** Lifecycle relationship between a queue item's recorded admission target and the seat's current topology. */
export type DestinationNodeStatus = "current" | "removed" | "replaced" | "unrecorded" | "no_local_node";

/**
 * Classify a queue item's recorded `TargetNode` against the destination seat's live topology:
 * - `unrecorded` -> `"unrecorded"` (pre-149 legacy row or write without SeatDirectory)
 * - `noLocalNode` -> `"replaced"` when a live seat later took the name (`absentTargetWasReplaced`),
 *   else `"no_local_node"` while still absent
 * - `node(id)`:
 *   - if `!originalNodeExists` -> `liveNodeId !== null ? "replaced" : "removed"`
 *   - if `liveNodeId !== null && target.nodeId !== liveNodeId` -> `"replaced"`
 *   - else -> `"current"`
 *
 * Reuses `recordedTargetWasRemoved` and `absentTargetWasReplaced` from `domain/seat-messaging/target-node.ts`
 * so Queue and Outbox share one TargetNode provenance concept.
 */
export function classifyDestinationNode(
  target: TargetNode,
  liveNodeId: NodeId | null,
  originalNodeExists: boolean,
): DestinationNodeStatus {
  if (target.kind === "unrecorded") return "unrecorded";
  if (target.kind === "noLocalNode") {
    return absentTargetWasReplaced(target, liveNodeId !== null) ? "replaced" : "no_local_node";
  }
  if (recordedTargetWasRemoved(target, liveNodeId, originalNodeExists)) {
    return liveNodeId !== null ? "replaced" : "removed";
  }
  return "current";
}

/**
 * Classify a queue item's recorded `TargetNode` via the `SeatDirectory` port (without duplicating SQL).
 * Never passes an `unrecorded` target into `SeatDirectory`'s legacy timestamp path.
 */
export function classifyDestinationNodeViaDirectory(
  directory: SeatDirectory,
  destinationSession: string,
  target: TargetNode,
): DestinationNodeStatus {
  if (target.kind === "unrecorded") return "unrecorded";
  if (target.kind === "noLocalNode") {
    const current = directory.fate(destinationSession);
    if (current.kind === "live") {
      return current.nodeId !== undefined ? classifyDestinationNode(target, current.nodeId, false) : "replaced";
    }
    return classifyDestinationNode(target, null, false);
  }
  const admittedFate = directory.fate(destinationSession, {
    generation: null,
    acceptedAt: null,
    admitted: target,
  });
  if (admittedFate.kind === "live") {
    return classifyDestinationNode(target, admittedFate.nodeId ?? target.nodeId, true);
  }
  if (admittedFate.kind === "ambiguous") {
    return "current";
  }
  const current = directory.fate(destinationSession);
  if (current.kind === "live") {
    return current.nodeId !== undefined ? classifyDestinationNode(target, current.nodeId, false) : "replaced";
  }
  return classifyDestinationNode(target, null, false);
}

/** Classify one destination seat against its recorded target. */
export type DestinationClassifier = (destinationSession: string, target: TargetNode) => DestinationNodeStatus;

/**
 * One listing's classifier (workspaces-gw1w). Rows that share a destination seat and a recorded target share one verdict, so a listing
 * reads the seat directory once per distinct (seat, target) instead of once per row. A verdict holds only while the directory cannot
 * change, so build one per synchronous listing and never keep it across requests.
 */
export function listingDestinationClassifier(classify: DestinationClassifier): DestinationClassifier {
  const verdicts: Map<string, DestinationNodeStatus> = new Map();
  return (destinationSession, target) => {
    if (target.kind === "unrecorded") return classify(destinationSession, target);
    const key = JSON.stringify([destinationSession, target.kind === "node" ? target.nodeId : null]);
    const known = verdicts.get(key);
    if (known !== undefined) return known;
    const verdict = classify(destinationSession, target);
    verdicts.set(key, verdict);
    return verdict;
  };
}

/** True iff the queue item's recorded target is a removed or replaced prior seat (never `current`, `unrecorded`, or `no_local_node`). */
export function isPriorNodeDestination(status: DestinationNodeStatus): boolean {
  return status === "removed" || status === "replaced";
}

/** A queue row's recorded destination node and its relation to the seat's live node (workspaces-ldf4.4). */
export interface QueueDestinationNodeMeta {
  destinationNodeId: string | null;
  destinationNodeStatus: DestinationNodeStatus;
}

/** workspaces-pocg.34 F603: labelled rows split by the ldf4 rule into the seat's current work and the rows recorded for a prior node, order kept. */
export function splitByDestinationNode<T extends QueueDestinationNodeMeta>(rows: readonly T[]): { current: T[]; prior: T[] } {
  const current: T[] = [];
  const prior: T[] = [];
  for (const row of rows) (isPriorNodeDestination(row.destinationNodeStatus) ? prior : current).push(row);
  return { current, prior };
}
