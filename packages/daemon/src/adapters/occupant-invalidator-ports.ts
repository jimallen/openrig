import type { OccupantInvalidatorDeps } from "../domain/occupant-invalidator.js";
import type { ComposedQueueRepository } from "./sqlite-queue-ports.js";

/** Bind the composed queue repository to the invalidator's durable participant port. */
export function occupantInvalidatorQueue(queue: Pick<ComposedQueueRepository, "sharesConnectionWith" | "releaseClaimsByGeneration" | "currentParkTimerIds">): NonNullable<OccupantInvalidatorDeps["queue"]> {
  return {
    sharesConnectionWith: (handle) => queue.sharesConnectionWith(handle),
    releaseClaimsByGeneration: (generation) => queue.releaseClaimsByGeneration(generation),
    currentParkTimerIds: () => queue.currentParkTimerIds(),
  };
}
