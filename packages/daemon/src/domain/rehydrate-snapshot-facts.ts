import type { RigEventLog } from "./rig-event-log.js";
import type { SessionRecords } from "./session-records.js";
import type { Snapshot } from "./snapshot-repository.js";
import type { RigWithRelations } from "./types.js";
import type { CurrentStateRehydrateEligibility, SeatSessionHistory } from "./rehydrate-eligibility.js";

/** Transitional until workspaces-ij3o separates stored facts from domain decisions. */
export interface RehydrateSnapshotFacts {
  matchesCurrentOccupants(events: RigEventLog, rig: RigWithRelations, snapshot: Snapshot, occupants: Pick<SessionRecords, "currentGenerationsOfRig">): boolean;
  assessCurrentState(events: RigEventLog, rig: RigWithRelations, occupants: Pick<SessionRecords, "currentGenerationsOfRig">): CurrentStateRehydrateEligibility;
}

/** Captures a snapshot for a single seat; this command persists a snapshot and an event. */
export interface SeatRehydrateCapture {
  captureCurrentStateForSeat(events: RigEventLog, history: SeatSessionHistory, rig: RigWithRelations, node: RigWithRelations["nodes"][number], occupants: Pick<SessionRecords, "currentGenerationsOfRig">):
    | { ok: true; snapshot: Snapshot; warnings: string[] }
    | { ok: false; code: "startup_source_unavailable"; message: string };
}
