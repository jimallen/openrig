import type { NodeId } from "./node-id.js";
import type { RigId } from "./rig-id.js";
import type { RigEventLog } from "./rig-event-log.js";
import type { SessionRecords } from "./session-records.js";
import type { RestoreUsableSnapshot } from "./snapshot-repository.js";
import type { RigWithRelations } from "./types.js";
import type { SeatSessionHistory } from "./rehydrate-eligibility.js";
import type { StoredTime } from "./time-values.js";

/** Complete stored session facts used by snapshot matching and current-state eligibility. */
export interface RehydrateSessionRow {
  id: string; nodeId: NodeId; status: string; resumeType: string | null; resumeToken: string | null;
  startupStatus: string | null; startupCompletedAt: StoredTime | null; freshStart: number | null;
  restorePolicy: string; stopMark: number | null;
}
export interface RehydrateActiveSession { nodeId: NodeId; resumeToken: string | null }
export interface RehydrateSnapshotFacts {
  sessionsOfRig(rigId: RigId): RehydrateSessionRow[];
  activeSessionsOfNodes(nodeIds: readonly NodeId[]): RehydrateActiveSession[];
  hasStartupContext(nodeId: NodeId): boolean;
}

/** Captures a snapshot for a single seat; this command persists a snapshot and an event. */
export interface SeatRehydrateCapture {
  captureCurrentStateForSeat(events: RigEventLog, history: SeatSessionHistory, rig: RigWithRelations, node: RigWithRelations["nodes"][number], occupants: Pick<SessionRecords, "currentGenerationsOfRig">):
    | { ok: true; snapshot: RestoreUsableSnapshot; warnings: string[] }
    | { ok: false; code: "startup_source_unavailable"; message: string };
}
