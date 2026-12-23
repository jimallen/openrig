import { sectionRule, wrapDetailLines, type ContentLine } from "../detail.js";
import type {
  CostBody,
  CostRead,
  EdgCodeExecCounts,
  EdgCodeModeShareCoverage,
  EdgCodeModeSummaryBucket,
  EdgClaudeNativeReplCounts,
  EdgCodexNativeExecCounts,
  EdgCodexRolloutCoverage,
  EdgGraphShapeSummary,
  EdgSummaryBody,
  EdgSummaryBucket,
  EdgSummaryStatus,
} from "./cost-read.js";
import { noun } from "../words.js";
import { servedTime } from "../time.js";

// Slice 02 — System → Cost: what each seat's harness reports about cost, beside its tokens, from the daemon's cost
// view (the same body `rig usage cost` prints). Each seat's first line is the line `rig usage cost` prints for it, with
// its times in the TUI's one local form, in the view's zone (workspaces-9fa): the same fields, local stamps. The lines
// under it spell out the served kind, source, window and coverage, and every count and reason the daemon served. A
// provider charge sits beside the estimate it matches and is never added to it. Nothing is summed across seats or
// matched here, and a missing figure reads as missing, never as $0.

type Row = Record<string, unknown>;
type Seat = CostBody["seats"][number];

export const COST_HEADER = "this host's daemon only · not fleet-wide · what each harness reports, not an invoice";
export const COST_READ_HINT = "This view reads what the daemon already holds and starts no lookup. The same lines: rig usage cost";

const valStr = (v: unknown): string => (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || typeof v === "bigint" || v === null || v === undefined ? String(v) : JSON.stringify(v));
const str = (v: unknown, fallback = "unknown"): string => (v === null || v === undefined || v === "" ? fallback : valStr(v));

/** A real amount below a cent prints as "<$0.01", never "$0.00" (which reads as zero). As `rig usage cost` prints it. */
export function formatUsd(value: number): string {
  return value > 0 && value < 0.005 ? "<$0.01" : `$${value.toFixed(2)}`;
}

const tok = (t: unknown): string => {
  const v = t as { input?: number | null; output?: number | null } | undefined;
  return `tokens in ${String(v?.input ?? "?")} / out ${String(v?.output ?? "?")}`;
};

/** OpenRouter's actual charge, beside the estimate, as `rig usage cost` words it. */
function providerChargeText(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "";
  const c = raw as { status?: string; costUsd?: number; estimateForChargedUsd?: number | null;
    requests?: { covered?: number; charged?: number; pending?: number; unavailable?: { count: number; reasons: Record<string, number> };
      notCovered?: { count: number } }; accountContext?: { credentialSources?: string[]; workspaceIds?: string[] } };
  const q = c.requests ?? {};
  const top = (reasons: Record<string, number> | undefined): string => Object.entries(reasons ?? {}).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "unknown";
  const notCovered = q.notCovered?.count ? `, ${String(q.notCovered.count)} not covered` : "";
  switch (c.status) {
    case "reported":
    case "partial": {
      const beside = c.estimateForChargedUsd !== null && c.estimateForChargedUsd !== undefined ? `, Pi estimate for them ${formatUsd(c.estimateForChargedUsd)}` : "";
      const rest = [q.pending ? `${String(q.pending)} pending` : "", q.unavailable?.count ? `${String(q.unavailable.count)} unavailable (${top(q.unavailable.reasons)})` : ""].filter(Boolean).join(", ");
      const who = c.accountContext?.credentialSources?.length ? ` via ${c.accountContext.credentialSources.join(", ")}` : "";
      return `OpenRouter charge ${formatUsd(Number(c.costUsd))} USD for ${String(q.charged ?? "?")} of ${String(q.covered ?? "?")} ${noun(q.covered ?? 0, "request")}${who}${beside}${rest ? `; ${rest}` : ""}${notCovered} (provider-reported, not added to the estimate)`;
    }
    case "pending": return `OpenRouter charge pending for ${String(q.pending ?? "?")} request${q.pending === 1 ? "" : "s"}${notCovered}`;
    case "unavailable": return `OpenRouter charge unavailable (${top(q.unavailable?.reasons)})${notCovered}`;
    case "none": return q.covered ? `OpenRouter charge not looked up (usage.pi_openrouter_charge off, or not run yet)${notCovered}` : (q.notCovered?.count ? `OpenRouter charge: ${String(q.notCovered.count)} request${q.notCovered.count === 1 ? "" : "s"} not covered` : "");
    default: return "";
  }
}

function piHeadLine(seat: Seat, timeZone: string): string {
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
  const head = seat.status === "reported"
    ? `${formatUsd(Number(seat["costUsd"]))} model-priced estimate (Pi persisted entries, ${String(e.own ?? 0)} own entries) for Pi session ${w.piSessionId ?? "unknown"}${w.since ? ` since ${servedTime(w.since, timeZone)}` : ""}${w.asOf ? `, last ${servedTime(w.asOf, timeZone)}` : ""}`
    : `cost: not reported (${valStr(seat["reason"])}) for Pi session ${w.piSessionId ?? "unknown"}`;
  const charge = providerChargeText(seat["providerCharge"]);
  return `${seat.seatSession}  ${head}${extras ? `; ${extras}` : ""}${charge ? `; ${charge}` : ""}  tokens in ${String(t.input ?? "?")} / out ${String(t.output ?? "?")}`;
}

/** The line `rig usage cost` prints for this seat. */
export function costHeadLine(seat: Seat, timeZone: string): string {
  if (seat["runtime"] === "pi") return piHeadLine(seat, timeZone);
  const w = (seat["window"] ?? {}) as { nativeSessionId?: string | null; since?: string; asOf?: string | null };
  if (seat.status === "reported") {
    const stale = seat["stale"] ? `, STALE (${valStr(seat["ageSeconds"] ?? "?")}s old; kept as history)` : "";
    const resetCount = Number(seat["resets"]);
    const resets = resetCount > 0 ? `, ${String(resetCount)} reset${resetCount === 1 ? "" : "s"}` : "";
    return `${seat.seatSession}  ${formatUsd(Number(seat["costUsd"]))} client-side estimate (Claude statusline) for session ${w.nativeSessionId ?? "unknown"} since ${servedTime(w.since, timeZone)}, as of ${servedTime(w.asOf, timeZone)}${resets}${stale}  ${tok(seat["tokens"])}`;
  }
  if (seat.status === "absent") return `${seat.seatSession}  cost: not reported (${valStr(seat["reason"])})  ${tok(seat["tokens"])}`;
  if (seat.status === "no-cost-method") return `${seat.seatSession}  ${tok(seat["tokens"])}  cost: ${valStr(seat["note"])}`;
  return `${seat.seatSession}  cost: unknown (${valStr(seat["reason"])})`;
}

const count = (n: number, one: string, many = `${one}s`) => `${String(n)} ${n === 1 ? one : many}`;
const reasons = (label: string, rs: Record<string, number> | undefined): ContentLine[] =>
  Object.entries(rs ?? {}).map(([reason, n]) => ({ text: `      ${label}: ${reason} (${String(n)})` }));

/** The served provider-charge block, in full: never added to the estimate it sits beside. */
function chargeLines(raw: unknown): ContentLine[] {
  if (!raw || typeof raw !== "object") return [];
  const c = raw as Row;
  const q = (c["requests"] ?? {}) as { openRouter?: number; covered?: number; charged?: number; pending?: number;
    unavailable?: { count: number; reasons: Record<string, number> }; notCovered?: { count: number; reasons: Record<string, number> } };
  const a = (c["accountContext"] ?? {}) as { credentialSources?: string[]; workspaceIds?: string[]; byokRequests?: number };
  const money = typeof c["costUsd"] === "number"
    ? `${formatUsd(c["costUsd"])} USD${typeof c["estimateForChargedUsd"] === "number" ? ` (Pi's estimate for the same requests: ${formatUsd(c["estimateForChargedUsd"])})` : ""}`
    : "no charge established";
  const lines: ContentLine[] = [
    { text: `    ${str(c["kind"], "provider charge")}, beside the estimate and never added to it: ${str(c["status"])} · ${money}` },
    { text: `      source: ${str(c["source"])}` },
    { text: `      requests: ${String(q.openRouter ?? "?")} OpenRouter · ${String(q.covered ?? "?")} covered · ${String(q.charged ?? 0)} charged · ${String(q.pending ?? 0)} pending · ${String(q.unavailable?.count ?? 0)} unavailable · ${String(q.notCovered?.count ?? 0)} not covered` },
    ...reasons("unavailable", q.unavailable?.reasons),
    ...reasons("not covered", q.notCovered?.reasons),
    { text: `      account context: credential ${a.credentialSources?.length ? a.credentialSources.join(", ") : "not established"} · workspace ${a.workspaceIds?.length ? a.workspaceIds.join(", ") : "not reported"} · BYOK requests ${String(a.byokRequests ?? 0)}` },
  ];
  if (c["coverage"]) lines.push({ text: `      coverage: ${valStr(c["coverage"])}` });
  return lines;
}

/** Everything the daemon served for this seat beyond its `rig usage cost` line. */
function detailLines(seat: Seat, timeZone: string): ContentLine[] {
  const lines: ContentLine[] = [];
  const w = (seat["window"] ?? {}) as Row;
  if (seat["kind"] || seat["source"]) lines.push({ text: `    ${str(seat["kind"])} · source: ${str(seat["source"])}` });
  if (seat["runtime"] === "pi") {
    lines.push({ text: `    window: Pi session ${str(w["piSessionId"])} · first own entry ${servedTime(w["since"], timeZone, "none")} · last ${servedTime(w["asOf"], timeZone, "none")}` });
    const k = (seat["kinds"] ?? {}) as Record<string, number>;
    if (Object.keys(k).length) lines.push({ text: `    own entries by kind: ${Object.entries(k).map(([kind, n]) => `${kind} ${String(n)}`).join(" · ")}` });
    const e = (seat["entries"] ?? {}) as { own?: number; ownWithoutCost?: number; errorOrAborted?: number;
      inherited?: { count: number; costUsd: number | null }; unknownOrigin?: { count: number; costUsd: number | null } };
    const apart = (n: { count: number; costUsd: number | null } | undefined) =>
      `${String(n?.count ?? 0)}${n?.costUsd !== null && n?.costUsd !== undefined ? ` (${formatUsd(n.costUsd)})` : ""}`;
    lines.push({ text: `    own ${String(e.own ?? 0)} (counted; ${String(e.ownWithoutCost ?? 0)} without a cost, ${String(e.errorOrAborted ?? 0)} error/aborted) · inherited ${apart(e.inherited)} and unknown origin ${apart(e.unknownOrigin)}: shown apart, not counted` });
    const t = (seat["tokens"] ?? {}) as Row;
    lines.push({ text: `    tokens: in ${str(t["input"], "?")} · out ${str(t["output"], "?")} · cache read ${str(t["cacheRead"], "?")} · cache write ${str(t["cacheWrite"], "?")}` });
  } else if (seat["runtime"] === "claude-code" || seat["runtime"] === "codex") {
    const since = w["since"] ? ` · since ${servedTime(w["since"], timeZone)}` : "";
    lines.push({ text: `    window: native session ${str(w["nativeSessionId"], "not reported")}${since} · as of ${servedTime(w["asOf"], timeZone, "not reported")}` });
    if (seat.status === "reported") {
      lines.push({ text: `    resets in this session: ${str(seat["resets"], "0")} · ${seat["stale"] ? `stale: ${str(seat["ageSeconds"], "?")}s old, kept as history` : `fresh (${str(seat["ageSeconds"], "?")}s old)`}` });
    }
  }
  if (seat["coverage"]) lines.push({ text: `    coverage: ${valStr(seat["coverage"])}` });
  lines.push(...chargeLines(seat["providerCharge"]));
  return lines;
}

function formatEdgBoundarySplit(bypassesByBoundary: Readonly<Record<string, number>>): string {
  const inSeat = bypassesByBoundary["in_seat_turn"] ?? 0;
  const workflow = bypassesByBoundary["daemon_workflow_step"] ?? 0;
  const wakeup = bypassesByBoundary["seat_wakeup"] ?? 0;
  return `in_seat_turn=${String(inSeat)}, daemon_workflow_step=${String(workflow)}, seat_wakeup=${String(wakeup)}`;
}

function formatEdgJevTokens(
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

/** workspaces-q082e: the same fallback text as `rig usage edg` (formatEdgFallbacks in CLI usage.ts): every fallback by cause, and only
 *  guard misses as guard_miss_fallbacks; an older daemon without cause fields says so. */
function formatEdgFallbacks(counts: Pick<EdgSummaryBucket, "fallbackGraphs" | "guardMissFallbacks" | "fallbacksByCause">): string {
  const byCause = counts.fallbacksByCause;
  if (byCause === undefined || counts.guardMissFallbacks === undefined) {
    return `fallbacks=${String(counts.fallbackGraphs)} (causes not recorded by this daemon)  guard_miss_fallbacks=unknown`;
  }
  const split = Object.entries(byCause).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([cause, n]) => `${cause}=${String(n)}`).join(", ");
  return `fallbacks=${String(counts.fallbackGraphs)} (${split === "" ? "none" : split})  guard_miss_fallbacks=${String(counts.guardMissFallbacks)}`;
}

// workspaces-vf4pb.2: the same graph-shape and Code Mode text as `rig usage edg` (formatGraphShape, formatCodeExecCounts and
// formatCodexNativeExecCounts in CLI usage.ts); a field an older daemon omits prints nothing, as there.
function formatEdgPercent(ratio: number | null | undefined): string {
  if (ratio === undefined || ratio === null || !Number.isFinite(ratio)) return "n/a";
  return `${(ratio * 100).toFixed(1)}%`;
}

function formatEdgGraphShape(shape: EdgGraphShapeSummary | undefined): string | null {
  if (!shape) return null;
  if (shape.measuredGraphs === 0) {
    return shape.unmeasuredGraphs > 0 ? `shape=unmeasured(${String(shape.unmeasuredGraphs)})` : null;
  }
  const avg = shape.avgNodesPerGraph === null ? "n/a" : shape.avgNodesPerGraph.toFixed(2);
  const unmeasuredSuffix = shape.unmeasuredGraphs > 0 ? ` unmeasured=${String(shape.unmeasuredGraphs)}` : "";
  return `single_node=${String(shape.singleNodeGraphs)}/${String(shape.measuredGraphs)} (${formatEdgPercent(shape.singleNodeGraphShare)})  avg_nodes=${avg}${unmeasuredSuffix}`;
}

// The same reasons as rig usage edg (uncoveredReason in CLI usage.ts).
/**
 * workspaces-7k6e8: why a total is not a full count; null when it is one. An availability this version does not know, from a daemon of
 * another version, is shown by name: it is never taken for complete.
 */
function edgUncoveredReason(availability: string | undefined, uncoveredSeats: number | undefined, words: { readonly unlisted: string; readonly history: string }): string | null {
  if (availability === "unreadable") return words.unlisted;
  if (availability === "unavailable") return "not read";
  const uncovered = uncoveredSeats ? `${words.history} not covered for ${String(uncoveredSeats)} seat(s)` : null;
  if (availability === undefined || availability === "complete") return uncovered;
  if (availability === "partial") return uncovered ?? "partly read";
  const named = `availability ${JSON.stringify(availability)}`;
  return uncovered === null ? named : `${named}; ${uncovered}`;
}

const EDG_UNCOVERED_WORDS = {
  codexExec: { unlisted: "rollout targets unreadable", history: "rollout" },
  claudeRepl: { unlisted: "seats could not be listed", history: "transcript" },
} as const;

function formatEdgCodeExec(codeExec: EdgCodeExecCounts | null | undefined, uncovered: string | null = null): string | null {
  if (codeExec === undefined) return null;
  if (codeExec === null) return uncovered === null ? "openrig_code_exec: unknown" : `openrig_code_exec: unknown (${uncovered})`;
  const relation = uncovered === null ? "=" : ">=";
  const caveat = uncovered === null ? "" : ` (${uncovered})`;
  return `openrig_code_exec: calls${relation}${String(codeExec.calls)}  errors${relation}${String(codeExec.errors)}  bridge_calls${relation}${String(codeExec.bridgeCalls)}${caveat}`;
}

function formatEdgCodexNativeExec(nativeExec: EdgCodexNativeExecCounts | null | undefined, uncovered: string | null = null, windowCovered = true): string | null {
  if (nativeExec === undefined) return null;
  if (nativeExec === null) return uncovered === null ? "codex_exec: unknown" : `codex_exec: unknown (${uncovered})`;
  const relation = windowCovered && uncovered === null ? "=" : ">=";
  const caveat = uncovered === null ? "" : `; ${uncovered}`;
  const unknown = nativeExec.nestedUnknownCells ?? 0;
  const unknownText = unknown > 0 ? `, nested_unknown${relation}${String(unknown)}` : "";
  return `codex_exec: cells${relation}${String(nativeExec.cells)} (batched${relation}${String(nativeExec.batchedCells)}, single${relation}${String(nativeExec.singleCells)}, nested${relation}${String(nativeExec.nestedCalls)}${unknownText}${caveat})`;
}

// review-282 F2: the same share and rollout text as rig usage edg (formatCodeModeShare, formatCodexRolloutCoverage in CLI usage.ts).
function formatEdgCodeModeShare(share: number | null | undefined, coverage: EdgCodeModeShareCoverage | undefined, graphs: number): string {
  if (coverage?.status === "partial") {
    const lowerBound = graphs > 0 ? coverage.verifiedGraphs / graphs : null;
    return `code_mode_share=unknown (>= ${formatEdgPercent(lowerBound)}; rollout or transcript coverage incomplete for ${String(coverage.unverifiableGraphs)} Code Mode graph(s))`;
  }
  return `code_mode_share=${formatEdgPercent(share)}`;
}

function formatEdgCodexRollout(coverage: EdgCodexRolloutCoverage | null | undefined): string | null {
  if (!coverage || coverage.windowCovered) return null;
  return `codex_rollout=${coverage.status} (window not covered)`;
}

// workspaces-vf4pb.5: the same native Claude Code Mode text as rig usage edg (formatClaudeNativeReplCounts and formatClaudeSeatRepl in CLI
// usage.ts).
function formatEdgClaudeRepl(counts: EdgClaudeNativeReplCounts | null | undefined, uncovered: string | null): string | null {
  if (counts === undefined) return null;
  if (counts === null) return uncovered === null ? "claude_repl: unknown" : `claude_repl: unknown (${uncovered})`;
  const relation = uncovered === null ? "=" : ">=";
  const caveat = uncovered === null ? "" : `; ${uncovered}`;
  return `claude_repl: cells${relation}${String(counts.cells)} (tool_calls${relation}${String(counts.toolCalls)}${caveat})`;
}

function formatEdgClaudeSeatRepl(bucket: EdgSummaryBucket): string | null {
  const coverage = bucket.claudeTranscriptCoverage;
  if (!coverage) return null;
  return formatEdgClaudeRepl(bucket.claudeNativeRepl, coverage.windowCovered ? null : `transcript ${coverage.status}`);
}

function formatEdgCodeModeLine(bucket: EdgCodeModeSummaryBucket): string {
  const shapeText = formatEdgGraphShape(bucket.graphShape);
  return [
    `  code_mode=${bucket.codeMode}`,
    `graphs=${String(bucket.graphs)}`,
    `executions=${String(bucket.executions)}`,
    `certified_bypasses=${String(bucket.certificates)} (${formatEdgBoundarySplit(bucket.bypassesByBoundary)})`,
    formatEdgFallbacks(bucket),
    `resumes=${String(bucket.resumes)}`,
    `jev_selector_calls=${String(bucket.jevSelectorCalls)} (tokens: ${formatEdgJevTokens(bucket.jevSelectorCalls, bucket.jevSelectorTokens)})`,
    ...(shapeText ? [shapeText] : []),
  ].join("  ");
}

function formatEdgBucketLine(bucket: EdgSummaryBucket): string {
  const rig = bucket.rigId ?? "(unassigned)";
  const seat = bucket.ownerSession ?? "(unassigned)";
  const execText = formatEdgCodeExec(bucket.codeExec);
  const nativeText = formatEdgCodexNativeExec(bucket.codexNativeExec, null, bucket.codexRolloutCoverage?.windowCovered ?? true);
  const rolloutText = formatEdgCodexRollout(bucket.codexRolloutCoverage);
  const claudeText = formatEdgClaudeSeatRepl(bucket);
  const shapeText = formatEdgGraphShape(bucket.graphShape);
  return [
    `  rig=${rig}`,
    `seat=${seat}`,
    `graphs=${String(bucket.graphs)}`,
    `executions=${String(bucket.executions)}`,
    `certified_bypasses=${String(bucket.certificates)} (${formatEdgBoundarySplit(bucket.bypassesByBoundary)})`,
    formatEdgFallbacks(bucket),
    `resumes=${String(bucket.resumes)}`,
    `jev_selector_calls=${String(bucket.jevSelectorCalls)} (tokens: ${formatEdgJevTokens(bucket.jevSelectorCalls, bucket.jevSelectorTokens)})`,
    ...(execText ? [execText] : []),
    ...(nativeText ? [nativeText] : []),
    ...(rolloutText ? [rolloutText] : []),
    ...(claudeText ? [claudeText] : []),
    ...(shapeText ? [shapeText] : []),
  ].join("  ");
}

function edgScopeLabel(summary: EdgSummaryBody): string {
  const parts: string[] = [];
  if (summary.window.windowHours !== null) {
    parts.push(`last ${String(summary.window.windowHours)}h`);
  } else if (summary.window.since !== null || summary.window.until !== null) {
    parts.push(`${summary.window.since ?? "-inf"}..${summary.window.until ?? "now"}`);
  } else {
    parts.push("all time");
  }
  if (summary.filters.rig !== null) parts.push(`rig=${summary.filters.rig}`);
  if (summary.filters.seat !== null) parts.push(`seat=${summary.filters.seat}`);
  if (summary.filters.codeMode !== null) parts.push(`code_mode=${summary.filters.codeMode}`);
  return parts.join(", ");
}

/** Factual EDG summary lines matching `rig usage edg` (`formatEdgSummaryLines` in CLI usage.ts). */
export function edgSummaryLines(summary: EdgSummaryBody): string[] {
  const codeExecCalls = summary.codeExec?.calls ?? 0;
  const codexNativeCells = summary.codexNativeExec?.cells ?? 0;
  const claudeCells = summary.claudeNativeRepl?.cells ?? 0;
  const claudeLine = formatEdgClaudeRepl(
    summary.claudeNativeRepl,
    edgUncoveredReason(summary.claudeNativeReplAvailability, summary.claudeTranscriptUncoveredSeats, EDG_UNCOVERED_WORDS.claudeRepl),
  );
  const codeExecLine = formatEdgCodeExec(summary.codeExec, edgUncoveredReason(summary.codeExecAvailability, 0, EDG_UNCOVERED_WORDS.codexExec));
  const codexUncovered = edgUncoveredReason(summary.codexNativeExecAvailability, summary.codexRolloutUncoveredSeats, EDG_UNCOVERED_WORDS.codexExec);
  const codexNativeLine = formatEdgCodexNativeExec(summary.codexNativeExec, codexUncovered);
  if (summary.graphs === 0 && summary.executions === 0 && summary.certificates === 0 && codeExecCalls === 0 && codexNativeCells === 0 && claudeCells === 0) {
    // review-282c F2: the same unread-source lines as rig usage edg's empty window.
    const unread = [
      ...(summary.codeExec === null && codeExecLine ? [codeExecLine] : []),
      ...((summary.codexNativeExec === null || codexUncovered !== null) && codexNativeLine ? [codexNativeLine] : []),
      ...(summary.claudeNativeRepl === null && claudeLine ? [claudeLine] : []),
    ];
    return ["no EDG graphs recorded for this filter/window", ...(unread.length > 0 ? [`code mode: ${unread.join("  ")}`] : [])];
  }
  const lines: string[] = [
    `totals: graphs=${String(summary.graphs)}  executions=${String(summary.executions)}  certified_bypasses=${String(summary.certificates)} (${formatEdgBoundarySplit(summary.bypassesByBoundary)})  ${formatEdgFallbacks(summary)}  resumes=${String(summary.resumes)}  jev_selector_calls=${String(summary.jevSelectorCalls)} (tokens: ${formatEdgJevTokens(summary.jevSelectorCalls, summary.jevSelectorTokens)})`,
  ];
  const shapeLine = formatEdgGraphShape(summary.graphShape);
  if (shapeLine) lines.push(`graph shape: ${shapeLine}`);
  const shareKnown = summary.codeModeShare !== undefined || summary.codeModeShareCoverage !== undefined;
  if (codeExecLine || codexNativeLine || claudeLine || shareKnown || summary.codeModeSessionFlagShare !== undefined) {
    const cmParts: string[] = [];
    if (shareKnown) cmParts.push(formatEdgCodeModeShare(summary.codeModeShare, summary.codeModeShareCoverage, summary.graphs));
    if (summary.codeModeSessionFlagShare !== undefined) cmParts.push(`session_flag_share=${formatEdgPercent(summary.codeModeSessionFlagShare)}`);
    if (codeExecLine) cmParts.push(codeExecLine);
    if (codexNativeLine) cmParts.push(codexNativeLine);
    if (claudeLine) cmParts.push(claudeLine);
    lines.push(`code mode: ${cmParts.join("  ")}`);
  }
  const hasRecordedCodeMode = summary.byCodeMode.some((b) => b.codeMode !== "unrecorded");
  if (summary.byCodeMode.length > 0 && (summary.filters.codeMode !== null || hasRecordedCodeMode)) {
    lines.push("by code mode:");
    for (const bucket of summary.byCodeMode) lines.push(formatEdgCodeModeLine(bucket));
  }
  if (summary.byRigSeat.length > 0) {
    lines.push("by rig / seat:");
    for (const bucket of summary.byRigSeat) lines.push(formatEdgBucketLine(bucket));
  }
  lines.push("factual counts only — use paired evals to measure token delta");
  return lines;
}

function edgSectionLines(edgSummary: EdgSummaryStatus | undefined, width: number): ContentLine[] {
  if (!edgSummary) return [];
  if (!("summary" in edgSummary)) {
    const detail = edgSummary.error.replace(/\.+$/, "");
    return [
      sectionRule("EDG factual counts", width),
      edgSummary.status === 404
        ? { text: "  This daemon doesn't serve EDG graph counts (no /api/graphs/summary: HTTP 404)." }
        : { text: `  EDG graph counts unavailable: ${detail}. Nothing is inferred from the missing read.` },
    ];
  }
  const lines: ContentLine[] = [sectionRule(`EDG factual counts (${edgScopeLabel(edgSummary.summary)})`, width)];
  for (const line of edgSummaryLines(edgSummary.summary)) lines.push({ text: `  ${line}` });
  return lines;
}

export function costLines(read: CostRead | undefined, width: number, timeZone: string): ContentLine[] {
  const lines: ContentLine[] = [{ text: "System · Cost beside tokens" }, { text: `  ${COST_HEADER}` }, { text: `  ${COST_READ_HINT}` }];
  if (!read) return wrapDetailLines([...lines, { text: "" }, { text: "  Not read yet." }], width);
  if (!("body" in read.status)) {
    const failure = read.status;
    lines.push({ text: "" }, failure.status === 404
      ? { text: "  This daemon doesn't serve the cost view (no /api/telemetry/usage/cost: HTTP 404)." }
      : { text: `  Cost unavailable: ${failure.error}. Nothing is inferred from the missing read.` });
    return wrapDetailLines(lines, width);
  }
  const body = read.status.body;
  lines.push(sectionRule(`Seats · ${count(body.seats.length, "seat")}`, width));
  if (body.seats.length === 0) lines.push({ text: "  no usage samples yet: no seat has reported tokens or cost" });
  for (const seat of body.seats) lines.push({ text: `  ${costHeadLine(seat, timeZone)}` }, ...detailLines(seat, timeZone));
  if (body.note) lines.push({ text: "" }, { text: `  ${body.note}` });
  lines.push(...edgSectionLines(read.edgSummary, width));
  return wrapDetailLines(lines, width);
}
