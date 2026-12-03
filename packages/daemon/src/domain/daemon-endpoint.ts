// daemon-endpoint.ts — where this host's clients reach its OpenRig daemon. Pure: the caller reads the host's interface addresses and the
// configured port and passes them in.
//
// workspaces-06u5 (Jim, 2026-12-03): the daemon listens only on this host's tailnet address, with no loopback listener, so every client on
// this host (the CLI, the TUI, seats, hc, startup's own checks) reaches it there. The address is chosen by tailnetAddressAmong, the same
// rule the daemon's listener picks its address with, so client and listener agree by construction. A host with no tailnet address has
// no endpoint, and the reason says so instead of leaving a bare connection refusal (decision D6).

import { formatDaemonHostForUrl } from "./daemon-url.js";
import { tailnetAddressAmong } from "./tailnet-address.js";

/** Why a host with no tailnet address has no daemon endpoint. */
export const NO_TAILNET_ADDRESS_REASON =
  "This host has no tailnet address, and the OpenRig daemon listens only on the tailnet: it has no listener until Tailscale gives this host an address. Check `tailscale ip -4`.";

export type DaemonEndpoint =
  | { kind: "tailnet"; host: string; port: number; url: string }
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
  return { kind: "tailnet", host, port: input.port, url: `http://${formatDaemonHostForUrl(host)}:${input.port}` };
}
