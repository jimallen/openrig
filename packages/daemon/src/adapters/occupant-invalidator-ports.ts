import type { OccupantInvalidatorDeps } from "../domain/occupant-invalidator.js";
import type { QueueRepository } from "../domain/queue-repository.js";

/** Bind the legacy queue repository to the invalidator's durable participant port. */
export function occupantInvalidatorQueue(queue: Pick<QueueRepository, "db" | "releaseClaimsByGeneration" | "currentParkTimerIds">): NonNullable<OccupantInvalidatorDeps["queue"]> {
  return {
    sharesConnectionWith: (handle) => queue.db === handle,
    releaseClaimsByGeneration: (generation) => queue.releaseClaimsByGeneration(generation),
    currentParkTimerIds: () => queue.currentParkTimerIds(),
  };
}
