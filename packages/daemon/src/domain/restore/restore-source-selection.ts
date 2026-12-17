import { assessRehydrateState, matchesSnapshotOccupants } from "../rehydrate-eligibility.js";
import type { RehydrateSnapshotFacts } from "../rehydrate-snapshot-facts.js";
import type { RigEventLog } from "../rig-event-log.js";
import type { SessionRecords } from "../session-records.js";
import type { RestoreSnapshotSelectionOutcome, RestoreUsableSnapshot } from "../snapshot-repository.js";
import type { RestoreSnapshotSelection } from "../restore-result.js";
import type { RigWithRelations } from "../types.js";

/** The current rig and the typed readers for its occupant and eligibility facts. */
export interface RehydrateSourceFacts {
  rig: RigWithRelations;
  stored: RehydrateSnapshotFacts;
  events: RigEventLog;
  occupants: Pick<SessionRecords, "currentGenerationsOfRig">;
}

/** The outcome of selecting a restore source before any capture or restore effect. */
export type RehydrateSource =
  | { kind: "snapshot"; snapshot: RestoreUsableSnapshot; selection: RestoreSnapshotSelection; stale: false }
  | { kind: "current"; stale: boolean }
  | { kind: "unavailable"; stale: boolean; blockers: string[] }
  | { kind: "wrong_rig"; message: string };

/** A snapshot must belong to this rig and match its current occupants; otherwise eligible current state is required. */
export function selectRehydrateSource(automatic: RestoreSnapshotSelectionOutcome, facts: RehydrateSourceFacts): RehydrateSource {
  if (automatic.ok) {
    const snapshot = automatic.snapshot;
    if (snapshot.rigId !== facts.rig.rig.id) {
      return { kind: "wrong_rig", message: `Snapshot ${snapshot.id} belongs to rig ${snapshot.rigId}, not ${facts.rig.rig.id}` };
    }
    if (matchesSnapshotOccupants(facts.stored, facts.events, facts.rig, snapshot, facts.occupants)) {
      return { kind: "snapshot", snapshot, selection: automatic.selection, stale: false };
    }
  }
  const stale = automatic.ok;
  const eligibility = assessRehydrateState(facts.stored, facts.events, facts.rig, facts.occupants);
  return eligibility.ok ? { kind: "current", stale } : { kind: "unavailable", stale, blockers: eligibility.blockers };
}
