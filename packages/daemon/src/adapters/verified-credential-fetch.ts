import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { connect, isIP, type Socket } from "node:net";
import { connect as connectTls } from "node:tls";
import { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { localConnectionLocality, localConnectionOwnership } from "./connection-ownership.js";
import {
  isTransientOwnershipReason,
  isUnfinishedPeerProof,
  nextNoMatchingSocketRetryDelayMs,
  normalizeOwnershipRetryBudgetMs,
  remainingInspectionTimeoutMs,
  type ConnectionLocality,
  type ConnectionOwnership,
  type ListenerObservation,
  type WithheldReason,
} from "../domain/connection-ownership.js";
import { setOff } from "../domain/active-occupant.js";
import { isLoopbackAddress } from "../domain/network/loopback-address.js";
import { carriesGuidance } from "../domain/refusal-guidance.js";
import { SEAT_CREDENTIAL_HEADER, SeatCredential } from "../domain/seat-identity/seat-credential.js";
import { PEER_PROOF_PATH, decodePeerProofHttpResponse } from "./peer-proof-http.js";
import {
  PeerProofKey,
  PeerProofNonce,
  peerProofRequest,
  peerProofVerdict,
  peerProofWithheldReason,
  type PeerProofVerdict,
} from "../domain/seat-identity/peer-proof.js";

/** workspaces-9rjou: when the peer has no proof route (404, an older daemon), whether the one-release fallback may trust a loopback
 *  peer without inspecting the socket (the home path's rule since 67046bc71). False: the fallback inspects the socket owner. */
const PEER_PROOF_ABSENT_TRUSTS_LOOPBACK = false;
/** A proof answer is a 64-character hex string in a small JSON object; anything larger is not one. */
const PEER_PROOF_BODY_LIMIT = 4 * 1024;
/** A 401 answered to a request whose credential was withheld on the way, with the reason (workspaces-clkz). */
const withheldResponses: WeakMap<Response, WithheldReason> = new WeakMap();
export function responseWithheldReason(response: Response): WithheldReason | undefined { return withheldResponses.get(response); }

/** Send credentials only after the server side of this very connection is proven to be ours. */
export function verifiedHomeFetch(
  fallback: typeof fetch = fetch,
  ownership: ConnectionOwnership = localConnectionOwnership,
  policy?: RedirectPolicy,
  retryBudgetMs?: number,
): typeof fetch {
  return credentialFetch(fallback, ownership, undefined, true, policy, retryBudgetMs);
}

/** Check local peers while retaining explicitly configured remote destinations. */
export function verifiedLocalFetch(
  fallback: typeof fetch = fetch,
  ownership: ConnectionOwnership = localConnectionOwnership,
  locality: ConnectionLocality = localConnectionLocality,
  trustLoopback = false,
  policy?: RedirectPolicy,
  retryBudgetMs?: number,
): typeof fetch {
  return credentialFetch(fallback, ownership, locality, trustLoopback, policy, retryBudgetMs);
}

/** An opaque injected fetch has no proof about which socket it uses. */
export interface CredentialProtection {
  ownership: ConnectionOwnership;
  protectFetch(transport: typeof fetch, ownership: ConnectionOwnership): typeof fetch;
}

export function safeCredentialFetch(transport: typeof fetch = globalThis.fetch, protection?: CredentialProtection,
  options?: { trustLoopback?: boolean; redirectPolicy?: RedirectPolicy | undefined; retryBudgetMs?: number | undefined }): typeof fetch {
  const optionalField = <T>(value: T): T | undefined => value;
  const ownership = optionalField(protection?.ownership);
  if (protection && ownership && typeof ownership.ownedByCurrentUser === "function" && typeof protection.protectFetch === "function") {
    const protectedFetch = protection.protectFetch(transport, ownership);
    return options?.redirectPolicy ? redirectPolicyFetch(protectedFetch, options.redirectPolicy) : protectedFetch;
  }
  if (transport === globalThis.fetch) return verifiedLocalFetch(transport, localConnectionOwnership, localConnectionLocality, options?.trustLoopback, options?.redirectPolicy, options?.retryBudgetMs);
  return (input, init = {}) => {
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    if (headers.has("authorization") || headers.has(SEAT_CREDENTIAL_HEADER)) return Promise.reject(unverifiedConnection());
    return options?.redirectPolicy ? redirectPolicyFetch(transport, options.redirectPolicy)(input, init) : transport(input, init);
  };
}

/** Bounded retry timing captured on an unverified local socket refusal (workspaces-ng4h). */
export interface OwnershipRetryTiming {
  readonly attempts: number;
  readonly elapsedMs: number;
  readonly budgetMs: number;
  /** workspaces-0xcq: how many attempts ended with each reason. */
  readonly reasonCounts?: Readonly<Partial<Record<WithheldReason, number>>>;
  /** workspaces-0xcq: on a no-matching-socket expiry, who held a listening socket on the peer's port. A diagnostic, never a verdict. */
  readonly listener?: ListenerObservation;
}

/** The refusal's account of the attempts and the listener, for its message (workspaces-0xcq). */
function attemptsDetail(timing: OwnershipRetryTiming | undefined): string {
  if (!timing) return "";
  const counts = timing.reasonCounts ? Object.entries(timing.reasonCounts).map(([reason, n]) => `${reason} ${String(n)}`).join(", ") : "";
  const listener = timing.listener === undefined ? ""
    : timing.listener.kind === "unavailable" ? `; listening socket owner unavailable (${timing.listener.reason})`
    : timing.listener.listeners.length === 0 ? "; no listening socket found on that port"
    : `; listening socket: ${timing.listener.listeners.map((l) => `${l.address}:${String(l.port)} uid ${String(l.uid)}${l.pid === undefined ? "" : ` pid ${String(l.pid)}`}`).join(", ")}`;
  return `${counts ? `; attempts by reason: ${counts}` : ""}${listener}`;
}

/** What to do next, by why the credential was withheld (workspaces-d1og: an ambiguity that outlasted every retry says so). */
function withheldNextStep(reason: WithheldReason): string {
  if (reason === "ambiguous-socket") {
    return "The connection matched more than one socket on every check, so its owner stayed ambiguous: list the established "
      + "sockets on the daemon's port (Linux: ss -tnpe; macOS: lsof -nP -iTCP -sTCP:ESTABLISHED), stop any second process "
      + "holding the same connection, then repeat the command.";
  }
  if (reason === "peer-proof-failed" || reason === "peer-proof-unknown-credential") {
    return `Check which daemon serves that address with ${setOff("rig daemon status")}; if this seat's credential was revoked, it cannot act until its occupant is replaced: from a shell without this seat's credential (the operator's), run ${setOff("rig seat launch <seat> --fresh --stop --reason \"<why>\"")}, which starts a fresh occupant with a new credential.`;
  }
  if (reason === "no-matching-socket" || reason === "inspection-timeout" || isUnfinishedPeerProof(reason)) {
    return `Repeat the command; if it fails again, check that the daemon is responsive with ${setOff("rig daemon status")} and look in its log for a stall at that time.`;
  }
  return "Check the daemon's ownership, its seat credential and local socket inspection permissions.";
}

/** A credential-bearing request was withheld before the unverified peer received it. */
export class PeerUidUnverifiedError extends Error {
  readonly reason: WithheldReason;
  readonly source: string | undefined;
  readonly code = "ERR_CREDENTIAL_OWNER_UNVERIFIED";
  readonly attempts?: number;
  readonly elapsedMs?: number;
  readonly budgetMs?: number;
  /** workspaces-0xcq: the attempts by reason, and on a no-matching-socket expiry the listening socket's owner (diagnostic only). */
  readonly reasonCounts?: Readonly<Partial<Record<WithheldReason, number>>>;
  readonly listener?: ListenerObservation;
  /** workspaces-clkz / workspaces-ng4h: why it was withheld, where the credential came from, and how long verification tried. */
  constructor(
    origin: string,
    afterRedirect = false,
    reason: WithheldReason = "inspection-unavailable",
    source?: string,
    timing?: OwnershipRetryTiming,
  ) {
    const tried = timing
      ? `; tried ${String(timing.attempts)} attempt${timing.attempts === 1 ? "" : "s"} over ${String(timing.elapsedMs)}ms (budget ${String(timing.budgetMs)}ms)`
      : "";
    const detail = `${reason}${source ? `; source: ${source}` : ""}${tried}${attemptsDetail(timing)}`;
    const redirect = afterRedirect ? " An earlier redirect request reached a server; check its outcome before repeating the command." : "";
    // workspaces-0xcq: a bounded run that ended because the daemon's end of the connection never appeared, or because the socket
    // inspection kept timing out, says so. Every other refusal keeps its wording.
    const message = isUnfinishedPeerProof(reason)
      ? `The daemon at ${origin} ${reason === "peer-proof-timeout" ? "did not finish proving its identity in time" : "lost the connection before it finished proving its identity"} (${detail}); it may be busy or restarting. The credential and request were not sent.${redirect} ${withheldNextStep(reason)}`
      : reason === "peer-proof-failed" || reason === "peer-proof-unknown-credential"
      ? `The peer at ${origin} did not prove that it is the daemon that issued this seat's credential (${detail}): it may be another OpenRig instance on that address, or the credential was revoked. The credential and request were not sent.${redirect} ${withheldNextStep(reason)}`
      : reason === "no-matching-socket" && timing
      ? `The daemon at ${origin} did not accept this connection within ${String(Math.round(timing.elapsedMs / 100) / 10)} s (it may be busy); nothing was sent (${detail}).${redirect} ${withheldNextStep(reason)}`
      : reason === "inspection-timeout" && timing
        ? `The socket inspection timed out, so it could not be verified that the daemon at ${origin} runs as this user (${detail}); the credential and request were not sent on this connection.${redirect} ${withheldNextStep(reason)}`
        : `Could not verify that the daemon at ${origin} runs as this user (${detail}), so the credential and request were not sent on this connection.${redirect} ${withheldNextStep(reason)}`;
    super(message);
    this.reason = reason;
    this.source = source;
    this.name = "PeerUidUnverifiedError";
    if (timing) {
      this.attempts = timing.attempts;
      this.elapsedMs = timing.elapsedMs;
      this.budgetMs = timing.budgetMs;
      if (timing.reasonCounts) this.reasonCounts = timing.reasonCounts;
      if (timing.listener) this.listener = timing.listener;
    }
  }
}
function unverifiedConnection(
  origin = "the requested destination",
  reason: WithheldReason = "inspection-unavailable",
  timing?: OwnershipRetryTiming,
): PeerUidUnverifiedError {
  return new PeerUidUnverifiedError(origin, false, reason, undefined, timing);
}

/**
 * The refusal a withheld credential causes, so the caller can say the credential was withheld: a 401 (an older daemon refusing a
 * missing token) or a 403 seat_credential_required (workspaces-06u5: the seat credential is the one credential a client adds). Never the
 * peer-trust gate's 403 outside_tailnet, which no credential changes. The body is read from a clone; the caller's response is untouched.
 */
async function refusesWithheldCredential(response: Response): Promise<boolean> {
  if (response.status === 401) return true;
  if (response.status !== 403) return false;
  const body: unknown = await response.clone().json().catch(() => null);
  return typeof body === "object" && body !== null && "error" in body && body.error === "seat_credential_required";
}

export interface RedirectPolicy { stopAt(response: Response): Promise<boolean> }

const GUIDANCE_INSPECTION_LIMIT = 64 * 1024;
/** Inspect a bounded clone so the eventual caller can still read the response. */
export const guidedRedirectPolicy: RedirectPolicy = {
  async stopAt(response) {
    let clone: Response;
    try { clone = response.clone(); } catch { return false; }
    if (!clone.body) return false;
    const reader = (clone.body as ReadableStream<Uint8Array>).getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > GUIDANCE_INSPECTION_LIMIT) { const ignoreReaderCancelError = (): void => undefined; void reader.cancel().catch(ignoreReaderCancelError); return false; }
        chunks.push(value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      return carriesGuidance(JSON.parse(new TextDecoder().decode(bytes)) as unknown);
    } catch { return false; }
    finally { reader.releaseLock(); }
  },
};

type RedirectHop = (url: URL, options: RequestInit, headers: Headers) => Promise<Response>;

/** Read the outgoing collection once; the loop receives the already-built copy. */
function requestHeaderSource(input: string | URL | Request, init: RequestInit): RequestInit["headers"] {
  return init.headers ?? (input instanceof Request ? input.headers : undefined);
}

/** A raw transport joins the same redirect loop using one manual hop at a time. */
export function redirectPolicyFetch(transport: typeof fetch, policy: RedirectPolicy): typeof fetch {
  return async (input, init = {}) => {
    if (input instanceof Request && input.body !== null && init.body === undefined) throw new TypeError("A protected Request body must be supplied explicitly");
    const source = requestHeaderSource(input, init);
    let firstHop = true;
    return followRedirects(input, init, (url, options, headers) => {
      // Preserve the caller's input and header representation for an injected first hop; subsequent hops use the loop's URL and stripped header set.
      const hopInput = firstHop ? input : url;
      const hopHeaders = firstHop && source !== undefined ? source : headers;
      firstHop = false;
      return transport(hopInput, { ...options, headers: hopHeaders, redirect: "manual" });
    }, transport, new Headers(source), policy);
  };
}

function credentialFetch(fallback: typeof fetch, ownership: ConnectionOwnership, locality?: ConnectionLocality,
  trustLoopback = false, policy?: RedirectPolicy, retryBudgetMs?: number): typeof fetch {
  return async (input, init = {}) => {
    // Preserve the no-policy builder's URL validation and error shape even for uncredentialed calls.
    const initialUrl = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const headers = new Headers(requestHeaderSource(input, init));
    if (!headers.has("authorization") && !headers.has(SEAT_CREDENTIAL_HEADER)) {
      return policy ? redirectPolicyFetch(fallback, policy)(input, init) : fallback(input, init);
    }
    if (input instanceof Request && input.body !== null && init.body === undefined) throw new TypeError("A protected Request body must be supplied explicitly");
    return followRedirects(input, init, (url, options, hopHeaders) =>
      connectedFetch(url, options, hopHeaders, ownership, locality, trustLoopback, retryBudgetMs), fallback, headers, policy, true, initialUrl);
  };
}

async function followRedirects(input: string | URL | Request, init: RequestInit, hop: RedirectHop,
  fallback: typeof fetch, headers: Headers, policy?: RedirectPolicy, credentialed = false, initialUrl?: URL): Promise<Response> {
  let url = initialUrl ?? new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  const signal = init.signal ?? (input instanceof Request ? input.signal : undefined);
  let options: RequestInit = { ...init, method: (init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase() };
  if (signal === undefined) delete options.signal;
  else options.signal = signal;
  const redirect = init.redirect ?? (input instanceof Request ? input.redirect : "follow");
  let stripped = false;
  for (let redirects = 0; ; redirects++) {
    let response: Response;
    try {
      response = stripped ? await fallback(url, { ...options, headers, redirect: "manual" }) : await hop(url, options, new Headers(headers));
    } catch (error) {
      if (redirects > 0 && typeof error === "object" && error !== null && "code" in error && error.code === "ERR_CREDENTIAL_OWNER_UNVERIFIED") {
        throw Object.assign(new Error("Credential destination ownership could not be verified after redirect. An earlier redirect request reached a server; check its outcome before repeating the command.", { cause: error }),
          { code: "ERR_CREDENTIAL_REDIRECT_UNKNOWN" });
      }
      throw error;
    }
    if (stripped && await refusesWithheldCredential(response)) withheldResponses.set(response, "cross-origin-redirect");
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    if (!location || redirect === "manual") return response;
    if (redirect === "error" || redirects >= 20) {
      await response.body?.cancel();
      throw new TypeError("fetch failed: redirect refused");
    }
    if (policy && await policy.stopAt(response)) return response;
    const next = new URL(location, url);
    if (next.origin !== url.origin) {
      for (const name of ["authorization", "proxy-authorization", "cookie", SEAT_CREDENTIAL_HEADER]) headers.delete(name);
    }
    if (response.status === 303 && options.method !== "HEAD"
      || (response.status === 301 || response.status === 302) && options.method === "POST") {
      options = { ...options, method: "GET" };
      delete options.body;
      for (const name of ["content-encoding", "content-language", "content-location", "content-type", "content-length"]) headers.delete(name);
    }
    await response.body?.cancel();
    url = next;
    if (credentialed && !headers.has("authorization") && !headers.has(SEAT_CREDENTIAL_HEADER)) {
      if (!policy) {
        const result = await fallback(url, { ...options, headers });
        if (await refusesWithheldCredential(result)) withheldResponses.set(result, "cross-origin-redirect");
        return result;
      }
      stripped = true;
    }
  }
}

function checkSocketOwnership(
  socket: Socket, host: string, ownership: ConnectionOwnership, locality: ConnectionLocality | undefined, trustLoopback: boolean, timeoutMs?: number,
): { verified: boolean; reason: WithheldReason } {
  const localAddress = socket.localAddress, localPort = socket.localPort;
  const remoteAddress = socket.remoteAddress, remotePort = socket.remotePort;
  if (!localAddress || !localPort || !remoteAddress || !remotePort) {
    return { verified: false, reason: "socket-coordinates-missing" };
  }
  try {
    const connection = { local: { address: localAddress, port: localPort }, peer: { address: remoteAddress, port: remotePort } };
    if (trustLoopback && isLoopbackAddress(host) && isLoopbackAddress(remoteAddress)) return { verified: true, reason: "socket-coordinates-missing" };
    if (locality && !locality.isLocal(connection)) return { verified: true, reason: "socket-coordinates-missing" };
    // ownedByCurrentUser is the port's verdict and stays the authority. When the adapter records that call's
    // InspectionResult (lastInspection), read it without spawning a second OS inspection (e.g. a second macOS lsof).
    // When an adapter has inspect() without lastInspection and a second inspection proves same-user ownership, accept it
    // instead of turning `{ ok: true }` into a false `inspection-unavailable` refusal (workspaces-fz4r).
    if (ownership.ownedByCurrentUser(connection, timeoutMs)) return { verified: true, reason: "socket-coordinates-missing" };
    if (typeof ownership.lastInspection === "function") {
      const recorded = ownership.lastInspection(connection);
      if (recorded) return recorded.ok ? { verified: true, reason: "socket-coordinates-missing" } : { verified: false, reason: recorded.reason };
      return { verified: false, reason: "inspection-unavailable" };
    }
    const result = ownership.inspect?.(connection, timeoutMs);
    if (result?.ok) return { verified: true, reason: "socket-coordinates-missing" };
    return { verified: false, reason: result ? result.reason : "inspection-unavailable" };
  } catch {
    return { verified: false, reason: "inspection-unavailable" };
  }
}

function connectedFetch(
  url: URL,
  init: RequestInit,
  headers: Headers,
  ownership: ConnectionOwnership,
  locality?: ConnectionLocality,
  trustLoopback = false,
  retryBudgetMs?: number,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const signal = init.signal ?? undefined;
    const abortError = (): Error => signal?.reason instanceof Error ? signal.reason : Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
    if (signal?.aborted) { reject(abortError()); return; }
    if (url.protocol !== "http:" && url.protocol !== "https:") { reject(new TypeError("Unsupported protocol")); return; }
    const body = init.body === undefined || init.body === null ? undefined : typeof init.body === "string" ? Buffer.from(init.body)
      : init.body instanceof Uint8Array ? Buffer.from(init.body) : null;
    if (body === null) { reject(new TypeError("verifiedHomeFetch carries a string or byte body only")); return; }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
    const socket = connect({ host, port });
    let request: http.ClientRequest | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const abort = (): void => {
      if (retryTimer !== undefined) { clearTimeout(retryTimer); retryTimer = undefined; }
      socket.destroy();
      request?.destroy();
      reject(abortError());
    };
    signal?.addEventListener("abort", abort, { once: true });
    // While the proof runs, its own request reports a lost connection: nothing was sent yet, which this error could not say.
    let proving = false;
    const connectionFailed = (error: Error): void => { if (!proving) reject(error); };
    socket.once("error", (cause) => { connectionFailed(new TypeError("fetch failed", { cause })); });
    socket.once("connect", () => {
      const finish = (verified: boolean, reason: WithheldReason, timing?: OwnershipRetryTiming, proven?: ProofConnection): void => {
        if (signal?.aborted) { abort(); return; }
        if (socket.destroyed) { reject(new TypeError("fetch failed")); return; }
        if (!verified && locality) { socket.destroy(); signal?.removeEventListener("abort", abort); reject(unverifiedConnection(undefined, reason, timing)); return; }
        if (!verified && (init.method ?? "GET") !== "GET" && (init.method ?? "GET") !== "HEAD") {
          socket.destroy();
          signal?.removeEventListener("abort", abort);
          reject(unverifiedConnection(url.origin, reason, timing));
          return;
        }
        if (!verified) { headers.delete("authorization"); headers.delete(SEAT_CREDENTIAL_HEADER); }
        const send = (connected: Socket, held?: http.Agent): void => {
          if (signal?.aborted) { abort(); return; }
          if (connected.destroyed) { reject(new TypeError("fetch failed")); return; }
          const agent = held ?? (url.protocol === "https:" ? new https.Agent({ keepAlive: false }) : new http.Agent({ keepAlive: false }));
          if (!held) agent.createConnection = () => connected;
          request = (url.protocol === "https:" ? https : http).request(url, { method: init.method ?? "GET", headers: Object.fromEntries(headers.entries()), agent }, (response) => {
            if (held) response.once("close", () => { held.destroy(); });
            const out = new Headers();
            for (const [key, value] of Object.entries(response.headers)) {
              if (Array.isArray(value)) for (const item of value) out.append(key, item);
              else if (value !== undefined) out.append(key, value);
            }
            const status = response.statusCode ?? 0;
            const empty = status === 204 || status === 205 || status === 304 || (init.method ?? "GET") === "HEAD";
            if (empty) response.resume();
            signal?.removeEventListener("abort", abort);
            signal?.addEventListener("abort", () => response.destroy(abortError()), { once: true });
            const encoding = response.headers["content-encoding"]?.trim().toLowerCase();
            const decoder = encoding === "gzip" || encoding === "x-gzip" ? createGunzip()
              : encoding === "deflate" ? createInflate() : encoding === "br" ? createBrotliDecompress() : null;
            const responseBody: unknown = empty ? null : Readable.toWeb(decoder ? response.pipe(decoder) : response);
            if (responseBody !== null && !(responseBody instanceof ReadableStream)) {
              response.destroy();
              reject(new TypeError("fetch failed", { cause: new Error("The response body is not a web stream") }));
              return;
            }
            resolve(new Response(responseBody, { status, statusText: response.statusMessage ?? "", headers: out }));
          });
          request.once("error", (cause) => { reject(new TypeError("fetch failed", { cause })); });
          request.end(body);
        };
        if (proven) send(proven.connected, proven.agent);
        else establish(url, host, socket, reject, send);
      };
      const verifyOwner = (trust: boolean, proven?: ProofConnection): void => {
        verifyOwnershipWithinBudget(socket, host, ownership, locality, trust, retryBudgetMs, {
          aborted: () => signal?.aborted === true,
          onAbort: abort,
          onSocketGone: () => { reject(new TypeError("fetch failed")); },
          setRetryTimer: (timer) => { retryTimer = timer; },
          done: (verified, reason, timing) => { finish(verified, reason, timing, proven); },
        });
      };
      // workspaces-9rjou: a seat credential travels only after the peer on this connection proves it is the daemon that minted it.
      // A request without one (no credential, or a caller's Authorization alone) keeps the owner check below: there is no seat key.
      const credential = SeatCredential.parse(headers.get(SEAT_CREDENTIAL_HEADER));
      if (!credential) { verifyOwner(trustLoopback); return; }
      establish(url, host, socket, connectionFailed, (connected) => {
        const proof = proofConnection(url, connected);
        proving = true;
        requestPeerProof(proof, url, socket, PeerProofKey.fromCredential(credential), normalizeOwnershipRetryBudgetMs(retryBudgetMs), (verdict) => {
          proving = false;
          if (signal?.aborted) { proof.agent.destroy(); abort(); return; }
          if (verdict.kind === "proven") { finish(true, "socket-coordinates-missing", undefined, proof); return; }
          if (verdict.kind === "route-absent") { verifyOwner(PEER_PROOF_ABSENT_TRUSTS_LOOPBACK, proof); return; }
          proof.agent.destroy();
          socket.destroy();
          signal?.removeEventListener("abort", abort);
          reject(unverifiedConnection(url.origin, peerProofWithheldReason(verdict)));
        });
      });
    });
  });
}

/** The connection a proof ran on, held by an agent that never opens another: the credentialed request reuses it or fails. */
interface ProofConnection {
  readonly connected: Socket;
  readonly agent: http.Agent;
}


/** TLS (for https) over the connected socket, then hand on the stream requests are written to. */
function establish(url: URL, host: string, socket: Socket, reject: (error: Error) => void, then: (connected: Socket) => void): void {
  if (url.protocol !== "https:") { then(socket); return; }
  const secure = connectTls({ socket, ...(isIP(host) ? {} : { servername: host }) });
  secure.once("error", (cause) => { reject(new TypeError("fetch failed", { cause })); });
  secure.once("secureConnect", () => { then(secure); });
}

function proofConnection(url: URL, connected: Socket): ProofConnection {
  const options = { keepAlive: true, maxSockets: 1 };
  const agent = url.protocol === "https:" ? new https.Agent(options) : new http.Agent(options);
  let given = false;
  agent.createConnection = (_options, oncreate) => {
    // The proof binds this one connection. A peer that closes it gets no credential on another.
    if (given) { oncreate?.(new Error("the proven connection closed"), connected); return undefined; }
    given = true;
    return connected;
  };
  return { connected, agent };
}

/** A request error with no reply to judge is a lost connection; bytes that are not HTTP are a reply, and a wrong one. */
function proofRequestFailure(error: Error & { code?: unknown }): PeerProofVerdict {
  return typeof error.code === "string" && error.code.startsWith("HPE_") ? { kind: "failed" } : { kind: "unanswered", cause: "connection-lost" };
}

/** Ask the peer, on the proof connection, to answer a fresh nonce within `deadlineMs`; `socket` is the TCP socket whose ends the answer binds. */
function requestPeerProof(proof: ProofConnection, url: URL, socket: Socket, key: PeerProofKey, deadlineMs: number, done: (verdict: PeerProofVerdict) => void): void {
  const { localAddress, localPort, remoteAddress, remotePort } = socket;
  if (!localAddress || !localPort || !remoteAddress || !remotePort) { done({ kind: "unanswered", cause: "connection-lost" }); return; }
  let settled = false;
  const settle = (verdict: PeerProofVerdict): void => { if (!settled) { settled = true; clearTimeout(deadline); done(verdict); } };
  // A deadline, not an idle timer: a peer that sends a byte now and then cannot hold the caller past its budget.
  const deadline = setTimeout(() => { settle({ kind: "unanswered", cause: "timeout" }); }, deadlineMs);
  const ends = { client: { address: localAddress, port: localPort }, server: { address: remoteAddress, port: remotePort } };
  const nonce = PeerProofNonce.fromBytes(randomBytes(32));
  const body = JSON.stringify(peerProofRequest(key, nonce));
  const request = (url.protocol === "https:" ? https : http).request(new URL(PEER_PROOF_PATH, url), {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) },
    agent: proof.agent,
  }, (response) => {
    const chunks: Buffer[] = [];
    let size = 0;
    response.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > PEER_PROOF_BODY_LIMIT) { response.destroy(); settle({ kind: "failed" }); return; }
      chunks.push(chunk);
    });
    response.once("error", (error) => { settle(proofRequestFailure(error)); });
    response.once("end", () => {
      let parsed: unknown;
      try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { parsed = null; }
      settle(peerProofVerdict(decodePeerProofHttpResponse(response.statusCode ?? 0, parsed), key, nonce, ends));
    });
  });
  request.once("error", (error) => { settle(proofRequestFailure(error)); });
  request.end(body);
}

/** The reason most attempts ended with; no-matching-socket wins a tie it is part of, otherwise the final reason does (workspaces-0xcq). */
export function dominantReason(counts: Readonly<Partial<Record<WithheldReason, number>>>, finalReason: WithheldReason): WithheldReason {
  const values: readonly (number | undefined)[] = Object.values(counts);
  const most = Math.max(0, ...values.map((n) => n ?? 0));
  if (most === 0) return finalReason;
  if ((counts["no-matching-socket"] ?? 0) === most) return "no-matching-socket";
  if ((counts[finalReason] ?? 0) === most) return finalReason;
  return TRANSIENT_REASONS.find((reason) => (counts[reason] ?? 0) === most) ?? finalReason;
}
/** The reasons a bounded run retries on (isTransientOwnershipReason), the only ones a transient expiry can count. */
const TRANSIENT_REASONS: readonly WithheldReason[] = ["no-matching-socket", "inspection-timeout", "ambiguous-socket"];

/** How long the credential-free probe waits for its TCP connect, as long as fetch's own connect timeout (workspaces-0xcq review F2). */
export const PROBE_CONNECT_TIMEOUT_MS = 10_000;

/** The diagnostic listener lookup's own bound, so a stalled inspection cannot lengthen a refusal much (workspaces-0xcq). */
const LISTENER_LOOKUP_TIMEOUT_MS = 1_000;

/** What the bounded ownership verification reports back to the connection it runs on. */
interface OwnershipVerificationHooks {
  aborted(): boolean;
  onAbort(): void;
  onSocketGone(): void;
  setRetryTimer(timer: ReturnType<typeof setTimeout> | undefined): void;
  done(verified: boolean, reason: WithheldReason, timing?: OwnershipRetryTiming): void;
}

/**
 * The owner check of one connected socket, with its bounded retry: the one rule for a credentialed request (connectedFetch) and for
 * the credential-free probe (verifyDaemonOwner), so `rig doctor` judges the daemon exactly as `rig send` does (workspaces-0xcq).
 * On macOS under heavy load, `lsof` walks PIDs low-to-high and can scan a low-PID daemon before its starved event loop calls
 * `accept()` (`no-matching-socket`) or exceed one scan timeout (`inspection-timeout`); a socket table read while it changes can list
 * one socket twice (`ambiguous-socket`, workspaces-d1og). Retry only those transient scan misses within a bounded wall-clock backoff
 * budget (workspaces-fz4r, workspaces-ng4h); every other refusal (including `uid-mismatch`) fails closed immediately on attempt 0.
 */
function verifyOwnershipWithinBudget(
  socket: Socket, host: string, ownership: ConnectionOwnership, locality: ConnectionLocality | undefined, trustLoopback: boolean,
  retryBudgetMs: number | undefined, hooks: OwnershipVerificationHooks,
): void {
  const budgetMs = normalizeOwnershipRetryBudgetMs(retryBudgetMs);
  const startedAt = Date.now();
  let attempts = 0;
  let lastReason: WithheldReason = "no-matching-socket";
  const reasonCounts: Partial<Record<WithheldReason, number>> = {};
  const finishUnverified = (finalReason: WithheldReason): void => {
    const elapsedMs = Math.max(0, Date.now() - startedAt);
    // workspaces-0xcq (exec-cos ruling on review F4): a bounded run that ran out on transient misses names the reason most of its attempts
    // ended with, and no-matching-socket on a tie; a run that ended on a non-transient refusal (uid-mismatch, …) keeps that reason.
    const reason = isTransientOwnershipReason(finalReason) ? dominantReason(reasonCounts, finalReason) : finalReason;
    // A diagnostic read once, after the verdict is already "not verified"; its result never changes that verdict.
    let listener: ListenerObservation | undefined;
    if ((reasonCounts["no-matching-socket"] ?? 0) > 0 && typeof ownership.listeners === "function" && socket.remoteAddress && socket.remotePort) {
      try { listener = ownership.listeners({ address: socket.remoteAddress, port: socket.remotePort }, LISTENER_LOOKUP_TIMEOUT_MS); }
      catch { listener = { kind: "unavailable", reason: "listener-lookup-failed" }; }
    }
    hooks.done(false, reason, { attempts, elapsedMs, budgetMs, reasonCounts: { ...reasonCounts }, ...(listener ? { listener } : {}) });
  };
  const verify = (attempt: number): void => {
    hooks.setRetryTimer(undefined);
    if (hooks.aborted()) { hooks.onAbort(); return; }
    if (socket.destroyed) { hooks.onSocketGone(); return; }
    const remainingMs = remainingInspectionTimeoutMs(Date.now() - startedAt, budgetMs);
    if (attempt > 0 && remainingMs <= 0) {
      finishUnverified(lastReason);
      return;
    }
    attempts++;
    const { verified, reason } = checkSocketOwnership(socket, host, ownership, locality, trustLoopback, remainingMs);
    if (verified) {
      hooks.done(true, reason);
      return;
    }
    lastReason = reason;
    reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1;
    if (isTransientOwnershipReason(reason)) {
      const delayMs = nextNoMatchingSocketRetryDelayMs(attempt, Date.now() - startedAt, budgetMs);
      if (delayMs !== null) {
        const timer = setTimeout(() => { verify(attempt + 1); }, delayMs);
        timer.unref();
        hooks.setRetryTimer(timer);
        return;
      }
    }
    finishUnverified(reason);
  };
  verify(0);
}

/**
 * workspaces-0xcq: the owner check `rig send` runs, without a credential and without a request. Connects to `target`, judges the
 * server end of that connection exactly as a credentialed request would (same ownership port, same loopback trust as
 * DaemonClient.homeFetch, same bounded retry), closes it, and resolves when it is ours. An unverified daemon rejects with the same
 * PeerUidUnverifiedError a credentialed request gets, reason and timing included; a failed connection rejects as fetch does.
 * For a caller whose own request carries no credential (rig doctor), so it can report the refusal a seat's send would meet.
 */
export function verifyDaemonOwner(
  target: string | URL, ownership: ConnectionOwnership = localConnectionOwnership, retryBudgetMs?: number, trustLoopback = true,
  connection: { connectTimeoutMs?: number; open?: (host: string, port: number) => Socket } = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    const url = new URL(target);
    if (url.protocol !== "http:" && url.protocol !== "https:") { reject(new TypeError("Unsupported protocol")); return; }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
    const socket = (connection.open ?? ((h, p) => connect({ host: h, port: p })))(host, port);
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    // An address that drops packets must not hold the caller past the connect bound (review F2: 136 s without it).
    let connectTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
      close();
      reject(new TypeError("fetch failed", { cause: Object.assign(new Error(`connect timed out after ${String(connection.connectTimeoutMs ?? PROBE_CONNECT_TIMEOUT_MS)}ms`), { code: "UND_ERR_CONNECT_TIMEOUT" }) }));
    }, connection.connectTimeoutMs ?? PROBE_CONNECT_TIMEOUT_MS);
    connectTimer.unref();
    const close = (): void => {
      if (connectTimer !== undefined) { clearTimeout(connectTimer); connectTimer = undefined; }
      if (retryTimer !== undefined) { clearTimeout(retryTimer); retryTimer = undefined; }
      socket.destroy();
    };
    socket.once("error", (cause) => { close(); reject(new TypeError("fetch failed", { cause })); });
    socket.once("connect", () => {
      if (connectTimer !== undefined) { clearTimeout(connectTimer); connectTimer = undefined; }
      verifyOwnershipWithinBudget(socket, host, ownership, undefined, trustLoopback, retryBudgetMs, {
        aborted: () => false,
        onAbort: (): void => undefined,
        onSocketGone: () => { close(); reject(new TypeError("fetch failed")); },
        setRetryTimer: (timer) => { retryTimer = timer; },
        done: (verified, reason, timing) => {
          close();
          if (verified) resolve();
          else reject(new PeerUidUnverifiedError(url.origin, false, reason, undefined, timing));
        },
      });
    });
  });
}
