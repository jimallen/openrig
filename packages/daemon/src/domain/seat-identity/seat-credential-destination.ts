// seat-credential-destination.ts — the client's rule for which daemon is this home's own and may receive a seat's launch credential. Pure.
//
// workspaces-annq (CoS ruling, 2026-11-27: "fail closed"), carried to the per-seat launch credential by workspaces-8en0 and
// workspaces-06u5, and renamed to its seat-credential ubiquitous-language home by workspaces-p4o6.
import { isLoopbackAddress } from "../network/loopback-address.js";

/** The endpoints this home's own daemon serves beyond loopback, as the client knows them: each listener is plain http on one port. */
export interface HomeDaemonAddresses {
  /** This host's tailnet address (the one a default bind opens its tailnet listener on), or null when it has none. */
  tailnetAddress: string | null;
  /** The host this home's daemon.json records (an explicit bind), or null when it records none. */
  recordedHost: string | null;
  /** The port this home's daemon.json records, which every listener of the daemon shares, or null when it records none. With no port
   *  recorded no host beyond loopback is this home's daemon (verify-sec annq r2 P1: a host match alone reached another service). */
  port: number | null;
}

/** An address as a host compares: brackets off, lower case, an IPv4-mapped IPv6 unwrapped. */
function hostKey(host: string): string {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h.startsWith("::ffff:") && /^::ffff:\d{1,3}(\.\d{1,3}){3}$/.test(h) ? h.slice("::ffff:".length) : h;
}

/** The port a URL addresses: its own, else its scheme's default (http 80, https 443), else null. */
function portOf(url: URL): number | null {
  if (url.port) return Number(url.port);
  return url.protocol === "http:" ? 80 : url.protocol === "https:" ? 443 : null;
}

/**
 * workspaces-annq (CoS ruling, 2026-11-27: "fail closed"), workspaces-8en0, workspaces-p4o6: whether this home's client may send a
 * seat's launch credential to `targetUrl`. Only to an endpoint this home's daemon serves: loopback (any port), or plain http at this
 * host's tailnet address or the host its daemon.json records, on the port daemon.json records (verify-sec annq r2 P1). Any other host
 * (another tailnet host, a LAN or public address, any hostname but localhost, an unparseable URL), and a home host at another port or
 * scheme, gets no seat credential, so a direct OPENRIG_URL or an explicit client address naming anything else never carries it off the box.
 */
export function seatCredentialMaySendTo(targetUrl: string, home: HomeDaemonAddresses): boolean {
  let url: URL;
  try {
    url = new URL(targetUrl);
  } catch {
    return false;
  }
  const host = url.hostname;
  if (!host) return false;
  if (isLoopbackAddress(host)) return true;
  if (url.protocol !== "http:" || home.port === null || portOf(url) !== home.port) return false;
  const key = hostKey(host);
  return [home.tailnetAddress, home.recordedHost].some((own) => own !== null && own.trim() !== "" && hostKey(own) === key);
}
