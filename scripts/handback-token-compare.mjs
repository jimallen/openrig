#!/usr/bin/env node
// handback-token-compare.mjs: CLI for paired harness-usage token comparison against Jim's 60% target
// (workspaces-hq6or). Pure comparison math lives in scripts/handback-token-compare-core.mjs.
//
// Usage:
//   node scripts/handback-token-compare.mjs --input <pairs.json> [--target-pct 60] [--format json|markdown]
import { readFileSync } from "node:fs";
import {
  DEFAULT_TARGET_SAVING_PCT,
  comparePairedHandbackTokens,
  formatPairedTokenMarkdown,
} from "./handback-token-compare-core.mjs";

const USAGE = "usage: handback-token-compare.mjs --input <pairs.json> [--target-pct 60] [--format json|markdown]";

function parseArgs(argv) {
  const opts = { targetSavingPct: DEFAULT_TARGET_SAVING_PCT, format: "markdown" };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const val = argv[i + 1];
    if (val === undefined) return { error: `unknown or incomplete argument: ${flag}` };
    if (flag === "--input") opts.input = val;
    else if (flag === "--target-pct") opts.targetSavingPct = Number(val);
    else if (flag === "--format") opts.format = val;
    else return { error: `unknown argument: ${flag}` };
  }
  if (!opts.input) return { error: USAGE };
  if (opts.format !== "json" && opts.format !== "markdown") return { error: "--format must be json or markdown" };
  return { opts };
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) {
    console.error(parsed.error);
    return 2;
  }
  const { opts } = parsed;
  let pairs;
  try {
    const raw = JSON.parse(readFileSync(opts.input, "utf8"));
    pairs = Array.isArray(raw) ? raw : raw?.pairs;
  } catch (err) {
    console.error(`handback-token-compare: cannot read ${opts.input}: ${err.message}`);
    return 2;
  }
  try {
    const report = comparePairedHandbackTokens(pairs, { targetSavingPct: opts.targetSavingPct });
    if (opts.format === "json") {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(formatPairedTokenMarkdown(report));
    }
    return 0;
  } catch (err) {
    console.error(err.message);
    return 2;
  }
}

process.exitCode = main();
