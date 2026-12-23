// workspaces-aw5h9 (EDG P2d, RFC §7.1): pure domain projection for factual EDG counts per rig, seat,
// and time window. Reports observed counts only — bypasses by boundary, guard-miss fallbacks, resumes
// (distinct attempt > 1 per graph), Jev selector calls, and honest measured/unmeasured Jev selector
// tokens. Never invents a synthetic "tokens saved" figure. Zero I/O, zero ambient clock reads.
import { instantOf, timeTextOf } from "../time-values.js";
import { fallbackCauseOfStatus, type EdgGraphStore, type StoredEdgCertificate, type StoredEdgExecution, type StoredEdgGraph } from "./edg-graph-store.js";
import type { FallbackCause } from "./edg-fallback-cause.js";

export type EdgCodeModeKind = "code_mode" | "standard" | "unrecorded";

export const EDG_CODE_MODE_ORDER: readonly EdgCodeModeKind[] = ["code_mode", "standard", "unrecorded"];

export function edgCodeModeKindOf(codeMode: boolean | null | undefined): EdgCodeModeKind {
  if (codeMode === true) return "code_mode";
  if (codeMode === false) return "standard";
  return "unrecorded";
}

export interface EdgSummaryFilter {
  readonly rig: string | null;
  readonly seat: string | null;
  readonly codeMode?: EdgCodeModeKind | null;
  readonly sinceIso: string | null;
  readonly untilIso: string | null;
  readonly windowHours: number | null;
}

export interface EdgSelectorTokenCounts {
  readonly measured: number;
  readonly unmeasuredCalls: number;
}

/** workspaces-vf4pb.2: factual `openrig_code_exec` invocation counts, separate from `sessions.code_mode`. */
export interface EdgCodeExecCounts {
  readonly calls: number;
  readonly errors: number;
  readonly bridgeCalls: number;
}

/** Structural input for real `openrig_code_exec` invocations supplied to `summarizeEdgGraphs`. */
export interface EdgCodeExecInvocationFact {
  readonly rigId: string | null;
  readonly ownerSession: string | null;
  readonly ok: boolean;
  readonly bridgeCalls: number;
  readonly createdAt: string;
}

/**
 * workspaces-vf4pb.2: factual native Codex Code Mode `exec` cell counts (separate from `sessions.code_mode`).
 * review-282 F1: `cells = batchedCells + singleCells + nestedUnknownCells`; a cell whose code could not be lexed counts once,
 * in `nestedUnknownCells`, and adds nothing to `nestedCalls`.
 */
export interface EdgCodexNativeExecCounts {
  readonly cells: number;
  readonly batchedCells: number;
  readonly singleCells: number;
  readonly nestedUnknownCells: number;
  readonly nestedCalls: number;
}

/** Structural input for native Codex `exec` cells supplied to `summarizeEdgGraphs` (`null`: the cell's code was not lexable). */
export interface EdgCodexNativeExecCellFact {
  readonly rigId: string | null;
  readonly ownerSession: string | null;
  readonly batched: boolean | null;
  readonly nestedCalls: number | null;
  readonly createdAt: string;
}

/** review-282b census (b): `unavailable` when no openrig_code_exec store was supplied. */
export type EdgCodeExecAvailability = "complete" | "unavailable";

/** review-282b census (a): `unavailable` when no native reader was supplied; `unreadable` when the live Codex seats could not be listed. */
export type EdgCodexNativeExecAvailability = "complete" | "unavailable" | "unreadable";

/**
 * workspaces-7k6e8: what a native total claims. `partial`: the seats were listed, but the history of at least one selected seat was not
 * read back over the whole window, so the total is a lower bound.
 */
export type EdgNativeCountAvailability = EdgCodexNativeExecAvailability | "partial";

/** Listing the seats is not reading their history: only when every selected seat's read covers the window is a total complete. */
function nativeCountAvailability(listing: EdgCodexNativeExecAvailability, uncoveredSeats: number): EdgNativeCountAvailability {
  return listing === "complete" && uncoveredSeats > 0 ? "partial" : listing;
}

/** What the caller could read for the summary's call counts. */
export interface EdgCallCountAvailability {
  readonly codeExec: EdgCodeExecAvailability;
  readonly codexNativeExec: EdgCodexNativeExecAvailability;
}

/** review-282 F2: how a live Codex seat's rollout read covers the summary window. */
export type EdgCodexRolloutStatus = "complete" | "truncated" | "unreadable" | "missing";

export interface EdgCodexRolloutCoverage {
  readonly status: EdgCodexRolloutStatus;
  /** Whether the read covers the summary window (decided by the code-mode-exec context's rule and passed in). */
  readonly windowCovered: boolean;
}

/** Structural input: one live Codex seat's rollout coverage, supplied to `summarizeEdgGraphs`. */
export interface EdgCodexRolloutCoverageFact extends EdgCodexRolloutCoverage {
  readonly rigId: string | null;
  readonly ownerSession: string;
}

/** workspaces-vf4pb.5: native Claude Code Mode counts: `REPL` cells, and the tool calls made from inside them. */
export interface EdgClaudeNativeReplCounts {
  readonly cells: number;
  readonly toolCalls: number;
}

/** Structural input: one `REPL` cell, or one tool call made from inside a cell, supplied to `summarizeEdgGraphs`. */
export interface EdgClaudeNativeReplFact {
  readonly kind: "cell" | "tool_call";
  readonly rigId: string | null;
  readonly ownerSession: string;
  readonly createdAt: string;
}

/** How a live Claude seat's transcript read covers the summary window: as a rollout read does, or partial when a record was too long. */
export interface EdgClaudeTranscriptCoverage {
  readonly status: EdgCodexRolloutStatus | "partial";
  /** Whether the read covers the summary window (decided by the code-mode-exec context's rule and passed in). */
  readonly windowCovered: boolean;
}

/** Structural input: one live Claude seat's transcript coverage. */
export interface EdgClaudeTranscriptCoverageFact extends EdgClaudeTranscriptCoverage {
  readonly rigId: string | null;
  readonly ownerSession: string;
}

/** What the caller read of live Claude seats' transcripts, and which graph owners are Claude seats. */
export interface EdgClaudeNativeReplInput {
  readonly availability: EdgCodexNativeExecAvailability;
  readonly facts: readonly EdgClaudeNativeReplFact[];
  readonly coverage: readonly EdgClaudeTranscriptCoverageFact[];
  readonly isClaudeSeat: (ownerSession: string) => boolean;
}

const CLAUDE_NATIVE_REPL_NOT_READ: EdgClaudeNativeReplInput = { availability: "unavailable", facts: [], coverage: [], isClaudeSeat: () => false };

/** Counts are evidence once a cell or call is found, or once the read covered the window; otherwise nothing is known, never 0. */
function claudeNativeReplCounts(cells: number, toolCalls: number, windowCovered: boolean): EdgClaudeNativeReplCounts | null {
  return windowCovered || cells > 0 || toolCalls > 0 ? { cells, toolCalls } : null;
}

/**
 * review-282 F2 / review-282b F2: whether `codeModeShare` could be measured for every Code Mode graph. `partial` when some Code
 * Mode graph's owner has no real call found and not every source of its calls was read (see the code-mode-exec context's
 * codeModeCallEvidence, supplied by the caller); `codeModeShare` is then `null` (unknown), never 0, and
 * `verifiedGraphs / graphs` is only a lower bound.
 */
export interface EdgCodeModeShareCoverage {
  readonly status: "complete" | "partial";
  readonly verifiedGraphs: number;
  readonly unverifiableGraphs: number;
}

/** workspaces-vf4pb.2: factual graph shape metrics (1-node wrappers vs multi-node graphs). */
export interface EdgGraphShapeSummary {
  readonly measuredGraphs: number;
  readonly unmeasuredGraphs: number;
  readonly singleNodeGraphs: number;
  readonly singleNodeGraphShare: number | null;
  readonly avgNodesPerGraph: number | null;
}

/** Pure node-count extractor over a stored graph's `specJson` (`nodes` wire field, fallback `steps`). */
export function graphNodeCountOf(specJson: string): number | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(specJson);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = Object.fromEntries(Object.entries(parsed));
  if (Array.isArray(record["nodes"])) return record["nodes"].length;
  if (Array.isArray(record["steps"])) return record["steps"].length;
  return null;
}

export interface EdgSummaryBucket {
  readonly rigId: string | null;
  readonly ownerSession: string | null;
  readonly graphs: number;
  readonly executions: number;
  readonly certificates: number;
  readonly fallbackGraphs: number;
  /** workspaces-q082e: fallbacks whose recorded cause is a guard miss, and nothing else. */
  readonly guardMissFallbacks: number;
  /** workspaces-q082e: fallbacks by FallbackCause; a fallback recorded before causes were kept is "unknown". */
  readonly fallbacksByCause: Readonly<Record<string, number>>;
  readonly resumes: number;
  readonly bypassesByBoundary: Readonly<Record<string, number>>;
  readonly jevSelectorCalls: number;
  readonly jevSelectorTokens: EdgSelectorTokenCounts;
  /** workspaces-vf4pb.2: real `openrig_code_exec` invocations for this rig/seat in the window; `null` when the store was not read. */
  readonly codeExec: EdgCodeExecCounts | null;
  /** workspaces-vf4pb.2: native Codex Code Mode `exec` cells for this rig/seat in the window; `null` when no rollouts were read. */
  readonly codexNativeExec: EdgCodexNativeExecCounts | null;
  /** review-282 F2: this seat's Codex rollout coverage; `null` when the seat's rollout was not read (not a live Codex seat). */
  readonly codexRolloutCoverage: EdgCodexRolloutCoverage | null;
  /** workspaces-vf4pb.5: native Claude Code Mode activity for this seat in the window; a lower bound when `claudeTranscriptCoverage` does
   *  not cover the window; `null` when the seat is no Claude seat, or nothing was found in a transcript that does not cover it. */
  readonly claudeNativeRepl: EdgClaudeNativeReplCounts | null;
  /** workspaces-vf4pb.5: this Claude seat's transcript coverage; `null` when the owner is not a Claude seat. */
  readonly claudeTranscriptCoverage: EdgClaudeTranscriptCoverage | null;
  /** workspaces-vf4pb.2: graph shape for this rig/seat in the window. */
  readonly graphShape: EdgGraphShapeSummary;
}

export interface EdgCodeModeSummaryBucket {
  readonly codeMode: EdgCodeModeKind;
  readonly graphs: number;
  readonly executions: number;
  readonly certificates: number;
  readonly fallbackGraphs: number;
  /** workspaces-q082e: fallbacks whose recorded cause is a guard miss, and nothing else. */
  readonly guardMissFallbacks: number;
  /** workspaces-q082e: fallbacks by FallbackCause; a fallback recorded before causes were kept is "unknown". */
  readonly fallbacksByCause: Readonly<Record<string, number>>;
  readonly resumes: number;
  readonly bypassesByBoundary: Readonly<Record<string, number>>;
  readonly jevSelectorCalls: number;
  readonly jevSelectorTokens: EdgSelectorTokenCounts;
  /** workspaces-vf4pb.2: graph shape for graphs in this code_mode bucket. */
  readonly graphShape: EdgGraphShapeSummary;
}

export interface EdgSummaryReport {
  readonly graphs: number;
  readonly executions: number;
  readonly certificates: number;
  readonly fallbackGraphs: number;
  /** workspaces-q082e: fallbacks whose recorded cause is a guard miss, and nothing else. */
  readonly guardMissFallbacks: number;
  /** workspaces-q082e: fallbacks by FallbackCause; a fallback recorded before causes were kept is "unknown". */
  readonly fallbacksByCause: Readonly<Record<string, number>>;
  readonly resumes: number;
  readonly bypassesByBoundary: Readonly<Record<string, number>>;
  readonly jevSelectorCalls: number;
  readonly jevSelectorTokens: EdgSelectorTokenCounts;
  /** workspaces-vf4pb.2: fraction of graphs whose `sessions.code_mode = 1` (flag only; null when graphs === 0). */
  readonly codeModeSessionFlagShare: number | null;
  /** workspaces-vf4pb.2: honest Code Mode share — fraction of graphs with `sessions.code_mode = 1` whose seat
   *  also recorded >= 1 real `openrig_code_exec` call, native Codex `exec` cell or native Claude `REPL` cell in the window.
   *  Never 1.0 when none of the three was recorded. */
  readonly codeModeShare: number | null;
  /** review-282 F2: whether codeModeShare was measurable for every Code Mode graph (see EdgCodeModeShareCoverage). */
  readonly codeModeShareCoverage: EdgCodeModeShareCoverage;
  /** workspaces-vf4pb.2: real `openrig_code_exec` invocation counts, separate from `sessions.code_mode`; `null` when unavailable. */
  readonly codeExec: EdgCodeExecCounts | null;
  /** review-282b census (b): whether the openrig_code_exec store was read; when not, codeExec is `null`, never 0. */
  readonly codeExecAvailability: EdgCodeExecAvailability;
  /** workspaces-vf4pb.2: native Codex Code Mode `exec` cell counts, separate from `sessions.code_mode`; `null` when unavailable. */
  readonly codexNativeExec: EdgCodexNativeExecCounts | null;
  /** review-282b census (a): whether live Codex rollouts were read; when not, codexNativeExec is `null`, never 0. */
  readonly codexNativeExecAvailability: EdgNativeCountAvailability;
  /** workspaces-7k6e8: selected live Codex seats whose rollout read does not cover the window; `codexNativeExec` is then a lower bound. */
  readonly codexRolloutUncoveredSeats: number;
  /** workspaces-vf4pb.5: native Claude Code Mode activity; a lower bound when `claudeTranscriptUncoveredSeats` is not 0; `null` when
   *  transcripts were not read, or nothing was found and some seat's transcript does not cover the window. */
  readonly claudeNativeRepl: EdgClaudeNativeReplCounts | null;
  readonly claudeNativeReplAvailability: EdgNativeCountAvailability;
  /** workspaces-vf4pb.5: live Claude seats under this filter whose transcript read does not cover the window. */
  readonly claudeTranscriptUncoveredSeats: number;
  /** workspaces-vf4pb.2: graph shape summary across selected graphs. */
  readonly graphShape: EdgGraphShapeSummary;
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

export class EdgSummaryFilterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EdgSummaryFilterError";
  }
}

export interface RawEdgSummaryQuery {
  readonly rig?: string | undefined;
  readonly seat?: string | undefined;
  readonly codeMode?: string | undefined;
  readonly windowHours?: string | undefined;
  readonly since?: string | undefined;
  readonly until?: string | undefined;
  readonly nowIso: string;
}

/** Allowed query keys on GET /api/graphs/summary (`host` is passed through locally by hostReadThrough). */
const ALLOWED_SUMMARY_QUERY_KEYS: ReadonlySet<string> = new Set([
  "rig",
  "seat",
  "code_mode",
  "window_hours",
  "since",
  "until",
  "host",
]);

/** Strict ISO-8601 UTC or explicit-offset date-time (no bare numbers, free text, or local-TZ strings). */
const STRICT_ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;

/** Strict non-negative decimal syntax for window_hours (rejects hex `0x10`, scientific notation, signs, whitespace). */
const STRICT_DECIMAL_RE = /^\d+(?:\.\d+)?$/;

function parseStrictIsoTimestamp(raw: string, label: string): string {
  const m = STRICT_ISO_TIMESTAMP_RE.exec(raw);
  const tz = m?.[8];
  if (!m || tz === undefined) {
    throw new EdgSummaryFilterError(
      `invalid ${label} "${raw}" — must be an ISO-8601 timestamp with explicit Z or ±HH:MM timezone`,
    );
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const fracRaw = m[7] ?? "";
  const offsetSign = m[9] === "-" ? -1 : 1;
  const offHour = m[10] !== undefined ? Number(m[10]) : 0;
  const offMinute = m[11] !== undefined ? Number(m[11]) : 0;

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    (tz !== "Z" && (offHour > 23 || offMinute > 59))
  ) {
    throw new EdgSummaryFilterError(`invalid ${label} "${raw}" — out-of-range calendar or time component`);
  }

  const ms = fracRaw.length > 0 ? Number(fracRaw.slice(0, 3).padEnd(3, "0")) : 0;
  // Verify exact calendar date (rejects silent rollovers such as 2026-02-30 -> 2026-03-02).
  const checkDate = new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms));
  if (
    !Number.isFinite(checkDate.getTime()) ||
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() + 1 !== month ||
    checkDate.getUTCDate() !== day
  ) {
    throw new EdgSummaryFilterError(`invalid ${label} "${raw}" — calendar date does not exist`);
  }

  const offsetMs = tz === "Z" ? 0 : offsetSign * (offHour * 60 + offMinute) * 60_000;
  const utcMs = checkDate.getTime() - offsetMs;
  const normalized = new Date(utcMs);
  if (!Number.isFinite(normalized.getTime())) {
    throw new EdgSummaryFilterError(`invalid ${label} "${raw}" — timestamp out of supported range`);
  }
  return timeTextOf(instantOf(normalized));
}

function parseOptionalNonEmpty(raw: string | undefined, label: string): string | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new EdgSummaryFilterError(`invalid ${label} — must be a non-empty string`);
  }
  return trimmed;
}

/** Validate raw URL query entries (refuses unknown and duplicate keys before parsing filter values). */
export function parseEdgSummaryQueryEntries(
  entries: Iterable<readonly [string, string]>,
  nowIso: string,
): EdgSummaryFilter {
  const seen: Map<string, string> = new Map();
  for (const [key, value] of entries) {
    if (!ALLOWED_SUMMARY_QUERY_KEYS.has(key)) {
      throw new EdgSummaryFilterError(
        `unknown query parameter "${key}" — supported parameters: rig, seat, code_mode, window_hours, since, until`,
      );
    }
    if (seen.has(key)) {
      throw new EdgSummaryFilterError(`duplicate query parameter "${key}" — pass each parameter at most once`);
    }
    seen.set(key, value);
  }
  return parseEdgSummaryFilter({
    rig: seen.get("rig"),
    seat: seen.get("seat"),
    codeMode: seen.get("code_mode"),
    windowHours: seen.get("window_hours"),
    since: seen.get("since"),
    until: seen.get("until"),
    nowIso,
  });
}

function parseOptionalCodeMode(raw: string | undefined): EdgCodeModeKind | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === "code_mode" || trimmed === "standard" || trimmed === "unrecorded") {
    return trimmed;
  }
  throw new EdgSummaryFilterError(
    `invalid code_mode "${raw}" — supported values: code_mode, standard, unrecorded`,
  );
}

/** Parse and strictly validate HTTP/CLI summary filter parameters (throws EdgSummaryFilterError on bad input). */
export function parseEdgSummaryFilter(raw: RawEdgSummaryQuery): EdgSummaryFilter {
  const rig = parseOptionalNonEmpty(raw.rig, "rig");
  const seat = parseOptionalNonEmpty(raw.seat, "seat");
  const codeMode = parseOptionalCodeMode(raw.codeMode);
  if (raw.windowHours !== undefined && (raw.since !== undefined || raw.until !== undefined)) {
    throw new EdgSummaryFilterError(
      "window_hours cannot be combined with since or until — pass window_hours alone, or since/until",
    );
  }

  let windowHours: number | null = null;
  let sinceIso: string | null = null;
  if (raw.windowHours !== undefined) {
    if (!STRICT_DECIMAL_RE.test(raw.windowHours)) {
      throw new EdgSummaryFilterError(
        `invalid window_hours "${raw.windowHours}" — must be a positive decimal number of hours`,
      );
    }
    const parsed = Number(raw.windowHours);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new EdgSummaryFilterError(
        `invalid window_hours "${raw.windowHours}" — must be a positive decimal number of hours`,
      );
    }
    const nowMs = Date.parse(parseStrictIsoTimestamp(raw.nowIso, "nowIso"));
    const sinceDate = new Date(nowMs - parsed * 3_600_000);
    if (!Number.isFinite(sinceDate.getTime())) {
      throw new EdgSummaryFilterError(`invalid window_hours "${raw.windowHours}" — exceeds the supported date range`);
    }
    windowHours = parsed;
    sinceIso = timeTextOf(instantOf(sinceDate));
  } else if (raw.since !== undefined) {
    sinceIso = parseStrictIsoTimestamp(raw.since, "since");
  }

  const untilIso = raw.until !== undefined ? parseStrictIsoTimestamp(raw.until, "until") : null;
  if (sinceIso !== null && untilIso !== null && Date.parse(sinceIso) >= Date.parse(untilIso)) {
    throw new EdgSummaryFilterError(`invalid window — since (${sinceIso}) must be earlier than until (${untilIso})`);
  }

  return { rig, seat, codeMode, sinceIso, untilIso, windowHours };
}

interface MutableShape {
  measuredGraphs: number;
  unmeasuredGraphs: number;
  singleNodeGraphs: number;
  totalNodes: number;
}

function emptyShape(): MutableShape {
  return { measuredGraphs: 0, unmeasuredGraphs: 0, singleNodeGraphs: 0, totalNodes: 0 };
}

function recordShape(shape: MutableShape, nodeCount: number | null): void {
  if (nodeCount === null) {
    shape.unmeasuredGraphs += 1;
    return;
  }
  shape.measuredGraphs += 1;
  shape.totalNodes += nodeCount;
  if (nodeCount === 1) shape.singleNodeGraphs += 1;
}

function finishShape(shape: MutableShape): EdgGraphShapeSummary {
  return {
    measuredGraphs: shape.measuredGraphs,
    unmeasuredGraphs: shape.unmeasuredGraphs,
    singleNodeGraphs: shape.singleNodeGraphs,
    singleNodeGraphShare: shape.measuredGraphs > 0 ? shape.singleNodeGraphs / shape.measuredGraphs : null,
    avgNodesPerGraph: shape.measuredGraphs > 0 ? shape.totalNodes / shape.measuredGraphs : null,
  };
}

interface MutableCodeModeBucket {
  readonly codeMode: EdgCodeModeKind;
  graphs: number;
  executions: number;
  certificates: number;
  fallbackGraphs: number;
  guardMissFallbacks: number;
  readonly causes: Map<FallbackCause, number>;
  resumes: number;
  readonly boundaries: Map<string, number>;
  jevSelectorCalls: number;
  jevMeasuredTokens: number;
  jevUnmeasuredCalls: number;
  readonly shape: MutableShape;
}

interface MutableBucket {
  readonly rigId: string | null;
  readonly ownerSession: string | null;
  graphs: number;
  executions: number;
  certificates: number;
  fallbackGraphs: number;
  guardMissFallbacks: number;
  readonly causes: Map<FallbackCause, number>;
  resumes: number;
  readonly boundaries: Map<string, number>;
  jevSelectorCalls: number;
  jevMeasuredTokens: number;
  jevUnmeasuredCalls: number;
  codeExecCalls: number;
  codeExecErrors: number;
  codeExecBridgeCalls: number;
  codexNativeExecCells: number;
  codexNativeExecBatchedCells: number;
  codexNativeExecSingleCells: number;
  codexNativeExecNestedUnknownCells: number;
  codexNativeExecNestedCalls: number;
  claudeReplCells: number;
  claudeReplToolCalls: number;
  readonly shape: MutableShape;
}

function compareNullableKey(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : 1;
}

/** One graph the filter and window select, with its executions and certificates inside the window. */
interface SelectedGraph {
  readonly graph: StoredEdgGraph;
  readonly codeMode: EdgCodeModeKind;
  readonly executions: readonly StoredEdgExecution[];
  readonly certificates: readonly StoredEdgCertificate[];
  /** Whether the graph's last status change (updatedAt) falls inside the window: a fallback is counted only then. */
  readonly updatedInWindow: boolean;
}

/** workspaces-q082e: the one selection rule for the summary and the graph listing, so the two can never disagree about a window. */
function selectEdgGraphs(
  store: Pick<EdgGraphStore, "listGraphs" | "listExecutions" | "listCertificates">,
  filter: EdgSummaryFilter,
): SelectedGraph[] {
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
  const codeModeFilter = filter.codeMode ?? null;
  const selected: SelectedGraph[] = [];
  for (const graph of store.listGraphs()) {
    if (filter.rig !== null && graph.rigId !== filter.rig) continue;
    if (filter.seat !== null && graph.ownerSession !== filter.seat) continue;
    const codeMode = edgCodeModeKindOf(graph.codeMode);
    if (codeModeFilter !== null && codeMode !== codeModeFilter) continue;
    const executions = store.listExecutions(graph.graphId).filter((e) => inWindow(e.startedAt));
    const certificates = store.listCertificates(graph.graphId).filter((c) => inWindow(c.createdAt));
    const graphInWindow = !hasWindow || inWindow(graph.createdAt) || inWindow(graph.updatedAt) || executions.length > 0 || certificates.length > 0;
    if (!graphInWindow) continue;
    selected.push({ graph, codeMode, executions, certificates, updatedInWindow: !hasWindow || inWindow(graph.updatedAt) });
  }
  return selected;
}

function emptyRigSeatBucket(rigId: string | null, ownerSession: string | null): MutableBucket {
  return {
    rigId,
    ownerSession,
    graphs: 0,
    executions: 0,
    certificates: 0,
    fallbackGraphs: 0,
    guardMissFallbacks: 0,
    causes: new Map(),
    resumes: 0,
    boundaries: new Map(),
    jevSelectorCalls: 0,
    jevMeasuredTokens: 0,
    jevUnmeasuredCalls: 0,
    codeExecCalls: 0,
    codeExecErrors: 0,
    codeExecBridgeCalls: 0,
    codexNativeExecCells: 0,
    codexNativeExecBatchedCells: 0,
    codexNativeExecSingleCells: 0,
    codexNativeExecNestedUnknownCells: 0,
    codexNativeExecNestedCalls: 0,
    claudeReplCells: 0,
    claudeReplToolCalls: 0,
    shape: emptyShape(),
  };
}

/** Aggregate factual EDG counts from the domain store under the validated filter (pure, deterministic). */
export function summarizeEdgGraphs(
  store: Pick<EdgGraphStore, "listGraphs" | "listExecutions" | "listCertificates">,
  filter: EdgSummaryFilter,
  codeExecInvocations: readonly EdgCodeExecInvocationFact[] = [],
  codexNativeExecCells: readonly EdgCodexNativeExecCellFact[] = [],
  codexRolloutCoverage: readonly EdgCodexRolloutCoverageFact[] = [],
  codeModeCallEvidenceOf: (ownerSession: string | null) => "complete" | "unknown" = () => "unknown",
  availability: EdgCallCountAvailability = { codeExec: "complete", codexNativeExec: "complete" },
  claudeNative: EdgClaudeNativeReplInput = CLAUDE_NATIVE_REPL_NOT_READ,
): EdgSummaryReport {
  const codeExecRead = availability.codeExec === "complete";
  const codexNativeRead = availability.codexNativeExec === "complete";
  let graphs = 0;
  let executions = 0;
  let certificates = 0;
  let fallbackGraphs = 0;
  let guardMissFallbacks = 0;
  let resumes = 0;
  let jevSelectorCalls = 0;
  let jevMeasuredTokens = 0;
  let jevUnmeasuredCalls = 0;
  let codeExecCalls = 0;
  let codeExecErrors = 0;
  let codeExecBridgeCalls = 0;
  let codexNativeCells = 0;
  let codexNativeBatchedCells = 0;
  let codexNativeSingleCells = 0;
  let codexNativeNestedUnknownCells = 0;
  let codexNativeNestedCalls = 0;
  const rolloutBySeat: Map<string, EdgCodexRolloutCoverage> = new Map();
  for (const fact of codexRolloutCoverage) rolloutBySeat.set(fact.ownerSession, { status: fact.status, windowCovered: fact.windowCovered });
  let claudeReplCells = 0;
  let claudeReplToolCalls = 0;
  let claudeTranscriptUncoveredSeats = 0;
  let codexRolloutUncoveredSeats = 0;
  const transcriptBySeat: Map<string, EdgClaudeTranscriptCoverage> = new Map();
  for (const fact of claudeNative.coverage) transcriptBySeat.set(fact.ownerSession, { status: fact.status, windowCovered: fact.windowCovered });
  /** A Claude seat with no transcript read (no longer live, or not listed) has a missing transcript, never an empty one. */
  const claudeTranscriptOf = (ownerSession: string | null): EdgClaudeTranscriptCoverage | null => {
    if (ownerSession === null) return null;
    return transcriptBySeat.get(ownerSession) ?? (claudeNative.isClaudeSeat(ownerSession) ? { status: "missing", windowCovered: false } : null);
  };
  const totalShape = emptyShape();
  const codeModeFilter = filter.codeMode ?? null;
  const totalBoundaries: Map<string, number> = new Map();
  const totalCauses: Map<FallbackCause, number> = new Map();
  const buckets: Map<string, MutableBucket> = new Map();
  const codeModeBuckets: Map<EdgCodeModeKind, MutableCodeModeBucket> = new Map();

  // First select and tally real `openrig_code_exec` invocations under the exact same rig/seat/window filter.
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

  if (codeModeFilter === null || codeModeFilter === "code_mode") {
    for (const inv of codeExecInvocations) {
      if (filter.rig !== null && inv.rigId !== filter.rig) continue;
      if (filter.seat !== null && inv.ownerSession !== filter.seat) continue;
      if (!inWindow(inv.createdAt)) continue;
      const bucketKey = JSON.stringify([inv.rigId, inv.ownerSession]);
      let bucket = buckets.get(bucketKey);
      if (!bucket) {
        bucket = emptyRigSeatBucket(inv.rigId, inv.ownerSession);
        buckets.set(bucketKey, bucket);
      }
      codeExecCalls += 1;
      bucket.codeExecCalls += 1;
      if (!inv.ok) {
        codeExecErrors += 1;
        bucket.codeExecErrors += 1;
      }
      const bridges = Math.max(0, Math.trunc(inv.bridgeCalls));
      codeExecBridgeCalls += bridges;
      bucket.codeExecBridgeCalls += bridges;
    }
    for (const cell of codexNativeExecCells) {
      if (filter.rig !== null && cell.rigId !== filter.rig) continue;
      if (filter.seat !== null && cell.ownerSession !== filter.seat) continue;
      if (!inWindow(cell.createdAt)) continue;
      const bucketKey = JSON.stringify([cell.rigId, cell.ownerSession]);
      let bucket = buckets.get(bucketKey);
      if (!bucket) {
        bucket = emptyRigSeatBucket(cell.rigId, cell.ownerSession);
        buckets.set(bucketKey, bucket);
      }
      codexNativeCells += 1;
      bucket.codexNativeExecCells += 1;
      if (cell.batched === null || cell.nestedCalls === null) {
        codexNativeNestedUnknownCells += 1;
        bucket.codexNativeExecNestedUnknownCells += 1;
        continue;
      }
      if (cell.batched) {
        codexNativeBatchedCells += 1;
        bucket.codexNativeExecBatchedCells += 1;
      } else {
        codexNativeSingleCells += 1;
        bucket.codexNativeExecSingleCells += 1;
      }
      const nested = Math.max(0, Math.trunc(cell.nestedCalls));
      codexNativeNestedCalls += nested;
      bucket.codexNativeExecNestedCalls += nested;
    }
    const seatBucketOf = (seat: { readonly rigId: string | null; readonly ownerSession: string }): MutableBucket => {
      const bucketKey = JSON.stringify([seat.rigId, seat.ownerSession]);
      const bucket = buckets.get(bucketKey) ?? emptyRigSeatBucket(seat.rigId, seat.ownerSession);
      buckets.set(bucketKey, bucket);
      return bucket;
    };
    const selectsSeat = (seat: { readonly rigId: string | null; readonly ownerSession: string }): boolean =>
      (filter.rig === null || seat.rigId === filter.rig) && (filter.seat === null || seat.ownerSession === filter.seat);
    for (const fact of claudeNative.facts) {
      if (!selectsSeat(fact) || !inWindow(fact.createdAt)) continue;
      const bucket = seatBucketOf(fact);
      if (fact.kind === "cell") {
        claudeReplCells += 1;
        bucket.claudeReplCells += 1;
      } else {
        claudeReplToolCalls += 1;
        bucket.claudeReplToolCalls += 1;
      }
    }
    // A seat whose history could not be read is listed with its unknown, never left out as if it had done nothing.
    const listUncovered = (seats: readonly (EdgCodexRolloutCoverageFact | EdgClaudeTranscriptCoverageFact)[]): number => {
      const uncovered = seats.filter((seat) => !seat.windowCovered && selectsSeat(seat));
      for (const seat of uncovered) seatBucketOf(seat);
      return uncovered.length;
    };
    claudeTranscriptUncoveredSeats = listUncovered(claudeNative.coverage);
    codexRolloutUncoveredSeats = listUncovered(codexRolloutCoverage);
  }

  let codeModeFlagGraphs = 0;
  let verifiedCodeModeGraphs = 0;
  let unverifiableCodeModeGraphs = 0;

  for (const { graph, codeMode: cmKind, executions: matchingExecs, certificates: matchingCerts, updatedInWindow } of selectEdgGraphs(store, filter)) {
    const bucketKey = JSON.stringify([graph.rigId, graph.ownerSession]);
    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      bucket = emptyRigSeatBucket(graph.rigId, graph.ownerSession);
      buckets.set(bucketKey, bucket);
    }

    let cmBucket = codeModeBuckets.get(cmKind);
    if (!cmBucket) {
      cmBucket = {
        codeMode: cmKind,
        graphs: 0,
        executions: 0,
        certificates: 0,
        fallbackGraphs: 0,
        guardMissFallbacks: 0,
        causes: new Map(),
        resumes: 0,
        boundaries: new Map(),
        jevSelectorCalls: 0,
        jevMeasuredTokens: 0,
        jevUnmeasuredCalls: 0,
        shape: emptyShape(),
      };
      codeModeBuckets.set(cmKind, cmBucket);
    }

    graphs += 1;
    bucket.graphs += 1;
    cmBucket.graphs += 1;
    if (cmKind === "code_mode") {
      codeModeFlagGraphs += 1;
      if (bucket.codeExecCalls > 0 || bucket.codexNativeExecCells > 0 || bucket.claudeReplCells > 0) {
        verifiedCodeModeGraphs += 1;
      } else if (codeModeCallEvidenceOf(bucket.ownerSession) === "unknown") {
        // review-282b F2: no call found and not every source of this owner's calls was read: unknown, never a complete zero.
        unverifiableCodeModeGraphs += 1;
      }
    }

    const nodeCount = graphNodeCountOf(graph.specJson);
    recordShape(totalShape, nodeCount);
    recordShape(bucket.shape, nodeCount);
    recordShape(cmBucket.shape, nodeCount);

    // workspaces-q082e: every fallback counts once, under its own cause; only a guard_miss cause counts as a guard-miss fallback.
    const cause = fallbackCauseOfStatus(graph.status);
    if (cause !== null && updatedInWindow) {
      fallbackGraphs += 1;
      bucket.fallbackGraphs += 1;
      cmBucket.fallbackGraphs += 1;
      for (const causes of [totalCauses, bucket.causes, cmBucket.causes]) causes.set(cause, (causes.get(cause) ?? 0) + 1);
      if (cause === "guard_miss") {
        guardMissFallbacks += 1;
        bucket.guardMissFallbacks += 1;
        cmBucket.guardMissFallbacks += 1;
      }
    }

    executions += matchingExecs.length;
    bucket.executions += matchingExecs.length;
    cmBucket.executions += matchingExecs.length;

    // F1: EDG stamps the graph-level attempt number onto every node executed during that resume,
    // so count distinct attempt > 1 values per graph rather than raw node-execution rows.
    const resumedAttempts: Set<number> = new Set();
    for (const exec of matchingExecs) {
      if (exec.attempt > 1) resumedAttempts.add(exec.attempt);
    }
    const graphResumes = resumedAttempts.size;
    resumes += graphResumes;
    bucket.resumes += graphResumes;
    cmBucket.resumes += graphResumes;

    certificates += matchingCerts.length;
    bucket.certificates += matchingCerts.length;
    cmBucket.certificates += matchingCerts.length;

    for (const cert of matchingCerts) {
      const boundaryKind = cert.bypassedBoundary.kind;
      totalBoundaries.set(boundaryKind, (totalBoundaries.get(boundaryKind) ?? 0) + 1);
      bucket.boundaries.set(boundaryKind, (bucket.boundaries.get(boundaryKind) ?? 0) + 1);
      cmBucket.boundaries.set(boundaryKind, (cmBucket.boundaries.get(boundaryKind) ?? 0) + 1);

      if (cert.selectorKind.kind === "jev") {
        jevSelectorCalls += 1;
        bucket.jevSelectorCalls += 1;
        cmBucket.jevSelectorCalls += 1;
        if (cert.selectorTokens.kind === "measured") {
          jevMeasuredTokens += cert.selectorTokens.value;
          bucket.jevMeasuredTokens += cert.selectorTokens.value;
          cmBucket.jevMeasuredTokens += cert.selectorTokens.value;
        } else {
          jevUnmeasuredCalls += 1;
          bucket.jevUnmeasuredCalls += 1;
          cmBucket.jevUnmeasuredCalls += 1;
        }
      }
    }
  }

  const byCodeMode: EdgCodeModeSummaryBucket[] = [];
  for (const kind of EDG_CODE_MODE_ORDER) {
    const b = codeModeBuckets.get(kind);
    if (!b) continue;
    byCodeMode.push({
      codeMode: b.codeMode,
      graphs: b.graphs,
      executions: b.executions,
      certificates: b.certificates,
      fallbackGraphs: b.fallbackGraphs,
      guardMissFallbacks: b.guardMissFallbacks,
      fallbacksByCause: Object.fromEntries(b.causes),
      resumes: b.resumes,
      bypassesByBoundary: Object.fromEntries(b.boundaries),
      jevSelectorCalls: b.jevSelectorCalls,
      jevSelectorTokens: { measured: b.jevMeasuredTokens, unmeasuredCalls: b.jevUnmeasuredCalls },
      graphShape: finishShape(b.shape),
    });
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
      guardMissFallbacks: b.guardMissFallbacks,
      fallbacksByCause: Object.fromEntries(b.causes),
      resumes: b.resumes,
      bypassesByBoundary: Object.fromEntries(b.boundaries),
      jevSelectorCalls: b.jevSelectorCalls,
      jevSelectorTokens: { measured: b.jevMeasuredTokens, unmeasuredCalls: b.jevUnmeasuredCalls },
      codeExec: codeExecRead ? {
        calls: b.codeExecCalls,
        errors: b.codeExecErrors,
        bridgeCalls: b.codeExecBridgeCalls,
      } : null,
      codexNativeExec: codexNativeRead ? {
        cells: b.codexNativeExecCells,
        batchedCells: b.codexNativeExecBatchedCells,
        singleCells: b.codexNativeExecSingleCells,
        nestedUnknownCells: b.codexNativeExecNestedUnknownCells,
        nestedCalls: b.codexNativeExecNestedCalls,
      } : null,
      codexRolloutCoverage: b.ownerSession !== null ? (rolloutBySeat.get(b.ownerSession) ?? null) : null,
      claudeNativeRepl: claudeNativeReplCounts(b.claudeReplCells, b.claudeReplToolCalls, claudeTranscriptOf(b.ownerSession)?.windowCovered === true),
      claudeTranscriptCoverage: claudeTranscriptOf(b.ownerSession),
      graphShape: finishShape(b.shape),
    }));

  const codeModeSessionFlagShare = graphs > 0 ? codeModeFlagGraphs / graphs : null;
  const totalVerifiedCodeModeUnits = codeExecCalls + codexNativeCells + claudeReplCells;
  // review-282 F2: an unverifiable Code Mode graph makes the share unknown, never 0.
  const codeModeShare = graphs > 0 && unverifiableCodeModeGraphs === 0
    ? (totalVerifiedCodeModeUnits > 0 ? verifiedCodeModeGraphs / graphs : 0)
    : null;
  const codeModeShareCoverage: EdgCodeModeShareCoverage = {
    status: unverifiableCodeModeGraphs > 0 ? "partial" : "complete",
    verifiedGraphs: verifiedCodeModeGraphs,
    unverifiableGraphs: unverifiableCodeModeGraphs,
  };

  return {
    graphs,
    executions,
    certificates,
    fallbackGraphs,
    guardMissFallbacks,
    fallbacksByCause: Object.fromEntries(totalCauses),
    resumes,
    bypassesByBoundary: Object.fromEntries(totalBoundaries),
    jevSelectorCalls,
    jevSelectorTokens: { measured: jevMeasuredTokens, unmeasuredCalls: jevUnmeasuredCalls },
    codeModeSessionFlagShare,
    codeModeShare,
    codeModeShareCoverage,
    codeExec: codeExecRead ? {
      calls: codeExecCalls,
      errors: codeExecErrors,
      bridgeCalls: codeExecBridgeCalls,
    } : null,
    codeExecAvailability: availability.codeExec,
    codexNativeExec: codexNativeRead ? {
      cells: codexNativeCells,
      batchedCells: codexNativeBatchedCells,
      singleCells: codexNativeSingleCells,
      nestedUnknownCells: codexNativeNestedUnknownCells,
      nestedCalls: codexNativeNestedCalls,
    } : null,
    codexNativeExecAvailability: nativeCountAvailability(availability.codexNativeExec, codexRolloutUncoveredSeats),
    codexRolloutUncoveredSeats,
    claudeNativeRepl: claudeNative.availability === "complete"
      ? claudeNativeReplCounts(claudeReplCells, claudeReplToolCalls, claudeTranscriptUncoveredSeats === 0)
      : null,
    claudeNativeReplAvailability: nativeCountAvailability(claudeNative.availability, claudeTranscriptUncoveredSeats),
    claudeTranscriptUncoveredSeats,
    graphShape: finishShape(totalShape),
    window: {
      since: filter.sinceIso,
      until: filter.untilIso,
      windowHours: filter.windowHours,
    },
    filters: {
      rig: filter.rig,
      seat: filter.seat,
      codeMode: codeModeFilter,
    },
    byCodeMode,
    byRigSeat,
  };
}

/** workspaces-q082e: one graph in the read-only listing: its identity, status and fallback cause, so a census needs no filesystem read. */
export interface EdgGraphListEntry {
  readonly graphId: string;
  readonly rigId: string | null;
  readonly ownerSession: string | null;
  readonly scope: StoredEdgGraph["scope"]["kind"];
  readonly status: StoredEdgGraph["status"]["kind"];
  /** Null unless the graph fell back; "unknown" for a fallback recorded before causes were kept. */
  readonly fallbackCause: FallbackCause | null;
  readonly codeMode: EdgCodeModeKind;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Executions that started inside the window. */
  readonly executions: number;
  /** workspaces-vf4pb.2: declared node count from `specJson` (`null` if unparseable). */
  readonly nodeCount: number | null;
}

export interface EdgGraphListing {
  readonly window: EdgSummaryReport["window"];
  readonly filters: EdgSummaryReport["filters"];
  /** Every graph the filter and window select, in store order (the same selection the summary counts). */
  readonly graphs: readonly EdgGraphListEntry[];
}

/** List the graphs the summary would count, under the same validated filter (pure, deterministic, no cap: a census never samples). */
export function listEdgGraphs(
  store: Pick<EdgGraphStore, "listGraphs" | "listExecutions" | "listCertificates">,
  filter: EdgSummaryFilter,
): EdgGraphListing {
  return {
    window: { since: filter.sinceIso, until: filter.untilIso, windowHours: filter.windowHours },
    filters: { rig: filter.rig, seat: filter.seat, codeMode: filter.codeMode ?? null },
    graphs: selectEdgGraphs(store, filter).map(({ graph, codeMode, executions }) => ({
      graphId: graph.graphId, rigId: graph.rigId, ownerSession: graph.ownerSession, scope: graph.scope.kind, status: graph.status.kind,
      fallbackCause: fallbackCauseOfStatus(graph.status), codeMode, createdAt: graph.createdAt, updatedAt: graph.updatedAt,
      executions: executions.length,
      nodeCount: graphNodeCountOf(graph.specJson),
    })),
  };
}
