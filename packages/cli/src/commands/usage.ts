// 51-08 A4 — `rig usage`: the CLI face of the ONE telemetry projection
// (PM decision 4; the daemon's /api/telemetry/usage/* routes). Facts only:
// tokens/hour, window velocities, honest-unknown rail — thresholds and
// judgments belong to the consumer (the oversight detector). --json is
// verbatim route payload for the scripted detector.
import { Command } from "commander";
import type { EdgCodeModeSummaryBucket, EdgGraphListing, EdgSummaryBucket, EdgSummaryReport } from "@openrig/daemon/edg";
import { DaemonClient } from "../client.js";
import { getDaemonStatus, getDaemonUrl, daemonStatusGuard } from "../daemon-lifecycle.js";
import {
  decodeRefusalPayload,
  formatHumanRefusal,
  isDaemonResponseOk,
  isDaemonServerError,
  printJsonRefusal,
  printRefusalHint,
  refusalHintLine,
  reportGuidedRedirect,
} from "../daemon-refusal.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";

/** Parse a human duration (`90m`, `1h`, `2d`, bare hours `1.5`) into hours.
 *  Returns null on anything unparseable — the caller renders the teaching error. */
export function parseWindowToHours(raw: string): number | null {
  const m = /^(\d+(?:\.\d+)?)([mhd])?$/.exec(raw.trim());
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = m[2] ?? "h";
  if (unit === "m") return n / 60;
  if (unit === "d") return n * 24;
  return n;
}

interface TopPayload {
  ranked: {
    seatSession: string;
    tokensPerHour: number;
    tokensDelta: number;
    resets: number;
    spanHours: number;
    samples: number;
    windows: { window: string; usedPercentFirst: number | null; usedPercentLast: number | null; percentPerHour: number | null }[];
  }[];
  unknown: { seatSession: string; reason: string }[];
  totalRankedSeats: number;
  windowHours: number;
}

interface CostPayload {
  seats: (Record<string, unknown> & { seatSession: string; status: string })[];
  note: string;
}

const tok = (t: unknown): string => {
  const v = t as { input?: number | null; output?: number | null } | undefined;
  return `tokens in ${String(v?.input ?? "?")} / out ${String(v?.output ?? "?")}`;
};

/** A real estimate below a cent prints as "<$0.01", never "$0.00" (which reads as zero); JSON keeps the exact value. */
export function formatUsd(value: number): string {
  return value > 0 && value < 0.005 ? "<$0.01" : `$${value.toFixed(2)}`;
}

/** A Pi seat: the model-priced estimate summed over its own persisted entries, with what isn't in it named. */
function piCostLine(seat: CostPayload["seats"][number]): string {
  const w = (seat["window"] ?? {}) as { piSessionId?: string; since?: string | null; asOf?: string | null };
  const e = (seat["entries"] ?? {}) as { own?: number; ownWithoutCost?: number; errorOrAborted?: number;
    inherited?: { count: number; costUsd: number | null }; unknownOrigin?: { count: number; costUsd: number | null } };
  const t = (seat["tokens"] ?? {}) as { input?: number; output?: number };
  const extras = [
    e.ownWithoutCost ? `${String(e.ownWithoutCost)} entr${e.ownWithoutCost === 1 ? "y" : "ies"} without a cost` : "",
    e.errorOrAborted ? `${String(e.errorOrAborted)} error/aborted turn${e.errorOrAborted === 1 ? "" : "s"} included` : "",
    e.inherited?.count ? `${String(e.inherited.count)} inherited from the fork, not counted${e.inherited.costUsd !== null ? ` (${formatUsd(e.inherited.costUsd)})` : ""}` : "",
    e.unknownOrigin?.count ? `${String(e.unknownOrigin.count)} of unknown origin, not counted${e.unknownOrigin.costUsd !== null ? ` (${formatUsd(e.unknownOrigin.costUsd)})` : ""}` : "",
  ].filter(Boolean).join("; ");
  const piReason = typeof seat["reason"] === "string" ? seat["reason"] : "unknown";
  const head = seat.status === "reported"
    ? `${formatUsd(Number(seat["costUsd"]))} model-priced estimate (Pi persisted entries, ${String(e.own ?? 0)} own entries) for Pi session ${w.piSessionId ?? "unknown"}${w.since ? ` since ${w.since}` : ""}${w.asOf ? `, last ${w.asOf}` : ""}`
    : `cost: not reported (${piReason}) for Pi session ${w.piSessionId ?? "unknown"}`;
  const charge = providerChargeText(seat["providerCharge"]);
  return `${seat.seatSession}  ${head}${extras ? `; ${extras}` : ""}${charge ? `; ${charge}` : ""}  tokens in ${String(t.input ?? "?")} / out ${String(t.output ?? "?")}`;
}

/** OpenRouter's actual charge, beside the estimate: never summed with it, and named when it isn't there. */
function providerChargeText(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "";
  const c = raw as { status?: string; costUsd?: number; estimateForChargedUsd?: number | null;
    requests?: { covered?: number; charged?: number; pending?: number; unavailable?: { count: number; reasons: Record<string, number> };
      notCovered?: { count: number } }; accountContext?: { credentialSources?: string[]; workspaceIds?: string[] } };
  const q = c.requests ?? {};
  const top = (reasons: Record<string, number> | undefined): string =>
    Object.entries(reasons ?? {}).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "unknown";
  const notCovered = q.notCovered?.count ? `, ${String(q.notCovered.count)} not covered` : "";
  switch (c.status) {
    case "reported":
    case "partial": {
      const beside = c.estimateForChargedUsd !== null && c.estimateForChargedUsd !== undefined ? `, Pi estimate for them ${formatUsd(c.estimateForChargedUsd)}` : "";
      const rest = [q.pending ? `${String(q.pending)} pending` : "", q.unavailable?.count ? `${String(q.unavailable.count)} unavailable (${top(q.unavailable.reasons)})` : ""].filter(Boolean).join(", ");
      const who = c.accountContext?.credentialSources?.length ? ` via ${c.accountContext.credentialSources.join(", ")}` : "";
      const charged = q.charged !== undefined ? String(q.charged) : "?";
      const covered = q.covered !== undefined ? String(q.covered) : "?";
      return `OpenRouter charge ${formatUsd(Number(c.costUsd))} USD for ${charged} of ${covered} requests${who}${beside}${rest ? `; ${rest}` : ""}${notCovered} (provider-reported, not added to the estimate)`;
    }
    case "pending": return `OpenRouter charge pending for ${q.pending !== undefined ? String(q.pending) : "?"} request${q.pending === 1 ? "" : "s"}${notCovered}`;
    case "unavailable": return `OpenRouter charge unavailable (${top(q.unavailable?.reasons)})${notCovered}`;
    case "none": return q.covered ? `OpenRouter charge not looked up (usage.pi_openrouter_charge off, or not run yet)${notCovered}` : (q.notCovered?.count ? `OpenRouter charge: ${String(q.notCovered.count)} request${q.notCovered.count === 1 ? "" : "s"} not covered` : "");
    default: return "";
  }
}

export function costLine(seat: CostPayload["seats"][number]): string {
  if (seat["runtime"] === "pi") return piCostLine(seat);
  const w = (seat["window"] ?? {}) as { nativeSessionId?: string | null; since?: string; asOf?: string | null };
  if (seat.status === "reported") {
    const ageSeconds = typeof seat["ageSeconds"] === "number" || typeof seat["ageSeconds"] === "string" ? seat["ageSeconds"] : "?";
    const stale = seat["stale"] ? `, STALE (${String(ageSeconds)}s old; kept as history)` : "";
    const resetCount = Number(seat["resets"]);
    const resets = resetCount > 0 ? `, ${String(resetCount)} reset${resetCount === 1 ? "" : "s"}` : "";
    return `${seat.seatSession}  ${formatUsd(Number(seat["costUsd"]))} client-side estimate (Claude statusline) for session ${w.nativeSessionId ?? "unknown"} since ${w.since ?? "unknown"}, as of ${w.asOf ?? "unknown"}${resets}${stale}  ${tok(seat["tokens"])}`;
  }
  const reason = typeof seat["reason"] === "string" ? seat["reason"] : "unknown";
  const note = typeof seat["note"] === "string" ? seat["note"] : "unknown";
  if (seat.status === "absent") return `${seat.seatSession}  cost: not reported (${reason})  ${tok(seat["tokens"])}`;
  if (seat.status === "no-cost-method") return `${seat.seatSession}  ${tok(seat["tokens"])}  cost: ${note}`;
  return `${seat.seatSession}  cost: unknown (${reason})`;
}

export type EdgSummaryPayload = EdgSummaryReport;

export type FormatEdgGraphListInput = Omit<EdgGraphListing, "graphs"> & {
  readonly graphs: readonly (Omit<EdgGraphListing["graphs"][number], "nodeCount"> & {
    readonly nodeCount?: number | null | undefined;
  })[];
};

/** workspaces-q082e: one line per listed graph (GET /api/graphs): the census view, ids and causes, no run-folder read. */
export function formatEdgGraphListLines(listing: FormatEdgGraphListInput): string[] {
  if (listing.graphs.length === 0) return ["no EDG graphs recorded for this filter/window"];
  return listing.graphs.map((g) => [
    g.graphId,
    `status=${g.status}`,
    `fallback_cause=${g.fallbackCause ?? "-"}`,
    `seat=${g.ownerSession ?? "(unassigned)"}`,
    `code_mode=${g.codeMode}`,
    ...(g.nodeCount !== undefined ? [`nodes=${g.nodeCount === null ? "unknown" : String(g.nodeCount)}`] : []),
    `executions=${String(g.executions)}`,
    `updated=${g.updatedAt}`,
  ].join("  "));
}

function formatBoundarySplit(bypassesByBoundary: Readonly<Record<string, number>>): string {
  const inSeat = bypassesByBoundary["in_seat_turn"] ?? 0;
  const workflow = bypassesByBoundary["daemon_workflow_step"] ?? 0;
  const wakeup = bypassesByBoundary["seat_wakeup"] ?? 0;
  return `in_seat_turn=${String(inSeat)}, daemon_workflow_step=${String(workflow)}, seat_wakeup=${String(wakeup)}`;
}

/** workspaces-q082e: what a summary bucket says about fallbacks. The cause fields are optional here because an older daemon does not send them. */
type EdgFallbackCounts = Pick<EdgSummaryBucket, "fallbackGraphs"> & Partial<Pick<EdgSummaryBucket, "guardMissFallbacks" | "fallbacksByCause">>;

/** Every fallback once, split by its recorded cause; guard_miss_fallbacks counts only guard misses. Never shows a cause it was not sent. */
export function formatEdgFallbacks(counts: EdgFallbackCounts): string {
  const byCause = counts.fallbacksByCause;
  if (byCause === undefined || counts.guardMissFallbacks === undefined) {
    return `fallbacks=${String(counts.fallbackGraphs)} (causes not recorded by this daemon)  guard_miss_fallbacks=unknown`;
  }
  const split = Object.entries(byCause).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([cause, n]) => `${cause}=${String(n)}`).join(", ");
  return `fallbacks=${String(counts.fallbackGraphs)} (${split === "" ? "none" : split})  guard_miss_fallbacks=${String(counts.guardMissFallbacks)}`;
}

function formatJevTokens(
  calls: number,
  tokens: { readonly measured: number; readonly unmeasuredCalls: number },
): string {
  const measuredCalls = Math.max(0, calls - tokens.unmeasuredCalls);
  if (measuredCalls === 0 && tokens.unmeasuredCalls > 0) {
    return `${String(tokens.unmeasuredCalls)} unmeasured`;
  }
  const parts = [`${String(tokens.measured)} measured`];
  if (tokens.unmeasuredCalls > 0) parts.push(`${String(tokens.unmeasuredCalls)} unmeasured`);
  return parts.join(", ");
}

function formatPercent(ratio: number | null | undefined): string {
  if (ratio === undefined || ratio === null || !Number.isFinite(ratio)) return "n/a";
  return `${(ratio * 100).toFixed(1)}%`;
}

function formatGraphShape(
  shape: {
    readonly measuredGraphs: number;
    readonly unmeasuredGraphs: number;
    readonly singleNodeGraphs: number;
    readonly singleNodeGraphShare: number | null;
    readonly avgNodesPerGraph: number | null;
  } | undefined,
): string | null {
  if (!shape) return null;
  if (shape.measuredGraphs === 0) {
    return shape.unmeasuredGraphs > 0 ? `shape=unmeasured(${String(shape.unmeasuredGraphs)})` : null;
  }
  const avg = shape.avgNodesPerGraph === null ? "n/a" : shape.avgNodesPerGraph.toFixed(2);
  const unmeasuredSuffix = shape.unmeasuredGraphs > 0 ? ` unmeasured=${String(shape.unmeasuredGraphs)}` : "";
  return `single_node=${String(shape.singleNodeGraphs)}/${String(shape.measuredGraphs)} (${formatPercent(shape.singleNodeGraphShare)})  avg_nodes=${avg}${unmeasuredSuffix}`;
}

/**
 * workspaces-7k6e8: why a total is not a full count; null when it is one. An availability this version does not know, from a daemon of
 * another version, is shown by name: it is never taken for complete.
 */
function uncoveredReason(availability: string | undefined, uncoveredSeats: number | undefined, words: { readonly unlisted: string; readonly history: string }): string | null {
  if (availability === "unreadable") return words.unlisted;
  if (availability === "unavailable") return "not read";
  const uncovered = uncoveredSeats ? `${words.history} not covered for ${String(uncoveredSeats)} seat(s)` : null;
  if (availability === undefined || availability === "complete") return uncovered;
  if (availability === "partial") return uncovered ?? "partly read";
  const named = `availability ${JSON.stringify(availability)}`;
  return uncovered === null ? named : `${named}; ${uncovered}`;
}

const UNCOVERED_WORDS = {
  codexExec: { unlisted: "rollout targets unreadable", history: "rollout" },
  claudeRepl: { unlisted: "seats could not be listed", history: "transcript" },
} as const;

function formatCodeExecCounts(
  codeExec: { readonly calls: number; readonly errors: number; readonly bridgeCalls: number } | null | undefined,
  uncovered: string | null = null,
): string | null {
  if (codeExec === undefined) return null;
  if (codeExec === null) return uncovered === null ? "openrig_code_exec: unknown" : `openrig_code_exec: unknown (${uncovered})`;
  const relation = uncovered === null ? "=" : ">=";
  const caveat = uncovered === null ? "" : ` (${uncovered})`;
  return `openrig_code_exec: calls${relation}${String(codeExec.calls)}  errors${relation}${String(codeExec.errors)}  bridge_calls${relation}${String(codeExec.bridgeCalls)}${caveat}`;
}

function formatCodexNativeExecCounts(
  nativeExec: {
    readonly cells: number;
    readonly batchedCells: number;
    readonly singleCells: number;
    readonly nestedUnknownCells?: number;
    readonly nestedCalls: number;
  } | null | undefined,
  uncovered: string | null = null,
  windowCovered = true,
): string | null {
  if (nativeExec === undefined) return null;
  if (nativeExec === null) return uncovered === null ? "codex_exec: unknown" : `codex_exec: unknown (${uncovered})`;
  // review-282 F1: a cell whose code could not be lexed counts once with its nested calls unknown, never guessed.
  const relation = windowCovered && uncovered === null ? "=" : ">=";
  const caveat = uncovered === null ? "" : `; ${uncovered}`;
  const unknown = nativeExec.nestedUnknownCells ?? 0;
  const unknownText = unknown > 0 ? `, nested_unknown${relation}${String(unknown)}` : "";
  return `codex_exec: cells${relation}${String(nativeExec.cells)} (batched${relation}${String(nativeExec.batchedCells)}, single${relation}${String(nativeExec.singleCells)}, nested${relation}${String(nativeExec.nestedCalls)}${unknownText}${caveat})`;
}

/** review-282 F2: the honest share, or "unknown" with its lower bound when some Code Mode graph's Codex rollout or Claude
 *  transcript did not cover the window. */
function formatCodeModeShare(
  share: number | null | undefined,
  coverage: { readonly status: "complete" | "partial"; readonly verifiedGraphs: number; readonly unverifiableGraphs: number } | undefined,
  graphs: number,
): string {
  if (coverage?.status === "partial") {
    const lowerBound = graphs > 0 ? coverage.verifiedGraphs / graphs : null;
    return `code_mode_share=unknown (>= ${formatPercent(lowerBound)}; rollout or transcript coverage incomplete for ${String(coverage.unverifiableGraphs)} Code Mode graph(s))`;
  }
  return `code_mode_share=${formatPercent(share)}`;
}

/** review-282 F2: name a Codex seat whose rollout read does not cover the window; nothing when it does or was not read. */
function formatCodexRolloutCoverage(
  coverage: { readonly status: string; readonly windowCovered: boolean } | null | undefined,
): string | null {
  if (!coverage || coverage.windowCovered) return null;
  return `codex_rollout=${coverage.status} (window not covered)`;
}

/** workspaces-vf4pb.5: native Claude Code Mode counts. A read that does not cover the window gives a lower bound, or unknown when it
 *  found nothing: never 0. */
function formatClaudeNativeReplCounts(counts: EdgSummaryReport["claudeNativeRepl"] | undefined, uncovered: string | null): string | null {
  if (counts === undefined) return null;
  if (counts === null) return uncovered === null ? "claude_repl: unknown" : `claude_repl: unknown (${uncovered})`;
  const relation = uncovered === null ? "=" : ">=";
  const caveat = uncovered === null ? "" : `; ${uncovered}`;
  return `claude_repl: cells${relation}${String(counts.cells)} (tool_calls${relation}${String(counts.toolCalls)}${caveat})`;
}

/** One seat's native Claude Code Mode; nothing for a seat that is no Claude seat, or for an older daemon. */
function formatClaudeSeatRepl(bucket: FormatEdgBucketInput): string | null {
  const coverage = bucket.claudeTranscriptCoverage;
  if (!coverage) return null;
  return formatClaudeNativeReplCounts(bucket.claudeNativeRepl, coverage.windowCovered ? null : `transcript ${coverage.status}`);
}

type FormatEdgCodeModeBucketInput = Omit<EdgCodeModeSummaryBucket, "graphShape"> & Partial<Pick<EdgCodeModeSummaryBucket, "graphShape">>;

function formatEdgCodeModeLine(bucket: FormatEdgCodeModeBucketInput): string {
  const shapeText = formatGraphShape(bucket.graphShape);
  return [
    `  code_mode=${bucket.codeMode}`,
    `graphs=${String(bucket.graphs)}`,
    `executions=${String(bucket.executions)}`,
    `certified_bypasses=${String(bucket.certificates)} (${formatBoundarySplit(bucket.bypassesByBoundary)})`,
    formatEdgFallbacks(bucket),
    `resumes=${String(bucket.resumes)}`,
    `jev_selector_calls=${String(bucket.jevSelectorCalls)} (tokens: ${formatJevTokens(bucket.jevSelectorCalls, bucket.jevSelectorTokens)})`,
    ...(shapeText ? [shapeText] : []),
  ].join("  ");
}

type FormatEdgBucketInput = Omit<EdgSummaryBucket, "codeExec" | "codexNativeExec" | "codexRolloutCoverage" | "claudeNativeRepl" | "claudeTranscriptCoverage" | "graphShape"> &
  Partial<Pick<EdgSummaryBucket, "codeExec" | "codexNativeExec" | "codexRolloutCoverage" | "claudeNativeRepl" | "claudeTranscriptCoverage" | "graphShape">>;

function formatEdgBucketLine(bucket: FormatEdgBucketInput): string {
  const rig = bucket.rigId ?? "(unassigned)";
  const seat = bucket.ownerSession ?? "(unassigned)";
  const execText = formatCodeExecCounts(bucket.codeExec);
  const nativeText = formatCodexNativeExecCounts(bucket.codexNativeExec, null, bucket.codexRolloutCoverage?.windowCovered ?? true);
  const rolloutText = formatCodexRolloutCoverage(bucket.codexRolloutCoverage);
  const claudeText = formatClaudeSeatRepl(bucket);
  const shapeText = formatGraphShape(bucket.graphShape);
  return [
    `  rig=${rig}`,
    `seat=${seat}`,
    `graphs=${String(bucket.graphs)}`,
    `executions=${String(bucket.executions)}`,
    `certified_bypasses=${String(bucket.certificates)} (${formatBoundarySplit(bucket.bypassesByBoundary)})`,
    formatEdgFallbacks(bucket),
    `resumes=${String(bucket.resumes)}`,
    `jev_selector_calls=${String(bucket.jevSelectorCalls)} (tokens: ${formatJevTokens(bucket.jevSelectorCalls, bucket.jevSelectorTokens)})`,
    ...(execText ? [execText] : []),
    ...(nativeText ? [nativeText] : []),
    ...(rolloutText ? [rolloutText] : []),
    ...(claudeText ? [claudeText] : []),
    ...(shapeText ? [shapeText] : []),
  ].join("  ");
}

export type FormatEdgSummaryInput = Omit<
  EdgSummaryReport,
  "codeModeShare" | "codeModeShareCoverage" | "codeModeSessionFlagShare" | "codeExec" | "codeExecAvailability" | "codexNativeExec" | "codexNativeExecAvailability" | "claudeNativeRepl" | "claudeNativeReplAvailability" | "claudeTranscriptUncoveredSeats" | "codexRolloutUncoveredSeats" | "graphShape" | "byCodeMode" | "byRigSeat"
> &
  Partial<Pick<EdgSummaryReport, "codeModeShare" | "codeModeShareCoverage" | "codeModeSessionFlagShare" | "codeExec" | "codexNativeExec" | "claudeNativeRepl" | "claudeTranscriptUncoveredSeats" | "codexRolloutUncoveredSeats" | "graphShape">> & {
    /** Any text: a daemon of another version may send a value this CLI does not know. */
    readonly codeExecAvailability?: string;
    readonly codexNativeExecAvailability?: string;
    readonly claudeNativeReplAvailability?: string;
    readonly byCodeMode: readonly FormatEdgCodeModeBucketInput[];
    readonly byRigSeat: readonly FormatEdgBucketInput[];
  };

/** Pure human formatter for GET /api/graphs/summary (RFC §7.1): factual counts only, never synthetic savings. */
export function formatEdgSummaryLines(
  summary: FormatEdgSummaryInput,
  opts?: { readonly windowLabel?: string | undefined },
): string[] {
  const scopeParts: string[] = [];
  if (opts?.windowLabel) {
    scopeParts.push(`last ${opts.windowLabel}`);
  } else if (summary.window.windowHours !== null) {
    scopeParts.push(`last ${String(summary.window.windowHours)}h`);
  } else if (summary.window.since !== null || summary.window.until !== null) {
    scopeParts.push(`${summary.window.since ?? "-inf"}..${summary.window.until ?? "now"}`);
  } else {
    scopeParts.push("all time");
  }
  if (summary.filters.rig !== null) scopeParts.push(`rig=${summary.filters.rig}`);
  if (summary.filters.seat !== null) scopeParts.push(`seat=${summary.filters.seat}`);
  if (summary.filters.codeMode !== null) scopeParts.push(`code_mode=${summary.filters.codeMode}`);

  const codeExecCalls = summary.codeExec?.calls ?? 0;
  const codexNativeCells = summary.codexNativeExec?.cells ?? 0;
  const claudeCells = summary.claudeNativeRepl?.cells ?? 0;
  const claudeLine = formatClaudeNativeReplCounts(
    summary.claudeNativeRepl,
    uncoveredReason(summary.claudeNativeReplAvailability, summary.claudeTranscriptUncoveredSeats, UNCOVERED_WORDS.claudeRepl),
  );
  const codeExecLine = formatCodeExecCounts(summary.codeExec, uncoveredReason(summary.codeExecAvailability, 0, UNCOVERED_WORDS.codexExec));
  const codexUncovered = uncoveredReason(summary.codexNativeExecAvailability, summary.codexRolloutUncoveredSeats, UNCOVERED_WORDS.codexExec);
  const codexNativeLine = formatCodexNativeExecCounts(summary.codexNativeExec, codexUncovered);
  if (summary.graphs === 0 && summary.executions === 0 && summary.certificates === 0 && codeExecCalls === 0 && codexNativeCells === 0 && claudeCells === 0) {
    // review-282c F2: an empty window whose call sources were not read says so; it never reads like a measured empty one.
    const unread = [
      ...(summary.codeExec === null && codeExecLine ? [codeExecLine] : []),
      ...((summary.codexNativeExec === null || codexUncovered !== null) && codexNativeLine ? [codexNativeLine] : []),
      ...(summary.claudeNativeRepl === null && claudeLine ? [claudeLine] : []),
    ];
    return [
      `EDG FACTUAL COUNTS (${scopeParts.join(", ")})`,
      "no EDG graphs recorded for this filter/window",
      ...(unread.length > 0 ? [`code mode: ${unread.join("  ")}`] : []),
    ];
  }

  const lines: string[] = [
    `EDG FACTUAL COUNTS (${scopeParts.join(", ")})`,
    `totals: graphs=${String(summary.graphs)}  executions=${String(summary.executions)}  certified_bypasses=${String(summary.certificates)} (${formatBoundarySplit(summary.bypassesByBoundary)})  ${formatEdgFallbacks(summary)}  resumes=${String(summary.resumes)}  jev_selector_calls=${String(summary.jevSelectorCalls)} (tokens: ${formatJevTokens(summary.jevSelectorCalls, summary.jevSelectorTokens)})`,
  ];
  const shapeLine = formatGraphShape(summary.graphShape);
  if (shapeLine) {
    lines.push(`graph shape: ${shapeLine}`);
  }
  const shareKnown = summary.codeModeShare !== undefined || summary.codeModeShareCoverage !== undefined;
  if (codeExecLine || codexNativeLine || claudeLine || shareKnown || summary.codeModeSessionFlagShare !== undefined) {
    const cmParts: string[] = [];
    if (shareKnown) {
      cmParts.push(formatCodeModeShare(summary.codeModeShare, summary.codeModeShareCoverage, summary.graphs));
    }
    if (summary.codeModeSessionFlagShare !== undefined) {
      cmParts.push(`session_flag_share=${formatPercent(summary.codeModeSessionFlagShare)}`);
    }
    if (codeExecLine) cmParts.push(codeExecLine);
    if (codexNativeLine) cmParts.push(codexNativeLine);
    if (claudeLine) cmParts.push(claudeLine);
    lines.push(`code mode: ${cmParts.join("  ")}`);
  }
  const hasRecordedCodeMode = summary.byCodeMode.some((b) => b.codeMode !== "unrecorded");
  if (summary.byCodeMode.length > 0 && (summary.filters.codeMode !== null || hasRecordedCodeMode)) {
    lines.push("by code mode:");
    for (const bucket of summary.byCodeMode) {
      lines.push(formatEdgCodeModeLine(bucket));
    }
  }
  if (summary.byRigSeat.length > 0) {
    lines.push("by rig / seat:");
    for (const bucket of summary.byRigSeat) {
      lines.push(formatEdgBucketLine(bucket));
    }
  }
  lines.push("factual counts only — use paired evals to measure token delta");
  return lines;
}

export function usageCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("usage").description(
    "Per-seat token telemetry and factual EDG counts (top, cost, series, edg) — facts only",
  );
  const getDeps = (): StatusDeps =>
    depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  async function getClient(deps: StatusDeps, json?: boolean): Promise<DaemonClient | null> {
    const status = await getDaemonStatus(deps.lifecycleDeps);
    if (!daemonStatusGuard(status, { json: Boolean(json) })) return null;
    return deps.clientFactory(getDaemonUrl(status));
  }

  function handleHttpError(res: { status: number; data: unknown }, label: string, json?: boolean): boolean {
    if (reportGuidedRedirect(res, Boolean(json))) return true;
    const payload = decodeRefusalPayload(res.data);
    if (refusalHintLine(payload) !== null) {
      if (json && printJsonRefusal(payload)) {
        if (isDaemonServerError(res)) process.exitCode = 2;
        return true;
      }
      console.error(formatHumanRefusal(payload, res.status));
      printRefusalHint(payload);
      process.exitCode = isDaemonServerError(res) ? 2 : 1;
      return true;
    }
    if (isDaemonResponseOk(res)) return false;
    if (json) {
      console.log(JSON.stringify(res.data, null, 2));
    } else {
      const p = (res.data ?? {}) as { error?: unknown };
      console.error(p.error ?? `${label} failed (HTTP ${String(res.status)})`);
      printRefusalHint(res.data);
    }
    process.exitCode = isDaemonServerError(res) ? 2 : 1;
    return true;
  }

  cmd
    .command("top")
    .description("top-N seats by token burn over the window")
    .option("--window <duration>", "look-back window (90m, 1h, 2d, or bare hours)", "1h")
    .option("--top <n>", "cap the ranking to N seats")
    .option("--json", "machine-readable (verbatim route payload)")
    .action(async (opts: { window: string; top?: string; json?: boolean }) => {
      const hours = parseWindowToHours(opts.window);
      if (hours === null) {
        console.error(
          `invalid --window "${opts.window}" — accepted forms: 90m, 1h, 2d, or bare hours like 1.5`,
        );
        process.exitCode = 1;
        return;
      }
      const deps = getDeps();
      const client = await getClient(deps, opts.json);
      if (!client) return;
      const params = new URLSearchParams({ window_hours: String(hours) });
      if (opts.top !== undefined) params.set("top", opts.top);
      const res = await client.get<TopPayload>(`/api/telemetry/usage/top?${params.toString()}`);
      if (handleHttpError(res, "usage top", opts.json)) return;
      if (opts.json) {
        console.log(JSON.stringify(res.data, null, 2));
        return;
      }
      const body = res.data;
      if (body.ranked.length === 0 && body.unknown.length === 0) {
        console.log(`no usage samples in the last ${opts.window} — the series is empty`);
        return;
      }
      console.log(`TOP TOKEN BURN — last ${opts.window} (${String(body.totalRankedSeats)} seats ranked)`);
      for (const [i, r] of body.ranked.entries()) {
        const winPart = r.windows
          .map((w) => `${w.window}: ${String(w.usedPercentLast ?? "?")}%${w.percentPerHour !== null ? ` (${w.percentPerHour >= 0 ? "+" : ""}${w.percentPerHour.toFixed(1)}%/h)` : ""}`)
          .join("  ");
        const resetPart = r.resets > 0 ? `  resets:${String(r.resets)}` : "";
        console.log(
          `${String(i + 1)}. ${r.seatSession}  ${Math.round(r.tokensPerHour).toLocaleString()} tok/h  (${r.tokensDelta.toLocaleString()} over ${r.spanHours.toFixed(1)}h, ${String(r.samples)} samples)${resetPart}${winPart ? `  ${winPart}` : ""}`,
        );
      }
      for (const u of body.unknown) {
        console.log(`?  ${u.seatSession}  unknown (${u.reason})`); // honest rail — never a 0 row
      }
    });

  cmd
    .command("cost")
    .description("what each seat's harness reports about cost, beside tokens: kind, source, window and coverage")
    .option("--seat <session>", "one seat session")
    .option("--json", "machine-readable (verbatim route payload)")
    .addHelpText("after", `
Claude seats show the statusline's cost.total_cost_usd: a client-side estimate, cumulative for one
native session since its last reset (not an invoice). Codex seats show tokens and that the inspected
method reports no cost. A missing figure reads as missing and an old one as stale, never as $0; no
subscription window is shown in dollars. Earlier values stay in rig usage series --lane context.
With usage.pi_cost_facts on (default off), Pi seats show Pi's model-priced estimate summed over
their own persisted session entries, each counted once; entries a fork copied in are shown apart and
not counted, and an entry without a cost is named, not counted as zero.
With usage.pi_openrouter_charge on as well (default off), OpenRouter's actual charge for those requests
is shown beside the estimate (never added to it), when the seat's OpenRouter key is the one OpenRig
forwarded; requests it can't charge are counted with the reason. Turning it off stops new lookups;
outcomes recorded while it was on stay visible.
`)
    .action(async (opts: { seat?: string; json?: boolean }) => {
      const deps = getDeps();
      const client = await getClient(deps, opts.json);
      if (!client) return;
      const params = new URLSearchParams();
      if (opts.seat) params.set("seat", opts.seat);
      const res = await client.get<CostPayload>(`/api/telemetry/usage/cost${params.size ? `?${params.toString()}` : ""}`);
      if (handleHttpError(res, "usage cost", opts.json)) return;
      if (opts.json) {
        console.log(JSON.stringify(res.data, null, 2));
        return;
      }
      const body = res.data;
      if (body.seats.length === 0) {
        console.log("no usage samples yet: no seat has reported tokens or cost");
        return;
      }
      for (const seat of body.seats) console.log(costLine(seat));
      console.log(body.note);
    });

  cmd
    .command("series")
    .description("raw per-seat usage samples, oldest first")
    .option("--seat <session>", "filter to one seat session")
    .option("--lane <lane>", "context | provider_window")
    .option("--since <iso>", "absolute lower bound on captured_at (inclusive)")
    .option("--until <iso>", "absolute upper bound on captured_at (exclusive)")
    .option("--limit <n>", "max rows")
    .option("--json", "machine-readable (verbatim route payload)")
    .action(async (opts: { seat?: string; lane?: string; since?: string; until?: string; limit?: string; json?: boolean }) => {
      const deps = getDeps();
      const client = await getClient(deps, opts.json);
      if (!client) return;
      const params = new URLSearchParams();
      if (opts.seat) params.set("seat", opts.seat);
      if (opts.lane) params.set("lane", opts.lane);
      if (opts.since) params.set("since", opts.since);
      if (opts.until) params.set("until", opts.until);
      if (opts.limit) params.set("limit", opts.limit);
      const qs = params.toString();
      interface SeriesRow {
        lane?: string;
        window?: string;
        windowUsedPercent?: number | null;
        totalInputTokens?: number | null;
        totalOutputTokens?: number | null;
        usedPercentage?: number | null;
        capturedAt?: string;
        seatSession?: string;
      }
      const res = await client.get<{ rows: SeriesRow[] }>(
        `/api/telemetry/usage/series${qs ? `?${qs}` : ""}`,
      );
      if (handleHttpError(res, "usage series", opts.json)) return;
      if (opts.json) {
        console.log(JSON.stringify(res.data, null, 2));
        return;
      }
      const rows = res.data.rows;
      if (rows.length === 0) {
        console.log("no samples match — the series is empty for this filter");
        return;
      }
      for (const r of rows) {
        const lane = r.lane === "provider_window"
          ? `${r.window ?? "unknown"} ${String(r.windowUsedPercent ?? "?")}%`
          : `tokens ${String(r.totalInputTokens ?? "?")}/${String(r.totalOutputTokens ?? "?")} used ${String(r.usedPercentage ?? "?")}%`;
        console.log(`${r.capturedAt ?? "unknown"}  ${r.seatSession ?? "unknown"}  [${r.lane ?? "unknown"}] ${lane}`);
      }
    });

  cmd
    .command("edg")
    .description("factual EDG counts per rig, seat, and window (bypasses by boundary, fallbacks, resumes, Jev calls)")
    .option("--rig <rig>", "filter to one rig")
    .option("--seat <session>", "filter to one seat session")
    .option("--code-mode <mode>", "filter by code mode (code_mode, standard, or unrecorded)")
    .option("--window <duration>", "look-back window (90m, 1h, 2d, or bare hours)")
    .option("--since <iso>", "absolute lower bound (inclusive ISO timestamp)")
    .option("--until <iso>", "absolute upper bound (exclusive ISO timestamp)")
    .option("--graphs", "list each graph (id, status, fallback cause) instead of counts (GET /api/graphs)")
    .option("--json", "machine-readable (verbatim GET /api/graphs/summary payload, or GET /api/graphs with --graphs)")
    .action(async (opts: { rig?: string; seat?: string; codeMode?: string; window?: string; since?: string; until?: string; graphs?: boolean; json?: boolean }) => {
      if (opts.window !== undefined && (opts.since !== undefined || opts.until !== undefined)) {
        console.error("cannot combine --window with --since or --until — pass --window alone, or --since/--until");
        process.exitCode = 1;
        return;
      }
      if (
        opts.codeMode !== undefined
        && opts.codeMode !== "code_mode"
        && opts.codeMode !== "standard"
        && opts.codeMode !== "unrecorded"
      ) {
        console.error(
          `invalid --code-mode "${opts.codeMode}" — accepted values: code_mode, standard, unrecorded`,
        );
        process.exitCode = 1;
        return;
      }
      const params = new URLSearchParams();
      if (opts.window !== undefined) {
        const hours = parseWindowToHours(opts.window);
        if (hours === null) {
          console.error(
            `invalid --window "${opts.window}" — accepted forms: 90m, 1h, 2d, or bare hours like 1.5`,
          );
          process.exitCode = 1;
          return;
        }
        params.set("window_hours", String(hours));
      }
      if (opts.rig !== undefined) params.set("rig", opts.rig);
      if (opts.seat !== undefined) params.set("seat", opts.seat);
      if (opts.codeMode !== undefined) params.set("code_mode", opts.codeMode);
      if (opts.since !== undefined) params.set("since", opts.since);
      if (opts.until !== undefined) params.set("until", opts.until);

      const deps = getDeps();
      const client = await getClient(deps, opts.json);
      if (!client) return;
      const qs = params.toString();
      if (opts.graphs === true) {
        const listed = await client.get<EdgGraphListing>(`/api/graphs${qs ? `?${qs}` : ""}`);
        if (handleHttpError(listed, "usage edg --graphs", opts.json)) return;
        if (opts.json) {
          console.log(JSON.stringify(listed.data, null, 2));
          return;
        }
        for (const line of formatEdgGraphListLines(listed.data)) console.log(line);
        return;
      }
      const res = await client.get<EdgSummaryReport>(`/api/graphs/summary${qs ? `?${qs}` : ""}`);
      if (handleHttpError(res, "usage edg", opts.json)) return;
      if (opts.json) {
        console.log(JSON.stringify(res.data, null, 2));
        return;
      }
      for (const line of formatEdgSummaryLines(res.data, { windowLabel: opts.window })) {
        console.log(line);
      }
    });

  return cmd;
}
