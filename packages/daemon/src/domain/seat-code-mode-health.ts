// workspaces-vf4pb.1: `rig health` detector source for running seats whose live session's Code Mode
// (`sessions.code_mode`) disagrees with their effective declared Code Mode (`nodes.code_mode` + default-on policy).
// Read-only: never restarts or mutates seats.

import type { Clock } from "./time-values.js";
import {
  boundHealthEvidence,
  deriveHealthSourceFreshness,
  type HealthDetectorObservation,
  type HealthEvidenceReference,
  type HealthObservationSource,
} from "./health/ports.js";
import type { NodeInventoryEntry } from "./node-inventory-types.js";

const FRESH_SECONDS = 900;
const RETENTION_SECONDS = 86_400;

export const CODE_MODE_DRIFT_DETECTOR = "seat.code-mode-drift";

export type CodeModeDriftHealthSeat = Pick<
  NodeInventoryEntry,
  "nodeId" | "rigId" | "rigName" | "logicalId" | "runtime" | "sessionStatus" | "canonicalSessionName" | "codeModeDrift"
>;

export class SeatCodeModeDriftHealthSource implements HealthObservationSource {
  private readonly inventory: () => readonly CodeModeDriftHealthSeat[];
  private readonly clock: Clock;
  readonly name = "seat-code-mode-drift";
  readonly detectors: string[] = [CODE_MODE_DRIFT_DETECTOR];

  constructor(inventory: () => readonly CodeModeDriftHealthSeat[], clock: Clock) {
    this.inventory = inventory;
    this.clock = clock;
  }

  read(): readonly HealthDetectorObservation[] {
    const evaluatedAt = this.clock.now();
    const observations: HealthDetectorObservation[] = [];
    for (const entry of this.inventory()) {
      if (entry.sessionStatus !== "running" || !entry.canonicalSessionName) continue;
      const drift = entry.codeModeDrift;
      if (drift?.state !== "drifted") continue;
      const evidence: HealthEvidenceReference = {
        type: "topology-activity",
        sourceOrder: 0,
        observedAt: evaluatedAt,
        nodeId: entry.nodeId,
        sessionName: entry.canonicalSessionName,
        activity: "code_mode_drift",
        activitySequence: null,
      };
      const windowStart = new Date(Date.parse(evaluatedAt) - RETENTION_SECONDS * 1000).toISOString();
      observations.push({
        kind: "seat-code-mode-drift",
        scope: { type: "seat", rigId: entry.rigId, seatId: entry.nodeId },
        episodeStartedAt: evaluatedAt,
        lastObservedAt: evaluatedAt,
        rigId: entry.rigId,
        rigName: entry.rigName,
        logicalId: entry.logicalId,
        sessionName: entry.canonicalSessionName,
        runtime: entry.runtime ?? "unknown",
        declared: drift.declared,
        launched: drift.launched,
        declarationSource: drift.declarationSource,
        source: boundHealthEvidence(
          [evidence],
          {
            source: "topology-activity",
            startedAt: windowStart,
            endedAt: evaluatedAt,
            limit: 1,
            retentionSeconds: RETENTION_SECONDS,
          },
          deriveHealthSourceFreshness({
            evaluatedAt,
            newestSourceAt: evaluatedAt,
            maxAgeSeconds: FRESH_SECONDS,
            available: true,
          }),
        ),
      });
    }
    return observations;
  }
}
