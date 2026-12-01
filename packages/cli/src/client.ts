import { recordMissingToken } from "./daemon-refusal.js";
import fs from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import path from "node:path";
import { getOpenRigHome, readOpenRigEnv } from "./openrig-compat.js";
import { fetchWithTimeout, FetchTimeoutError } from "./fetch-with-timeout.js";
import { readLocalOrigin } from "./local-origin.js";
import { DAEMON_STATE_POLICY, readCredentialFile, readOwnFile, TERMINAL_TOKEN_POLICY } from "@openrig/daemon/credential-file";
import { READ_ONLY_POST_ROUTES } from "@openrig/daemon/read-only-post-routes";
import { homeTokenMaySendTo, isLoopbackAddress, tailnetAddressAmong, type HomeDaemonAddresses } from "@openrig/daemon/terminal-token-destination";
import { responseWithheldReason, verifiedHomeFetch, verifiedLocalFetch } from "./verified-home-fetch.js";
import { decideHomeToken, requiresCredentialProtection, safeCredentialFetch, type HomeTokenLookup, type TokenSource } from "@openrig/daemon/credential-transport";
import { PeerUidUnverifiedError } from "./peer-uid-unverified.js";
import { localConnectionOwnership } from "./adapters/connection-ownership.js";
import type { ConnectionOwnership } from "./connection-ownership.js";
export { responseWithheldReason, verifiedHomeFetch } from "./verified-home-fetch.js";
import { SEAT_CREDENTIAL_ENV, SEAT_CREDENTIAL_HEADER } from "@openrig/daemon/seat-credential";
import { homeWithoutDaemonAddress, NO_HOME_DAEMON_ACTION, NO_HOME_DAEMON_URL, resolveHomeDaemon } from "./home-daemon-address.js";

/** workspaces-8en0: the seat's launch credential (OPENRIG_SEAT_CREDENTIAL, set only in a seat's own environment), as the header its daemon
 *  maps back to the seat. Empty outside a seat. Only DaemonClient sends it, and only to an address this home's daemon serves (never a remote
 *  host's daemon, which would then hold a working credential for a seat here). */
export function seatCredentialHeaders(): Record<string, string> {
  const credential = process.env[SEAT_CREDENTIAL_ENV]?.trim();
  return credential ? { [SEAT_CREDENTIAL_HEADER]: credential } : {};
}

export function terminalAuthHeaders(): Record<string, string> {
  const lookup = resolveTerminalToken();
  return lookup.token ? { Authorization: `Bearer ${lookup.token}` } : {};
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

/** Whether request headers already name an Authorization (any case); the caller's own bearer is never replaced. */
function hasAuthorizationHeader(headers: RequestInit["headers"]): boolean {
  if (!headers) return false;
  if (headers instanceof Headers) return headers.has("authorization");
  return new Headers(headers).has("authorization");
}

/** A refused terminal-token file is said once per process (stderr), not on every request. */
let terminalTokenRefusalSaid = false;

/** A 401 to a write sent without the home token because its file was missing: where the token was looked for (workspaces-clkz). */
const missingTokenByResponse = new WeakMap<Response, { source: TokenSource; tokenPath: string }>();

function resolveTerminalToken(): HomeTokenLookup {
  const env = process.env.OPENRIG_TERMINAL_BEARER_TOKEN?.trim();
  if (env) return { token: env, source: "bearer-env" };
  // workspaces-clkz: with HOME absent (a seat whose environment lost it), the passwd home is where this user's daemon keeps its token.
  const source: TokenSource = process.env.OPENRIG_HOME !== undefined ? "OPENRIG_HOME" : process.env.HOME !== undefined ? "HOME" : "passwd-home";
  const homeDir = process.env.OPENRIG_HOME ?? path.join(process.env.HOME ?? homedir(), ".openrig");
  const tokenPath = path.join(homeDir, "terminal-token");
  // workspaces-o9o.151: read under the credential rule (no link, ours, no group/other bits, capped). A missing file sends no token,
  // as before; a refused one sends none either, and says why once, naming the file and the fix.
  const read = readCredentialFile(tokenPath, TERMINAL_TOKEN_POLICY);
  if (read.ok) {
    const token = read.content.trim();
    return token ? { token, source } : { token: null, reason: "token-file-empty", source, tokenPath };
  }
  if (read.problem !== "missing" && !terminalTokenRefusalSaid) {
    terminalTokenRefusalSaid = true;
    process.stderr.write(`rig: not sending the terminal token: ${read.message}\n`);
  }
  return { token: null, reason: read.problem === "missing" ? "token-file-missing" : "token-file-unreadable", source, tokenPath };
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
  constructor(message: string) {
    super(message);
    this.name = "DaemonTimeoutError";
  }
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
    super(`The daemon returned an unreadable response (HTTP ${status}).`);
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
  /** Per-call header overrides (e.g., `Authorization: Bearer ...`). */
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

/**
 * workspaces-glpc (threat: the home terminal token is never sent to an address that is not loopback, this host's tailnet address, or
 * the host the home daemon.json records, from any CLI or TUI path): the home token for a request that does not go through a
 * DaemonClient (doctor's host-rows fetch, the TUI's client). Decided once for `targetUrl`; the token itself is read on each call.
 */
export function homeTerminalHeaderDecision(targetUrl: string, method?: string, addresses: HomeDaemonAddresses = homeDaemonAddresses()): { headers: Record<string, string>; missing?: { source: TokenSource; tokenPath: string } } {
  if (!homeTokenMaySendTo(targetUrl, addresses)) return { headers: {} };
  const local = isLoopbackAddress(new URL(targetUrl).hostname);
  const decision = decideHomeToken(resolveTerminalToken(), method !== undefined && method !== "GET" && method !== "HEAD");
  if (decision.kind === "refuse") {
    if (local) return { headers: {} };
    throw new PeerUidUnverifiedError(new URL(targetUrl).origin, false, decision.reason, decision.source);
  }
  return decision.kind === "send" ? { headers: { Authorization: `Bearer ${decision.token}` } } : { headers: {}, ...(decision.missing ? { missing: decision.missing } : {}) };
}

export function homeTerminalHeaderSource(targetUrl: string, addresses: HomeDaemonAddresses = homeDaemonAddresses()): ((method?: string) => Record<string, string>) & { takeMissing: () => { source: TokenSource; tokenPath: string } | undefined } {
  let missing: { source: TokenSource; tokenPath: string } | undefined;
  const source = (method?: string) => { const decision = homeTerminalHeaderDecision(targetUrl, method, addresses); missing = decision.missing; return decision.headers; };
  return Object.assign(source, { takeMissing: () => { const value = missing; missing = undefined; return value; } });
}

/** Routing state published by daemon start, not a health check or sibling-home discovery. */
/** A refused daemon.json is said once per process (stderr), not on every client. */
let daemonStateRefusalSaid = false;

export function localDaemonUrl(): string | undefined {
  // Resolve at construction time: embedders may change OPENRIG_HOME after import.
  // workspaces-o9o.160: daemon.json chooses where the terminal token is sent, so it is read under the credential rule: a link or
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
    const state = JSON.parse(read.content);
    if (!state || !Number.isSafeInteger(state.pid) || state.pid <= 0
      || !Number.isInteger(state.port) || state.port < 1 || state.port > 65535
      || (state.host !== undefined && (typeof state.host !== "string" || !state.host.trim()))) return undefined;
    // A stale PID must not redirect reads or writes to another configured daemon.
    // Keep the recorded endpoint; the request decides reachability, even after exit.
    return `http://${formatDaemonHostForUrl(state.host ?? "127.0.0.1")}:${state.port}`;
  } catch {
    return undefined;
  }
}

export class DaemonClient {
  readonly baseUrl: string;
  private fetchImpl: typeof fetch = fetch;
  private timeoutMs = 5_000;
  /** Set by remoteDaemonClient; absent origin is labelled explicitly on remote requests. */
  originSelfHostId?: string;
  remoteTarget = false;
  private identity?: Promise<Record<string, string>>;
  private originUnknown = false;
  private homeAddresses?: HomeDaemonAddresses;
  private homeTokenAllowed?: boolean;
  private connectionOwnership: ConnectionOwnership = localConnectionOwnership;
  private protectFetch?: (transport: typeof fetch, ownership: ConnectionOwnership) => typeof fetch;
  private injectedOwnership = false;

  /** workspaces-annq (CoS ruling 2026-11-27): whether this client's address is one this home's daemon serves, so the home's terminal
   *  token may go there (homeTokenMaySendTo). Decided once per client. */
  private mayCarryHomeToken(): boolean {
    this.homeTokenAllowed ??= homeTokenMaySendTo(this.baseUrl, this.homeAddresses ?? homeDaemonAddresses());
    return this.homeTokenAllowed;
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
            const protectedTransport = !isLoopbackAddress(new URL(this.baseUrl).hostname)
              && this.mayCarryHomeToken() && (this.fetchImpl === globalThis.fetch || this.injectedOwnership);
            const transport = protectedTransport
              ? this.protectFetch && this.injectedOwnership ? this.protectFetch(this.fetchImpl, this.connectionOwnership) : verifiedHomeFetch(this.fetchImpl, this.connectionOwnership)
              : this.fetchImpl;
            const res = await transport(`${this.baseUrl.replace(/\/+$/, "")}/healthz`, { signal: controller.signal, ...(protectedTransport ? { headers: terminalAuthHeaders() } : {}) });
            return res.ok ? (await res.json() as { selfHostId?: unknown }).selfHostId : undefined;
          })(),
          new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), Math.min(this.timeoutMs, 1000)); }),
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
      const home = resolveHomeDaemon({ recordedUrl: localDaemonUrl() });
      this.baseUrl = home.kind === "none"
        ? NO_HOME_DAEMON_URL
        : home.kind === "configured" ? `http://${formatDaemonHostForUrl(home.host)}:${home.port}` : home.url;
    }

    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.timeoutMs = options?.timeoutMs ?? 5_000;
    this.homeAddresses = options?.homeAddresses;
    this.connectionOwnership = options?.connectionOwnership ?? localConnectionOwnership;
    this.injectedOwnership = options?.connectionOwnership !== undefined;
    this.protectFetch = options?.protectFetch;
  }

  async get<T = unknown>(path: string, options?: DaemonRequestOptions): Promise<DaemonResponse<T>> {
    return this.requestJson<T>(path, { method: "GET" }, options);
  }

  async getText(path: string, options?: DaemonRequestOptions): Promise<DaemonResponse<string>> {
    return this.requestText(path, { method: "GET" }, options);
  }

  async post<T = unknown>(path: string, body?: unknown, options?: DaemonRequestOptions): Promise<DaemonResponse<T>> {
    return this.requestJson<T>(path, {
      method: "POST",
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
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
    return this.requestText(path, {
      method: "POST",
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }, options);
  }

  async delete<T = unknown>(path: string, options?: DaemonRequestOptions): Promise<DaemonResponse<T>> {
    return this.requestJson<T>(path, {
      method: "DELETE",
      headers: options?.headers,
    }, options);
  }

  async put<T = unknown>(path: string, body?: unknown, options?: DaemonRequestOptions): Promise<DaemonResponse<T>> {
    const baseHeaders: Record<string, string> = body !== undefined ? { "Content-Type": "application/json" } : {};
    const headers = { ...baseHeaders, ...(options?.headers ?? {}) };
    return this.requestJson<T>(path, {
      method: "PUT",
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }, options);
  }

  private async fetch(path: string, init: RequestInit, options?: DaemonRequestOptions, consumeResponse?: (response: Response) => Promise<void>): Promise<Response> {
    // workspaces-o9o.181: this home names no daemon. Refuse before anything is sent (so no write outcome is in doubt).
    if (this.baseUrl === NO_HOME_DAEMON_URL) {
      // workspaces-o9o.181 with o9o.169: refused before any send, so it carries the never-sent flag every wrapper reads.
      const refusal = new DaemonConnectionError(`${homeWithoutDaemonAddress() ?? "This OPENRIG_HOME names no daemon."} Nothing was sent. ${NO_HOME_DAEMON_ACTION}`);
      refusal.provablyNotSent = true;
      throw refusal;
    }
    const timeoutMs = options?.timeoutMs ?? this.timeoutMs;
    if (options?.signal) init = { ...init, signal: options.signal };
    if (options?.headers) {
      init = { ...init, headers: { ...(init.headers ?? {}), ...options.headers } };
    }
    // workspaces-annq review F1: beyond loopback the daemon refuses any request but GET and HEAD that carries no token it holds, and
    // its terminal-guarded routes (transcripts, transport, messages, compaction, startup, previews) refuse a GET without one too. A
    // client of this home's daemon (not a hosts.yaml remote, whose bearer its caller sets) sends the home's terminal token on EVERY
    // request that names no Authorization of its own, whatever the method or route, so no call site has to know which routes the
    // daemon guards (workspaces-1tob, CoS ruling 2026-11-27: one site forgetting was workspaces-omm9). Only to an address this home's
    // daemon serves (CoS ruling 2026-11-27): a direct OPENRIG_URL or an explicit address naming another host gets no token.
    let homeTokenAdded = false;
    let missingToken: { source: TokenSource; tokenPath: string } | undefined;
    const writes = requestWrites((init.method ?? "GET").toUpperCase(), path);
    const loopbackTarget = isLoopbackAddress(new URL(this.baseUrl).hostname);
    if (!this.remoteTarget && !hasAuthorizationHeader(init.headers) && this.mayCarryHomeToken()) {
      // workspaces-clkz (CoS ruling 2026-11-29T19:04Z): the rule is the domain's decideHomeToken.
      const decision = decideHomeToken(resolveTerminalToken(), writes);
      if (decision.kind === "refuse" && !loopbackTarget) throw new PeerUidUnverifiedError(new URL(this.baseUrl).origin, false, decision.reason, decision.source);
      if (decision.kind === "anonymous") missingToken = decision.missing;
      else if (decision.kind === "send") {
        init = { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${decision.token}` } };
        homeTokenAdded = true;
      }
    }
    // workspaces-8en0: the seat's credential goes where the home token may go, and nowhere else (remoteDaemonClient, another host).
    let seatCredentialAdded = false;
    if (!this.remoteTarget && this.mayCarryHomeToken()) {
      const seatHeaders = seatCredentialHeaders();
      seatCredentialAdded = SEAT_CREDENTIAL_HEADER in seatHeaders;
      init = { ...init, headers: { ...(init.headers ?? {}), ...seatHeaders } };
    }
    // P18 sender-provenance: stamp the seat-derived identity header LAST, so the transport — never a
    // caller-supplied header or a request body — decides the caller identity the channel of record records.
    // Known remote or unproved direct endpoints carry origin; proven local requests remain bare.
    this.identity ??= this.identityHeaders();
    init = { ...init, headers: { ...(init.headers ?? {}), ...await this.identity } };
    let responseStatus: number | undefined;
    try {
      let transport = this.fetchImpl;
      // Both caller bearer and seat credentials require a verified local connection.
      if (hasAuthorizationHeader(init.headers) || new Headers(init.headers).has(SEAT_CREDENTIAL_HEADER)) {
        if (loopbackTarget && this.fetchImpl === globalThis.fetch) {
          transport = verifiedHomeFetch(this.fetchImpl, this.connectionOwnership);
        } else if (this.fetchImpl === globalThis.fetch || this.injectedOwnership) {
          transport = this.protectFetch && this.injectedOwnership
            ? this.protectFetch(this.fetchImpl, this.connectionOwnership)
            : homeTokenAdded || seatCredentialAdded ? verifiedHomeFetch(this.fetchImpl, this.connectionOwnership)
              : verifiedLocalFetch(this.fetchImpl, this.connectionOwnership);
        } else {
          if (requiresCredentialProtection(init.method, homeTokenAdded || seatCredentialAdded)) throw new PeerUidUnverifiedError(new URL(this.baseUrl).origin, false, "inspection-unavailable");
          const headers = new Headers(init.headers);
          if (homeTokenAdded) headers.delete("authorization");
          if (seatCredentialAdded) headers.delete(SEAT_CREDENTIAL_HEADER);
          init = { ...init, headers };
          transport = safeCredentialFetch(this.fetchImpl);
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
          timeoutMessage: `Request to ${this.baseUrl}${path} timed out after ${timeoutMs}ms`,
        },
      );
      if (response.status === 401 && missingToken && writes) missingTokenByResponse.set(response, missingToken);
      if (response.ok && this.originUnknown) {
        console.error("Origin instance unknown: local durable identity is unavailable; delivery continues with origin-unknown provenance.");
        this.originUnknown = false;
      }
      return response;
    } catch (err) {
      if (err instanceof PeerUidUnverifiedError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      // Slow-response (a timed-out request) is a DISTINCT class from no-connect:
      // the daemon may be up but saturated. Surface it as a subclass so callers
      // still catch DaemonConnectionError, but the CLI can say "slow, not stopped".
      if (err instanceof FetchTimeoutError) {
        throw new DaemonTimeoutError(`The OpenRig daemon at ${this.baseUrl} did not respond in time: ${msg}`);
      }
      // Headers prove that the daemon received the request, but not that a write
      // finished. A dropped body must preserve unknown-outcome guidance.
      if (responseStatus !== undefined) throw new DaemonResponseError(responseStatus, "");
      const causeCode = connectionErrorCode(err);
      const failure = new DaemonConnectionError(
        `${causeCode === "ERR_CREDENTIAL_REDIRECT_UNKNOWN" ? "Request outcome unknown" : "Cannot connect to the OpenRig daemon"} at ${this.baseUrl}: ${msg}${causeCode && !msg.includes(causeCode) ? ` (${causeCode})` : ""}`,
        causeCode,
      );
      // workspaces-o9o.169: a write whose request may have reached the daemon has an unknown outcome, never "not delivered".
      const notSent = requestProvablyNotSent(err);
      if (notSent) failure.provablyNotSent = true;
      else if (requestWrites((init.method ?? "GET").toUpperCase(), path)) failure.writeOutcome = "unknown";
      throw failure;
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
      const missingToken = missingTokenByResponse.get(res);
      if (typeof data !== "object" || data === null || Array.isArray(data)) {
        if (!missingToken) return { status: res.status, data: data as T };
        const enriched = { error: data, withheld_reason: "token-file-missing", withheld_token_path: missingToken.tokenPath, withheld_token_source: missingToken.source };
        recordMissingToken(enriched, missingToken);
        return { status: res.status, data: enriched as T };
      }
      const writes = requestWrites((init.method ?? "GET").toUpperCase(), path);
      // A 401 to a write this client sent to a daemon that is not this home's carried no home token: say so (CoS 2026-11-29 15:36Z).
      const nonHome = res.status === 401 && writes && !this.remoteTarget && !this.mayCarryHomeToken()
        && !hasAuthorizationHeader(init.headers) && !hasAuthorizationHeader(options?.headers);
      const withheldReason = responseWithheldReason(res) ?? (nonHome ? "not-eligible-destination" : undefined);
      const enriched = withheldReason ? { ...data, withheld_reason: withheldReason }
        : missingToken ? { ...data, withheld_reason: "token-file-missing", withheld_token_path: missingToken.tokenPath, withheld_token_source: missingToken.source } : data;
      if (missingToken) recordMissingToken(enriched, missingToken);
      return { status: res.status, data: enriched as T };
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
