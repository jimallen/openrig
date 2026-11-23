// The NARROW `@openrig/daemon/session-status` public surface: the session status words and the predicates the CLI reads a row with
// (rig down asks whether a stored status is live), from the one place that defines them. Pure values only; no registry, no I/O.
export { isLiveSessionStatus, LIVE_SESSION_STATUSES, SESSION_STATUSES, type SessionStatus } from "./domain/session-status.js";
