// The terminal context's published offering to the domain root (core) (workspaces-43k2.38, under Jim's Q001 rule that ports.ts is a
// context's contract; the kernel-core-boundary census enforces it). Re-exports only; the code lives where it did, and the hc vendor facts
// stay in this context. A type is here when it is in the signature of a name published here.
export { startsLikeCommand } from "./hc-delivery-outcome.js";
export type { HcDeliveryOutcome, HcPendingSend } from "./hc-delivery-outcome.js";
export { frameHcDelivery } from "./hc-delivery-token.js";
export { HcUnavailableError } from "./hc-protocol.js";
export type { HcHello } from "./hc-protocol.js";
export { judgeHcRuntime } from "./hc-runtime-verdict.js";
export { hcTerminalName } from "./hc-terminal-name.js";
export { captureLaunchOutput, launchOutputObserved } from "./launch-output.js";
export { observeSolePane, paneObservationVerdict } from "./pane-binding-observation.js";
export type { PaneBindingObservation } from "./pane-binding-observation.js";
export { terminatePaneInPlace } from "./pane-cutover.js";
export type { PaneCutoverTiming, PaneTerminationResult } from "./pane-cutover.js";
export { stopForegroundJob } from "./foreground-job-stop.js";
export type { ForegroundJobStop, ForegroundJobTerminal } from "./foreground-job-stop.js";
export { joinedPaneEvidence } from "./pane-evidence.js";
export type { FreshSeatTerminalDefaults } from "./fresh-seat-terminal-defaults.js";
