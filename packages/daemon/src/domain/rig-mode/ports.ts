// The rig-mode context's published offering to the other domain contexts: every name another domain folder imports from
// it (workspaces-43k2.18, under Jim's Q001 rule that ports.ts is a context's contract). Re-exports only; the code lives where it
// did. A new cross-context import of rig-mode goes through this file.
export type { OperatingPosture, OperatingPostureService } from "./operating-posture.js";
export { decideScopeQualifier } from "./scope-qualifier.js";
export type { ScopeQualifierDecision } from "./scope-qualifier.js";
