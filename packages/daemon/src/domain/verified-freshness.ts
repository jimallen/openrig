// workspaces-m56m: how long a `verified:` date stays fresh. A verified date more than 90 days old is stale. The daemon's skill audit and the CLI's `rig scope`
// trust derivation both age a date by this one rule (the CLI through `@openrig/daemon/verified-freshness`). The status words around it (bare, missing,
// unverified provenance) are each side's own taxonomy; only the window and the age test are shared.
export const FRESHNESS_WINDOW_DAYS = 90;

export function isPastFreshnessWindow(verifiedDate: Date, now: Date): boolean {
  const daysDiff = (now.getTime() - verifiedDate.getTime()) / (1000 * 60 * 60 * 24);
  return daysDiff > FRESHNESS_WINDOW_DAYS;
}
