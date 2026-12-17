import { safeCredentialFetch, type CredentialProtection } from "./verified-credential-fetch.js";
// OPR.0.4.4.15 — the SHARED daemon→daemon HTTP core (arch cell 1, RATIFIED). workspaces-o9o.161: the adapter for the domain's
// RemoteDaemonClient port (src/domain/hosts/remote-daemon-client.ts); moved here from src/domain/hosts, the mechanics unchanged.
//
// Extracted from topology/remote-up-leaf.ts so the P4 aggregation fan-out
// does not mint a second copy of security-adjacent transport code (bounded-abort
// discipline + status classification; since workspaces-06u5 no bearer goes out). The
// up-leaf is now a thin consumer that FORMATS this module's structured
// result into its shipped error strings (its tests byte-preserved).
//
// DEADLINE IS A REQUIRED ARGUMENT (arch sharpening, no module default):
// the up-leaf passes its 120s long-running rig-up budget at ITS call-site;
// the attention aggregator passes its 5s read-class deadline at ITS
// call-site. A buried default would invite the next consumer to silently
// inherit the wrong class.
//
// The G-R2B1-1 discipline is structural here: ONE deadline armed through
// the WHOLE exchange — request AND body parse (2xx or error body). A host
// that sends headers and never finishes the body yields a structured
// timeout, never a hung caller. The body race is explicit against the
// signal (a hand-built/proxied Response is not necessarily wired to the
// controller — no trust in fetch internals).

import type { HttpHostEntry } from "../domain/hosts/hosts-registry-reader.js";
import { displayHostUrl, redactHostUrlInText, transportHostUrl } from "../domain/hosts/host-url-display.js";
import type {
  RemoteDaemonClient, RemoteHostAnswer, RemoteHostOperation,
} from "../domain/hosts/remote-daemon-client.js";
import { USAGE_HOSTS_MAX_BYTES } from "../domain/provider/usage-across-hosts.js";

/** One JSON exchange with another daemon. */
export interface RemoteJsonRequest {
  method: "GET" | "POST";
  body?: unknown;
  /** REQUIRED — the caller names its deadline class explicitly. */
  timeoutMs: number;
  /** P21: extra request headers (e.g. the re-stamped X-OpenRig-Session + X-OpenRig-Relay on a
   *  cross-host forward). Merged AFTER Content-Type so a forwarder's identity re-stamp
   *  is what the remote reads — never the inbound body claim. */
  headers?: Record<string, string> | undefined;
  /** Stop reading an answer larger than this many bytes (a failure, never parsed). Absent: no bound (today's default). */
  maxBytes?: number;
  /** Absent: fetch's default (follow). "manual": a 3xx comes back as the http failure it is, never followed, and its
   *  body isn't read. */
  redirect?: "follow" | "manual" | "error";
}

/** One verbatim GET from another daemon. */
export interface RemoteRawRequest {
  /** REQUIRED — the caller names its deadline class explicitly. */
  timeoutMs: number;
}

export type RemoteJsonFailureKind = "timeout" | "network" | "http";

interface RemoteFailureFacts {
  ok: false;
  /** Response interruption after request delivery cannot settle the operation outcome. */
  outcome?: "indeterminate";
  /** Network error message / remote error text (may be ""). */
  detail: string;
  /** The answer exceeded the caller's `maxBytes` and wasn't read further (kind "network"). */
  tooLarge?: true;
}

type RemoteTimeoutFailure =
  | { kind: "timeout"; phase: "body"; status: number }
  | { kind: "timeout"; phase?: "request"; status?: number };

interface RemoteNetworkFailure { kind: "network"; phase?: "request" | "body"; status?: number }

/** A body timeout or HTTP refusal follows response headers, so it has a status. */
export type RemoteJsonFailure = RemoteFailureFacts & (
  | RemoteTimeoutFailure
  | RemoteNetworkFailure
  | { kind: "http"; phase?: "request" | "body"; status: number }
);

export type RemoteJsonResult = { ok: true; status: number; payload: unknown } | RemoteJsonFailure;

// OPR.0.4.6.MH2 FR-2/FR-7 — the read-through's transport leg. Verbatim
// passthrough means STATUS + CONTENT-TYPE + BODY (arch P3): the origin's own
// 404/500 IS the answer, so unlike remoteJsonRequest this variant returns the
// full body TEXT for EVERY origin status and never collapses error bodies to
// a detail string. Failure kinds stay transport-only (timeout/network)
// — an origin that ANSWERED is always ok:true here. Text-only by design: the
// v1 read allowlist carries JSON endpoints; binary surfaces (proof-asset)
// are deliberately not allowlisted.
export type RemoteRawResult =
  | { ok: true; status: number; contentType: string; bodyText: string }
  | ({ ok: false; detail: string } & (RemoteTimeoutFailure | RemoteNetworkFailure));

/** What the HTTP client needs from the world: fetch (injected for tests; defaults to global fetch) and its credential protection. */
export interface RemoteJsonDeps {
  fetchImpl?: typeof fetch;
  protection?: CredentialProtection;
}

export interface RemoteJsonOptions extends RemoteJsonRequest, RemoteJsonDeps {}

export interface RemoteRawOptions extends RemoteRawRequest, RemoteJsonDeps {}

/** The daemon's own client: the given fetch (a route's test seam) or the global one. What a route or startup.ts hands to the domain. */
export function nodeRemoteDaemonClient(fetchImpl?: typeof fetch, protection?: CredentialProtection): HttpRemoteDaemonClient {
  return new HttpRemoteDaemonClient({ ...(fetchImpl ? { fetchImpl } : {}), ...(protection ? { protection } : {}) });
}

/** The client for one HTTP request: over the fetch a test set on its context as `remoteFetchImpl`, or the global one. The context is
 *  read here, on the adapter side, so no domain code names fetch or the test seam. */
export function contextRemoteDaemonClient(c: { get(key: string): unknown }): HttpRemoteDaemonClient {
  return nodeRemoteDaemonClient(c.get("remoteFetchImpl") as typeof fetch | undefined, c.get("remoteFetchProtection") as CredentialProtection | undefined);
}

/** The port over HTTP: every request goes through remoteJsonRequest / remoteRawRequest with this client's deps. */
export class HttpRemoteDaemonClient implements RemoteDaemonClient {
  private readonly deps: RemoteJsonDeps;
  constructor(deps: RemoteJsonDeps) {
    this.deps = deps;
  }

  /** Translate a named host operation into one bounded HTTP exchange. */
  async exchange(host: HttpHostEntry, operation: RemoteHostOperation): Promise<RemoteHostAnswer> {
    const { path, request } = requestForOperation(operation);
    return remoteHostAnswer(await remoteJsonRequest(host, path, { ...request, ...this.deps }), host, operation);
  }

  requestJson(host: HttpHostEntry, path: string, request: RemoteJsonRequest): Promise<RemoteJsonResult> {
    return remoteJsonRequest(host, path, { ...request, ...this.deps });
  }

  requestRaw(host: HttpHostEntry, path: string, request: RemoteRawRequest): Promise<RemoteRawResult> {
    return remoteRawRequest(host, path, { ...request, ...this.deps });
  }
}

const REMOTE_QUEUE_ITEM_MAX_BYTES = 256 * 1024;

function requestForOperation(operation: RemoteHostOperation): { path: string; request: RemoteJsonRequest } {
  const timeoutMs = operation.deadlineMs;
  switch (operation.kind) {
    case "read-attention": return { path: "/api/queue/list?attention=1", request: { method: "GET", timeoutMs } };
    case "read-composed-rig": return { path: "/api/review/rig", request: { method: "GET", timeoutMs } };
    case "read-provider-status": return { path: "/api/provider/status", request: { method: "GET", timeoutMs, maxBytes: USAGE_HOSTS_MAX_BYTES, redirect: "manual" } };
    case "read-provider-settings": return { path: "/api/config?view=browser", request: { method: "GET", timeoutMs, maxBytes: USAGE_HOSTS_MAX_BYTES, redirect: "manual" } };
    case "refresh-provider-usage": return { path: "/api/provider/usage/refresh", request: { method: "POST", body: { provider: operation.provider }, timeoutMs, maxBytes: USAGE_HOSTS_MAX_BYTES, redirect: "manual" } };
    case "launch-rig": return { path: "/api/up", request: { method: "POST", body: operation.launch, timeoutMs } };
    case "read-far-capability": return { path: "/healthz", request: { method: "GET", timeoutMs } };
    case "read-far-seat": return { path: `/api/messages/takes?seat=${encodeURIComponent(operation.seat)}`, request: { method: "GET", timeoutMs } };
    case "read-far-bound-seat": return { path: `/api/messages/accept-bound?seat=${encodeURIComponent(operation.seat)}`, request: { method: "GET", timeoutMs } };
    case "read-far-row": return { path: `/api/messages/${encodeURIComponent(operation.messageId)}`, request: { method: "GET", timeoutMs } };
    case "accept-far-message": {
      const message = operation.message;
      return { path: operation.bound ? "/api/messages/accept-bound" : "/api/messages/accept", request: { method: "POST", body: {
        id: message.id, seat: message.seat, body: message.text, class: message.messageClass, origin: message.origin,
        ...(message.targetNodeId ? { targetNodeId: message.targetNodeId } : {}),
        ...(message.urgency ? { urgency: message.urgency } : {}),
      }, timeoutMs } };
    }
    case "read-far-queue-item":
      return {
        path: `/api/queue/${encodeURIComponent(operation.qitemId)}`,
        request: { method: "GET", timeoutMs, maxBytes: REMOTE_QUEUE_ITEM_MAX_BYTES, redirect: "manual" },
      };
    case "create-far-queue-item": {
      const item = operation.item;
      return {
        path: "/api/queue/create",
        request: {
          method: "POST",
          body: {
            qitemId: item.qitemId,
            sourceSession: item.sourceSession,
            destinationSession: item.destinationSession,
            body: item.text,
            ...(item.priority !== undefined ? { priority: item.priority } : {}),
            ...(item.tier !== undefined ? { tier: item.tier } : {}),
            ...(item.tags !== undefined ? { tags: [...item.tags] } : {}),
            ...(item.chainOfRecord !== undefined ? { chainOfRecord: [...item.chainOfRecord] } : {}),
            ...(item.handedOffFrom !== undefined ? { handedOffFrom: item.handedOffFrom } : {}),
            ...(item.targetRepo !== undefined ? { targetRepo: item.targetRepo } : {}),
            ...(item.summary !== undefined ? { summary: item.summary } : {}),
            ...(item.evidenceRef !== undefined ? { evidenceRef: item.evidenceRef } : {}),
            ...(item.nudge !== undefined ? { nudge: item.nudge } : {}),
            ...(item.steer === true ? { steer: true } : {}),
          },
          ...(item.originUnknown === true ? { headers: { "x-openrig-origin-unknown": "true" } } : {}),
          timeoutMs,
          maxBytes: REMOTE_QUEUE_ITEM_MAX_BYTES,
          redirect: "manual",
        },
      };
    }
  }
}

/** Render the one caller-facing diagnostic here; the domain sees only named outcomes and opaque text. */
function remoteHostAnswer(result: RemoteJsonResult, host: HttpHostEntry, operation: RemoteHostOperation): RemoteHostAnswer {
  if (result.ok) return { ok: true, payload: result.payload };
  const launchUrl = operation.kind === "launch-rig" ? `${displayHostUrl(host.url).replace(/\/$/, "")}/api/up` : undefined;
  if (result.kind === "timeout") {
    const bodyStalled = result.phase === "body";
    const bodyDetail = result.phase === "body" ? `response headers arrived (HTTP ${String(result.status)}) but ${operation.kind === "launch-rig" ? "the error body" : "the body"} never completed` : "";
    const diagnostic = operation.kind === "launch-rig" && launchUrl !== undefined
      ? `POST ${launchUrl} timed out after ${String(operation.deadlineMs)}ms for host ${host.id}: ${bodyStalled ? bodyDetail : "the remote daemon never settled the request within the rig-up budget"}`
      : operation.kind === "read-attention"
        ? bodyStalled ? `read timed out: ${bodyDetail}` : `read timed out after ${String(operation.deadlineMs)}ms`
      : operation.kind === "read-composed-rig"
        ? bodyStalled ? `fleet read budget exhausted: ${bodyDetail}` : "fleet read budget exhausted before response headers"
      : operation.kind === "read-provider-status" || operation.kind === "read-provider-settings"
        ? bodyStalled ? `read timed out: ${bodyDetail}` : `read timed out after ${String(operation.deadlineMs)} ms`
      : operation.kind === "refresh-provider-usage"
        ? `no answer within ${String(operation.deadlineMs)} ms; the host may still finish its read, and its next served reading will show it`
      : `timeout${result.status === undefined ? "" : ` ${String(result.status)}`}: ${result.detail}`;
    return { ok: false, kind: "timeout", diagnostic };
  }
  if (result.kind === "network") {
    const diagnostic = operation.kind === "launch-rig" && launchUrl !== undefined
      ? `POST ${launchUrl} failed for host ${host.id}: ${result.detail}`
      : operation.kind === "accept-far-message"
        ? `network${result.status === undefined ? "" : ` ${String(result.status)}`}: ${result.detail}`
        : result.detail;
    // workspaces-q0ygw.3.4 (N1): for create-far-queue-item only, a pre-response network error is
    // indeterminate because the far daemon may have already persisted the successor before the
    // connection dropped; marking delivery-indeterminate triggers the durable author wake and safe
    // idempotent re-drive via the deterministic successor id.
    const reason = result.tooLarge
      ? ("answer-too-large" as const)
      : result.outcome === "indeterminate" || operation.kind === "create-far-queue-item"
        ? ("delivery-indeterminate" as const)
        : undefined;
    return { ok: false, kind: "unreachable", diagnostic, ...(reason ? { reason } : {}) };
  }
  const code = result.status;
  const refusesRedirects =
    operation.kind === "read-provider-status" ||
    operation.kind === "read-provider-settings" ||
    operation.kind === "refresh-provider-usage" ||
    operation.kind === "read-far-queue-item" ||
    operation.kind === "create-far-queue-item";
  if (refusesRedirects && code >= 300 && code < 400) return { ok: false, kind: "rejected", reason: "redirect-refused", diagnostic: `redirected (HTTP ${String(code)}); not followed` };
  const reason = operation.kind === "read-far-row" && code === 404 && result.detail === "message_not_found" ? "message-not-found"
    : operation.kind === "accept-far-message" && code === 404 && result.detail.startsWith("seat_unresolved:") ? "seat-unresolved"
    : operation.kind === "accept-far-message" && code === 409 && result.detail.startsWith("seat_not_gated:") ? "seat-not-gated"
    : operation.kind === "accept-far-message" && code === 409 && result.detail.startsWith("target_replaced:") ? "target-replaced"
    : code === 401 || code === 403 ? "permission-denied"
    : code === 404 ? "not-found"
    : code === 409 ? "conflict"
    : code === 400 ? "bad-request"
    : code === 503 ? "service-unavailable"
    : code >= 400 && code < 600 ? "remote-error" : "unexpected-response";
  const diagnostic = operation.kind === "launch-rig"
    ? `remote up on host ${host.id} failed: HTTP ${String(code)}${result.detail ? `: ${result.detail}` : ""}`
    : operation.kind === "read-attention" || operation.kind === "read-composed-rig"
      ? `HTTP ${String(code)}${result.detail ? `: ${result.detail}` : ""}`
      : operation.kind === "read-provider-status" || operation.kind === "read-provider-settings" || operation.kind === "refresh-provider-usage"
        ? `HTTP ${String(code)}`
        : `http ${String(code)}: ${result.detail}`;
  return { ok: false, kind: "rejected", reason, diagnostic };
}

/** One bounded daemon→daemon JSON exchange. The single deadline covers
 *  request + body; every outcome is structured — this function never hangs
 *  and never throws. */
export async function remoteJsonRequest(host: HttpHostEntry, path: string, opts: RemoteJsonOptions): Promise<RemoteJsonResult> {
  const fetchImpl = safeCredentialFetch(opts.fetchImpl ?? fetch, opts.protection);
  const url = `${transportHostUrl(host).replace(/\/$/, "")}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => { controller.abort(); }, opts.timeoutMs);

  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: opts.method,
      headers: {
        ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(opts.headers ?? {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      ...(opts.redirect !== undefined ? { redirect: opts.redirect } : {}),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (controller.signal.aborted) return { ok: false, kind: "timeout", phase: "request", detail: "" };
    return { ok: false, kind: "network", detail: redactHostUrlInText((err as Error).message, host) };
  }

  // A redirect the caller won't follow is classified on its status alone; its body is never read.
  if (opts.redirect === "manual" && res.status >= 300 && res.status < 400) {
    clearTimeout(timer);
    const ignoreBodyCancelError = (): void => undefined;
    await res.body?.cancel().catch(ignoreBodyCancelError);
    return { ok: false, kind: "http", status: res.status, detail: "" };
  }

  // Body parse under the SAME still-armed deadline, raced explicitly.
  const abortRace: Promise<never> = new Promise((_resolve, reject) => {
    const onAbort = () => { reject(new Error("body read aborted")); };
    if (controller.signal.aborted) onAbort();
    else controller.signal.addEventListener("abort", onAbort, { once: true });
  });

  let payload: unknown;
  let bodyTimedOut = false;
  try {
    if (opts.maxBytes === undefined) payload = await Promise.race([res.json(), abortRace]);
    else {
      const text = await Promise.race([readBounded(res, opts.maxBytes), abortRace]);
      if (text === null) {
        return { ok: false, kind: "network", status: res.status, tooLarge: true, detail: `answer larger than ${String(opts.maxBytes)} bytes` };
      }
      payload = JSON.parse(text);
    }
  } catch (err) {
    if (controller.signal.aborted) bodyTimedOut = true;
    else if (!(err instanceof SyntaxError)) {
      return { ok: false, kind: "network", status: res.status, outcome: "indeterminate",
        detail: `Response body could not be read after HTTP ${String(res.status)}; operation outcome is unknown: ${redactHostUrlInText(err instanceof Error ? err.message : String(err), host)}` };
    }
    // Completed non-JSON body: payload stays undefined; status is the honest detail
  } finally {
    clearTimeout(timer);
  }

  if (bodyTimedOut) return { ok: false, kind: "timeout", phase: "body", status: res.status, detail: "" };
  if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status, payload };

  const remoteError = payload && typeof payload === "object" && typeof (payload as { error?: unknown }).error === "string"
    ? (payload as { error: string }).error
    : "";
  return { ok: false, kind: "http", status: res.status, detail: redactHostUrlInText(remoteError, host) };
}

/** The body as text, or null once it passes `maxBytes` (the rest isn't read). */
async function readBounded(res: Response, maxBytes: number): Promise<string | null> {
  const declared = Number(res.headers.get("content-length"));
  const ignoreStreamCancelError = (): void => undefined;
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(ignoreStreamCancelError);
    return null;
  }
  if (!res.body) return "";
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(ignoreStreamCancelError);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** One bounded daemon→daemon GET, body passed through as text for ANY origin
 *  status (arch P3 verbatim rule). Same single-deadline +
 *  explicit body race discipline as remoteJsonRequest; never hangs, never
 *  throws. */
export async function remoteRawRequest(host: HttpHostEntry, path: string, opts: RemoteRawOptions): Promise<RemoteRawResult> {
  const fetchImpl = safeCredentialFetch(opts.fetchImpl ?? fetch, opts.protection);
  const url = `${transportHostUrl(host).replace(/\/$/, "")}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => { controller.abort(); }, opts.timeoutMs);

  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "GET",
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (controller.signal.aborted) return { ok: false, kind: "timeout", phase: "request", detail: "" };
    return { ok: false, kind: "network", detail: redactHostUrlInText((err as Error).message, host) };
  }

  const abortRace: Promise<never> = new Promise((_resolve, reject) => {
    const onAbort = () => { reject(new Error("body read aborted")); };
    if (controller.signal.aborted) onAbort();
    else controller.signal.addEventListener("abort", onAbort, { once: true });
  });

  let bodyText = "";
  let bodyTimedOut = false;
  try {
    bodyText = await Promise.race([res.text(), abortRace]);
  } catch (err) {
    if (controller.signal.aborted) bodyTimedOut = true;
    else return { ok: false, kind: "network", status: res.status,
      detail: `Response body could not be read after HTTP ${String(res.status)}; operation outcome is unknown: ${redactHostUrlInText(err instanceof Error ? err.message : String(err), host)}` };
  } finally {
    clearTimeout(timer);
  }

  if (bodyTimedOut) return { ok: false, kind: "timeout", phase: "body", status: res.status, detail: "" };
  return { ok: true, status: res.status, contentType: res.headers.get("content-type") ?? "application/json", bodyText };
}
