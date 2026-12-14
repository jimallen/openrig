// daemon-endpoint.ts — where this host's clients reach its OpenRig daemon. Pure: the caller reads the host's interface addresses and the
// configured port and passes them in.
//
// workspaces-06u5 (Jim, 2026-12-03): the daemon listens only on this host's tailnet address, with no loopback listener, so every client on
// this host (the CLI, the TUI, seats, hc, startup's own checks) reaches it there. The address is chosen by tailnetAddressAmong, the same
// rule the daemon's listener picks its address with, so client and listener agree by construction. A host with no tailnet address has
// no endpoint, and the reason says so instead of leaving a bare connection refusal (decision D6).

import type { BindPlanResult } from "./bind-plan.js";
import { formatDaemonHostForUrl } from "./daemon-url.js";
import { tailnetAddressAmong } from "./tailnet-address.js";
import { isLoopbackAddress } from "./loopback-address.js";

/** Why a host with no tailnet address has no daemon endpoint. */
export const NO_TAILNET_ADDRESS_REASON =
  "This host has no tailnet address, and the OpenRig daemon listens only on the tailnet: it has no listener until Tailscale gives this host an address. Check `tailscale ip -4`.";

export type DaemonEndpoint =
  | { kind: "tailnet"; host: string; port: number; url: string }
  /** A test home's loopback test listener (decision D2): never the default home. */
  | { kind: "test"; host: string; port: number; url: string }
  | { kind: "none"; reason: string };

export interface DaemonEndpointInput {
  /** This host's interface addresses (os.networkInterfaces(), flattened). */
  interfaces: readonly { address: string; internal: boolean }[];
  /** The daemon's configured port. */
  port: number;
}

/** The endpoint this host's clients reach its daemon at: its tailnet address on the configured port, or none with the reason. */
export function daemonEndpoint(input: DaemonEndpointInput): DaemonEndpoint {
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
    throw new RangeError(`daemonEndpoint: ${String(input.port)} is not a port (an integer 1..65535)`);
  }
  const host = tailnetAddressAmong(input.interfaces);
  if (host === null) return { kind: "none", reason: NO_TAILNET_ADDRESS_REASON };
  return { kind: "tailnet", host, port: input.port, url: `http://${formatDaemonHostForUrl(host)}:${String(input.port)}` };
}

/**
 * The endpoint this host's clients reach a daemon at when they know how it will bind: the first host of the daemon's own bind plan
 * (resolveBindPlan, given the same inputs the daemon reads), so a client dials exactly where the listener is. A plan with no listener
 * (no tailnet address, D6) or a refused plan (D1, D2) is no endpoint, with the daemon's own reason.
 */
export function endpointOfBindPlan(result: BindPlanResult, port: number): DaemonEndpoint {
  // 0 is the configured "any free port" the daemon passes to its listener (the CLI suites start with it so no real port is probed); the
  // host is still where the listener will be.
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError(`endpointOfBindPlan: ${String(port)} is not a port (an integer 0..65535)`);
  }
  if (!result.ok) return { kind: "none", reason: result.reason };
  const host = result.plan.hosts[0];
  if (host === undefined) return { kind: "none", reason: NO_TAILNET_ADDRESS_REASON };
  return { kind: result.plan.mode === "test" ? "test" : "tailnet", host, port, url: `http://${formatDaemonHostForUrl(host)}:${String(port)}` };
}

/**
 * Whether a daemon URL's host names this host: a loopback name, or one of this host's own interface addresses (its tailnet address
 * included). workspaces-06u5: the daemon listens only on the tailnet address, so "the daemon on this machine" is judged by the host's
 * own addresses, never by loopback alone. A hostname other than `localhost` is not resolved: it is not this host's address.
 */
export function isOwnHostAddress(hostname: string, interfaces: readonly { address: string }[]): boolean {
  const host = canonicalHost(hostname);
  if (!host) return false;
  if (isLoopbackAddress(host)) return true;
  return interfaces.some((i) => canonicalHost(i.address) === host);
}

/** One spelling per address: trimmed, lower-case, unbracketed, and an IPv6 literal in the URL parser's compressed form
 *  (0:0:0:0:0:0:0:1 is ::1). Text the parser refuses is kept as it is, so it matches only itself. */
function canonicalHost(text: string): string {
  const host = text.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host.includes(":")) return host;
  try {
    return new URL(`http://[${host}]/`).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return host;
  }
}
