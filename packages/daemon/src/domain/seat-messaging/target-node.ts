import type { NodeId } from "../node-id.js";
import type { Instant } from "../time-values.js";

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
