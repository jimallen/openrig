// The NARROW `@openrig/daemon/terminal-token-destination` public surface (workspaces-annq, CoS ruling 2026-11-27): the one rule for
// where this home's client may send the home's terminal token, and the tailnet rule it reads, for the CLI. Pure domain modules only.
export { homeTokenMaySendTo, isLoopbackAddress, type HomeDaemonAddresses } from "./domain/terminal-token-policy.js";
export { isTailnetAddress, tailnetAddressAmong } from "./domain/tailnet-address.js";
