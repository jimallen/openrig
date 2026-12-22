// handback-token-compare-core.mjs: paired harness-usage token comparison for hand-back check graphs
// against Jim's 60% saving target (workspaces-hq6or). Pure: no I/O.
//
// Follows OpenRig's TaskTokenLedger contract (packages/daemon/test/helpers/eval-ledger.ts):
//   - Token columns (uncachedInputTokens, outputTokensIncludingReasoning, cacheReadTokens,
//     cacheWriteTokens) are reported separately and NEVER summed into one invented scalar.
//   - Missing/unmeasured fields remain "unmeasured" (never zero-filled).
//   - Provenance derived from EDG bypass counts / substitution certificates is REFUSED (RFC: bypass
//     counts are not proof of token savings; only real harness usage records count).

/** @typedef {"uncachedInputTokens" | "outputTokensIncludingReasoning" | "cacheReadTokens" | "cacheWriteTokens"} TokenColumn */

/** @typedef {number | "unmeasured"} Measure */

/**
 * Harness usage of one hand-back run.
 * @typedef {Record<TokenColumn, Measure> & {
 *   turns: number, source: string, costTotalUsd?: number | null | undefined,
 * }} HandbackMeasurement
 */

/**
 * One unit shape measured without and with the check graph.
 * @typedef {object} MeasurementPair
 * @property {string} pairId
 * @property {string} unitShape
 * @property {HandbackMeasurement} withoutGraph
 * @property {HandbackMeasurement} withGraph
 */

/**
 * @typedef {object} ColumnSummary
 * @property {Measure} withoutGraph
 * @property {Measure} withGraph
 * @property {Measure} delta
 * @property {Measure} savingPct
 * @property {boolean | "unmeasured"} meetsTarget
 */

/**
 * @typedef {object} CostSummary
 * @property {number | null} withoutGraph
 * @property {number | null} withGraph
 * @property {number | null} delta
 * @property {Measure} savingPct
 * @property {boolean | "unmeasured"} meetsTarget
 */

/** @typedef {{ columns: Record<TokenColumn, ColumnSummary>, turns: ColumnSummary, costUsd: CostSummary }} UsageSummary */

/**
 * @typedef {UsageSummary & {
 *   pairCount: number,
 *   targetSavingPct: number,
 *   perPair: (UsageSummary & { pairId: string, unitShape: string })[],
 * }} TokenComparison
 */

export const DEFAULT_TARGET_SAVING_PCT = 60;

/** @type {readonly TokenColumn[]} */
export const TOKEN_COLUMNS = [
  "uncachedInputTokens",
  "outputTokensIncludingReasoning",
  "cacheReadTokens",
  "cacheWriteTokens",
];

const FORBIDDEN_SOURCE_RE = /(?:bypass|certificate|estimated|projected|synthetic)/i;

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {value is Measure}
 */
function isMeasureValue(value) {
  return value === "unmeasured" || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}

/**
 * @param {unknown} record
 * @param {string} label
 * @param {string[]} problems
 * @returns {void}
 */
function validateMeasurement(record, label, problems) {
  if (!isRecord(record)) {
    problems.push(`${label} must be an object`);
    return;
  }
  for (const col of TOKEN_COLUMNS) {
    if (!isMeasureValue(record[col])) {
      problems.push(`${label}.${col} must be a non-negative integer or "unmeasured"`);
    }
  }
  const { turns, source, costTotalUsd } = record;
  if (typeof turns !== "number" || !Number.isSafeInteger(turns) || turns < 0) {
    problems.push(`${label}.turns must be a non-negative integer`);
  }
  if (typeof source !== "string" || source.trim().length === 0) {
    problems.push(`${label}.source must be a non-empty harness provenance string`);
  } else if (FORBIDDEN_SOURCE_RE.test(source)) {
    problems.push(`${label}.source (${source}) cannot use bypass/certificate/estimated provenance; measure from real harness usage`);
  }
  if (costTotalUsd !== null && costTotalUsd !== undefined) {
    if (typeof costTotalUsd !== "number" || !Number.isFinite(costTotalUsd) || costTotalUsd < 0) {
      problems.push(`${label}.costTotalUsd must be a finite non-negative number or null`);
    }
  }
}

/**
 * Validate an array of paired hand-back measurements; returns problem strings (empty when valid).
 * @param {unknown} pairs
 * @param {unknown} [targetSavingPct]
 * @returns {string[]}
 */
export function pairedTokenProblems(pairs, targetSavingPct = DEFAULT_TARGET_SAVING_PCT) {
  /** @type {string[]} */
  const problems = [];
  if (typeof targetSavingPct !== "number" || !Number.isFinite(targetSavingPct) || targetSavingPct <= 0 || targetSavingPct > 100) {
    problems.push("targetSavingPct must be a finite number in (0, 100]");
  }
  if (!Array.isArray(pairs) || pairs.length === 0) {
    problems.push("pairs must be a non-empty array");
    return problems;
  }
  /** @type {Set<string>} */
  const ids = new Set();
  for (let i = 0; i < pairs.length; i += 1) {
    /** @type {unknown} */
    const pair = pairs[i];
    const at = `pairs[${i}]`;
    if (!isRecord(pair)) {
      problems.push(`${at} must be an object`);
      continue;
    }
    const { pairId, unitShape, withoutGraph, withGraph } = pair;
    if (typeof pairId !== "string" || pairId.trim().length === 0) {
      problems.push(`${at}.pairId must be a non-empty string`);
    } else if (ids.has(pairId)) {
      problems.push(`${at}.pairId duplicate: ${pairId}`);
    } else {
      ids.add(pairId);
    }
    if (typeof unitShape !== "string" || unitShape.trim().length === 0) {
      problems.push(`${at}.unitShape must be a non-empty string`);
    }
    validateMeasurement(withoutGraph, `${at}.withoutGraph`, problems);
    validateMeasurement(withGraph, `${at}.withGraph`, problems);
  }
  return problems;
}

/**
 * True when `pairedTokenProblems` finds nothing wrong with the pairs or the target.
 * @param {unknown} pairs
 * @param {number} targetSavingPct
 * @returns {pairs is MeasurementPair[]}
 */
function areComparablePairs(pairs, targetSavingPct) {
  return pairedTokenProblems(pairs, targetSavingPct).length === 0;
}

/**
 * @param {readonly MeasurementPair[]} pairs
 * @param {TokenColumn | "turns"} col
 * @param {number} targetSavingPct
 * @returns {ColumnSummary}
 */
function summarizeColumn(pairs, col, targetSavingPct) {
  let withoutTotal = 0;
  let withTotal = 0;
  for (const pair of pairs) {
    const a = pair.withoutGraph[col];
    const b = pair.withGraph[col];
    if (a === "unmeasured" || b === "unmeasured") {
      return {
        withoutGraph: "unmeasured",
        withGraph: "unmeasured",
        delta: "unmeasured",
        savingPct: "unmeasured",
        meetsTarget: "unmeasured",
      };
    }
    withoutTotal += a;
    withTotal += b;
  }
  const delta = withoutTotal - withTotal;
  if (withoutTotal === 0) {
    return {
      withoutGraph: 0,
      withGraph: withTotal,
      delta,
      savingPct: "unmeasured",
      meetsTarget: "unmeasured",
    };
  }
  const savingPct = Number(((delta / withoutTotal) * 100).toFixed(2));
  return {
    withoutGraph: withoutTotal,
    withGraph: withTotal,
    delta,
    savingPct,
    meetsTarget: savingPct >= targetSavingPct,
  };
}

/**
 * @param {readonly MeasurementPair[]} pairs
 * @param {number} targetSavingPct
 * @returns {CostSummary}
 */
function summarizeCost(pairs, targetSavingPct) {
  let withoutTotal = 0;
  let withTotal = 0;
  for (const pair of pairs) {
    const a = pair.withoutGraph.costTotalUsd;
    const b = pair.withGraph.costTotalUsd;
    if (a === null || a === undefined || b === null || b === undefined) {
      return { withoutGraph: null, withGraph: null, delta: null, savingPct: "unmeasured", meetsTarget: "unmeasured" };
    }
    withoutTotal += a;
    withTotal += b;
  }
  const delta = Number((withoutTotal - withTotal).toFixed(6));
  if (withoutTotal === 0) {
    return { withoutGraph: 0, withGraph: Number(withTotal.toFixed(6)), delta, savingPct: "unmeasured", meetsTarget: "unmeasured" };
  }
  const savingPct = Number(((delta / withoutTotal) * 100).toFixed(2));
  return {
    withoutGraph: Number(withoutTotal.toFixed(6)),
    withGraph: Number(withTotal.toFixed(6)),
    delta,
    savingPct,
    meetsTarget: savingPct >= targetSavingPct,
  };
}

/**
 * @param {readonly MeasurementPair[]} pairs
 * @param {number} targetSavingPct
 * @returns {UsageSummary}
 */
function summarizeUsage(pairs, targetSavingPct) {
  return {
    columns: {
      uncachedInputTokens: summarizeColumn(pairs, "uncachedInputTokens", targetSavingPct),
      outputTokensIncludingReasoning: summarizeColumn(pairs, "outputTokensIncludingReasoning", targetSavingPct),
      cacheReadTokens: summarizeColumn(pairs, "cacheReadTokens", targetSavingPct),
      cacheWriteTokens: summarizeColumn(pairs, "cacheWriteTokens", targetSavingPct),
    },
    turns: summarizeColumn(pairs, "turns", targetSavingPct),
    costUsd: summarizeCost(pairs, targetSavingPct),
  };
}

/**
 * Compare paired same-shape hand-back token usage (without vs with check graph) against targetSavingPct.
 * Throws on invalid inputs or bypass-derived provenance.
 *
 * @param {unknown} pairs
 * @param {{ targetSavingPct?: number }} [options]
 * @returns {TokenComparison}
 */
export function comparePairedHandbackTokens(pairs, { targetSavingPct = DEFAULT_TARGET_SAVING_PCT } = {}) {
  if (!areComparablePairs(pairs, targetSavingPct)) {
    throw new Error(`handback-token-compare: ${pairedTokenProblems(pairs, targetSavingPct).join("; ")}`);
  }

  const perPair = pairs.map((pair) => ({
    pairId: pair.pairId,
    unitShape: pair.unitShape,
    ...summarizeUsage([pair], targetSavingPct),
  }));

  return {
    pairCount: pairs.length,
    targetSavingPct,
    ...summarizeUsage(pairs, targetSavingPct),
    perPair,
  };
}

/**
 * Render a concise Markdown comparison table for hand-back evidence files.
 * @param {TokenComparison} report
 * @returns {string}
 */
export function formatPairedTokenMarkdown(report) {
  const lines = [
    `## Paired Hand-Back Token Comparison (${report.pairCount} pair${report.pairCount === 1 ? "" : "s"}, target >= ${report.targetSavingPct}%)`,
    "",
    "| Column | Without Graph | With Graph | Delta (saved) | Saving % | Meets Target |",
    "| --- | ---: | ---: | ---: | ---: | --- |",
  ];
  /** @type {(v: Measure | null) => string} */
  const fmtVal = (v) => (v === null ? "null" : String(v));
  /** @type {(v: Measure) => string} */
  const fmtPct = (v) => (typeof v === "number" ? `${v.toFixed(2)}%` : String(v));
  for (const col of TOKEN_COLUMNS) {
    const s = report.columns[col];
    lines.push(`| \`${col}\` | ${fmtVal(s.withoutGraph)} | ${fmtVal(s.withGraph)} | ${fmtVal(s.delta)} | ${fmtPct(s.savingPct)} | ${String(s.meetsTarget)} |`);
  }
  lines.push(`| \`turns\` | ${fmtVal(report.turns.withoutGraph)} | ${fmtVal(report.turns.withGraph)} | ${fmtVal(report.turns.delta)} | ${fmtPct(report.turns.savingPct)} | ${String(report.turns.meetsTarget)} |`);
  lines.push(`| \`costTotalUsd\` | ${fmtVal(report.costUsd.withoutGraph)} | ${fmtVal(report.costUsd.withGraph)} | ${fmtVal(report.costUsd.delta)} | ${fmtPct(report.costUsd.savingPct)} | ${String(report.costUsd.meetsTarget)} |`);
  return `${lines.join("\n")}\n`;
}
