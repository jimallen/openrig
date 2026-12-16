// remote-write-policy.ts — whether a request that arrived over a listener may reach the routes. Pure: the caller (the HTTP adapter,
// middleware/peer-trust-gate.ts peerTrustGateMiddleware) translates the connection into domain terms first (requestPeerOf).
//
// workspaces-06u5 (Jim, 2026-12-03, "Trust the tailnet"; "writes and reads need no token"): the daemon listens only on this host's tailnet
// address (and, in a test home, the loopback test listener). A request is trusted by where its connection came from, read from the
// socket alone and never from a forwarded header: this host, another tailnet host, or an in-process call. Anything else is outside and
// is refused for every action, read included. No token admits it: the daemon holds none.

/** Where the request came from, as its socket reports it. */
export type RequestPeer =
  /** No connection at all: an in-process call that no listener carried (tests drive the app this way; production has none). */
  | "in-process"
  /** This host: a loopback remote address (the test listener), or a remote address equal to the listener's own address (a client on
   *  this host dialing the tailnet address arrives from that address). */
  | "this-host"
  /** Another host of the tailnet: a remote address in 100.64.0.0/10 or fd7a:115c:a1e0::/48 that is not this host's. */
  | "tailnet"
  /** Anything else: a non-tailnet address, an address that cannot be read, a listener that is neither loopback nor tailnet, or a
   *  request that carries a proxy mark (decision D5: a forwarded request's origin is not the socket's, so it is never trusted). */
  | "outside";

/** What a connection reports: its remote address and the listener address it arrived on, and whether it carries a proxy mark. */
export interface PeerConnection {
  remoteAddress: string | undefined;
  localAddress: string | undefined;
  proxyMarked: boolean;
}

export interface PeerAddressRules {
  isLoopback: (address: string) => boolean;
  isTailnet: (address: string) => boolean;
}

/** IPv4-mapped IPv6 (::ffff:a.b.c.d) names the IPv4 address; anything else is compared as written, lower-cased. */
function plainAddress(address: string): string {
  const lowered = address.trim().toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lowered);
  if (!mapped) return lowered;
  const ipv4 = mapped[1];
  if (ipv4 === undefined) throw new Error(`plainAddress: missing IPv4 capture for ${lowered}`);
  return ipv4;
}

/** The peer of a connection a listener carried (null: none did, an in-process call). Fails closed: anything unreadable is outside. */
export function requestPeerOf(connection: PeerConnection | null, rules: PeerAddressRules): RequestPeer {
  if (connection === null) return "in-process";
  if (connection.proxyMarked) return "outside";
  const { remoteAddress, localAddress } = connection;
  if (typeof remoteAddress !== "string" || typeof localAddress !== "string" || !remoteAddress || !localAddress) return "outside";
  const remote = plainAddress(remoteAddress);
  const local = plainAddress(localAddress);
  const listenerLoopback = rules.isLoopback(local);
  if (!listenerLoopback && !rules.isTailnet(local)) return "outside";
  if (rules.isLoopback(remote)) return listenerLoopback ? "this-host" : "outside";
  if (!rules.isTailnet(remote)) return "outside";
  if (listenerLoopback) return "outside";
  return remote === local ? "this-host" : "tailnet";
}

/** Whether a peer is trusted: every peer but outside. */
export function isTrustedPeer(peer: RequestPeer): boolean {
  return peer !== "outside";
}

/** Whether a peer is another host (the seat-identity rules: a seat named without its host must prove itself from another host). */
export function isAnotherHost(peer: RequestPeer): boolean {
  return peer === "tailnet" || peer === "outside";
}
