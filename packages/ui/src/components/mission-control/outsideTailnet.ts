// workspaces-06u5 (Jim, 2026-12-03: "Trust the tailnet"; "writes and reads need no token"): the daemon trusts the address a request
// comes from, so the browser holds and sends no token. A browser that does not reach the daemon over its tailnet is refused with 403
// (outside_tailnet); the UI says so where it used to ask for pairing.
export const OUTSIDE_TAILNET = "This browser is not on the daemon's tailnet; open the UI from a device on it.";
export const OUTSIDE_TAILNET_REASON = "outside_tailnet";
