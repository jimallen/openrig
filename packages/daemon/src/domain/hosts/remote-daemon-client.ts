// workspaces-o9o.161: the domain's port to another OpenRig daemon over HTTP, in the domain's own words. The domain asks a
// RemoteDaemonClient for one bounded JSON exchange or one verbatim read; the HTTP mechanics (fetch, the single deadline over
// request and body, bounded reads, status classification) live in its adapter, src/adapters/remote-daemon-http.ts, wired in
// startup.ts. workspaces-06u5 (Jim, 2026-12-03: "Trust the tailnet"): no bearer goes out. Another daemon takes a request from a
// tailnet peer without a token, so a host is reached by its URL alone and the client sends no Authorization header.

import type { HttpHostEntry } from "./hosts-registry-reader.js";

/** An answer or refusal from a named remote-host capability. Protocol codes are translated at the edge. */
export type RemoteHostAnswer =
  | { ok: true; payload: unknown }
  | { ok: false; kind: "redirected"; detail: string }
  | { ok: false; kind: "timeout"; phase: "request" | "body"; detail: string; remoteEvidence?: string }
  | { ok: false; kind: "unreachable"; detail: string; remoteEvidence?: string; outcome?: "indeterminate"; tooLarge?: true }
  | { ok: false; kind: "rejected"; reason: "permission-denied" | "not-found" | "conflict" | "bad-request" | "service-unavailable" | "remote-error"; detail: string; remoteEvidence: string };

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

export interface RemoteJsonFailure {
  ok: false;
  kind: RemoteJsonFailureKind;
  /** Response interruption after request delivery cannot settle the operation outcome. */
  outcome?: "indeterminate";
  /** For kind=timeout: whether the deadline fired before headers
   *  ("request") or while reading the body ("body"). */
  phase?: "request" | "body";
  /** HTTP status when headers arrived (including body timeout or network failure). */
  status?: number;
  /** Network error message / remote error text (may be ""). */
  detail: string;
  /** The answer exceeded the caller's `maxBytes` and wasn't read further (kind "network"). */
  tooLarge?: true;
}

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
  | { ok: false; kind: Exclude<RemoteJsonFailureKind, "http">; phase?: "request" | "body"; status?: number; detail: string };

/** The port: another OpenRig daemon, reached over HTTP. Neither method hangs or throws; every outcome is structured. */
export interface RemoteDaemonClient {
  /** One bounded JSON exchange; the single deadline covers request and body. */
  requestJson(host: HttpHostEntry, path: string, request: RemoteJsonRequest): Promise<RemoteJsonResult>;
  /** One bounded GET whose body comes back as text for any origin status (the read-through's verbatim rule). */
  requestRaw(host: HttpHostEntry, path: string, request: RemoteRawRequest): Promise<RemoteRawResult>;
}
