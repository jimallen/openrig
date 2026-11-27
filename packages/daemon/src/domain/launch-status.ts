// workspaces-m56m: which launched-entry statuses mean NO session is running. The daemon's launch routes and the CLI's `rig launch` read the one rule
// (the CLI through the `@openrig/daemon/launch-status` surface); a pure module, so the CLI does not pull the restore orchestrator (fs, db) with it.
/** OPR.0.4.3.20 FR-7 — restore/launch statuses that mean NO session is running and
 *  the operator must act. The launch API + CLI must NOT report these as a successful
 *  launch (a subset/single launch that lands `awaiting-decision` is not "Launched"). */
export const NON_RUNNING_LAUNCH_STATUSES: ReadonlySet<string> = new Set([
  "awaiting-decision",
  "attention_required",
  "failed",
]);

/** True when a restore/launch status means a session is actually running (a real
 *  successful launch): resumed / rebuilt / fresh / fresh-primed / operator_recovered. */
export function launchStatusIsRunning(status: string): boolean {
  return !NON_RUNNING_LAUNCH_STATUSES.has(status);
}
