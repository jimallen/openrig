// workspaces-aw5h9 (EDG P2d, RFC §7.1): pure domain projection for factual EDG counts per rig, seat,
// and time window. Reports observed counts only — bypasses by boundary, guard-miss fallbacks, resumes
// (attempt > 1), Jev selector calls, and honest measured/unmeasured Jev selector tokens. Never invents
// a synthetic "tokens saved" figure. Zero I/O, zero ambient clock reads.
import type { EdgGraphStore } from "./edg-graph-store.js";

export interface EdgSummaryFilter {
  readonly rig: string | null;
  readonly seat: string | null;
  readonly sinceIso: string | null;
  readonly untilIso: string | null;
  readonly windowHours: number | null;
}

export interface EdgSelectorTokenCounts {
  readonly measured: number;
  readonly unmeasuredCalls: number;
}

export interface EdgSummaryBucket {
  readonly rigId: string | null;
  readonly ownerSession: string | null;
  readonly graphs: number;
  readonly executions: number;
  readonly certificates: number;
  readonly fallbackGraphs: number;
  readonly resumes: number;
  readonly bypassesByBoundary: Readonly<Record<string, number>>;
  readonly jevSelectorCalls: number;
  readonly jevSelectorTokens: EdgSelectorTokenCounts;
}

export interface EdgSummaryReport {
  readonly graphs: number;
  readonly executions: number;
  readonly certificates: number;
  readonly fallbackGraphs: number;
  readonly resumes: number;
  readonly bypassesByBoundary: Readonly<Record<string, number>>;
  readonly jevSelectorCalls: number;
  readonly jevSelectorTokens: EdgSelectorTokenCounts;
  readonly window: {
    readonly since: string | null;
    readonly until: string | null;
    readonly windowHours: number | null;
  };
  readonly filters: {
    readonly rig: string | null;
    readonly seat: string | null;
  };
  readonly byRigSeat: readonly EdgSummaryBucket[];
}

export class EdgSummaryFilterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EdgSummaryFilterError";
  }
}

export interface RawEdgSummaryQuery {
  readonly rig?: string | undefined;
  readonly seat?: string | undefined;
  readonly windowHours?: string | undefined;
  readonly since?: string | undefined;
  readonly until?: string | undefined;
  readonly nowIso: string;
}

function parseIsoTimestamp(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new EdgSummaryFilterError(`invalid ${label} "${raw}" — must be an ISO-8601 timestamp`);
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new EdgSummaryFilterError(`invalid ${label} "${raw}" — must be an ISO-8601 timestamp`);
  }
  return new Date(ms).toISOString();
}

function parseOptionalNonEmpty(raw: string | undefined, label: string): string | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new EdgSummaryFilterError(`invalid ${label} — must be a non-empty string`);
  }
  return trimmed;
}

/** Parse and strictly validate HTTP/CLI summary filter parameters (throws EdgSummaryFilterError on bad input). */
export function parseEdgSummaryFilter(raw: RawEdgSummaryQuery): EdgSummaryFilter {
  const rig = parseOptionalNonEmpty(raw.rig, "rig");
  const seat = parseOptionalNonEmpty(raw.seat, "seat");
  if (raw.windowHours !== undefined && raw.since !== undefined) {
    throw new EdgSummaryFilterError("window_hours and since cannot be combined — pass one or the other");
  }

  let windowHours: number | null = null;
  let sinceIso: string | null = null;
  if (raw.windowHours !== undefined) {
    const parsed = Number(raw.windowHours);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new EdgSummaryFilterError(`invalid window_hours "${raw.windowHours}" — must be a positive number of hours`);
    }
    const nowMs = Date.parse(raw.nowIso);
    const sinceDate = new Date(nowMs - parsed * 3_600_000);
    if (!Number.isFinite(sinceDate.getTime())) {
      throw new EdgSummaryFilterError(`invalid window_hours "${raw.windowHours}" — exceeds the supported date range`);
    }
    windowHours = parsed;
    sinceIso = sinceDate.toISOString();
  } else if (raw.since !== undefined) {
    sinceIso = parseIsoTimestamp(raw.since, "since");
  }

  const untilIso = raw.until !== undefined ? parseIsoTimestamp(raw.until, "until") : null;
  if (sinceIso !== null && untilIso !== null && Date.parse(sinceIso) >= Date.parse(untilIso)) {
    throw new EdgSummaryFilterError(`invalid window — since (${sinceIso}) must be earlier than until (${untilIso})`);
  }

  return { rig, seat, sinceIso, untilIso, windowHours };
}

interface MutableBucket {
  readonly rigId: string | null;
  readonly ownerSession: string | null;
  graphs: number;
  executions: number;
  certificates: number;
  fallbackGraphs: number;
  resumes: number;
  readonly boundaries: Map<string, number>;
  jevSelectorCalls: number;
  jevMeasuredTokens: number;
  jevUnmeasuredCalls: number;
}

function compareNullableKey(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : 1;
}

/** Aggregate factual EDG counts from the domain store under the validated filter (pure, deterministic). */
export function summarizeEdgGraphs(
  store: Pick<EdgGraphStore, "listGraphs" | "listExecutions" | "listCertificates">,
  filter: EdgSummaryFilter,
): EdgSummaryReport {
  const sinceMs = filter.sinceIso !== null ? Date.parse(filter.sinceIso) : null;
  const untilMs = filter.untilIso !== null ? Date.parse(filter.untilIso) : null;
  const hasWindow = sinceMs !== null || untilMs !== null;

  const inWindow = (ts: string): boolean => {
    if (!hasWindow) return true;
    const ms = Date.parse(ts);
    if (!Number.isFinite(ms)) return false;
    if (sinceMs !== null && ms < sinceMs) return false;
    if (untilMs !== null && ms >= untilMs) return false;
    return true;
  };

  let graphs = 0;
  let executions = 0;
  let certificates = 0;
  let fallbackGraphs = 0;
  let resumes = 0;
  let jevSelectorCalls = 0;
  let jevMeasuredTokens = 0;
  let jevUnmeasuredCalls = 0;
  const totalBoundaries: Map<string, number> = new Map();
  const buckets: Map<string, MutableBucket> = new Map();

  for (const graph of store.listGraphs()) {
    if (filter.rig !== null && graph.rigId !== filter.rig) continue;
    if (filter.seat !== null && graph.ownerSession !== filter.seat) continue;

    const matchingExecs = store.listExecutions(graph.graphId).filter((e) => inWindow(e.startedAt));
    const matchingCerts = store.listCertificates(graph.graphId).filter((c) => inWindow(c.createdAt));
    const graphInWindow =
      !hasWindow ||
      inWindow(graph.createdAt) ||
      inWindow(graph.updatedAt) ||
      matchingExecs.length > 0 ||
      matchingCerts.length > 0;
    if (!graphInWindow) continue;

    const bucketKey = JSON.stringify([graph.rigId, graph.ownerSession]);
    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      bucket = {
        rigId: graph.rigId,
        ownerSession: graph.ownerSession,
        graphs: 0,
        executions: 0,
        certificates: 0,
        fallbackGraphs: 0,
        resumes: 0,
        boundaries: new Map(),
        jevSelectorCalls: 0,
        jevMeasuredTokens: 0,
        jevUnmeasuredCalls: 0,
      };
      buckets.set(bucketKey, bucket);
    }

    graphs += 1;
    bucket.graphs += 1;

    if (graph.status.kind === "aborted_fallback" && (!hasWindow || inWindow(graph.updatedAt))) {
      fallbackGraphs += 1;
      bucket.fallbackGraphs += 1;
    }

    executions += matchingExecs.length;
    bucket.executions += matchingExecs.length;

    let graphResumes = 0;
    for (const exec of matchingExecs) {
      if (exec.attempt > 1) graphResumes += 1;
    }
    resumes += graphResumes;
    bucket.resumes += graphResumes;

    certificates += matchingCerts.length;
    bucket.certificates += matchingCerts.length;

    for (const cert of matchingCerts) {
      const boundaryKind = cert.bypassedBoundary.kind;
      totalBoundaries.set(boundaryKind, (totalBoundaries.get(boundaryKind) ?? 0) + 1);
      bucket.boundaries.set(boundaryKind, (bucket.boundaries.get(boundaryKind) ?? 0) + 1);

      if (cert.selectorKind.kind === "jev") {
        jevSelectorCalls += 1;
        bucket.jevSelectorCalls += 1;
        if (cert.selectorTokens.kind === "measured") {
          jevMeasuredTokens += cert.selectorTokens.value;
          bucket.jevMeasuredTokens += cert.selectorTokens.value;
        } else {
          jevUnmeasuredCalls += 1;
          bucket.jevUnmeasuredCalls += 1;
        }
      }
    }
  }

  const byRigSeat: EdgSummaryBucket[] = [...buckets.values()]
    .sort((a, b) => compareNullableKey(a.rigId, b.rigId) || compareNullableKey(a.ownerSession, b.ownerSession))
    .map((b) => ({
      rigId: b.rigId,
      ownerSession: b.ownerSession,
      graphs: b.graphs,
      executions: b.executions,
      certificates: b.certificates,
      fallbackGraphs: b.fallbackGraphs,
      resumes: b.resumes,
      bypassesByBoundary: Object.fromEntries(b.boundaries),
      jevSelectorCalls: b.jevSelectorCalls,
      jevSelectorTokens: { measured: b.jevMeasuredTokens, unmeasuredCalls: b.jevUnmeasuredCalls },
    }));

  return {
    graphs,
    executions,
    certificates,
    fallbackGraphs,
    resumes,
    bypassesByBoundary: Object.fromEntries(totalBoundaries),
    jevSelectorCalls,
    jevSelectorTokens: { measured: jevMeasuredTokens, unmeasuredCalls: jevUnmeasuredCalls },
    window: {
      since: filter.sinceIso,
      until: filter.untilIso,
      windowHours: filter.windowHours,
    },
    filters: {
      rig: filter.rig,
      seat: filter.seat,
    },
    byRigSeat,
  };
}
