import type { HealthScope } from "./health-projection.js";
import type { LogicalId } from "../logical-id.js";
import type { RigId } from "../rig-id.js";
import type { SessionName } from "../session-name.js";

// workspaces-9cx: a health episode's scope, in the words an operator reads. The scope keys rigs and seats by their stable ids
// (ULIDs), which is right for the record and wrong for the screen: "seat / 01M7WME0… / 01M7WME0…" names nothing a person knows.
// The words come from the rig and seat records; an id no record names any more is still shown, and says so, so a removed seat
// stays findable.

/** A seat as its records name it: its session when it has one, else its member id. */
export interface SeatName {
  sessionName: SessionName | null;
  logicalId: LogicalId;
}

/** What the wording needs from the world: the names the rig and seat records hold. Null when no record names the id. */
export interface HealthScopeNames {
  rigName(rigId: RigId): string | null;
  seat(rigId: RigId, seatId: string): SeatName | null;
}

function rigWords(rigId: RigId, names: HealthScopeNames): string {
  return names.rigName(rigId) ?? `${rigId} (not in the rig records)`;
}

/** "seat work-worker@refused-rig", "rig refused-rig", "project acme · mission release" and so on. */
export function healthScopeWords(scope: HealthScope, names: HealthScopeNames): string {
  switch (scope.type) {
    case "instance":
      return `instance ${scope.instanceId}`;
    case "rig":
      return `rig ${rigWords(scope.rigId, names)}`;
    case "seat": {
      const seat = names.seat(scope.rigId, scope.seatId);
      if (seat?.sessionName) return `seat ${seat.sessionName}`;
      const who = seat ? seat.logicalId : `${scope.seatId} (not in the seat records)`;
      return `seat ${who} in rig ${rigWords(scope.rigId, names)}`;
    }
    case "mission":
      return `project ${scope.projectId} · mission ${scope.missionId}`;
    case "slice":
      return `project ${scope.projectId} · mission ${scope.missionId} · slice ${scope.sliceId}`;
  }
}
