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

/** workspaces-vf4pb.2: real openrig_code_exec calls, separate from the session flag (absent from an older daemon). */
export interface EdgCodeExecCounts {
  readonly calls: number;
  readonly errors: number;
  readonly bridgeCalls: number;
}

/** workspaces-vf4pb.2: native Codex Code Mode exec cells (absent from an older daemon). */
export interface EdgCodexNativeExecCounts {
  readonly cells: number;
  readonly batchedCells: number;
  readonly singleCells: number;
  /** review-282 F1: cells whose code could not be lexed (nested calls unknown). */
  readonly nestedUnknownCells?: number;
  readonly nestedCalls: number;
}

/** review-282 F2: a live Codex seat's rollout read and whether it covers the summary window. */
export interface EdgCodexRolloutCoverage {
  readonly status: string;
  readonly windowCovered: boolean;
}

/** workspaces-vf4pb.5: native Claude Code Mode, `REPL` cells and the tool calls made from them (absent from an older daemon). */
export interface EdgClaudeNativeReplCounts {
  readonly cells: number;
  readonly toolCalls: number;
}

/** review-282 F2: whether code_mode_share was measurable for every Code Mode graph; partial makes the share unknown. */
export interface EdgCodeModeShareCoverage {
  readonly status: "complete" | "partial";
  readonly verifiedGraphs: number;
  readonly unverifiableGraphs: number;
}

/** workspaces-vf4pb.2: graph shape, single-node wrappers against multi-node graphs (absent from an older daemon). */
export interface EdgGraphShapeSummary {
  readonly measuredGraphs: number;
  readonly unmeasuredGraphs: number;
  readonly singleNodeGraphs: number;
  readonly singleNodeGraphShare: number | null;
  readonly avgNodesPerGraph: number | null;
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
  readonly codeExec?: EdgCodeExecCounts | null;
  readonly codexNativeExec?: EdgCodexNativeExecCounts | null;
  readonly codexRolloutCoverage?: EdgCodexRolloutCoverage | null;
  /** workspaces-vf4pb.5: null when nothing was found and the transcript does not cover the window, or the seat is no Claude seat. */
  readonly claudeNativeRepl?: EdgClaudeNativeReplCounts | null;
  readonly claudeTranscriptCoverage?: EdgCodexRolloutCoverage | null;
  readonly graphShape?: EdgGraphShapeSummary;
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
  readonly graphShape?: EdgGraphShapeSummary;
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
  /** workspaces-vf4pb.2: honest share (graphs whose seat made a real Code Mode call) and the session-flag share; absent from an older daemon. */
  readonly codeModeShare?: number | null;
  readonly codeModeSessionFlagShare?: number | null;
  readonly codeModeShareCoverage?: EdgCodeModeShareCoverage;
  readonly codeExec?: EdgCodeExecCounts | null;
  /** review-282b census (b): unavailable when the daemon read no invocation store (codeExec is then null). */
  readonly codeExecAvailability?: string;
  readonly codexNativeExec?: EdgCodexNativeExecCounts | null;
  /** review-282b census (a): unavailable / unreadable when no Codex rollouts were read (codexNativeExec is then null). */
  readonly codexNativeExecAvailability?: string;
  /** workspaces-7k6e8: codexNativeExec is a lower bound when this is not 0; absent from an older daemon. */
  readonly codexRolloutUncoveredSeats?: number;
  /** workspaces-vf4pb.5: a lower bound when claudeTranscriptUncoveredSeats is not 0; null when nothing is known. */
  readonly claudeNativeRepl?: EdgClaudeNativeReplCounts | null;
  readonly claudeNativeReplAvailability?: string;
  readonly claudeTranscriptUncoveredSeats?: number;
  readonly graphShape?: EdgGraphShapeSummary;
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

/** A ratio or average the daemon may serve as null (nothing measured); undefined means malformed. */
function asNullableNumber(v: unknown): number | null | undefined {
  if (v === null) return null;
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function asCodeExecCounts(v: unknown): EdgCodeExecCounts | null {
  if (!isPlainObj(v)) return null;
  const calls = asCount(v["calls"]);
  const errors = asCount(v["errors"]);
  const bridgeCalls = asCount(v["bridgeCalls"]);
  if (calls === null || errors === null || bridgeCalls === null) return null;
  return { calls, errors, bridgeCalls };
}

function asClaudeNativeReplCounts(v: unknown): EdgClaudeNativeReplCounts | null {
  if (!isPlainObj(v)) return null;
  const cells = asCount(v["cells"]);
  const toolCalls = asCount(v["toolCalls"]);
  return cells === null || toolCalls === null ? null : { cells, toolCalls };
}

function asCodexNativeExecCounts(v: unknown): EdgCodexNativeExecCounts | null {
  if (!isPlainObj(v)) return null;
  const cells = asCount(v["cells"]);
  const batchedCells = asCount(v["batchedCells"]);
  const singleCells = asCount(v["singleCells"]);
  const nestedCalls = asCount(v["nestedCalls"]);
  if (cells === null || batchedCells === null || singleCells === null || nestedCalls === null) return null;
  const rawUnknown = v["nestedUnknownCells"];
  if (rawUnknown === undefined) return { cells, batchedCells, singleCells, nestedCalls };
  const nestedUnknownCells = asCount(rawUnknown);
  if (nestedUnknownCells === null) return null;
  return { cells, batchedCells, singleCells, nestedUnknownCells, nestedCalls };
}

function asRolloutCoverage(v: unknown): EdgCodexRolloutCoverage | null {
  if (!isPlainObj(v)) return null;
  const status = v["status"];
  const windowCovered = v["windowCovered"];
  if (typeof status !== "string" || typeof windowCovered !== "boolean") return null;
  return { status, windowCovered };
}

function asShareCoverage(v: unknown): EdgCodeModeShareCoverage | null {
  if (!isPlainObj(v)) return null;
  const status = v["status"];
  const verifiedGraphs = asCount(v["verifiedGraphs"]);
  const unverifiableGraphs = asCount(v["unverifiableGraphs"]);
  if ((status !== "complete" && status !== "partial") || verifiedGraphs === null || unverifiableGraphs === null) return null;
  return { status, verifiedGraphs, unverifiableGraphs };
}

/** A count object that may be null (not read) or absent (older daemon); present but malformed refuses the payload. */
function optionalNullableField<T>(v: unknown, parse: (raw: unknown) => T | null): Optional<T | null> {
  if (v === null) return { ok: true, value: null };
  return optionalField(v, parse);
}

/** Text a daemon of another version may fill with a value this TUI does not know: it is shown by name, not refused. */
function asText(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

/** A bucket's rollout coverage: absent from an older daemon, null when the seat was not read, else an object. */
function optionalRolloutCoverage(v: unknown): Optional<EdgCodexRolloutCoverage | null> {
  if (v === undefined) return { ok: true, value: undefined };
  if (v === null) return { ok: true, value: null };
  const value = asRolloutCoverage(v);
  return value === null ? { ok: false } : { ok: true, value };
}

function asGraphShape(v: unknown): EdgGraphShapeSummary | null {
  if (!isPlainObj(v)) return null;
  const measuredGraphs = asCount(v["measuredGraphs"]);
  const unmeasuredGraphs = asCount(v["unmeasuredGraphs"]);
  const singleNodeGraphs = asCount(v["singleNodeGraphs"]);
  const singleNodeGraphShare = asNullableNumber(v["singleNodeGraphShare"]);
  const avgNodesPerGraph = asNullableNumber(v["avgNodesPerGraph"]);
  if (measuredGraphs === null || unmeasuredGraphs === null || singleNodeGraphs === null || singleNodeGraphShare === undefined || avgNodesPerGraph === undefined) return null;
  return { measuredGraphs, unmeasuredGraphs, singleNodeGraphs, singleNodeGraphShare, avgNodesPerGraph };
}

/** workspaces-vf4pb.2: an optional field an older daemon omits; present but malformed refuses the whole payload, like any other field. */
type Optional<T> = { readonly ok: true; readonly value: T | undefined } | { readonly ok: false };

function optionalField<T>(v: unknown, parse: (raw: unknown) => T | null): Optional<T> {
  if (v === undefined) return { ok: true, value: undefined };
  const value = parse(v);
  return value === null ? { ok: false } : { ok: true, value };
}

function optionalShare(v: unknown): Optional<number | null> {
  if (v === undefined) return { ok: true, value: undefined };
  const value = asNullableNumber(v);
  return value === undefined ? { ok: false } : { ok: true, value };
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
    const shape = optionalField(entry["graphShape"], asGraphShape);
    if (cm === null || !counts || !shape.ok) return null;
    byCodeMode.push({ codeMode: cm, ...counts, ...(shape.value !== undefined ? { graphShape: shape.value } : {}) });
  }

  const byRigSeat: EdgSummaryBucket[] = [];
  for (const entry of rawByRigSeat) {
    if (!isPlainObj(entry)) return null;
    const rigId = entry["rigId"];
    const ownerSession = entry["ownerSession"];
    if ((rigId !== null && typeof rigId !== "string") || (ownerSession !== null && typeof ownerSession !== "string")) return null;
    const counts = parseCounts(entry);
    const exec = optionalNullableField(entry["codeExec"], asCodeExecCounts);
    const native = optionalNullableField(entry["codexNativeExec"], asCodexNativeExecCounts);
    const rollout = optionalRolloutCoverage(entry["codexRolloutCoverage"]);
    const claude = optionalNullableField(entry["claudeNativeRepl"], asClaudeNativeReplCounts);
    const transcript = optionalRolloutCoverage(entry["claudeTranscriptCoverage"]);
    const shape = optionalField(entry["graphShape"], asGraphShape);
    if (!counts || !exec.ok || !native.ok || !rollout.ok || !claude.ok || !transcript.ok || !shape.ok) return null;
    byRigSeat.push({
      rigId,
      ownerSession,
      ...counts,
      ...(exec.value !== undefined ? { codeExec: exec.value } : {}),
      ...(native.value !== undefined ? { codexNativeExec: native.value } : {}),
      ...(rollout.value !== undefined ? { codexRolloutCoverage: rollout.value } : {}),
      ...(claude.value !== undefined ? { claudeNativeRepl: claude.value } : {}),
      ...(transcript.value !== undefined ? { claudeTranscriptCoverage: transcript.value } : {}),
      ...(shape.value !== undefined ? { graphShape: shape.value } : {}),
    });
  }

  const share = optionalShare(raw["codeModeShare"]);
  const flagShare = optionalShare(raw["codeModeSessionFlagShare"]);
  const shareCoverage = optionalField(raw["codeModeShareCoverage"], asShareCoverage);
  const exec = optionalNullableField(raw["codeExec"], asCodeExecCounts);
  const native = optionalNullableField(raw["codexNativeExec"], asCodexNativeExecCounts);
  const execAvailability = optionalField(raw["codeExecAvailability"], asText);
  const nativeAvailability = optionalField(raw["codexNativeExecAvailability"], asText);
  const codexUncovered = optionalField(raw["codexRolloutUncoveredSeats"], asCount);
  const claude = optionalNullableField(raw["claudeNativeRepl"], asClaudeNativeReplCounts);
  const claudeAvailability = optionalField(raw["claudeNativeReplAvailability"], asText);
  const claudeUncovered = optionalField(raw["claudeTranscriptUncoveredSeats"], asCount);
  const shape = optionalField(raw["graphShape"], asGraphShape);
  if (!share.ok || !flagShare.ok || !shareCoverage.ok || !exec.ok || !native.ok || !execAvailability.ok || !nativeAvailability.ok || !codexUncovered.ok || !claude.ok || !claudeAvailability.ok || !claudeUncovered.ok || !shape.ok) return null;

  return {
    ...totals,
    ...(share.value !== undefined ? { codeModeShare: share.value } : {}),
    ...(flagShare.value !== undefined ? { codeModeSessionFlagShare: flagShare.value } : {}),
    ...(shareCoverage.value !== undefined ? { codeModeShareCoverage: shareCoverage.value } : {}),
    ...(exec.value !== undefined ? { codeExec: exec.value } : {}),
    ...(native.value !== undefined ? { codexNativeExec: native.value } : {}),
    ...(execAvailability.value !== undefined ? { codeExecAvailability: execAvailability.value } : {}),
    ...(nativeAvailability.value !== undefined ? { codexNativeExecAvailability: nativeAvailability.value } : {}),
    ...(codexUncovered.value !== undefined ? { codexRolloutUncoveredSeats: codexUncovered.value } : {}),
    ...(claude.value !== undefined ? { claudeNativeRepl: claude.value } : {}),
    ...(claudeAvailability.value !== undefined ? { claudeNativeReplAvailability: claudeAvailability.value } : {}),
    ...(claudeUncovered.value !== undefined ? { claudeTranscriptUncoveredSeats: claudeUncovered.value } : {}),
    ...(shape.value !== undefined ? { graphShape: shape.value } : {}),
    window: { since, until, windowHours },
    filters: { rig, seat, codeMode },
    byCodeMode,
    byRigSeat,
  };
}
