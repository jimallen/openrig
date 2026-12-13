// Narrow surface for the /healthz answer rule: domain classification and bounded Fetch-body reading
// stay separate, with no native database binding loaded by CLI startup paths.
export { healthzAnswerOf, MAX_HEALTH_BODY_BYTES } from "./domain/crash/crash-cart-probes.js";
export { boundedHealthBody } from "./adapters/healthz-response-body.js";
export type { HealthzProbe, HealthzProbeResult, ProbeGuidance } from "./domain/crash/crash-cart-detect.js";
