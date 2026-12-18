// Slice 02 — System → Cost: the shape of the daemon's cost view (the same body `rig usage cost --json` prints), as
// DaemonClient.usageCost() returns it, plus the factual EDG counts from GET /api/graphs/summary (workspaces-8fw0g,
// RFC §6.2; the same body `rig usage edg --json` prints). Reads live in daemon-client.ts, the TUI's one daemon module.

type Row = Record<string, unknown>;

export interface CostBody {
  seats: (Row & { seatSession: string; status: string })[];
  note: string;
}

export type EdgCodeModeKind = "code_mode" | "standard" | "unrecorded";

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
  /** workspaces-q082e: absent from an older daemon (then the view says causes are not recorded); both or neither. */
  readonly guardMissFallbacks?: number;
  readonly fallbacksByCause?: Readonly<Record<string, number>>;
  readonly resumes: number;
  readonly bypassesByBoundary: Readonly<Record<string, number>>;
  readonly jevSelectorCalls: number;
  readonly jevSelectorTokens: EdgSelectorTokenCounts;
}

export interface EdgCodeModeSummaryBucket {
  readonly codeMode: EdgCodeModeKind;
  readonly graphs: number;
  readonly executions: number;
  readonly certificates: number;
  readonly fallbackGraphs: number;
  /** workspaces-q082e: absent from an older daemon (then the view says causes are not recorded); both or neither. */
  readonly guardMissFallbacks?: number;
  readonly fallbacksByCause?: Readonly<Record<string, number>>;
  readonly resumes: number;
  readonly bypassesByBoundary: Readonly<Record<string, number>>;
  readonly jevSelectorCalls: number;
  readonly jevSelectorTokens: EdgSelectorTokenCounts;
}

export interface EdgSummaryBody {
  readonly graphs: number;
  readonly executions: number;
  readonly certificates: number;
  readonly fallbackGraphs: number;
  /** workspaces-q082e: absent from an older daemon (then the view says causes are not recorded); both or neither. */
  readonly guardMissFallbacks?: number;
  readonly fallbacksByCause?: Readonly<Record<string, number>>;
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
    readonly codeMode: EdgCodeModeKind | null;
  };
  readonly byCodeMode: readonly EdgCodeModeSummaryBucket[];
  readonly byRigSeat: readonly EdgSummaryBucket[];
}

export type EdgSummaryStatus =
  | { readonly summary: EdgSummaryBody }
  | { readonly status: number | null; readonly error: string };

export interface CostRead {
  /** The served cost view, or why it couldn't be read (status null: no HTTP answer). */
  status: { body: CostBody } | { status: number | null; error: string };
  /** Factual EDG counts from GET /api/graphs/summary, or why they couldn't be read. */
  edgSummary?: EdgSummaryStatus;
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function asCount(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function asCodeMode(v: unknown): EdgCodeModeKind | null {
  return v === "code_mode" || v === "standard" || v === "unrecorded" ? v : null;
}

function asBoundaryMap(v: unknown): Readonly<Record<string, number>> | null {
  if (!isPlainObj(v)) return null;
  const out: Record<string, number> = {};
  for (const [k, raw] of Object.entries(v)) {
    const n = asCount(raw);
    if (n === null) return null;
    out[k] = n;
  }
  return out;
}

function asJevTokens(v: unknown): EdgSelectorTokenCounts | null {
  if (!isPlainObj(v)) return null;
  const measured = asCount(v["measured"]);
  const unmeasuredCalls = asCount(v["unmeasuredCalls"]);
  if (measured === null || unmeasuredCalls === null) return null;
  return { measured, unmeasuredCalls };
}

interface ParsedCounts {
  readonly graphs: number;
  readonly executions: number;
  readonly certificates: number;
  readonly fallbackGraphs: number;
  /** workspaces-q082e: absent from an older daemon (then the view says causes are not recorded); both or neither. */
  readonly guardMissFallbacks?: number;
  readonly fallbacksByCause?: Readonly<Record<string, number>>;
  readonly resumes: number;
  readonly bypassesByBoundary: Readonly<Record<string, number>>;
  readonly jevSelectorCalls: number;
  readonly jevSelectorTokens: EdgSelectorTokenCounts;
}

function parseCounts(v: unknown): ParsedCounts | null {
  if (!isPlainObj(v)) return null;
  const graphs = asCount(v["graphs"]);
  const executions = asCount(v["executions"]);
  const certificates = asCount(v["certificates"]);
  const fallbackGraphs = asCount(v["fallbackGraphs"]);
  const resumes = asCount(v["resumes"]);
  const jevSelectorCalls = asCount(v["jevSelectorCalls"]);
  const bypassesByBoundary = asBoundaryMap(v["bypassesByBoundary"]);
  const jevSelectorTokens = asJevTokens(v["jevSelectorTokens"]);
  if (
    graphs === null
    || executions === null
    || certificates === null
    || fallbackGraphs === null
    || resumes === null
    || jevSelectorCalls === null
    || bypassesByBoundary === null
    || jevSelectorTokens === null
  ) {
    return null;
  }
  const base = { graphs, executions, certificates, fallbackGraphs, resumes, bypassesByBoundary, jevSelectorCalls, jevSelectorTokens };
  // workspaces-q082e: an older daemon sends neither cause field; a payload with one, or a malformed one, is refused like any other field.
  const rawGuardMiss = v["guardMissFallbacks"];
  const rawByCause = v["fallbacksByCause"];
  if (rawGuardMiss === undefined && rawByCause === undefined) return base;
  const guardMissFallbacks = asCount(rawGuardMiss);
  const fallbacksByCause = asBoundaryMap(rawByCause);
  if (guardMissFallbacks === null || fallbacksByCause === null) return null;
  return { ...base, guardMissFallbacks, fallbacksByCause };
}

/** Validate and parse a GET /api/graphs/summary JSON payload with zero unsafe casts. */
export function parseEdgSummaryBody(raw: unknown): EdgSummaryBody | null {
  if (!isPlainObj(raw)) return null;
  const totals = parseCounts(raw);
  if (!totals) return null;

  const win = raw["window"];
  if (!isPlainObj(win)) return null;
  const since = win["since"];
  const until = win["until"];
  const windowHours = win["windowHours"];
  if (
    (since !== null && typeof since !== "string")
    || (until !== null && typeof until !== "string")
    || (windowHours !== null && (typeof windowHours !== "number" || !Number.isFinite(windowHours)))
  ) {
    return null;
  }

  const flt = raw["filters"];
  if (!isPlainObj(flt)) return null;
  const rig = flt["rig"];
  const seat = flt["seat"];
  const rawCodeMode = flt["codeMode"];
  const codeMode = rawCodeMode === null ? null : asCodeMode(rawCodeMode);
  if (
    (rig !== null && typeof rig !== "string")
    || (seat !== null && typeof seat !== "string")
    || (rawCodeMode !== null && codeMode === null)
  ) {
    return null;
  }

  const rawByCodeMode = raw["byCodeMode"];
  const rawByRigSeat = raw["byRigSeat"];
  if (!Array.isArray(rawByCodeMode) || !Array.isArray(rawByRigSeat)) return null;

  const byCodeMode: EdgCodeModeSummaryBucket[] = [];
  for (const entry of rawByCodeMode) {
    if (!isPlainObj(entry)) return null;
    const cm = asCodeMode(entry["codeMode"]);
    const counts = parseCounts(entry);
    if (cm === null || !counts) return null;
    byCodeMode.push({ codeMode: cm, ...counts });
  }

  const byRigSeat: EdgSummaryBucket[] = [];
  for (const entry of rawByRigSeat) {
    if (!isPlainObj(entry)) return null;
    const rigId = entry["rigId"];
    const ownerSession = entry["ownerSession"];
    if ((rigId !== null && typeof rigId !== "string") || (ownerSession !== null && typeof ownerSession !== "string")) return null;
    const counts = parseCounts(entry);
    if (!counts) return null;
    byRigSeat.push({ rigId, ownerSession, ...counts });
  }

  return {
    ...totals,
    window: { since, until, windowHours },
    filters: { rig, seat, codeMode },
    byCodeMode,
    byRigSeat,
  };
}
