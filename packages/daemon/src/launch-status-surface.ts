// workspaces-m56m: the NARROW `@openrig/daemon/launch-status` public surface. The daemon owns which launch statuses mean "no session is running";
// `rig launch` reads them from here instead of keeping a second Set that drifts. Data and one pure predicate; nothing else.
export { NON_RUNNING_LAUNCH_STATUSES, launchStatusIsRunning } from "./domain/launch-status.js";
