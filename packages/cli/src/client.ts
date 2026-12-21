import { networkInterfaces } from "node:os";
import path from "node:path";
import { getOpenRigHome, readOpenRigEnv } from "./openrig-compat.js";
import { fetchWithTimeout, FetchTimeoutError } from "./fetch-with-timeout.js";
import { readLocalOrigin } from "./local-origin.js";
import { DAEMON_STATE_POLICY, readOwnFile } from "@openrig/daemon/credential-file";
import { READ_ONLY_POST_ROUTES } from "@openrig/daemon/read-only-post-routes";
import { tailnetAddressAmong } from "@openrig/daemon/daemon-endpoint";
import { displayHostUrl, redactHostUrlInText } from "@openrig/daemon/host-url-display";
import { isLoopbackAddress } from "@openrig/daemon/loopback-address";
import { seatCredentialMaySendTo, type HomeDaemonAddresses } from "@openrig/daemon/seat-credential-destination";
import { responseWithheldReason, verifiedHomeFetch, verifiedLocalFetch } from "./verified-home-fetch.js";
import { guidedRedirectPolicy, ownerVerificationBudgetForClientTimeout, redirectPolicyFetch, requiresCredentialProtection, safeCredentialFetch, type RedirectPolicy } from "@openrig/daemon/credential-transport";
import { fetchForBudget } from "./http-fetch.js";
import { PeerUidUnverifiedError } from "./peer-uid-unverified.js";
import { localConnectionOwnership } from "./adapters/connection-ownership.js";
import { isUnfinishedPeerProof, type ConnectionOwnership, type WithheldReason } from "./connection-ownership.js";
export { responseWithheldReason, verifiedHomeFetch } from "./verified-home-fetch.js";
import { SEAT_CREDENTIAL_ENV, SEAT_CREDENTIAL_HEADER } from "@openrig/daemon/seat-credential";
import { homeWithoutDaemonAddress, isLoopbackDaemonUrl, NO_HOME_DAEMON_ACTION, NO_HOME_DAEMON_URL, resolveHomeDaemon } from "./home-daemon-address.js";

/** workspaces-8en0: the seat's launch credential (OPENRIG_SEAT_CREDENTIAL, set only in a seat's own environment), as the header its daemon
 *  maps back to the seat. Empty outside a seat. Only DaemonClient sends it, and only to an address this home's daemon serves (never a remote
 *  host's daemon, which would then hold a working credential for a seat here). */
export function seatCredentialHeaders(): Record<string, string> {
  const credential = process.env[SEAT_CREDENTIAL_ENV]?.trim();
  return credential ? { [SEAT_CREDENTIAL_HEADER]: credential } : {};
}

/** The header carrying the caller's seat identity, derived ONCE at the transport chokepoint. */
export const SENDER_IDENTITY_HEADER = "X-OpenRig-Session";

/**
 * P18 sender-provenance — derive the caller's identity from the seat ENV (never a request-body
 * claim). Routes that record authorship into the channel of record read ONLY this header, so a
 * buggy/stale caller cannot write false history by fat-fingering or stale-copying a body field.
 * Absent env ⇒ no header ⇒ the daemon DELIVERS and labels the write `claimed:v1` (P18 deliver-and-label;
 * a write with no actor at all is 400 actor_required — parameter completeness, not a refusal). One
 * chokepoint: `DaemonClient.fetch` stamps this on every request; callers never set it by hand.
 */
export function senderIdentityHeaders(originSelfHostId?: string): Record<string, string> {
  const session = readOpenRigEnv("OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME")?.trim();
  if (!session) return {};
  // Preserve qualified senders; append only a locally derived instance id.
  const value =
    originSelfHostId && originSelfHostId.length > 0 && session.split("@").length < 3
      ? `${session}@${originSelfHostId}`
      : session;
  return { [SENDER_IDENTITY_HEADER]: value };
}

/** Construct registered remote clients with the origin derived from this instance's durable store. */
export function remoteDaemonClient(
  clientFactory: (baseUrl: string) => DaemonClient,
  url: string,
  originSelfHostId?: string,
): DaemonClient {
  const client = clientFactory(url);
  client.originSelfHostId = originSelfHostId;
  client.remoteTarget = true;
  return client;
}

/** Whether request headers already name an Authorization (any case). No cli/tui src supplies one since workspaces-06u5; a caller that
 *  does keeps it unchanged, and it goes only over a verified connection (below). */
function hasAuthorizationHeader(headers: RequestInit["headers"]): boolean {
  if (!headers) return false;
  if (headers instanceof Headers) return headers.has("authorization");
  return new Headers(headers).has("authorization");
}

/** The OS code behind a failed connection (`EPERM`, `ECONNREFUSED`, …) when Node exposes one.
 *  `fetch` reports every connection failure as "fetch failed" and keeps the code on `cause`. */
export function connectionErrorCode(err: unknown): string | undefined {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null | undefined;
  // The inner refusal sent nothing on that hop, but an earlier redirected request already went out.
  if (e?.code === "ERR_CREDENTIAL_REDIRECT_UNKNOWN") return e.code;
  const code = e?.cause?.code ?? e?.code;
  return typeof code === "string" && code ? code : undefined;
}

/**
 * Connection failures that prove the request never reached the daemon: refused, the name did not resolve, no local address,
 * the connect itself timed out, or the URL was invalid. Codes the kernel can also report on a socket that already sent the
 * request (route loss, an interface going down, a firewall change mid-flow: EHOSTUNREACH, ENETUNREACH, EHOSTDOWN, ENETDOWN,
 * EPERM, EACCES) are left out, so they read as an unknown outcome; so does a reset, a closed socket, or no cause at all.
 * One rule for every write: the local client (workspaces-o9o.169) and the remote host ops (remote-host-ops.ts) both read it.
 */
const NOT_SENT_CAUSES = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EADDRNOTAVAIL", "UND_ERR_CONNECT_TIMEOUT", "ERR_INVALID_URL", "ERR_CREDENTIAL_OWNER_UNVERIFIED",
]);

/** fetch itself refuses a port on its bad-port list before opening any connection, with no OS code: `cause.message` is
 *  "bad port" (measured on Node 22 undici: ports 1 and 9). Nothing was sent. */
function fetchRefusedBadPort(err: unknown): boolean {
  const cause = (err as { cause?: { message?: unknown } } | null | undefined)?.cause;
  return cause?.message === "bad port";
}

/** True only when the cause proves the request was never sent (see NOT_SENT_CAUSES). */
export function connectionProvablyNotSent(causeCode: string | undefined): boolean {
  return causeCode !== undefined && NOT_SENT_CAUSES.has(causeCode);
}

/** The one rule for a raw fetch failure (workspaces-o9o.169): true only when it proves the request was never sent, by its OS
 *  cause (NOT_SENT_CAUSES) or by fetch's own bad-port refusal, which carries no OS code. The client and every raw writer
 *  (host pairing, startup proof) read it, so no wrapper can call a known no-send UNKNOWN. */
export function requestProvablyNotSent(err: unknown): boolean {
  return connectionProvablyNotSent(connectionErrorCode(err)) || fetchRefusedBadPort(err);
}

/** True when this request writes: any method but GET and HEAD, unless its route is one of the daemon's read-only POST routes
 *  (workspaces-o9o.169; the list is the daemon's own, domain/read-only-post-routes.ts, imported so it cannot drift: workspaces-annq
 *  review F2). Matched exactly on the path, the query string aside. */
function requestWrites(method: string, path: string): boolean {
  if (method === "GET" || method === "HEAD") return false;
  const route = path.split("?")[0] ?? path;
  return !READ_ONLY_POST_ROUTES.includes(route);
}

export class DaemonConnectionError extends Error {
  /** A write caller cannot infer nondelivery from losing the response. Set by DaemonClient for every write (any method
   *  but GET and HEAD) whose failure does not prove the request was never sent (workspaces-o9o.169). */
  writeOutcome?: "unknown";
  /** The exact command that re-reads what this write changes, when the caller knows it (`rig queue show <id>`). */
  recheck?: string;
  /** Set by DaemonClient, whatever the method, when the failure proves the request was never sent (requestProvablyNotSent):
   *  a wrapper reads this, never the cause code alone (fetch's bad-port refusal has none). */
  provablyNotSent?: true;
  /** #275: the OS cause, so a connection this machine blocked is not rendered as a stopped daemon. */
  causeCode?: string;

  constructor(message: string, causeCode?: string) {
    super(message);
    this.name = "DaemonConnectionError";
    if (causeCode) this.causeCode = causeCode;
  }
}

/**
 * Slow-response: the request reached its bound without a reply. A SUBCLASS of
 * DaemonConnectionError so existing callers still catch it, but distinguishable
 * so the CLI can render "slow, not stopped" instead of daemon-down language.
 */
export class DaemonTimeoutError extends DaemonConnectionError {
  constructor(message: string, causeCode?: string) {
    super(message, causeCode);
    this.name = "DaemonTimeoutError";
  }
}

/**
 * workspaces-vgjv: bounded budget for the uncredentialed `/healthz` diagnostic probe run after
 * socket-owner verification fails with a stall-compatible reason (`no-matching-socket` or `inspection-timeout`).
 */
export const STALLED_DAEMON_HEALTH_PROBE_TIMEOUT_MS = 1_000;

/** Only these two ownership-verification refusal reasons can be caused by a stalled daemon or saturated host. */
export const STALL_COMPATIBLE_OWNERSHIP_REASONS: ReadonlySet<WithheldReason> = new Set([
  "no-matching-socket",
  "inspection-timeout",
]);

export function isStallCompatibleOwnershipReason(reason: WithheldReason): boolean {
  return STALL_COMPATIBLE_OWNERSHIP_REASONS.has(reason);
}

/** True when a DaemonConnectionError / DaemonTimeoutError cannot rule out that the request reached the daemon. */
export function transportErrorMayHaveArrived(err: DaemonConnectionError): boolean {
  if (err.provablyNotSent) return false;
  return err instanceof DaemonTimeoutError || err.writeOutcome === "unknown";
}

/**
 * Bad-response: the daemon replied, but the body could not be read or parsed as JSON
 * (truncated / unparseable / non-JSON — a real symptom under daemon saturation).
 * DISTINCT from a stopped or unreachable daemon: the request WAS delivered and
 * the outcome is unknown, so this must never render as daemon-not-running.
 */
export class DaemonResponseError extends Error {
  readonly status: number;
  readonly bodySnippet: string;
  constructor(status: number, body: string) {
    super(`The daemon returned an unreadable response (HTTP ${String(status)}).`);
    this.name = "DaemonResponseError";
    this.status = status;
    this.bodySnippet = body.slice(0, 200);
  }
}

export interface DaemonResponse<T = unknown> {
  status: number;
  data: T;
}

/**
 * Issue #425: wrap bare IPv6 literals in brackets for URL hosts. `::1` must
 * render as `[::1]` — `http://::1:7433` never parses in fetch. Hostnames,
 * IPv4, and already-bracketed literals pass through unchanged.
 */
export function formatDaemonHostForUrl(host: string): string {
  const trimmed = host.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) return trimmed;
  return trimmed.includes(":") ? `[${trimmed}]` : trimmed;
}

interface DaemonRequestOptions {
  timeoutMs?: number;
  /** Caller cancellation applies to the request and its finite response body. */
  signal?: AbortSignal;
  /** Per-call header overrides. */
  headers?: Record<string, string>;
}

interface DaemonClientOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** The addresses this home's daemon serves beyond loopback (a test passes them; production reads this host's interfaces and this
   *  home's daemon.json: homeDaemonAddresses). */
  homeAddresses?: HomeDaemonAddresses;
  connectionOwnership?: ConnectionOwnership;
  /** A caller-supplied transport protector must enforce ownership before forwarding credentials. */
  protectFetch?: (transport: typeof fetch, ownership: ConnectionOwnership) => typeof fetch;
  /** Redirect policy for daemon requests (defaults to guidedRedirectPolicy; null disables policy for health probes). */
  redirectPolicy?: RedirectPolicy | null;
  /** Optional bounded owner-verification retry budget override (clamped to the domain ceiling). */
  ownerVerificationBudgetMs?: number;
  /** Skip P18 sender-identity header stamping and its /healthz locality probe on routes that do not read X-OpenRig-Session. */
  skipIdentityHeaders?: boolean;
}

/** The endpoints this home's daemon serves beyond loopback: this host's tailnet address and the host its daemon.json records, on the port
 *  daemon.json records (every listener shares it). */
export function homeDaemonAddresses(): HomeDaemonAddresses {
  const tailnetAddress = tailnetAddressAmong(Object.values(networkInterfaces()).flatMap((addrs) => addrs ?? []));
  const recorded = localDaemonUrl();
  let recordedHost: string | null = null;
  let port: number | null = null;
  if (recorded) {
    try {
      const url = new URL(recorded);
      recordedHost = url.hostname || null;
      port = url.port ? Number(url.port) : url.protocol === "http:" ? 80 : null; // the URL parser drops a default port
    } catch {
      recordedHost = null;
      port = null;
    }
  }
  return { tailnetAddress, recordedHost, port };
}

/** workspaces-8m9u: a fetch bound to one DaemonClient's daemon (DaemonClient.homeFetch). */
export type HomeFetch = typeof fetch;

/** Routing state published by daemon start, not a health check or sibling-home discovery. */
/** A refused daemon.json is said once per process (stderr), not on every client. */
let daemonStateRefusalSaid = false;

export function localDaemonUrl(): string | undefined {
  // Resolve at construction time: embedders may change OPENRIG_HOME after import.
  // workspaces-o9o.160: daemon.json chooses which daemon is asked and where a seat credential is sent, so it is read under the credential rule: a link or
  // another user's file is not used (said once); group/other write on our own file is narrowed. Absent: no recorded endpoint.
  const read = readOwnFile(path.join(getOpenRigHome(), "daemon.json"), DAEMON_STATE_POLICY);
  if (!read.ok) {
    if (read.problem !== "missing" && !daemonStateRefusalSaid) {
      daemonStateRefusalSaid = true;
      process.stderr.write(`rig: not using the recorded daemon address: ${read.message}\n`);
    }
    return undefined;
  }
  try {
    const state: unknown = JSON.parse(read.content);
    if (!state || typeof state !== "object") return undefined;
    const { pid, port, host } = state as { pid?: unknown; port?: unknown; host?: unknown };
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0
      || typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535
      || (host !== undefined && (typeof host !== "string" || !host.trim()))) return undefined;
    // A stale PID must not redirect reads or writes to another configured daemon.
    // Keep the recorded endpoint; the request decides reachability, even after exit.
    return `http://${formatDaemonHostForUrl(host ?? "127.0.0.1")}:${String(port)}`;
  } catch {
    return undefined;
  }
}

/**
 * workspaces-06u5 F2: an OPENRIG_URL as this home means it, for a client that read the variable itself (the TUI): a pre-upgrade
 * seat's loopback address on this home's daemon port is that daemon's endpoint; another loopback address is refused with the cause
 * and what to do; any other address is returned as given.
 */
export function resolveExplicitDaemonUrl(given: string): { url: string } | { refusal: string } {
  const home = resolveHomeDaemon({ explicitUrl: given, recordedUrl: isLoopbackDaemonUrl(given) ? localDaemonUrl() : undefined });
  if (home.kind === "none") return { refusal: `${home.reason} ${home.action ?? NO_HOME_DAEMON_ACTION}` };
  return { url: home.kind === "configured" ? `http://${formatDaemonHostForUrl(home.host)}:${String(home.port)}` : home.url };
}

/** The endpoint this home's client would dial, or null when the home names none. */
export function homeDaemonClientUrl(): string | null {
  const home = resolveHomeDaemon({ recordedUrl: localDaemonUrl() });
  return home.kind === "none" ? null
    : home.kind === "configured" ? `http://${formatDaemonHostForUrl(home.host)}:${String(home.port)}` : home.url;
}

export class DaemonClient {
  readonly baseUrl: string;
  private fetchImpl: typeof fetch = fetch;
  private timeoutMs = 5_000;
  private explicitTimeout = false;
  private ownerVerificationBudgetMs?: number | undefined;
  /** Set by remoteDaemonClient; absent origin is labelled explicitly on remote requests. */
  originSelfHostId?: string | undefined;
  remoteTarget = false;
  private identity?: Promise<Record<string, string>>;
  private originUnknown = false;
  private homeAddresses?: HomeDaemonAddresses | undefined;
  private seatCredentialAllowed?: boolean;
  private connectionOwnership: ConnectionOwnership = localConnectionOwnership;
  private protectFetch?: ((transport: typeof fetch, ownership: ConnectionOwnership) => typeof fetch) | undefined;
  private injectedOwnership = false;
  private redirectPolicy?: RedirectPolicy | undefined;
  private skipIdentityHeaders = false;

  /** workspaces-annq (CoS ruling 2026-11-27), workspaces-8en0, workspaces-p4o6: whether this client's address is one this home's
   *  daemon serves, so the seat's launch credential may go there (seatCredentialMaySendTo). Decided once per client. */
  private mayCarrySeatCredential(): boolean {
    this.seatCredentialAllowed ??= seatCredentialMaySendTo(this.baseUrl, this.homeAddresses ?? homeDaemonAddresses());
    return this.seatCredentialAllowed;
  }

  /**
   * workspaces-8m9u: a fetch for a request whose Response its caller reads itself (a health probe, an SSE stream, doctor's host rows,
   * the TUI's client). Only this client's daemon may be asked: a URL on another origin is refused before anything is sent. Since
   * workspaces-06u5 it adds no token (the daemon trusts the socket address); a request naming its own credential still goes through
   * the verified transport, as the CLI's real fetch (or an injected ownership check) chooses it. Its errors are the transport's own.
   */
  homeFetch(): HomeFetch {
    const origin = new URL(this.baseUrl).origin;
    const guarded = this.fetchImpl === globalThis.fetch || this.injectedOwnership;
    const policy = this.redirectPolicy;
    const transport = !guarded
      ? (policy ? redirectPolicyFetch(this.fetchImpl, policy) : this.fetchImpl)
      : this.protectFetch && this.injectedOwnership
        ? (policy ? redirectPolicyFetch(this.protectFetch(this.fetchImpl, this.connectionOwnership), policy) : this.protectFetch(this.fetchImpl, this.connectionOwnership))
        : verifiedHomeFetch(this.fetchImpl, this.connectionOwnership, policy, this.ownerVerificationBudgetMs);
    return async (input, init = {}) => {
      const target = new URL(typeof input === "string" || input instanceof URL ? input.toString() : input.url);
      if (target.origin !== origin) {
        throw new Error(`DaemonClient.homeFetch: ${target.origin} is not this client's daemon (${origin}); nothing was sent.`);
      }
      return transport(target.toString(), { ...init, method: (init.method ?? "GET").toUpperCase() });
    };
  }

  private async identityHeaders(): Promise<Record<string, string>> {
    const localHeaders = senderIdentityHeaders();
    const session = localHeaders[SENDER_IDENTITY_HEADER];
    if (!session || session.split("@").length >= 3) return localHeaders;
    const directTarget = readOpenRigEnv("OPENRIG_URL", "RIGGED_URL");
    if (!this.remoteTarget && !directTarget) return localHeaders;
    const origin = this.originSelfHostId ?? readLocalOrigin();
    if (!origin) {
      this.originUnknown = true;
      return { ...localHeaders, "X-OpenRig-Origin-Unknown": "true" };
    }
    if (!this.remoteTarget) {
      // Loopback may be a forwarded endpoint. Only matching instance identity proves locality.
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const target = await Promise.race([
          (async () => {
            // workspaces-06u5 + workspaces-095g (ob79.12 O1): /healthz needs no token and never follows redirects
            // when proving loopback locality, so a redirected endpoint cannot supply selfHostId as local identity.
            const res = await this.fetchImpl(`${this.baseUrl.replace(/\/+$/, "")}/healthz`, { signal: controller.signal, redirect: "manual" });
            if (!res.ok) {
              void res.body?.cancel().catch(() => { /* ignore body cancel rejection */ });
              return undefined;
            }
            return (await res.json() as { selfHostId?: unknown }).selfHostId;
          })(),
          new Promise<undefined>(resolve => { timer = setTimeout(() => { resolve(undefined); }, Math.min(this.timeoutMs, 1000)); }),
        ]);
        if (target === origin) return localHeaders;
      } catch { /* Unproved locality: carry the known origin, never the endpoint's identity. */ }
      finally { clearTimeout(timer); controller.abort(); }
    }
    return senderIdentityHeaders(origin);
  }

  constructor(baseUrl?: string, options?: DaemonClientOptions) {
    if (baseUrl) {
      this.baseUrl = baseUrl;
    } else {
      // workspaces-o9o.181: the one resolver says which daemon this home means: OPENRIG_URL, then this home's recorded
      // endpoint (--port/--host can differ from configured startup defaults), then its configured target. A non-default
      // home that names none of them gets the no-daemon address, never the built-in default.
      this.baseUrl = homeDaemonClientUrl() ?? NO_HOME_DAEMON_URL;
    }

    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.explicitTimeout = options?.timeoutMs !== undefined;
    this.timeoutMs = options?.timeoutMs ?? 5_000;
    this.ownerVerificationBudgetMs = options?.ownerVerificationBudgetMs;
    this.homeAddresses = options?.homeAddresses;
    this.connectionOwnership = options?.connectionOwnership ?? localConnectionOwnership;
    this.injectedOwnership = options?.connectionOwnership !== undefined;
    this.protectFetch = options?.protectFetch;
    this.redirectPolicy = options?.redirectPolicy === null ? undefined : (options?.redirectPolicy ?? guidedRedirectPolicy);
    this.skipIdentityHeaders = options?.skipIdentityHeaders === true;
  }

  async get<T = unknown>(path: string, options?: DaemonRequestOptions): Promise<DaemonResponse<T>> {
    return this.requestJson<T>(path, { method: "GET" }, options);
  }

  async getText(path: string, options?: DaemonRequestOptions): Promise<DaemonResponse<string>> {
    return this.requestText(path, { method: "GET" }, options);
  }

  async post<T = unknown>(path: string, body?: unknown, options?: DaemonRequestOptions): Promise<DaemonResponse<T>> {
    const encoded = body !== undefined ? JSON.stringify(body) : undefined;
    return this.requestJson<T>(path, {
      method: "POST",
      ...(body !== undefined ? { headers: { "Content-Type": "application/json" } } : {}),
      ...(encoded !== undefined ? { body: encoded } : {}),
    }, options);
  }

  async postText<T = unknown>(path: string, text: string, contentType = "text/yaml", extraHeaders?: Record<string, string>, options?: DaemonRequestOptions): Promise<DaemonResponse<T>> {
    return this.requestJson<T>(path, {
      method: "POST",
      headers: { "Content-Type": contentType, ...extraHeaders },
      body: text,
    }, options);
  }

  async postExpectText(path: string, body?: unknown, options?: DaemonRequestOptions): Promise<DaemonResponse<string>> {
    const encoded = body !== undefined ? JSON.stringify(body) : undefined;
    return this.requestText(path, {
      method: "POST",
      ...(body !== undefined ? { headers: { "Content-Type": "application/json" } } : {}),
      ...(encoded !== undefined ? { body: encoded } : {}),
    }, options);
  }

  async delete<T = unknown>(path: string, options?: DaemonRequestOptions): Promise<DaemonResponse<T>> {
    return this.requestJson<T>(path, {
      method: "DELETE",
      ...(options?.headers !== undefined ? { headers: options.headers } : {}),
    }, options);
  }

  async put<T = unknown>(path: string, body?: unknown, options?: DaemonRequestOptions): Promise<DaemonResponse<T>> {
    const baseHeaders: Record<string, string> = body !== undefined ? { "Content-Type": "application/json" } : {};
    const headers = { ...baseHeaders, ...(options?.headers ?? {}) };
    const encoded = body !== undefined ? JSON.stringify(body) : undefined;
    return this.requestJson<T>(path, {
      method: "PUT",
      headers,
      ...(encoded !== undefined ? { body: encoded } : {}),
    }, options);
  }

  private async fetch(path: string, init: RequestInit, options?: DaemonRequestOptions, consumeResponse?: (response: Response) => Promise<void>): Promise<Response> {
    // workspaces-o9o.181: this home names no daemon. Refuse before anything is sent (so no write outcome is in doubt).
    if (this.baseUrl === NO_HOME_DAEMON_URL) {
      // workspaces-o9o.181 with o9o.169: refused before any send, so it carries the never-sent flag every wrapper reads.
      // workspaces-06u5 F2: the reason is the one the resolver gave this client (a home that names no daemon, or a loopback
      // OPENRIG_URL the tailnet-only daemon does not answer), with its own action.
      const home = resolveHomeDaemon({ recordedUrl: localDaemonUrl() });
      const reason = home.kind === "none" ? home.reason : homeWithoutDaemonAddress() ?? "This OPENRIG_HOME names no daemon.";
      const action = home.kind === "none" && home.action ? home.action : NO_HOME_DAEMON_ACTION;
      const refusal = new DaemonConnectionError(`${reason.replace(/ Nothing was sent\.$/, "")} Nothing was sent. ${action}`);
      refusal.provablyNotSent = true;
      throw refusal;
    }
    const callerSpecifiedTimeout = options?.timeoutMs !== undefined || this.explicitTimeout;
    let timeoutMs = options?.timeoutMs ?? this.timeoutMs;
    if (options?.signal) init = { ...init, signal: options.signal };
    const requestHeaders = new Headers(init.headers);
    for (const [key, value] of Object.entries(options?.headers ?? {})) requestHeaders.set(key, value);
    // workspaces-06u5: no terminal token is sent; the daemon trusts the socket address. The seat credential below is the one
    // credential this client adds.
    const loopbackTarget = isLoopbackAddress(new URL(this.baseUrl).hostname);
    // workspaces-8en0: the seat's credential goes only to an address this home's daemon serves, never elsewhere (remoteDaemonClient,
    // another host).
    let seatCredentialAdded = false;
    if (!this.remoteTarget && this.mayCarrySeatCredential()) {
      const seatHeaders = seatCredentialHeaders();
      seatCredentialAdded = SEAT_CREDENTIAL_HEADER in seatHeaders;
      for (const [key, value] of Object.entries(seatHeaders)) requestHeaders.set(key, value);
    }
    // P18 sender-provenance: stamp the seat-derived identity header LAST, so the transport — never a
    // caller-supplied header or a request body — decides the caller identity the channel of record records.
    // Known remote or unproved direct endpoints carry origin; proven local requests remain bare.
    if (!this.skipIdentityHeaders) {
      this.identity ??= this.identityHeaders();
      for (const [key, value] of Object.entries(await this.identity)) requestHeaders.set(key, value);
    }
    init = { ...init, headers: requestHeaders };
    let responseStatus: number | undefined;
    try {
      const requiresOwnershipVerification = hasAuthorizationHeader(init.headers) || new Headers(init.headers).has(SEAT_CREDENTIAL_HEADER);
      let verifyBudgetMs = this.ownerVerificationBudgetMs;
      if (requiresOwnershipVerification) {
        const budgetPlan = ownerVerificationBudgetForClientTimeout(timeoutMs, callerSpecifiedTimeout, this.ownerVerificationBudgetMs);
        timeoutMs = budgetPlan.effectiveTimeoutMs;
        verifyBudgetMs = budgetPlan.verifyBudgetMs;
      }
      // Resolve the long-budget hop before wrapping so >300 s requests use httpFetch under the same redirect policy.
      const hop = fetchForBudget(this.fetchImpl, timeoutMs);
      const policy = this.redirectPolicy;
      let transport = policy ? redirectPolicyFetch(hop, policy) : hop;
      // A caller-supplied Authorization and the seat credential both require a verified local connection.
      if (requiresOwnershipVerification) {
        if (loopbackTarget && this.fetchImpl === globalThis.fetch) {
          transport = verifiedHomeFetch(hop, this.connectionOwnership, policy, verifyBudgetMs);
        } else if (this.fetchImpl === globalThis.fetch || this.injectedOwnership) {
          transport = this.protectFetch && this.injectedOwnership
            ? (policy ? redirectPolicyFetch(this.protectFetch(hop, this.connectionOwnership), policy) : this.protectFetch(hop, this.connectionOwnership))
            : seatCredentialAdded ? verifiedHomeFetch(hop, this.connectionOwnership, policy, verifyBudgetMs)
              : verifiedLocalFetch(hop, this.connectionOwnership, undefined, false, policy, verifyBudgetMs);
        } else {
          if (requiresCredentialProtection(init.method, seatCredentialAdded)) throw new PeerUidUnverifiedError(new URL(this.baseUrl).origin, false, "inspection-unavailable");
          const headers = new Headers(init.headers);
          if (seatCredentialAdded) headers.delete(SEAT_CREDENTIAL_HEADER);
          init = { ...init, headers };
          transport = safeCredentialFetch(hop, undefined, { redirectPolicy: policy, retryBudgetMs: verifyBudgetMs });
        }
      }
      const response = await fetchWithTimeout(
        transport,
        `${this.baseUrl}${path}`,
        init,
        {
          timeoutMs,
          consumeResponse: consumeResponse ? async (response) => {
            responseStatus = response.status;
            await consumeResponse(response);
          } : undefined,
          timeoutMessage: `Request to ${displayHostUrl(this.baseUrl)}${path} timed out after ${String(timeoutMs)}ms`,
        },
      );
      if (response.ok && this.originUnknown) {
        console.error("Origin instance unknown: local durable identity is unavailable; delivery continues with origin-unknown provenance.");
        this.originUnknown = false;
      }
      return response;
    } catch (err) {
      if (err instanceof PeerUidUnverifiedError) {
        throw await this.reclassifyOwnershipRefusal(err, timeoutMs, options?.signal);
      }
      const msg = redactHostUrlInText(err instanceof Error ? err.message : String(err), this.baseUrl);
      // Slow-response (a timed-out request) is a DISTINCT class from no-connect:
      // the daemon may be up but saturated. Surface it as a subclass so callers
      // still catch DaemonConnectionError, but the CLI can say "slow, not stopped".
      if (err instanceof FetchTimeoutError) {
        throw new DaemonTimeoutError(`The OpenRig daemon at ${displayHostUrl(this.baseUrl)} did not respond in time: ${msg}`);
      }
      // Headers prove that the daemon received the request, but not that a write
      // finished. A dropped body must preserve unknown-outcome guidance.
      if (responseStatus !== undefined) throw new DaemonResponseError(responseStatus, "");
      const causeCode = connectionErrorCode(err);
      const failure = new DaemonConnectionError(
        `${causeCode === "ERR_CREDENTIAL_REDIRECT_UNKNOWN" ? "Request outcome unknown" : "Cannot connect to the OpenRig daemon"} at ${displayHostUrl(this.baseUrl)}: ${msg}${causeCode && !msg.includes(causeCode) ? ` (${causeCode})` : ""}`,
        causeCode,
      );
      // workspaces-o9o.169: a write whose request may have reached the daemon has an unknown outcome, never "not delivered".
      const notSent = requestProvablyNotSent(err);
      if (notSent) failure.provablyNotSent = true;
      else if (requestWrites((init.method ?? "GET").toUpperCase(), path)) failure.writeOutcome = "unknown";
      throw failure;
    }
  }

  /**
   * workspaces-vgjv: after `verifiedHomeFetch` / `verifiedLocalFetch` has already failed closed (destroying the
   * socket before sending any credential or HTTP byte), distinguish a stalled or stopped daemon from an ownership
   * mismatch using one bounded, uncredentialed, non-redirecting `GET /healthz` probe.
   *
   * Security invariants:
   * - Runs ONLY for `no-matching-socket` and `inspection-timeout` (every other reason rethrows verbatim with 0 probes).
   * - workspaces-xzed4: a peer proof that never finished is a stall already, with nothing to probe for: it becomes the same
   *   provably-not-sent timeout. A proof that finished and failed, or an unknown credential, is one of the other reasons.
   * - Never carries credentials (no headers) and sets `redirect: "manual"`.
   * - Any HTTP response from `/healthz` (200, 3xx, 4xx, 5xx) proves the daemon is responding, so the original
   *   `PeerUidUnverifiedError` is rethrown unchanged.
   */
  private async reclassifyOwnershipRefusal(
    err: PeerUidUnverifiedError,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<PeerUidUnverifiedError | DaemonTimeoutError | DaemonConnectionError> {
    if (isUnfinishedPeerProof(err.reason)) {
      const what = err.reason === "peer-proof-timeout" ? "did not finish proving its identity in time" : "lost the connection before it finished proving its identity";
      const stalled = new DaemonTimeoutError(
        `The OpenRig daemon at ${displayHostUrl(this.baseUrl)} ${what} (${err.reason}); credential and request were not sent.`,
        err.code,
      );
      stalled.provablyNotSent = true;
      return stalled;
    }
    if (!isStallCompatibleOwnershipReason(err.reason)) return err;
    const probeUrl = `${this.baseUrl.replace(/\/+$/, "")}/healthz`;
    const probeTimeoutMs = Math.max(1, Math.min(STALLED_DAEMON_HEALTH_PROBE_TIMEOUT_MS, timeoutMs));
    try {
      const response = await fetchWithTimeout(
        this.fetchImpl,
        probeUrl,
        { method: "GET", redirect: "manual", ...(signal ? { signal } : {}) },
        {
          timeoutMs: probeTimeoutMs,
          timeoutMessage: `Health probe to ${displayHostUrl(this.baseUrl).replace(/\/+$/, "")}/healthz timed out after ${String(probeTimeoutMs)}ms`,
        },
      );
      void response.body?.cancel().catch(() => { /* ignore body cancel rejection */ });
      return err;
    } catch (probeErr) {
      if (probeErr instanceof FetchTimeoutError) {
        const tried = err.elapsedMs !== undefined ? ` after ${String(err.elapsedMs)}ms` : "";
        const timeout = new DaemonTimeoutError(
          `The OpenRig daemon at ${displayHostUrl(this.baseUrl)} did not respond in time (socket owner verification failed with ${err.reason}${tried} and /healthz timed out after ${String(probeTimeoutMs)}ms); credential and request were not sent.`,
          err.code,
        );
        timeout.provablyNotSent = true;
        return timeout;
      }
      if (connectionErrorCode(probeErr) === "ECONNREFUSED") {
        const refused = new DaemonConnectionError(
          `Cannot connect to the OpenRig daemon at ${displayHostUrl(this.baseUrl)}: connection refused on /healthz after ${err.reason}; credential and request were not sent. (ECONNREFUSED)`,
          "ECONNREFUSED",
        );
        refused.provablyNotSent = true;
        return refused;
      }
      return err;
    }
  }

  private async requestJson<T>(path: string, init: RequestInit, options?: DaemonRequestOptions): Promise<DaemonResponse<T>> {
    let text = "";
    const res = await this.fetch(path, init, options, async (response) => { text = await response.text(); });
    // Read the raw body once, THEN parse — so a truncated / unparseable response
    // (a real symptom under daemon saturation) surfaces as a typed
    // DaemonResponseError carrying the status + a bounded snippet, instead of a
    // raw SyntaxError bubbling to a cryptic (json) or silent (human) CLI exit.
    // A well-formed non-2xx body still parses and returns {status,data}; 204 has none.
    if (res.status === 204) return { status: res.status, data: undefined as T };
    try {
      const data: unknown = JSON.parse(text);
      if (typeof data !== "object" || data === null || Array.isArray(data)) return { status: res.status, data: data as T };
      // A credential the verified transport withheld on the way (a cross-origin redirect) is said on the body.
      const withheldReason = responseWithheldReason(res);
      return { status: res.status, data: (withheldReason ? { ...data, withheld_reason: withheldReason } : data) as T };
    } catch {
      throw new DaemonResponseError(res.status, text);
    }
  }

  private async requestText(path: string, init: RequestInit, options?: DaemonRequestOptions): Promise<DaemonResponse<string>> {
    let data = "";
    const res = await this.fetch(path, init, options, async (response) => { data = await response.text(); });
    return { status: res.status, data };
  }
}
