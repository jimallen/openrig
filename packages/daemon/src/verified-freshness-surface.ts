// workspaces-m56m: the NARROW `@openrig/daemon/verified-freshness` public surface. The daemon owns the 90-day window; `rig scope` reads it from here
// instead of keeping a mirror that drifts. A constant and one pure function; nothing else.
export { FRESHNESS_WINDOW_DAYS, isPastFreshnessWindow } from "./domain/verified-freshness.js";
