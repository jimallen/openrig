import type { OccupantInvalidatorDeps } from "../domain/occupant-invalidator.js";
import type { WatchdogJobs } from "../domain/watchdog-jobs.js";
import type { ComposedQueueRepository } from "./sqlite-queue-ports.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";

/** Bind the composed queue repository to the invalidator's durable participant port. */
export function occupantInvalidatorQueue(queue: Pick<ComposedQueueRepository, "sharesConnectionWith" | "releaseClaimsByGeneration" | "currentParkTimerIds">): NonNullable<OccupantInvalidatorDeps["queue"]> {
  return {
    sharesConnectionWith: (handle) => queue.sharesConnectionWith(handle),
    releaseClaimsByGeneration: (generation) => queue.releaseClaimsByGeneration(generation),
    currentParkTimerIds: () => queue.currentParkTimerIds(),
  };
}

/** Bind WatchdogJobs to the invalidator's durable participant port until P4b retires OccupantInvalidator.sharesConnectionWith. */
export function occupantInvalidatorWatchdog(watchdog: Pick<WatchdogJobs, "dropArmedByRegisteringGeneration">): NonNullable<OccupantInvalidatorDeps["watchdog"]> {
  return {
    sharesConnectionWith: (handle) => sqliteConnectionOf(watchdog).sharesConnectionWith(handle),
    dropArmedByRegisteringGeneration: (generationUuid, keepJobIds) => watchdog.dropArmedByRegisteringGeneration(generationUuid, keepJobIds),
  };
}
