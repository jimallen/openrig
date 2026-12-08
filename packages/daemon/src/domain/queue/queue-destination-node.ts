import type { NodeId } from "../node-id.js";
import type { SeatDirectory } from "../seat-messaging/pump-ports.js";
import { absentTargetWasReplaced, recordedTargetWasRemoved, type TargetNode } from "../seat-messaging/target-node.js";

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

/** True iff the queue item's recorded target is a removed or replaced prior seat (never `current`, `unrecorded`, or `no_local_node`). */
export function isPriorNodeDestination(status: DestinationNodeStatus): boolean {
  return status === "removed" || status === "replaced";
}
