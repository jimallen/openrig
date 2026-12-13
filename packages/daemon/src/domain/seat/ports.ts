// The seat context's published offering to the other domain contexts: every name another domain folder imports from
// it (workspaces-43k2.18, under Jim's Q001 rule that ports.ts is a context's contract). Re-exports only; the code lives where it
// did. A new cross-context import of seat goes through this file.
export { NON_INTERACTIVE_GIT_EDITOR, SEAT_GIT_EDITOR_KEYS } from "./seat-git-editor.js";
export type { SeatIdentityVerdict } from "./seat-identity-verdict.js";
export type { SeatAttachmentQuery } from "./seat-reader.js";
export { seatBeadsActor } from "./seat-beads-actor.js";
export { seatGitEditorEnv } from "./seat-git-editor.js";
export { identityVerdictConfirmsSessionMissing } from "./seat-identity-verdict.js";
export type { SeatIdentityVerdictKind } from "./seat-identity-verdict.js";
export type { AssignedWorkCounts, GenerationIdentity, SeatInventoryFact, SeatInventoryFacts, SeatRestoreEvent, SeatStartupContext } from "./seat-inventory-facts.js";
export { planOlderSessionEnds } from "./seat-lifecycle-decisions.js";
export type { SeatEffortReads, SeatIdentityReader, SeatReader } from "./seat-reader.js";
export { SEAT_RESTART_FINISHED_EVENT, lastRestartBySeat, readSeatLastRestart } from "./seat-restart-result.js";
export type { SeatLastRestart, SeatRestartCause } from "./seat-restart-result.js";
export { allowedSeatEnvPassthroughNames, checkSeatEnvPassthroughAllowed, diffRetainedClaudeFields, diffRetainedPiEnvPassthrough, diffRetainedPiFields, diffSeatIdentity, envNameChanges, hasRetainedSpecFields, isApplySpecIdentityRuntime, specClaudeFields, specRetainedFields, validateSeatEnvPassthroughNames } from "./seat-spec-apply.js";
export type { IdentityFieldDiff, RetainedFieldDiff, RetainedFieldName, RetainedPiFields } from "./seat-spec-apply.js";
export type { ConsentStateReader } from "./seat-start-consent.js";
export type { SeatStartupEvidence } from "./seat-startup-evidence.js";
export type { ClaudeRetainedFields, DeclaredRetainedFields, PiRetainedFields, SeatWriter } from "./seat-writer.js";
export { identityOfVerdict, liveSessions, planFreshLaunch, seatId } from "./seat.js";
export type { Seat, SeatBindingExact, SeatBindingUpdate, SeatId, SeatIdentity } from "./seat.js";
