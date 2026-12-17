// handback-token-compare-core.mjs: paired harness-usage token comparison for hand-back check graphs
// against Jim's 60% saving target (workspaces-hq6or). Pure: no I/O.
//
// Follows OpenRig's TaskTokenLedger contract (packages/daemon/test/helpers/eval-ledger.ts):
//   - Token columns (uncachedInputTokens, outputTokensIncludingReasoning, cacheReadTokens,
//     cacheWriteTokens) are reported separately and NEVER summed into one invented scalar.
//   - Missing/unmeasured fields remain "unmeasured" (never zero-filled).
//   - Provenance derived from EDG bypass counts / substitution certificates is REFUSED (RFC: bypass
//     counts are not proof of token savings; only real harness usage records count).

export const DEFAULT_TARGET_SAVING_PCT = 60;

export const TOKEN_COLUMNS = [
  "uncachedInputTokens",
  "outputTokensIncludingReasoning",
  "cacheReadTokens",
  "cacheWriteTokens",
];

const FORBIDDEN_SOURCE_RE = /(?:bypass|certificate|estimated|projected|synthetic)/i;

function isMeasureValue(value) {
  return value === "unmeasured" || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}

function validateMeasurement(record, label, problems) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    problems.push(`${label} must be an object`);
    return;
  }
  for (const col of TOKEN_COLUMNS) {
    if (!isMeasureValue(record[col])) {
      problems.push(`${label}.${col} must be a non-negative integer or "unmeasured"`);
    }
  }
  if (typeof record.turns !== "number" || !Number.isSafeInteger(record.turns) || record.turns < 0) {
    problems.push(`${label}.turns must be a non-negative integer`);
  }
  if (typeof record.source !== "string" || record.source.trim().length === 0) {
    problems.push(`${label}.source must be a non-empty harness provenance string`);
  } else if (FORBIDDEN_SOURCE_RE.test(record.source)) {
    problems.push(`${label}.source (${record.source}) cannot use bypass/certificate/estimated provenance; measure from real harness usage`);
  }
  if (record.costTotalUsd !== null && record.costTotalUsd !== undefined) {
    if (typeof record.costTotalUsd !== "number" || !Number.isFinite(record.costTotalUsd) || record.costTotalUsd < 0) {
      problems.push(`${label}.costTotalUsd must be a finite non-negative number or null`);
    }
  }
}

/** Validate an array of paired hand-back measurements; returns problem strings (empty when valid). */
export function pairedTokenProblems(pairs, targetSavingPct = DEFAULT_TARGET_SAVING_PCT) {
  const problems = [];
  if (typeof targetSavingPct !== "number" || !Number.isFinite(targetSavingPct) || targetSavingPct <= 0 || targetSavingPct > 100) {
    problems.push("targetSavingPct must be a finite number in (0, 100]");
  }
  if (!Array.isArray(pairs) || pairs.length === 0) {
    problems.push("pairs must be a non-empty array");
    return problems;
  }
  const ids = new Set();
  for (let i = 0; i < pairs.length; i += 1) {
    const pair = pairs[i];
    const at = `pairs[${i}]`;
    if (!pair || typeof pair !== "object" || Array.isArray(pair)) {
      problems.push(`${at} must be an object`);
      continue;
    }
    if (typeof pair.pairId !== "string" || pair.pairId.trim().length === 0) {
      problems.push(`${at}.pairId must be a non-empty string`);
    } else if (ids.has(pair.pairId)) {
      problems.push(`${at}.pairId duplicate: ${pair.pairId}`);
    } else {
      ids.add(pair.pairId);
    }
    if (typeof pair.unitShape !== "string" || pair.unitShape.trim().length === 0) {
      problems.push(`${at}.unitShape must be a non-empty string`);
    }
    validateMeasurement(pair.withoutGraph, `${at}.withoutGraph`, problems);
    validateMeasurement(pair.withGraph, `${at}.withGraph`, problems);
  }
  return problems;
}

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
 * Compare paired same-shape hand-back token usage (without vs with check graph) against targetSavingPct.
 * Throws on invalid inputs or bypass-derived provenance.
 */
export function comparePairedHandbackTokens(pairs, { targetSavingPct = DEFAULT_TARGET_SAVING_PCT } = {}) {
  const problems = pairedTokenProblems(pairs, targetSavingPct);
  if (problems.length > 0) throw new Error(`handback-token-compare: ${problems.join("; ")}`);

  const columns = Object.fromEntries(
    TOKEN_COLUMNS.map((col) => [col, summarizeColumn(pairs, col, targetSavingPct)]),
  );
  const turns = summarizeColumn(pairs, "turns", targetSavingPct);
  const costUsd = summarizeCost(pairs, targetSavingPct);

  const perPair = pairs.map((pair) => ({
    pairId: pair.pairId,
    unitShape: pair.unitShape,
    columns: Object.fromEntries(TOKEN_COLUMNS.map((col) => [col, summarizeColumn([pair], col, targetSavingPct)])),
    turns: summarizeColumn([pair], "turns", targetSavingPct),
    costUsd: summarizeCost([pair], targetSavingPct),
  }));

  return {
    pairCount: pairs.length,
    targetSavingPct,
    columns,
    turns,
    costUsd,
    perPair,
  };
}

/** Render a concise Markdown comparison table for hand-back evidence files. */
export function formatPairedTokenMarkdown(report) {
  const lines = [
    `## Paired Hand-Back Token Comparison (${report.pairCount} pair${report.pairCount === 1 ? "" : "s"}, target >= ${report.targetSavingPct}%)`,
    "",
    "| Column | Without Graph | With Graph | Delta (saved) | Saving % | Meets Target |",
    "| --- | ---: | ---: | ---: | ---: | --- |",
  ];
  const fmtVal = (v) => (v === null ? "null" : String(v));
  const fmtPct = (v) => (typeof v === "number" ? `${v.toFixed(2)}%` : String(v));
  for (const col of TOKEN_COLUMNS) {
    const s = report.columns[col];
    lines.push(`| \`${col}\` | ${fmtVal(s.withoutGraph)} | ${fmtVal(s.withGraph)} | ${fmtVal(s.delta)} | ${fmtPct(s.savingPct)} | ${String(s.meetsTarget)} |`);
  }
  lines.push(`| \`turns\` | ${fmtVal(report.turns.withoutGraph)} | ${fmtVal(report.turns.withGraph)} | ${fmtVal(report.turns.delta)} | ${fmtPct(report.turns.savingPct)} | ${String(report.turns.meetsTarget)} |`);
  lines.push(`| \`costTotalUsd\` | ${fmtVal(report.costUsd.withoutGraph)} | ${fmtVal(report.costUsd.withGraph)} | ${fmtVal(report.costUsd.delta)} | ${fmtPct(report.costUsd.savingPct)} | ${String(report.costUsd.meetsTarget)} |`);
  return `${lines.join("\n")}\n`;
}
