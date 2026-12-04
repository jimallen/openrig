import type { AppliedLaunchObservation } from "./permission-drift.js";
import type { AppliedLaunchObservationReads } from "./applied-launch-observation-reads.js";

/** Generation-scoped launch evidence and its invalidation. Writes are best-effort. */
export interface AppliedLaunchObservationWriter {
  sharesConnectionWith(handle: unknown): boolean;
  recordGeneration(generationUuid: string, observation: AppliedLaunchObservation): boolean;
  invalidateGeneration(generationUuid: string): boolean;
}

export interface AppliedLaunchObservations extends AppliedLaunchObservationReads, AppliedLaunchObservationWriter {}
