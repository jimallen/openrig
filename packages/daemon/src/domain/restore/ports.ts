// Restore decisions shared with the core's restore orchestration and preview.
export { decideSeatLaunchOutcome, decideSeatPreLaunchGate, liveSeatGateInputs, noFreshStartRemedy, snapshotSeatResumes } from "./restore-seat-gates.js";
export type { SeatGateInputs, SeatStop } from "./restore-seat-gates.js";
export { freshSeatReplaysSnapshotStartup, startupInputFindings, validatePreRestore } from "./restore-preconditions.js";
export type { FreshSeatStartupOverride } from "./restore-preconditions.js";
export { classifyRunningSessions, restoreRefusesRig } from "./restore-running-sessions.js";
export type { RunningSessionClassification } from "./restore-running-sessions.js";
export { restoreRuntimeCompatibilityError } from "./restore-runtime-compatibility.js";
export { resolveSnapshotRestoreTopology } from "./restore-topology.js";

export { selectRehydrateSource } from "./restore-source-selection.js";
export type { RehydrateSource, RehydrateSourceFacts } from "./restore-source-selection.js";
