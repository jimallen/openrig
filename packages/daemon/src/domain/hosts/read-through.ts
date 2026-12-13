// OPR.0.4.6.MH2 FR-2 + FR-7 — the general single-host READ-THROUGH.
//
// The read twin of the shipped forward-then-strip write pattern
// (routes/mission-control.ts remote-forward leg): the browser stays
// same-origin against the LOCAL daemon; a `?host=<id>` query param is the
// out-of-band host envelope (MH-1 BR-1 rail — host never rides in a path or
// session identity). The daemon edge consumes the envelope: resolve the
// registry, forward the SAME path (envelope stripped) to the origin daemon
// over the shared daemon-to-daemon transport, and return the origin's response
// VERBATIM — status + content-type + body untouched (arch P3). Origin
// shapes stay the law: no AggregatedPayload wrapping on single-host reads.
//
// READ-ONLY IS ENFORCED HERE, AT THE EDGE (FR-7, arch R2): a non-GET
// request carrying a remote host envelope, or a GET outside the named
// allowlist below, is REFUSED with a structured error naming the MH-3
// boundary and is NEVER forwarded. The UI hiding mutation affordances is
// necessary but not the enforcement.
//
// local / absent host param short-circuits to the existing handler before
// any of this logic runs — the local path is unchanged by construction
// (FR-2 zero-regression negative).
//
// workspaces-o9o.183: this module is the read-through's DOMAIN half and knows no HTTP framework: the edge rule (which requests
// cross, which are refused and how) and the forward use case, over plain values. The middleware that reads a request into these
// values and writes the answer back is src/middleware/host-read-through.ts (the driving side, beside browser-boundary.ts).

import { resolvesToLocalHost } from "./fanout-contract.js";
import { resolveHost, type HostRegistryLoadResult } from "./hosts-registry-reader.js";

// The 5s single-host READ deadline class (matches the shipped aggregate
// read class in attention-aggregator.ts; deadline is a REQUIRED arg on the
// transport by arch ruling — named here, passed explicitly at the call).
export const READ_THROUGH_TIMEOUT_MS = 5_000;

// THE NAMED CLOSED ALLOWLIST (arch P1). One exported constant; additions
// are deliberate cross-review extensions, never drive-by edits — flag arch.
// Grammar: `:seg` matches exactly one non-empty path segment; a trailing
// `/*` matches one-or-more tail segments. v1 = the MVP read screens
// (topology / project / library / dashboard-ps) exactly.
//
// DELIBERATE EXCLUSIONS (recorded, not oversights): /api/queue/* (queue is
// the MH-3 lane — MH-1's queue-negative boundary, read included for now);
// /api/files/* (local FS discovery; the twin derives remote missions from
// the host-keyed slice list instead); /api/slices/:name/proof-asset/*
// (binary — the raw transport is text-only by design);
// /api/specs/library/active-lens (a local operator preference with write
// verbs — its literal segment cannot match `:id/review`'s shape).
// NUANCE (pinned by test): the slices REFRESH write is excluded by the
// METHOD tooth, not by path shape — `:name` matches the literal "refresh",
// so a GET there forwards and the origin resolves it as a slice named
// "refresh" (its own 404, verbatim); the POST can never cross the edge.
export const READ_THROUGH_ALLOWLIST = [
  "/api/rigs/summary",
  "/api/rigs/:rigId/graph",
  "/api/rigs/:rigId/nodes",
  // OPR.0.4.6.MH2 rev1-r2 B2 + arch ruling (qitem-…c5402960): seat detail
  // is the LEAF of the FR-2 hierarchy — same read class as its /nodes
  // sibling. STRICT SEGMENT-SHAPE match only (the arch tooth): the deeper
  // ACTION routes under this prefix (…/:logicalId/<action>)
  // must stay REFUSED — pinned by named negatives.
  "/api/rigs/:rigId/nodes/:logicalId",
  "/api/ps",
  "/api/slices",
  "/api/slices/:name",
  "/api/slices/:name/doc/*",
  "/api/missions/:missionId",
  "/api/specs/library",
  "/api/specs/library/:id/review",
] as const;

export function isReadThroughPath(path: string): boolean {
  const parts = path.split("/").filter((s) => s !== "");
  return READ_THROUGH_ALLOWLIST.some((pattern) => {
    const pat = pattern.split("/").filter((s) => s !== "");
    const tailWild = pat[pat.length - 1] === "*";
    const fixed = tailWild ? pat.slice(0, -1) : pat;
    if (tailWild ? parts.length <= fixed.length : parts.length !== fixed.length) return false;
    return fixed.every((seg, i) => (seg.startsWith(":") ? parts[i] !== "" : seg === parts[i]));
  });
}

/** A request at the edge, as the read-through rule sees it. */
export interface ReadThroughRequest {
  method: string;
  /** The path, without the query. */
  path: string;
  /** Query parameters, with the host envelope still present. */
  query: string;
  /** The `?host=` envelope, undefined when absent. */
  hostParam: string | undefined;
  /** This daemon's own self-host id (51-09 incr 2), null before it is published. */
  selfHostId: string | null;
}

/** What the edge does with a request: serve it here, refuse it (never forwarded), or forward it to `hostId`. */
export type ReadThroughDecision =
  | { kind: "local" }
  | { kind: "refuse"; reason: "cross-host-write" | "path-not-allowed"; hostId: string; path: string; method: string }
  | { kind: "forward"; hostId: string };

/** The FR-7 edge rule, in order: local or absent host -> local; a non-GET -> 405; a GET outside the allowlist -> 403; else forward. */
export function decideReadThrough(req: Pick<ReadThroughRequest, "method" | "path" | "hostParam" | "selfHostId">): ReadThroughDecision {
  // local / absent host param short-circuits to the existing handler. 51-09
  // incr 2: the daemon's OWN self-host id resolves home too (a distinct
  // spelling from the 'local' sentinel, not an overload) — so a read
  // addressed to this host's own id is served locally, never dialed out.
  if (req.hostParam === undefined || resolvesToLocalHost(req.hostParam, req.selfHostId)) return { kind: "local" };
  const hostId = req.hostParam;
  const path = req.path;
  if (req.method !== "GET") {
    // FR-7 tooth 1: a mutating request never crosses the edge.
    return { kind: "refuse", reason: "cross-host-write", hostId, path, method: req.method };
  }
  if (!isReadThroughPath(path)) {
    // FR-7 tooth 2: reads outside the named closed set never cross either.
    return { kind: "refuse", reason: "path-not-allowed", hostId, path, method: req.method };
  }
  return { kind: "forward", hostId };
}

/** An immutable domain plan: the chosen host and request target, with no host base URL or credentials. */
export class ReadThroughForwardPlan {
  readonly hostId: string;
  readonly path: string;
  readonly query: string;
  constructor(hostId: string, path: string, query: string) {
    this.hostId = hostId;
    this.path = path;
    this.query = query;
    Object.freeze(this);
  }
}

export type ReadThroughPlanResult =
  | { kind: "ready"; plan: ReadThroughForwardPlan }
  | { kind: "refused"; reason: "registry" | "unknown-host" | "unsupported-transport"; detail: string };

/** Resolve the host and strip every host envelope before the HTTP adapter sends anything. */
export function planForwardReadThrough(hostId: string, req: Pick<ReadThroughRequest, "path" | "query">, reg: HostRegistryLoadResult): ReadThroughPlanResult {
  // Arch P2 leg 1: registry-validated BEFORE any dial — an unknown id is a
  // structured error, never a blind network attempt.
  if (!reg.ok) return { kind: "refused", reason: "registry", detail: reg.error };
  const resolved = resolveHost(reg.registry, hostId);
  if (!resolved.ok) return { kind: "refused", reason: "unknown-host", detail: resolved.error };
  if (resolved.host.transport !== "http") {
    return { kind: "refused", reason: "unsupported-transport", detail: `host '${hostId}' is SSH-declared; the read-through requires an http-transport registry entry (url)` };
  }

  // Arch P2 leg 2: STRIP IS TOTAL — the forwarded request carries no host
  // param in any form, so the origin never sees the envelope and a
  // forwarded request structurally cannot re-forward. Every OTHER query
  // param rides through untouched (e.g. the slices filter).
  const query = new URLSearchParams(req.query);
  query.delete("host");
  return { kind: "ready", plan: new ReadThroughForwardPlan(resolved.host.id, req.path, query.toString()) };
}
