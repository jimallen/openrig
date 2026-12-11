import { networkInterfaces } from "node:os";
import { isOwnHostAddress } from "@openrig/daemon/daemon-endpoint";
/** Starting a local instance must never silently target the default daemon or
 * launch kernel occupants before the user has selected them.
 *
 * workspaces-06u5: the daemon listens only on this host's tailnet address (a test home: the loopback test listener), so a local target
 * is one of this host's own addresses. A tailnet address is passed as the bind host, which the daemon accepts as one of its own (D1). A
 * loopback target passes none: only the test listener serves loopback, the environment that selected it is passed on, and a loopback
 * bind host would be refused. */
export function daemonStartArgs(target: string, interfaces: readonly { address: string }[] = hostInterfaces()): string[] {
  const url = new URL(target);
  if (url.protocol !== "http:" || !isOwnHostAddress(url.hostname, interfaces)
    || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("This target is not a local daemon endpoint. Reconnect after its owner starts it; no local daemon was started.");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return ["daemon", "start", "--no-kernel", ...(isLoopbackHostName(host) ? [] : ["--host", host]), "--port", url.port || "80"];
}

function hostInterfaces(): { address: string }[] {
  return Object.values(networkInterfaces()).flatMap((addrs) => addrs ?? []);
}

/** A loopback name, judged by the same own-host rule with no interfaces: only loopback is this host then. */
function isLoopbackHostName(host: string): boolean {
  return isOwnHostAddress(host, []);
}

/** The names that make a shell a seat's (packages/cli/src/seat-daemon-guard.ts, which refuses `rig daemon start|stop` where one is set). */
const SEAT_IDENTITY_ENV_NAMES = ["OPENRIG_SESSION_NAME", "OPENRIG_NODE_ID", "RIGGED_SESSION_NAME", "RIGGED_NODE_ID", "OPENRIG_SEAT_CREDENTIAL"];

/** How the crash cart's `s` key (and the startup controller) runs `rig daemon start`. The kernel's TUI is a terminal node, so the
 *  pane it runs in carries a seat's identity, and the CLI refuses a seat. This is a person's keypress, so the child gets the pane's
 *  env without the identity: the refusal is for a seat that reaches for the command, not for the person who asks the TUI to. Nothing
 *  else changes, so the daemon still starts in the runtime location and home the pane names. */
export function daemonStartExecOptions(env: NodeJS.ProcessEnv): { timeout: number; env: NodeJS.ProcessEnv } {
  const child = Object.fromEntries(Object.entries(env).filter(([name]) => !SEAT_IDENTITY_ENV_NAMES.includes(name)));
  return { timeout: 30_000, env: child };
}
