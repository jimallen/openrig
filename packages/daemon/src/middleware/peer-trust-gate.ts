// peer-trust-gate.ts — the one gate every request passes (mounted on "*": the API, /healthz and the web UI's files): trust by where the connection came from (workspaces-06u5).
//
// Jim, 2026-12-03 ("Trust the tailnet"; "writes and reads need no token"): the daemon listens only on this host's tailnet address (a
// test home: the loopback test listener). This adapter reads the request's socket (remote address and the listener address it arrived
// on) and its proxy marks, and the domain rule (domain/network/remote-write-policy.ts requestPeerOf) names the peer: in-process, this host,
// another tailnet host, or outside. Outside is refused for every request, read included; nothing else is asked of a trusted peer. The
// decision never reads a forwarded header: one present makes the request outside (decision D5).
//
// It also holds the host's tailnet detection, which the listener and the browser boundary read.

import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import type { Context, MiddlewareHandler } from "hono";
import { isLoopbackAddress } from "../domain/network/loopback-address.js";
import { isTailnetAddress, tailnetAddressAmong, tailnetAddressesAmong } from "../domain/network/tailnet-address.js";
import { isTrustedPeer, requestPeerOf, type PeerConnection, type RequestPeer } from "../domain/network/remote-write-policy.js";

/** Headers a proxy adds. Any one of them makes a request outside: its origin is not the socket's (decision D5). */
export const PROXY_MARKS = ["X-Forwarded-For", "X-Forwarded-Host", "Forwarded", "Via", "Tailscale-User-Login", "Tailscale-Funnel-Request", "X-Real-IP", "X-Forwarded-Proto", "X-Forwarded-Port", "X-Forwarded-Server", "True-Client-IP", "CF-Connecting-IP", "X-Original-Forwarded-For"] as const;

/**
 * The connection a listener carried this request on, or null when none did. @hono/node-server hands every request its listener accepted
 * the connection for (`env.incoming`, listener.js), so a request with none is an in-process call. A socket that cannot be read reports
 * no addresses, which the domain rule reads as outside (fail closed).
 */
function connectionOf(c: Context): PeerConnection | null {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: unknown; localAddress?: unknown } } } | undefined;
  if (env?.incoming === undefined) return null;
  const proxyMarked = PROXY_MARKS.some((mark) => c.req.header(mark) !== undefined);
  try {
    const socket = env.incoming.socket;
    const remote = socket?.remoteAddress;
    const local = socket?.localAddress;
    return { remoteAddress: typeof remote === "string" ? remote : undefined, localAddress: typeof local === "string" ? local : undefined, proxyMarked };
  } catch {
    return { remoteAddress: undefined, localAddress: undefined, proxyMarked };
  }
}

const ADDRESS_RULES = { isLoopback: (address: string) => isLoopbackAddress(address), isTailnet: (address: string) => isTailnetAddress(address) };

/** Where a request came from: in-process, this host, another tailnet host, or outside. */
export function requestPeer(c: Context): RequestPeer {
  return requestPeerOf(connectionOf(c), ADDRESS_RULES);
}

/** Whether the request came from a trusted peer (anything but outside). */
export function fromTrustedPeer(c: Context): boolean {
  return isTrustedPeer(requestPeer(c));
}

/** The refusal an outside peer gets: what failed, why, and what to do. */
function outsideRefusal(): { error: "outside_tailnet"; message: string; what_failed: string; why_it_matters: string; what_to_do: string } {
  const what = "the request did not come from this host or a tailnet peer";
  return {
    error: "outside_tailnet",
    message: `Refused: ${what}.`,
    what_failed: what,
    why_it_matters: "The OpenRig daemon trusts its tailnet and nothing else: it holds no token that could admit a request from outside it, and a forwarded request (a proxy or Tailscale Funnel) is outside even when its socket is not.",
    what_to_do: "Send the request from this host or another host of the tailnet, directly to the daemon's tailnet address, with no proxy in between.",
  };
}

/** The gate on every path (server.ts mounts it on "*"): an outside peer is refused, every other request goes on. */
export function peerTrustGateMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.path === "/api/terminal-auth-check") c.header("Cache-Control", "no-store");
    if (fromTrustedPeer(c)) {
      await next();
      return;
    }
    // The terminal check exposes only accept/refuse.
    if (c.req.path === "/api/terminal-auth-check") return c.body(null, 403);
    return c.json(outsideRefusal(), 403);
  };
}

/**
 * The first non-internal tailnet address among a NetworkInterfaces dictionary (the shape os.networkInterfaces() returns), or null.
 * Factored out so tests can supply synthetic interface fixtures without mocking node:os.
 */
export function findTailscaleIpInInterfaces(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): string | null {
  return tailnetAddressAmong(Object.values(interfaces).flatMap((addrs) => addrs ?? []));
}

/** This host's first tailnet address now, or null (detection is by address, not interface name, so it survives platform naming). */
export function detectTailscaleInterface(): string | null {
  return findTailscaleIpInInterfaces(networkInterfaces());
}

/** Every tailnet address this host's interfaces carry now (workspaces-06u5 D1: an explicit bind must name one of them). */
export function detectTailnetAddresses(): string[] {
  return tailnetAddressesAmong(Object.values(networkInterfaces()).flatMap((addrs) => addrs ?? []));
}
