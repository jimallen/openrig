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
import type { PairedEvalArmId, PairedEvalRuntime } from "./eval-paired-schema.js";

export interface PairedGraphFacts {
  readonly graphRuns: number;
  readonly certifiedBypasses: number;
  readonly guardMissHalts: number;
  readonly graphResumes: number;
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
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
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
    if (pair.edgOff.error !== null || pair.edgOn.error !== null) {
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
  readonly runtime: PairedEvalRuntime;
  readonly codeMode?: boolean;
  readonly pinnedModel: string;
}): PairedCellSummary {
  return {
    caseId: meta.caseId,
    caseName: meta.caseName,
    taskKind: meta.taskKind,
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
    verdict: "not_run",
  };
}

/** Aggregates all repetitions for one `(caseId, runtime, codeMode)` cell. Pure — no I/O. */
export function summarizePairedCell(
  meta: {
    readonly caseId: string;
    readonly caseName: string;
    readonly taskKind: string | null;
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

  for (const pair of pairs) {
    if (pair.edgOff.error !== null || pair.edgOn.error !== null) {
      erroredPairs++;
      continue;
    }
    validPairs++;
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
        const offCell = offCellsByKey.get(k)!;
        const onCell = onCellsByKey.get(k)!;
        const fmtPair = (a: number | null, b: number | null): string =>
          a === null || b === null ? `${fmtNum(a)} -> ${fmtNum(b)} (unmeasured)` : `${fmtNum(a)} -> ${fmtNum(b)} (${fmtDiff(b - a)})`;
        lines.push(
          `| \`${offCell.caseId}\` | \`${offCell.runtime}\` | \`edg_off\` | ${fmtPair(offCell.uncachedInputTokens.medianOff, onCell.uncachedInputTokens.medianOff)} | ${fmtPair(offCell.outputTokensIncludingReasoning.medianOff, onCell.outputTokensIncludingReasoning.medianOff)} | ${fmtPair(offCell.cacheReadTokens.medianOff, onCell.cacheReadTokens.medianOff)} | ${fmtPair(offCell.cacheWriteTokens.medianOff, onCell.cacheWriteTokens.medianOff)} | ${fmtPair(offCell.turns.medianOff, onCell.turns.medianOff)} |`,
          `| \`${offCell.caseId}\` | \`${offCell.runtime}\` | \`edg_on\` | ${fmtPair(offCell.uncachedInputTokens.medianOn, onCell.uncachedInputTokens.medianOn)} | ${fmtPair(offCell.outputTokensIncludingReasoning.medianOn, onCell.outputTokensIncludingReasoning.medianOn)} | ${fmtPair(offCell.cacheReadTokens.medianOn, onCell.cacheReadTokens.medianOn)} | ${fmtPair(offCell.cacheWriteTokens.medianOn, onCell.cacheWriteTokens.medianOn)} | ${fmtPair(offCell.turns.medianOn, onCell.turns.medianOn)} |`,
        );
      }
    }
  }

  if (report.warnings.length > 0) {
    lines.push("", "## Warnings", "");
    for (const w of report.warnings) {
      lines.push(`- ${w}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}
