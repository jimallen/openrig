// Narrow pure surface for the /healthz answer rule (workspaces-omdx): exposes healthzAnswerOf and
// boundedHealthBody from the crash-cart domain with zero SQLite or I/O imports, so CLI startup paths
// can reuse the canonical rule statically without loading native database bindings.
export { boundedHealthBody, healthzAnswerOf, MAX_HEALTH_BODY_BYTES } from "./domain/crash/crash-cart-probes.js";
export type { HealthzProbe, HealthzProbeResult, ProbeGuidance } from "./domain/crash/crash-cart-detect.js";
