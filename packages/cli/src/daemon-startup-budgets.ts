// workspaces-3ctl: startup readiness budgets shared by daemon-lifecycle, launchd-daemon-route, and commands/daemon.
// Kept in a dedicated leaf module so tests that `vi.mock("../src/daemon-lifecycle.js")` without `importOriginal`
// never lose these value exports at import time.

/** Maximum total wait for `rig daemon start` (owned child spawn) to bind and answer /healthz. */
export const STARTUP_CEILING_MS = 180_000;

/** Per-probe /healthz timeout during daemon startup (startOwnedDaemon, listener adoption, and launchd wait).
 *  Matches STATUS_PROBE_DEADLINE_MS (5 s) so a newly bound daemon whose event loop is transiently starved under
 *  host load (e.g. p99 ~2.8 s) is observed rather than timed out at 250 ms; clamped to remaining STARTUP_CEILING_MS.
 *  Non-startup single-shot probes keep HEALTHZ_PROBE_TIMEOUT_MS (250 ms). */
export const STARTUP_HEALTHZ_PROBE_TIMEOUT_MS = 5_000;
