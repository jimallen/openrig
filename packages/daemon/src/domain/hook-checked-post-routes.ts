// hook-checked-post-routes.ts — the daemon's one list of POST routes whose handler checks the local activity hook token itself
// (workspaces-lxf5). The same host's hooks and runners post here with that token (<OPENRIG_HOME>/activity-hook-token, through
// adapters/activity-endpoint-file.ts), not with the terminal token, so the write gate lets a loopback or in-process request through
// to the handler's own check; beyond loopback the gate treats it as any other write (domain/remote-write-policy.ts). Every route listed
// must refuse a request without the hook token in its handler (routes/activity.ts); a census test pins this list to the activity
// router's POST registrations, so a new activity POST is a plain write until it is added here.
// Paths are the full request path, matched exactly (the caller strips the query string and folds a trailing slash).

/** POST routes gated by the local hook token in their handler (routes/activity.ts, mounted at /api/activity). */
export const HOOK_CHECKED_POST_ROUTES = [
  "/api/activity/pi-usage",
  "/api/activity/pi-usage-charges",
  "/api/activity/pda-usage",
  "/api/activity/native-endpoint",
  "/api/activity/native-ack",
  "/api/activity/question-wait",
  "/api/activity/hooks",
] as const;

/** Whether a POST to `route` (the exact path) is checked by the hook token in its handler. */
export function isHookCheckedPostRoute(route: string): boolean {
  return (HOOK_CHECKED_POST_ROUTES as readonly string[]).includes(route);
}
