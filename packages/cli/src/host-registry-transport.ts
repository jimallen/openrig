import { transportHostUrl } from "@openrig/daemon/host-url-transport";
import { remoteDaemonClient, type DaemonClient } from "./client.js";

/** The only CLI edge allowed to turn a registered host into a transport URL. */
export function remoteDaemonClientForHost(
  factory: (url: string) => DaemonClient,
  host: { url: string },
  originSelfHostId?: string,
): DaemonClient {
  return remoteDaemonClient(factory, transportHostUrl(host), originSelfHostId);
}

/** Doctor probes use the exact configured URL; rows and diagnostics use host.url. */
export function httpGetForHost<T>(
  get: (url: string) => Promise<T>,
  host: { url: string },
  path: string,
): Promise<T> {
  return get(`${transportHostUrl(host)}${path}`);
}
