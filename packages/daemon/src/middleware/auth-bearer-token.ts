// PL-005 Phase B: bearer-token middleware for /api/mission-control/*.
//
// Per slice IMPL § Write Set + audit hard-gates 8 + 9:
//   - Constant-time bearer comparison via Node `crypto.timingSafeEqual`.
//     No early-return on byte mismatch.
//   - 401 with three-part error body on missing or mismatched token
//     (what failed + why it matters + what to do).
//   - Daemon refuses to start with a non-loopback bind interface AND
//     empty bearer config — startup-side check (see startup.ts).
//
// MVP context (single-developer, single-user, single-host): one static
// bearer token sourced from a config field. NO OAuth / SSO / per-user
// routing / role-based permissions / token rotation. Token holder is
// fully privileged.
//
// Mounted on /api/mission-control/* write verbs at minimum (POST
// /action, POST /notifications/test). Reads (GET /views, /audit, etc.)
// are also protected by the global listener read gate (workspaces-uxth).

import { isLoopbackAddress } from "../domain/terminal-token-policy.js";
import { isTailnetAddress, tailnetAddressAmong, tailnetAddressesAmong } from "../domain/tailnet-address.js";
import { writeVerdict, type PresentedBearer, type RequestAction, type RequestPeer } from "../domain/remote-write-policy.js";
import { HOSTS_MOUNT, PAIR_REQUEST_ROUTE } from "../routes/hosts-paths.js";
import { readOnlyPostRoute } from "../domain/read-only-post-routes.js";
import { isHookCheckedPostRoute } from "./hook-checked-post-routes.js";
import { isPairingPollRoute } from "../domain/pairing-poll-route.js";
import { Buffer } from "node:buffer";
import { timingSafeEqual } from "node:crypto";
import { promises as dns } from "node:dns";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import type { Context, MiddlewareHandler } from "hono";

/**
 * Constant-time string equality using Node's timingSafeEqual.
 * Returns false when lengths differ (timingSafeEqual throws on
 * length mismatch; we pad-compare to keep a constant-ish branch
 * profile while still returning the honest false).
 */
export function constantTimeEqual(a: string, b: string): boolean {
  // Length check is unavoidable for timingSafeEqual to work, but the
  // compare is still constant-time within the equal-length case. For
  // unequal lengths we still run a fixed-size compare against a buffer
  // of zeros so an attacker cannot infer "wrong length vs wrong byte"
  // from response timing.
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  if (aBuf.length !== bBuf.length) {
    // Compare against a same-length zero buffer to keep the call site
    // cost similar across mismatch paths. Result is always false here.
    timingSafeEqual(aBuf, Buffer.alloc(aBuf.length));
    return false;
  }
  return timingSafeEqual(aBuf, bBuf);
}

/**
 * Which token a guarded route checks (workspaces-o9o.85): the operator token (Mission Control, hosts, rig mode, spec
 * source) or the terminal token (every route that acts on a seat or its terminal). The 401 names that token only.
 */
export type BearerCredential = "operator" | "terminal" | "write" | "read";

const UNAUTHORIZED_COPY: Record<BearerCredential, { prefix: string; why: string; todo: string }> = {
  operator: {
    prefix: "Mission Control auth failed",
    why: "Mission Control write verbs require a bearer token because the daemon may be bound on a non-loopback interface (tailnet) where unauthenticated mutation would be unsafe.",
    todo: "Set the auth.bearerToken field in daemon config (or OPENRIG_AUTH_BEARER_TOKEN env), have the operator restart the daemon, and resend the request with `Authorization: Bearer <token>`.",
  },
  read: {
    prefix: "Read refused",
    why: "Reads from beyond loopback need a token held by this daemon.",
    todo: "Resend with `Authorization: Bearer <token>` using this daemon's terminal or operator token. On its own host the terminal token is in <OPENRIG_HOME>/terminal-token; another host can use a bearer_file in hosts.yaml.",
  },
  write: {
    prefix: "Write refused",
    why: "Writes and reads from beyond loopback need a token this daemon holds: its terminal token, or its operator token when configured.",
    todo: "Resend the request with `Authorization: Bearer <token>`, using this daemon's terminal token: OPENRIG_TERMINAL_BEARER_TOKEN when it was started with one, otherwise the contents of <OPENRIG_HOME>/terminal-token on the daemon's host. From another host, point the hosts.yaml entry for this daemon at a copy of that file with `bearer_file: <path>`. The rig CLI and the TUI on the daemon's own host send it already.",
  },
  terminal: {
    prefix: "Terminal auth failed",
    why: "Routes that act on a seat or its terminal (put text in front of an agent, read its screen, run a shell) require the daemon's terminal bearer token.",
    todo: "Resend the request with `Authorization: Bearer <token>`, using this daemon's terminal token: OPENRIG_TERMINAL_BEARER_TOKEN when it was started with one, otherwise the contents of <OPENRIG_HOME>/terminal-token on the daemon's host (every daemon makes that file at start when it is absent). The rig CLI on that host sends it already. From ANOTHER host: copy that file to the calling host and point the hosts.yaml entry for this daemon at the copy with `bearer_file: <path to the copy>` (cross-host send, walk, doctor --host and the daemons' message pump all use it). The operator token (OPENRIG_AUTH_BEARER_TOKEN) is not the terminal token, on any bind.",
  },
};

/**
 * Three-part error body shape per OpenRig honest-error-reporting
 * convention. Renders inside the route's c.json call.
 */
function unauthorizedBody(reason: string, credential: BearerCredential): {
  error: "unauthorized";
  message: string;
  what_failed: string;
  why_it_matters: string;
  what_to_do: string;
} {
  const copy = UNAUTHORIZED_COPY[credential];
  return {
    error: "unauthorized",
    message: `${copy.prefix}: ${reason}`,
    what_failed: reason,
    why_it_matters: copy.why,
    what_to_do: copy.todo,
  };
}

export interface AuthBearerTokenOpts {
  /**
   * The expected bearer token. When this is null, the middleware
   * passes only requests no non-loopback listener carried, and refuses
   * the rest (workspaces-annq review F1: a default daemon joins the
   * tailnet, so a null token does not mean a loopback-only daemon).
   */
  expectedToken: string | null;
  /** Which token this is, so a 401 names it (required: a route states the token it checks). */
  credential: BearerCredential;
}

/**
 * Hono middleware that enforces bearer-token auth on the routes it
 * is mounted on. Returns 401 with a three-part error body for missing
 * or mismatched tokens.
 *
 * Direct loopback passes without a terminal token. A configured operator token
 * remains required on its routes. When `expectedToken` is null, requests from
 * beyond loopback are refused (fail closed, workspaces-annq review F1).
 */
export function authBearerTokenMiddleware(
  opts: AuthBearerTokenOpts,
): MiddlewareHandler {
  const { expectedToken, credential } = opts;
  return async (c, next) => {
    if (requestPeer(c) === "loopback" && (credential !== "operator" || expectedToken === null)) { await next(); return; }
    if (expectedToken === null) {
      // No operator token configured: pass only a request that no non-loopback listener carried (workspaces-annq review F1: a default
      // daemon joins the tailnet, so a null token is no longer proof of a loopback-only daemon). Beyond loopback, refuse (fail closed).
      if (requestPeer(c) !== "remote") {
        await next();
        return;
      }
      return c.json(unauthorizedBody("this daemon holds no operator token, so its operator routes are refused beyond loopback", credential), 401);
    }
    const header = c.req.header("Authorization") ?? c.req.header("authorization");
    if (!header) {
      return c.json(unauthorizedBody("missing Authorization header", credential), 401);
    }
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) {
      return c.json(
        unauthorizedBody("Authorization header must be 'Bearer <token>'", credential),
        401,
      );
    }
    const provided = match[1]!.trim();
    if (!constantTimeEqual(provided, expectedToken)) {
      return c.json(unauthorizedBody("bearer token does not match", credential), 401);
    }
    await next();
  };
}

/**
 * Where a request came from (workspaces-annq review F1). @hono/node-server hands every request a listener accepted its connection
 * (`env.incoming`, listener.js), so a request with none was not carried by any listener: an in-process call. A connection whose remote
 * address is loopback is "loopback" unless the request carries a proxy mark; any other address, a marked connection, or one that cannot
 * be read is "remote" (fail closed).
 */
const PROXY_MARKS = ["X-Forwarded-For", "X-Forwarded-Host", "Forwarded", "Via", "Tailscale-User-Login", "Tailscale-Funnel-Request", "X-Real-IP", "X-Forwarded-Proto", "X-Forwarded-Port", "X-Forwarded-Server", "True-Client-IP", "CF-Connecting-IP", "X-Original-Forwarded-For"] as const;

export function requestPeer(c: Context): RequestPeer {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: unknown } } } | undefined;
  if (env?.incoming === undefined) return "in-process";
  try {
    const address = env.incoming.socket?.remoteAddress;
    if (typeof address !== "string" || !isLoopbackAddress(address)) return "remote";
    return PROXY_MARKS.some((mark) => c.req.header(mark) !== undefined) ? "remote" : "loopback";
  } catch {
    return "remote";
  }
}

/** HTTP methods that only read. */
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** The anti-corruption step for the write rule: an HTTP method and path become a domain action. A trailing slash is folded first, so the
 *  gate never decides by it (the router then decides whether that path exists). Only POST to the pairing request route is it; a POST to a
 *  hook-checked activity route (middleware/hook-checked-post-routes.ts) is a hook-checked write (workspaces-lxf5); a POST to a route of the
 *  daemon's read-only list (domain/read-only-post-routes.ts) is a read or a credential read; any other
 *  method on those paths writes (fail closed). */
export function requestAction(method: string, path: string): RequestAction {
  const verb = method.toUpperCase();
  if (verb === "GET" && isPairingPollRoute(path)) return "pairing-poll";
  if (READ_METHODS.has(verb)) return "read";
  const route = path.length > 1 ? path.replace(/\/+$/, "") : path;
  if (verb !== "POST") return "write";
  if (route === `${HOSTS_MOUNT}${PAIR_REQUEST_ROUTE}`) return "pairing-request";
  if (isHookCheckedPostRoute(route)) return "hook-checked-write";
  const read = readOnlyPostRoute(route);
  return read === "open-read" ? "read" : read === "credential-read" ? "credential-read" : "write";
}

/** The bearer a request presented, against every token held: each is compared (no early return), so timing says nothing of which.
 *  Exported for the routes' same-user check (workspaces-kzjz: a body-named actor or a missing identity acts only with a held bearer). */
export function presentedBearer(header: string | undefined, held: readonly string[]): PresentedBearer {
  if (!header) return "absent";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) return "mismatch";
  const provided = match[1]!.trim();
  let matched = false;
  for (const token of held) matched = constantTimeEqual(provided, token) || matched;
  return matched ? "matches" : "mismatch";
}

/** Loopback and in-process requests pass the shared listener gate. Remote requests retain the held-bearer policy;
 * pairing and hook-specific handling remain in the domain rule and route handlers. */
export function remoteWriteGateMiddleware(opts: { tokens: ReadonlyArray<string | null | undefined> }): MiddlewareHandler {
  const held = opts.tokens.map((t) => t?.trim() ?? "").filter((t) => t.length > 0);
  return async (c, next) => {
    if (c.req.path === "/api/terminal-auth-check") c.header("Cache-Control", "no-store");
    const peer = requestPeer(c);
    const action = requestAction(c.req.method, c.req.path);
    const headerBearer = presentedBearer(c.req.header("Authorization") ?? c.req.header("authorization"), held);
    // Browser WebSockets cannot set Authorization. Only this exact upgrade route can present its existing query token;
    // the terminal route's own guard still verifies the terminal credential before upgrading.
    const terminalUpgrade = c.req.method === "GET" && /^\/api\/terminal\/[^/]+$/.test(c.req.path)
      && c.req.header("Upgrade")?.toLowerCase() === "websocket";
    const queryToken = terminalUpgrade ? c.req.query("token") : undefined;
    const queryBearer = queryToken ? presentedBearer(`Bearer ${queryToken}`, held) : "absent";
    const verdict = writeVerdict({
      action,
      peer,
      heldTokens: held.length,
      bearer: peer === "in-process" ? "absent" : queryBearer === "matches" ? queryBearer : headerBearer,
    });
    if (verdict.allow) {
      await next();
      return;
    }
    // The terminal check exposes only accept/refuse, including when no tokens are held.
    if (c.req.path === "/api/terminal-auth-check") return c.body(null, 401);
    const reason = verdict.reason === "no_token_held"
      ? `this daemon holds no token, so ${action === "read" ? "reads" : "writes"} are refused`
      : verdict.reason === "missing_bearer" ? "missing Authorization header" : "bearer token does not match a token this daemon holds";
    return c.json(unauthorizedBody(reason, action === "read" ? "read" : "write"), 401);
  };
}

/**
 * Detect whether a host bind value is loopback-only (safe to skip
 * bearer requirement) vs non-loopback (tailnet / public; requires
 * bearer). Loopback set: `127.x.x.x`, `::1`, `localhost`. Anything
 * else (including `0.0.0.0`, `::`, named hostnames, tailnet IPs) is
 * treated as non-loopback.
 */
export function isLoopbackBind(host: string | undefined | null): boolean {
  // workspaces-o9o.78 review F1: ONE loopback predicate decides every bind check (this invariant, index.ts's trusted-bind test, the
  // terminal-token policy and the web UI's peer check): 127.0.0.0/8, ::1, an IPv4-mapped loopback, localhost. Empty is not loopback (the
  // default @hono/node-server bind is 0.0.0.0).
  return isLoopbackAddress(host);
}

/**
 * Detect tailscale CGNAT IPv4 (100.64.0.0/10) and ULA IPv6 prefix
 * (fd7a:115c:a1e0::/48). Returns true for tailnet-literal IP addresses
 * only; hostname callers must first resolve via {@link resolveToIpOrNull}.
 *
 * Rationale: tailscale's WireGuard mesh + ACLs decide who can reach a tailnet bind, so the startup check below lets a tailnet bind
 * start without an operator token. Non-loopback writes still need a token the daemon holds
 * (remoteWriteGateMiddleware); loopback requests do not. The CGNAT IPv4 range and ULA IPv6 prefix are reserved by tailscale and
 * documented; collisions on real-world networks are essentially zero.
 *
 * Boundary semantics for HG-3: CGNAT is 100.64.0.0/10 → first octet
 * exactly 100, second octet 64..127 inclusive. 100.63.x.x and
 * 100.128.x.x are NOT tailnet.
 */
export function isTailscaleBind(host: string | undefined | null): boolean {
  // workspaces-annq: ONE tailnet predicate, the domain's, which the CLI also reads to decide where this home's terminal token may go.
  return isTailnetAddress(host);
}

/**
 * Pure helper for {@link detectTailscaleInterface}: takes a NetworkInterfaces
 * dictionary (the shape returned by os.networkInterfaces()) and returns the
 * first non-internal address that matches the tailnet IP ranges, or null.
 * Factored out so tests can supply synthetic interface fixtures without
 * mocking node:os.
 */
export function findTailscaleIpInInterfaces(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>,
): string | null {
  return tailnetAddressAmong(Object.values(interfaces).flatMap((addrs) => addrs ?? []));
}

/**
 * Probe the host's network interfaces and return the first tailscale-IP
 * address found (CGNAT IPv4 or tailnet ULA IPv6), or null when no tailnet
 * interface is currently active. Used at daemon startup to decide whether
 * to multi-bind (loopback + tailnet) or loopback-only. Detection is
 * IP-based, not interface-name-based, so it survives platform differences
 * in how tailscale names its tun device.
 */
export function detectTailscaleInterface(): string | null {
  return findTailscaleIpInInterfaces(networkInterfaces());
}

/** Every tailnet address this host's interfaces carry now (workspaces-06u5 D1: an explicit bind must name one of them). */
export function detectTailnetAddresses(): string[] {
  return tailnetAddressesAmong(Object.values(networkInterfaces()).flatMap((addrs) => addrs ?? []));
}

/**
 * Resolve a hostname to its first IP via node:dns/promises lookup.
 * Returns null on resolution failure (DNS error, timeout, no such host).
 * Wrapped with a 5s race-timeout per Risk 9.2 in the slice IMPL-PRD so an
 * unresponsive resolver does not stall daemon startup indefinitely.
 */
export async function resolveToIpOrNull(host: string): Promise<string | null> {
  try {
    const timeout = new Promise<null>((resolve) => {
      setTimeout(() => resolve(null), 5000).unref();
    });
    const lookup = dns
      .lookup(host, { all: false })
      .then((r) => r.address)
      .catch(() => null);
    return await Promise.race([lookup, timeout]);
  } catch {
    return null;
  }
}

export class AuthBearerTokenStartupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthBearerTokenStartupError";
  }
}

/**
 * Startup-side check (HARD-GATE audit row 8). Throws an explicit
 * AuthBearerTokenStartupError when the bind interface is genuinely
 * public/LAN AND the bearer token is empty. Loopback or tailscale-IP
 * binds short-circuit (reachability is the tailnet's; writes there still need a held token, remoteWriteGateMiddleware). Hostname
 * binds resolve via DNS first; if resolution yields a loopback or
 * tailnet IP, the same short-circuit applies. Public/LAN binds without
 * a bearer throw and the daemon refuses to start.
 */
export async function assertBindAuthInvariant(opts: {
  host: string;
  bearerToken: string | null;
}): Promise<void> {
  if (isLoopbackBind(opts.host)) return;
  if (isTailscaleBind(opts.host)) return;

  let resolvedIp: string | null = null;
  // Hostname (non-IP literal) — resolve and re-check.
  if (!/^[\d.]+$/.test(opts.host) && !opts.host.includes(":")) {
    resolvedIp = await resolveToIpOrNull(opts.host);
    if (resolvedIp) {
      if (isLoopbackBind(resolvedIp)) return;
      if (isTailscaleBind(resolvedIp)) return;
    }
  }

  if (opts.bearerToken && opts.bearerToken.length > 0) return;
  throw new AuthBearerTokenStartupError(
    `daemon refusing to start: bind host '${opts.host}'${resolvedIp ? ` (resolves to ${resolvedIp})` : ""} is not loopback or tailscale, ` +
      `and auth.bearerToken (env OPENRIG_AUTH_BEARER_TOKEN) is empty. ` +
      `Either: (a) bind to 127.0.0.1 / localhost, (b) bind to a tailscale interface (100.64.0.0/10 IPv4 or fd7a:115c:a1e0::/48 IPv6), ` +
      `or (c) set OPENRIG_AUTH_BEARER_TOKEN to a non-empty value before starting the daemon.`,
  );
}
