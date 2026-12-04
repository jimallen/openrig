import type { NodeId } from "../node-id.js";
import type { Instant } from "../time-values.js";
import type { SeatDirectory } from "./pump-ports.js";

/** The node a message was admitted for, or why the admitting path could not record one. */
export type TargetNode =
  | { readonly kind: "node"; readonly nodeId: NodeId }
  | { readonly kind: "noLocalNode" }
  | { readonly kind: "unrecorded"; readonly reason: string };

export const targetNode = {
  node: (nodeId: NodeId): TargetNode => ({ kind: "node", nodeId }),
  noLocalNode: (): TargetNode => ({ kind: "noLocalNode" }),
  unrecorded: (reason: string): TargetNode => ({ kind: "unrecorded", reason }),
};

/** Admission cannot choose between several possible destination nodes. */
export class TargetNodeAdmissionError extends Error {
  readonly code = "seat_identity_ambiguous";
  constructor(seat: string) {
    super(`The destination ${seat} does not resolve to one seat node.`);
  }
}

/** Resolve at admission; an ambiguous directory is not evidence that there is no local node. */
export function targetNodeAtAdmission(directory: SeatDirectory, seat: string): TargetNode {
  const fate = directory.fate(seat);
  if (fate.kind === "live") return fate.nodeId === undefined ? targetNode.noLocalNode() : targetNode.node(fate.nodeId);
  if (fate.kind === "ambiguous") throw new TargetNodeAdmissionError(seat);
  return targetNode.noLocalNode();
}

/** Recorded identities do not depend on timestamps. */
export function recordedTargetWasRemoved(target: TargetNode, currentNode: NodeId | null, originalExists: boolean): boolean {
  return target.kind === "node" && (!originalExists || (currentNode !== null && target.nodeId !== currentNode));
}

export function absentTargetWasReplaced(target: TargetNode, hasLiveNode: boolean): boolean {
  return target.kind === "noLocalNode" && hasLiveNode;
}

/** Resolve the best available identity for a row written before admission targets existed. */
export function legacyOriginalNode(generationNode: NodeId | null, previousNode: NodeId | null, guardNode: NodeId | null): NodeId | null {
  return generationNode ?? previousNode ?? guardNode;
}

/** Every legacy row requires admission strictly after node creation, even when another field resolves its original node. A legacy row whose seat name has no single current
 *  node (none, or several live rows: `currentNode` null) is `possibly_removed`, so it goes back to its sender rather than waiting: the safe
 *  direction, since it is never typed into a node it may not have been written for (workspaces-qat8 review N4). */
export function legacyTargetFate(input: {
  readonly generation: string | null;
  readonly generationNode: NodeId | null;
  readonly originalNode: NodeId | null;
  readonly originalExists: boolean;
  readonly currentNode: NodeId | null;
  readonly acceptedAt: Instant | null;
  readonly currentNodeCreatedAt: Instant | null;
}): "removed" | "possibly_removed" | "current" {
  if (input.generation !== null && input.generationNode === null) return "removed";
  if (input.originalNode !== null && (!input.originalExists || (input.currentNode !== null && input.originalNode !== input.currentNode))) return "removed";
  return input.currentNode === null || input.acceptedAt === null || input.currentNodeCreatedAt === null
    || input.acceptedAt.slice(0, 19) <= input.currentNodeCreatedAt.slice(0, 19) ? "possibly_removed" : "current";
}

/** A message's node remains its target across occupant changes. The comparison uses whole-second precision. */
export function targetNodeWasRemoved(input: {
  readonly generation: string | null;
  readonly generationNode: NodeId | null;
  readonly currentNode: NodeId | null;
  readonly acceptedAt: Instant | null;
  readonly currentNodeCreatedAt: Instant | null;
}): boolean {
  if (input.generation !== null) {
    return input.generationNode === null || (input.currentNode !== null && input.generationNode !== input.currentNode);
  }
  return input.acceptedAt !== null && input.currentNodeCreatedAt !== null
    && input.acceptedAt.slice(0, 19) <= input.currentNodeCreatedAt.slice(0, 19);
}
