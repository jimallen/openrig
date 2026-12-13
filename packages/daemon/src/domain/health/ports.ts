// The health context's published offering to the other domain contexts: every name another domain folder imports from
// it (workspaces-43k2.18, under Jim's Q001 rule that ports.ts is a context's contract). Re-exports only; the code lives where it
// did. A new cross-context import of health goes through this file.
export type { HealthDetectorObservation, HealthObservationSource, HealthSourceCoverage } from "./health-detectors.js";
export { DEFAULT_HEALTH_POLICY, validateHealthPolicy } from "./health-policy.js";
export type { HealthRecord } from "./health-projection.js";
