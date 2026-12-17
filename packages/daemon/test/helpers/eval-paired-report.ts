/**
 * workspaces-q0ygw.1.7.3 (U7c): Pure statistical aggregation, regret-condition evaluation
 * (RFC 7.2, R_b <= 0), and Markdown/JSON report rendering for paired EDG cost evaluations.
 *
 * Strict accounting invariants (RFC 7.1 & 7.2):
 *   - All four physical token columns (`uncachedInputTokens`, `outputTokensIncludingReasoning`,
 *     `cacheReadTokens`, `cacheWriteTokens`) are reported SEPARATELY — never summed into one
 *     invented scalar for performance claims.
 *   - Any `"unmeasured"` column or errored arm excludes that pair from THAT column's statistics,
 *     explicitly counted in `excludedPairs` (never zero-filled).
 *   - No synthetic "tokens saved" number is ever computed from unexecuted calls.
 *   - Promotion requires zero capability regret (`regret = passRate(edg_off) - passRate(edg_on) <= 0`).
 */

import type { LedgerMeasureValue, TaskTokenMeasurement } from "./eval-ledger.js";
import type { PairedEdgRole, PairedEvalArmId, PairedEvalRuntime } from "./eval-paired-schema.js";
import { must } from "./must.js";

export interface PairedGraphFacts {
  readonly graphRuns: number;
  readonly certifiedBypasses: number;
  readonly guardMissHalts: number;
  readonly graphResumes: number;
}

/**
 * workspaces-q0ygw.1.8: how the task prompt reached the arm's seat relative to the seat's startup turn. The startup identity
 * paste starts an orientation turn; a prompt sent while it runs is queued into it, and the arm's token window then counts the
 * orientation's calls. `after_startup_turn` is the only mode in which an arm's window holds the task alone; `signal` names the
 * positive evidence the turn had ended (a fresh turn-end hook, or running seen and then idle). `unverified` is any arm whose
 * delivery was not established (the arm failed before sending, or its driver records none).
 */
export type PairedPromptDelivery =
  | { readonly mode: "after_startup_turn"; readonly signal: "turn_end_hook" | "running_then_idle" }
  | { readonly mode: "unverified"; readonly reason: string };

/** The delivery mode an arm outcome carries; an outcome with no delivery record is `unverified`, never assumed clean. */
export function armDeliveryMode(arm: Pick<PairedArmOutcome, "delivery">): PairedPromptDelivery["mode"] {
  return arm.delivery?.mode ?? "unverified";
}

/** A pair whose two arms received their prompts in different modes measures the mode, not EDG: its measured columns (tokens, turns, wall clock) are refused. */
export function pairDeliveryMismatched(pair: Pick<PairedRepetitionOutcome, "edgOff" | "edgOn">): boolean {
  return armDeliveryMode(pair.edgOff) !== armDeliveryMode(pair.edgOn);
}

/** The EDG ON arm ran at least one decision graph (as-treated membership). A null `graphFacts` was not observed and is not a use. */
export function edgOnArmRanGraph(pair: Pick<PairedRepetitionOutcome, "edgOn">): boolean {
  return (pair.edgOn.graphFacts?.graphRuns ?? 0) > 0;
}

export interface PairedAcceptanceVerdict {
  readonly pass: boolean;
  readonly exitCode: number | null;
  readonly summary: string;
}

export interface PairedArmOutcome {
  readonly arm: PairedEvalArmId;
  readonly orderIndex: 0 | 1;
  readonly wallClockMs: number;
  readonly acceptance: PairedAcceptanceVerdict;
  readonly tokens: TaskTokenMeasurement;
  readonly graphFacts: PairedGraphFacts | null;
  readonly error: string | null;
  /** workspaces-q0ygw.1.8: how the prompt reached the seat; absent reads as `unverified` (`armDeliveryMode`). */
  readonly delivery?: PairedPromptDelivery;
}

export interface PairedRepetitionOutcome {
  readonly caseId: string;
  readonly runtime: PairedEvalRuntime;
  /** Whether Code Mode was enabled for this paired repetition (`false` = standard, `true` = Code Mode). */
  readonly codeMode?: boolean;
  readonly pinnedModel: string;
  readonly repetition: number;
  readonly firstArm: PairedEvalArmId;
  readonly edgOff: PairedArmOutcome;
  readonly edgOn: PairedArmOutcome;
}

export interface PairedColumnStats {
  readonly includedPairs: number;
  readonly excludedPairs: number;
  readonly medianOff: number | null;
  readonly medianOn: number | null;
  /** Median of per-pair differences `(edg_on_i - edg_off_i)`; negative means EDG ON used less. */
  readonly medianPairedDiff: number | null;
  readonly perPairDiffs: readonly number[];
}

export interface PairedGraphFactsSummary {
  readonly totalGraphRuns: number;
  readonly totalCertifiedBypasses: number;
  readonly totalGuardMissHalts: number;
  readonly totalGraphResumes: number;
}

/**
 * workspaces-q0ygw.1.8: EDG uptake in one cell. Uptake is read from the EDG ON arm of each valid pair (the EDG OFF arm carries no
 * skill and records no graph facts). `notObserved` ON arms had no graph facts read at all, so they count as neither use nor non-use.
 */
export interface PairedEdgUptake {
  readonly onArms: number;
  readonly onArmsWithGraph: number;
  readonly onArmsNotObserved: number;
}

/**
 * workspaces-q0ygw.1.8: the cell's statistics restricted to the valid pairs whose EDG ON arm ran a graph (as-treated). The
 * cell's top-level pass rates and columns are as-assigned (every valid pair). As-treated is a selected subset, so it reads as
 * what EDG did where it was used, never as the effect of offering it.
 */
export interface PairedAsTreatedSummary {
  readonly pairs: number;
  readonly passOff: number;
  readonly passOn: number;
  readonly regret: number | null;
  readonly uncachedInputTokens: PairedColumnStats;
  readonly outputTokensIncludingReasoning: PairedColumnStats;
  readonly cacheReadTokens: PairedColumnStats;
  readonly cacheWriteTokens: PairedColumnStats;
  readonly turns: PairedColumnStats;
}

export type PairedCellVerdict =
  | "promote_candidate"
  | "mixed_tradeoff"
  | "no_regret_no_reduction"
  | "regret_failed"
  | "insufficient_data"
  | "not_run";

export interface PairedCellSummary {
  readonly caseId: string;
  readonly caseName: string;
  readonly taskKind: string | null;
  /** workspaces-q0ygw.1.8: the case's declared EDG role; `null` when the case declares none. */
  readonly edgRole: PairedEdgRole | null;
  readonly runtime: PairedEvalRuntime;
  /** Whether Code Mode was enabled for this cell (`false` = standard, `true` = Code Mode). */
  readonly codeMode: boolean;
  readonly pinnedModel: string;
  /** True when this runtime or codeMode was excluded by `--runtimes` / `--code-mode` (NOT RUN — zero arms launched, zero tokens measured). */
  readonly excluded: boolean;
  readonly totalPairs: number;
  /** Pairs where both arms completed without infrastructure/model-pin error (denominator for pass rates and `R_b`). */
  readonly validPairs: number;
  readonly erroredPairs: number;
  readonly passOff: number;
  readonly passOn: number;
  readonly passRateOff: number | null;
  readonly passRateOn: number | null;
  /** Capability regret `R_b = passRate(edg_off) - passRate(edg_on)`; `<= 0` means zero regret. */
  readonly regret: number | null;
  readonly regretOk: boolean;
  readonly uncachedInputTokens: PairedColumnStats;
  readonly outputTokensIncludingReasoning: PairedColumnStats;
  readonly cacheReadTokens: PairedColumnStats;
  readonly cacheWriteTokens: PairedColumnStats;
  readonly turns: PairedColumnStats;
  readonly wallClockMs: PairedColumnStats;
  readonly edgOnGraphFacts: PairedGraphFactsSummary;
  /** workspaces-q0ygw.1.8: valid pairs whose arms received their prompts in different delivery modes; refused from every measured column. */
  readonly deliveryMismatchedPairs: number;
  /** workspaces-q0ygw.1.8: valid pairs with at least one arm whose delivery is `unverified` (flagged; refused only when the modes differ). */
  readonly deliveryUnverifiedPairs: number;
  readonly edgUptake: PairedEdgUptake;
  readonly asTreated: PairedAsTreatedSummary;
  readonly verdict: PairedCellVerdict;
}

export interface RuntimeBudgetSummary {
  readonly runtime: PairedEvalRuntime;
  readonly pinnedModel: string;
  readonly ceilingTokens: number | null;
  readonly projectedTokens: number | null;
  /** Cumulative physical tokens measured across executed arms; `null` when excluded (`NOT RUN`). */
  readonly measuredPhysicalTokens: number | null;
  readonly completedPairs: number;
  readonly plannedPairs: number;
  readonly stoppedByBudget: boolean;
  readonly unmeasuredColumnsEncountered: number;
  /** True when this runtime was excluded by `--runtimes` (NOT RUN — never counted as zero tokens measured). */
  readonly excluded: boolean;
}

export interface PairedEvalReport {
  readonly schemaVersion: 1;
  readonly driver: string;
  readonly generatedAtIso: string;
  /** Runtimes excluded by `--runtimes` (`[]` when default / unfiltered). */
  readonly excludedRuntimes: readonly PairedEvalRuntime[];
  /** Code Mode values excluded by `--code-mode` (`[]` when default / unfiltered). */
  readonly excludedCodeModes?: readonly boolean[];
  readonly budgets: readonly RuntimeBudgetSummary[];
  readonly cells: readonly PairedCellSummary[];
  readonly pairs: readonly PairedRepetitionOutcome[];
  readonly warnings: readonly string[];
}

/** Exact statistical median of a finite numeric array (`null` when empty). */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return must(sorted[mid]);
  return (must(sorted[mid - 1]) + must(sorted[mid])) / 2;
}

function summarizePairedColumn(
  pairs: readonly PairedRepetitionOutcome[],
  pick: (arm: PairedArmOutcome) => LedgerMeasureValue | null,
): PairedColumnStats {
  const offs: number[] = [];
  const ons: number[] = [];
  const diffs: number[] = [];
  let excludedPairs = 0;

  for (const pair of pairs) {
    if (pair.edgOff.error !== null || pair.edgOn.error !== null || pairDeliveryMismatched(pair)) {
      excludedPairs++;
      continue;
    }
    const offVal = pick(pair.edgOff);
    const onVal = pick(pair.edgOn);
    if (
      typeof offVal !== "number"
      || typeof onVal !== "number"
      || !Number.isFinite(offVal)
      || !Number.isFinite(onVal)
    ) {
      excludedPairs++;
      continue;
    }
    offs.push(offVal);
    ons.push(onVal);
    diffs.push(onVal - offVal);
  }

  return {
    includedPairs: diffs.length,
    excludedPairs,
    medianOff: median(offs),
    medianOn: median(ons),
    medianPairedDiff: median(diffs),
    perPairDiffs: diffs,
  };
}

function summarizeAsTreated(validPairs: readonly PairedRepetitionOutcome[]): PairedAsTreatedSummary {
  const treated = validPairs.filter(edgOnArmRanGraph);
  const passOff = treated.filter((p) => p.edgOff.acceptance.pass).length;
  const passOn = treated.filter((p) => p.edgOn.acceptance.pass).length;
  return {
    pairs: treated.length,
    passOff,
    passOn,
    regret: treated.length > 0 ? (passOff - passOn) / treated.length : null,
    uncachedInputTokens: summarizePairedColumn(treated, (a) => a.tokens.uncachedInputTokens),
    outputTokensIncludingReasoning: summarizePairedColumn(treated, (a) => a.tokens.outputTokensIncludingReasoning),
    cacheReadTokens: summarizePairedColumn(treated, (a) => a.tokens.cacheReadTokens),
    cacheWriteTokens: summarizePairedColumn(treated, (a) => a.tokens.cacheWriteTokens),
    turns: summarizePairedColumn(treated, (a) => a.tokens.turns),
  };
}

function emptyAsTreated(): PairedAsTreatedSummary {
  return {
    pairs: 0,
    passOff: 0,
    passOn: 0,
    regret: null,
    uncachedInputTokens: emptyPairedColumnStats(),
    outputTokensIncludingReasoning: emptyPairedColumnStats(),
    cacheReadTokens: emptyPairedColumnStats(),
    cacheWriteTokens: emptyPairedColumnStats(),
    turns: emptyPairedColumnStats(),
  };
}

function emptyPairedColumnStats(): PairedColumnStats {
  return {
    includedPairs: 0,
    excludedPairs: 0,
    medianOff: null,
    medianOn: null,
    medianPairedDiff: null,
    perPairDiffs: [],
  };
}

/** Builds an honest `NOT RUN` cell summary for a runtime or codeMode excluded by filter. Pure — no I/O. */
export function summarizeExcludedPairedCell(meta: {
  readonly caseId: string;
  readonly caseName: string;
  readonly taskKind: string | null;
  readonly edgRole?: PairedEdgRole | null;
  readonly runtime: PairedEvalRuntime;
  readonly codeMode?: boolean;
  readonly pinnedModel: string;
}): PairedCellSummary {
  return {
    caseId: meta.caseId,
    caseName: meta.caseName,
    taskKind: meta.taskKind,
    edgRole: meta.edgRole ?? null,
    runtime: meta.runtime,
    codeMode: meta.codeMode === true,
    pinnedModel: meta.pinnedModel,
    excluded: true,
    totalPairs: 0,
    validPairs: 0,
    erroredPairs: 0,
    passOff: 0,
    passOn: 0,
    passRateOff: null,
    passRateOn: null,
    regret: null,
    regretOk: false,
    uncachedInputTokens: emptyPairedColumnStats(),
    outputTokensIncludingReasoning: emptyPairedColumnStats(),
    cacheReadTokens: emptyPairedColumnStats(),
    cacheWriteTokens: emptyPairedColumnStats(),
    turns: emptyPairedColumnStats(),
    wallClockMs: emptyPairedColumnStats(),
    edgOnGraphFacts: {
      totalGraphRuns: 0,
      totalCertifiedBypasses: 0,
      totalGuardMissHalts: 0,
      totalGraphResumes: 0,
    },
    deliveryMismatchedPairs: 0,
    deliveryUnverifiedPairs: 0,
    edgUptake: { onArms: 0, onArmsWithGraph: 0, onArmsNotObserved: 0 },
    asTreated: emptyAsTreated(),
    verdict: "not_run",
  };
}

/** Aggregates all repetitions for one `(caseId, runtime, codeMode)` cell. Pure — no I/O. */
export function summarizePairedCell(
  meta: {
    readonly caseId: string;
    readonly caseName: string;
    readonly taskKind: string | null;
    readonly edgRole?: PairedEdgRole | null;
    readonly runtime: PairedEvalRuntime;
    readonly codeMode?: boolean;
    readonly pinnedModel: string;
  },
  pairs: readonly PairedRepetitionOutcome[],
): PairedCellSummary {
  const totalPairs = pairs.length;
  let validPairs = 0;
  let erroredPairs = 0;
  let passOff = 0;
  let passOn = 0;
  let totalGraphRuns = 0;
  let totalCertifiedBypasses = 0;
  let totalGuardMissHalts = 0;
  let totalGraphResumes = 0;
  let deliveryMismatchedPairs = 0;
  let deliveryUnverifiedPairs = 0;
  let onArmsWithGraph = 0;
  let onArmsNotObserved = 0;
  const validPairList: PairedRepetitionOutcome[] = [];

  for (const pair of pairs) {
    if (pair.edgOff.error !== null || pair.edgOn.error !== null) {
      erroredPairs++;
      continue;
    }
    validPairs++;
    validPairList.push(pair);
    if (pairDeliveryMismatched(pair)) deliveryMismatchedPairs++;
    if (armDeliveryMode(pair.edgOff) === "unverified" || armDeliveryMode(pair.edgOn) === "unverified") deliveryUnverifiedPairs++;
    if (pair.edgOn.graphFacts === null) onArmsNotObserved++;
    else if (edgOnArmRanGraph(pair)) onArmsWithGraph++;
    if (pair.edgOff.acceptance.pass) passOff++;
    if (pair.edgOn.acceptance.pass) passOn++;
    if (pair.edgOn.graphFacts) {
      totalGraphRuns += pair.edgOn.graphFacts.graphRuns;
      totalCertifiedBypasses += pair.edgOn.graphFacts.certifiedBypasses;
      totalGuardMissHalts += pair.edgOn.graphFacts.guardMissHalts;
      totalGraphResumes += pair.edgOn.graphFacts.graphResumes;
    }
  }

  const passRateOff = validPairs > 0 ? passOff / validPairs : null;
  const passRateOn = validPairs > 0 ? passOn / validPairs : null;
  const regret = passRateOff !== null && passRateOn !== null ? passRateOff - passRateOn : null;
  const regretOk = regret !== null && regret <= 0;

  const uncachedInputTokens = summarizePairedColumn(pairs, (a) => a.tokens.uncachedInputTokens);
  const outputTokensIncludingReasoning = summarizePairedColumn(pairs, (a) => a.tokens.outputTokensIncludingReasoning);
  const cacheReadTokens = summarizePairedColumn(pairs, (a) => a.tokens.cacheReadTokens);
  const cacheWriteTokens = summarizePairedColumn(pairs, (a) => a.tokens.cacheWriteTokens);
  const turns = summarizePairedColumn(pairs, (a) => a.tokens.turns);
  const wallClockMs = summarizePairedColumn(pairs, (a) => a.wallClockMs);

  const tokenCols = [uncachedInputTokens, outputTokensIncludingReasoning, cacheReadTokens, cacheWriteTokens];
  const hasMeasuredTokenData = validPairs > 0 && tokenCols.every((c) => c.includedPairs > 0);
  const anyTokenReduced = tokenCols.some((c) => c.medianPairedDiff !== null && c.medianPairedDiff < 0);
  const allTokenNonIncreasing = tokenCols.every((c) => c.medianPairedDiff !== null && c.medianPairedDiff <= 0);

  let verdict: PairedCellVerdict;
  if (validPairs === 0) {
    verdict = "insufficient_data";
  } else if (!regretOk) {
    // Proven capability regret (R_b > 0) ALWAYS reports regret_failed, even if a token column was unmeasured.
    verdict = "regret_failed";
  } else if (!hasMeasuredTokenData) {
    verdict = "insufficient_data";
  } else if (anyTokenReduced && allTokenNonIncreasing) {
    // Pareto improvement: zero regret AND no physical token column regressed while at least one fell.
    verdict = "promote_candidate";
  } else if (anyTokenReduced) {
    // Zero regret, but some token columns fell while others rose (explicit non-promoting trade-off).
    verdict = "mixed_tradeoff";
  } else {
    verdict = "no_regret_no_reduction";
  }

  return {
    caseId: meta.caseId,
    caseName: meta.caseName,
    taskKind: meta.taskKind,
    edgRole: meta.edgRole ?? null,
    runtime: meta.runtime,
    codeMode: meta.codeMode === true,
    pinnedModel: meta.pinnedModel,
    excluded: false,
    totalPairs,
    validPairs,
    erroredPairs,
    passOff,
    passOn,
    passRateOff,
    passRateOn,
    regret,
    regretOk,
    uncachedInputTokens,
    outputTokensIncludingReasoning,
    cacheReadTokens,
    cacheWriteTokens,
    turns,
    wallClockMs,
    edgOnGraphFacts: {
      totalGraphRuns,
      totalCertifiedBypasses,
      totalGuardMissHalts,
      totalGraphResumes,
    },
    deliveryMismatchedPairs,
    deliveryUnverifiedPairs,
    edgUptake: { onArms: validPairs, onArmsWithGraph, onArmsNotObserved },
    asTreated: summarizeAsTreated(validPairList),
    verdict,
  };
}

function fmtNum(v: number | null): string {
  if (v === null) return "unmeasured";
  return Number.isInteger(v) ? v.toLocaleString("en-US") : v.toFixed(1);
}

function fmtDiff(v: number | null): string {
  if (v === null) return "unmeasured";
  const prefix = v > 0 ? "+" : "";
  return `${prefix}${Number.isInteger(v) ? v.toLocaleString("en-US") : v.toFixed(1)}`;
}

function fmtCol(stats: PairedColumnStats): string {
  const base = `${fmtNum(stats.medianOff)} -> ${fmtNum(stats.medianOn)} (${fmtDiff(stats.medianPairedDiff)})`;
  return stats.excludedPairs > 0 ? `${base} [excl:${String(stats.excludedPairs)}]` : base;
}

function fmtDelivery(arm: PairedArmOutcome): string {
  const d = arm.delivery;
  if (d === undefined) return "unverified (none recorded)";
  return d.mode === "after_startup_turn" ? `after_startup_turn (${d.signal})` : `unverified (${d.reason})`;
}

/** The cell's uptake reading: a target's uptake, a negative control's specificity, or no reading for an undeclared role. */
export function uptakeReading(cell: Pick<PairedCellSummary, "edgRole" | "edgUptake">): string {
  const u = cell.edgUptake;
  const observed = u.onArms - u.onArmsNotObserved;
  const notObserved = u.onArmsNotObserved > 0 ? `, ${String(u.onArmsNotObserved)} not observed` : "";
  if (cell.edgRole === "target") return `uptake ${String(u.onArmsWithGraph)}/${String(observed)}${notObserved}`;
  if (cell.edgRole === "negative_control") {
    return `specificity ${String(observed - u.onArmsWithGraph)}/${String(observed)} (no graph where none is wanted)${notObserved}`;
  }
  return `role undeclared: ${String(u.onArmsWithGraph)}/${String(observed)} ran a graph${notObserved}`;
}

function fmtMedianDiffs(cols: readonly PairedColumnStats[]): string {
  return cols.map((c) => fmtDiff(c.medianPairedDiff)).join(" / ");
}

function renderUptakeSection(report: PairedEvalReport, hasCodeModeAxis: boolean): string[] {
  const cells = report.cells.filter((c) => !c.excluded && c.verdict !== "not_run");
  if (cells.length === 0) return [];
  const lines: string[] = [
    "",
    "## EDG Uptake: as-assigned vs as-treated (workspaces-q0ygw.1.8)",
    "",
    "- **As-assigned** is every valid pair, whether or not its EDG ON arm used a graph: the effect of offering EDG. **As-treated** is the valid pairs whose EDG ON arm ran at least one graph: a selected subset, so it reads as what EDG did where it was used, never as the effect of offering it.",
    "- **Negative controls** read as specificity: an EDG ON arm that ran no graph on a task EDG is not for is the wanted outcome.",
    "- **Delivery:** a pair whose arms received the prompt in different modes (`after_startup_turn` vs `unverified`) is refused from every measured column (tokens, turns, wall clock); a pair with an `unverified` arm is flagged.",
    "- Token diffs are median per-pair `EDG ON - EDG OFF` for uncached input / output (+reasoning) / cache read / cache write.",
    "",
    hasCodeModeAxis
      ? "| Case | Runtime | Code Mode | Role | Reading | Pass as-assigned (Off / On) | Pass as-treated (Off / On) | Token diffs as-assigned | Token diffs as-treated | Delivery refused / flagged |"
      : "| Case | Runtime | Role | Reading | Pass as-assigned (Off / On) | Pass as-treated (Off / On) | Token diffs as-assigned | Token diffs as-treated | Delivery refused / flagged |",
    hasCodeModeAxis
      ? "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"
      : "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const c of cells) {
    const cmCol = hasCodeModeAxis ? ` \`${c.codeMode ? "on" : "off"}\` |` : "";
    const t = c.asTreated;
    const assignedPass = `${String(c.passOff)}/${String(c.validPairs)} / ${String(c.passOn)}/${String(c.validPairs)}`;
    const treatedPass = t.pairs > 0 ? `${String(t.passOff)}/${String(t.pairs)} / ${String(t.passOn)}/${String(t.pairs)}` : "no treated pairs";
    const assignedDiffs = fmtMedianDiffs([c.uncachedInputTokens, c.outputTokensIncludingReasoning, c.cacheReadTokens, c.cacheWriteTokens]);
    const treatedDiffs = t.pairs > 0
      ? fmtMedianDiffs([t.uncachedInputTokens, t.outputTokensIncludingReasoning, t.cacheReadTokens, t.cacheWriteTokens])
      : "n/a";
    lines.push(
      `| \`${c.caseId}\` | \`${c.runtime}\` |${cmCol} ${c.edgRole === null ? "undeclared" : `\`${c.edgRole}\``} | ${uptakeReading(c)} | ${assignedPass} | ${treatedPass} | ${assignedDiffs} | ${treatedDiffs} | ${String(c.deliveryMismatchedPairs)} / ${String(c.deliveryUnverifiedPairs)} |`,
    );
  }
  lines.push("", "### Per-arm uptake and delivery", "");
  for (const p of report.pairs) {
    const cm = p.codeMode === true ? " code-mode" : "";
    const gf = p.edgOn.graphFacts;
    const graphs = gf === null
      ? "graphs not observed"
      : `graphs ${String(gf.graphRuns)} (bypasses ${String(gf.certifiedBypasses)}, halts ${String(gf.guardMissHalts)}, resumes ${String(gf.graphResumes)})`;
    const errored = p.edgOff.error !== null || p.edgOn.error !== null ? " [errored pair: excluded]" : "";
    const mismatch = pairDeliveryMismatched(p) ? " [delivery mismatch: measured columns refused]" : "";
    lines.push(
      `- \`${p.caseId}\` \`${p.runtime}\`${cm} rep ${String(p.repetition)}: edg_off delivery ${fmtDelivery(p.edgOff)}; edg_on ${graphs}, delivery ${fmtDelivery(p.edgOn)}${errored}${mismatch}`,
    );
  }
  return lines;
}

/** Renders a human-readable Markdown report from a `PairedEvalReport`. Pure — no I/O. */
export function renderPairedMarkdownReport(report: PairedEvalReport): string {
  const excludedCodeModes = report.excludedCodeModes ?? [];
  const hasCodeModeAxis = report.cells.some((c) => c.codeMode === true) || excludedCodeModes.length > 0;
  const lines: string[] = [
    "# EDG Paired Cost Evaluation Report",
    "",
    `- **Driver:** \`${report.driver}\``,
    `- **Generated:** \`${report.generatedAtIso}\``,
    ...(report.excludedRuntimes.length > 0
      ? [
          `- **Excluded Runtimes (\`--runtimes\` filter):** \`${report.excludedRuntimes.join(", ")}\` — **NOT RUN (excluded)**; zero arms launched and never counted as pass or zero measured tokens.`,
        ]
      : []),
    ...(excludedCodeModes.length > 0
      ? [
          `- **Excluded Code Modes (\`--code-mode\` filter):** \`${excludedCodeModes.map((m) => (m ? "on" : "off")).join(", ")}\` — **NOT RUN (excluded)**; zero arms launched and never counted as pass or zero measured tokens.`,
        ]
      : []),
    "- **Accounting rule (RFC 7.1 & 7.2):** Complete-task physical tokens reported separately per column (`uncachedInput`, `output+reasoning`, `cacheRead`, `cacheWrite`); never summed into one invented scalar and no synthetic \"tokens saved\" computed from unexecuted calls. Missing/unreadable columns exclude that pair from that column (never zero-filled). Promotion requires zero capability regret (`R_b = passRate(off) - passRate(on) <= 0`).",
    "",
    "## Runtime Budgets & Pinned Models",
    "",
    "| Runtime | Pinned Model | Pairs (Done/Planned) | Ceiling (tokens) | Projected (tokens) | Measured Physical (tokens) | Stopped by Budget | Unmeasured Cols |",
    "| --- | --- | ---: | ---: | ---: | ---: | --- | ---: |",
  ];

  for (const b of report.budgets) {
    if (b.excluded) {
      lines.push(
        `| \`${b.runtime}\` | \`${b.pinnedModel}\` | NOT RUN (excluded) | ${b.ceilingTokens === null ? "none" : fmtNum(b.ceilingTokens)} | NOT RUN | NOT RUN | excluded | n/a |`,
      );
      continue;
    }
    lines.push(
      `| \`${b.runtime}\` | \`${b.pinnedModel}\` | ${String(b.completedPairs)}/${String(b.plannedPairs)} | ${b.ceilingTokens === null ? "none" : fmtNum(b.ceilingTokens)} | ${b.projectedTokens === null ? "n/a" : fmtNum(b.projectedTokens)} | ${fmtNum(b.measuredPhysicalTokens)} | ${b.stoppedByBudget ? "YES" : "no"} | ${String(b.unmeasuredColumnsEncountered)} |`,
    );
  }

  lines.push(
    "",
    hasCodeModeAxis
      ? "## Per-Case × Runtime × Code Mode Paired Results (Medians: `EDG OFF -> EDG ON (median pair diff)`)"
      : "## Per-Case × Runtime Paired Results (Medians: `EDG OFF -> EDG ON (median pair diff)`)",
    "",
    hasCodeModeAxis
      ? "| Case | Runtime | Code Mode | Pass (Off / On) | Regret `R_b` | Uncached Input | Output (+Reasoning) | Cache Read | Cache Write | Turns | Wall (ms) | EDG ON Graphs (runs/bypasses/halts/resumes) | Verdict |"
      : "| Case | Runtime | Pass (Off / On) | Regret `R_b` | Uncached Input | Output (+Reasoning) | Cache Read | Cache Write | Turns | Wall (ms) | EDG ON Graphs (runs/bypasses/halts/resumes) | Verdict |",
    hasCodeModeAxis
      ? "| --- | --- | --- | --- | ---: | --- | --- | --- | --- | --- | --- | --- | --- |"
      : "| --- | --- | --- | ---: | --- | --- | --- | --- | --- | --- | --- | --- |",
  );

  for (const c of report.cells) {
    const cmCol = hasCodeModeAxis ? ` \`${c.codeMode ? "on" : "off"}\` |` : "";
    if (c.excluded || c.verdict === "not_run") {
      lines.push(
        `| \`${c.caseId}\` | \`${c.runtime}\` |${cmCol} NOT RUN (excluded) | n/a | NOT RUN | NOT RUN | NOT RUN | NOT RUN | NOT RUN | NOT RUN | NOT RUN | \`not_run\` |`,
      );
      continue;
    }
    const errSuffix = c.erroredPairs > 0 ? ` [err:${String(c.erroredPairs)}]` : "";
    const passText = `${String(c.passOff)}/${String(c.validPairs)} / ${String(c.passOn)}/${String(c.validPairs)}${errSuffix}`;
    const regretText = c.regret === null ? "n/a" : `${c.regret > 0 ? "+" : ""}${c.regret.toFixed(2)}`;
    const gf = c.edgOnGraphFacts;
    const graphText = `${String(gf.totalGraphRuns)}/${String(gf.totalCertifiedBypasses)}/${String(gf.totalGuardMissHalts)}/${String(gf.totalGraphResumes)}`;
    lines.push(
      `| \`${c.caseId}\` | \`${c.runtime}\` |${cmCol} ${passText} | ${regretText} | ${fmtCol(c.uncachedInputTokens)} | ${fmtCol(c.outputTokensIncludingReasoning)} | ${fmtCol(c.cacheReadTokens)} | ${fmtCol(c.cacheWriteTokens)} | ${fmtCol(c.turns)} | ${fmtCol(c.wallClockMs)} | ${graphText} | \`${c.verdict}\` |`,
    );
  }

  if (hasCodeModeAxis) {
    const offCellsByKey: Map<string, PairedCellSummary> = new Map();
    const onCellsByKey: Map<string, PairedCellSummary> = new Map();
    for (const c of report.cells) {
      if (c.excluded || c.verdict === "not_run") continue;
      const key = `${c.caseId}::${c.runtime}`;
      if (c.codeMode) onCellsByKey.set(key, c);
      else offCellsByKey.set(key, c);
    }
    const pairedKeys = [...offCellsByKey.keys()].filter((k) => onCellsByKey.has(k));
    if (pairedKeys.length > 0) {
      lines.push(
        "",
        "## Code Mode Comparison (`off` vs `on`)",
        "",
        "| Case | Runtime | Arm | Uncached Input (`off -> on`) | Output (+Reasoning) (`off -> on`) | Cache Read (`off -> on`) | Cache Write (`off -> on`) | Turns (`off -> on`) |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
      );
      for (const k of pairedKeys) {
        const offCell = must(offCellsByKey.get(k));
        const onCell = must(onCellsByKey.get(k));
        const fmtPair = (a: number | null, b: number | null): string =>
          a === null || b === null ? `${fmtNum(a)} -> ${fmtNum(b)} (unmeasured)` : `${fmtNum(a)} -> ${fmtNum(b)} (${fmtDiff(b - a)})`;
        lines.push(
          `| \`${offCell.caseId}\` | \`${offCell.runtime}\` | \`edg_off\` | ${fmtPair(offCell.uncachedInputTokens.medianOff, onCell.uncachedInputTokens.medianOff)} | ${fmtPair(offCell.outputTokensIncludingReasoning.medianOff, onCell.outputTokensIncludingReasoning.medianOff)} | ${fmtPair(offCell.cacheReadTokens.medianOff, onCell.cacheReadTokens.medianOff)} | ${fmtPair(offCell.cacheWriteTokens.medianOff, onCell.cacheWriteTokens.medianOff)} | ${fmtPair(offCell.turns.medianOff, onCell.turns.medianOff)} |`,
          `| \`${offCell.caseId}\` | \`${offCell.runtime}\` | \`edg_on\` | ${fmtPair(offCell.uncachedInputTokens.medianOn, onCell.uncachedInputTokens.medianOn)} | ${fmtPair(offCell.outputTokensIncludingReasoning.medianOn, onCell.outputTokensIncludingReasoning.medianOn)} | ${fmtPair(offCell.cacheReadTokens.medianOn, onCell.cacheReadTokens.medianOn)} | ${fmtPair(offCell.cacheWriteTokens.medianOn, onCell.cacheWriteTokens.medianOn)} | ${fmtPair(offCell.turns.medianOn, onCell.turns.medianOn)} |`,
        );
      }
    }
  }

  lines.push(...renderUptakeSection(report, hasCodeModeAxis));

  if (report.warnings.length > 0) {
    lines.push("", "## Warnings", "");
    for (const w of report.warnings) {
      lines.push(`- ${w}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}
