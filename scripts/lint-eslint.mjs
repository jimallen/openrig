#!/usr/bin/env node
// workspaces-wwb: runs ESLint (eslint.config.mjs) over the repo, one package group per process.
//
// Why groups: typed linting builds a TypeScript program per tsconfig and keeps every one it built. One process
// for the whole repo peaked at 10.3 GB and ran out of the default heap; one process per group peaks at the
// daemon tests (about 7.3 GB) and frees each program when its group ends. The last group is the repo root with
// the other groups' folders ignored, so every file ESLint would lint belongs to exactly one group by construction.
//
// The bar: eslint-suppressions.json holds the findings that existed when the linter was added, per file and per
// rule. ESLint applies it on its own: a count above it fails, a count below it fails until it is pruned (the record
// only shrinks). ESLint does not notice an entry for a file that no longer exists (no group lints that file), so
// this script fails on one. Warnings fail too (--max-warnings 0).
//
//   node scripts/lint-eslint.mjs            check, every group, then print the record's per-rule totals
//   node scripts/lint-eslint.mjs --prune    also lower the record where findings were fixed (and drop deleted files)
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const SUPPRESSIONS_FILE = "eslint-suppressions.json";

/** Each group is linted in its own process; `rest` is everything else under the repo root. */
export const GROUPS = [
  { name: "daemon-src", paths: ["packages/daemon/src"] },
  { name: "daemon-test", paths: ["packages/daemon/test"] },
  { name: "cli", paths: ["packages/cli"] },
  { name: "ui", paths: ["packages/ui"] },
  { name: "tui", paths: ["packages/tui"] },
];

/** The ESLint arguments for every group, the root group last with the other groups' folders ignored. */
export function groupArgs(extra = []) {
  const named = GROUPS.map((g) => ({ name: g.name, args: [...g.paths, ...extra] }));
  const ignores = GROUPS.flatMap((g) => g.paths.flatMap((p) => ["--ignore-pattern", `${p}/**`]));
  return [...named, { name: "rest", args: [".", ...ignores, ...extra] }];
}

/** The arguments every group run gets: warnings fail, and only --prune may change the record. */
export function eslintExtraArgs(prune) {
  return ["--max-warnings", "0", ...(prune ? ["--prune-suppressions"] : [])];
}

/** Entries of the suppressions record whose file does not exist (relative to root). */
export function staleEntries(record, root, exists = existsSync) {
  return Object.keys(record).filter((file) => !exists(join(root, file)));
}

/** Per-rule totals of a suppressions record, largest first. */
export function ruleTotals(record) {
  const totals = {};
  for (const rules of Object.values(record)) {
    for (const [rule, { count }] of Object.entries(rules)) totals[rule] = (totals[rule] ?? 0) + count;
  }
  return Object.fromEntries(Object.entries(totals).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}

/** A child's exit: its status, or 1 when it was killed or could not start (never read as a pass). */
export function exitOf(result) {
  if (result.error || result.signal || typeof result.status !== "number") return 1;
  return result.status;
}

function main(argv) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const prune = argv.includes("--prune");
  const recordPath = join(root, SUPPRESSIONS_FILE);
  let record = JSON.parse(readFileSync(recordPath, "utf8"));
  const stale = staleEntries(record, root);
  if (stale.length > 0 && !prune) {
    console.error(`lint:eslint: ${SUPPRESSIONS_FILE} has entries for files that no longer exist (run with --prune):`);
    for (const file of stale) console.error(`  ${file}`);
    return 1;
  }
  if (stale.length > 0) {
    for (const file of stale) delete record[file];
    writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`);
  }
  const eslintPackage = createRequire(import.meta.url).resolve("eslint/package.json");
  const eslintBin = join(dirname(eslintPackage), JSON.parse(readFileSync(eslintPackage, "utf8")).bin.eslint);
  // The daemon test group's typed program needs more than node's default heap (measured: 4 GB ran out).
  const env = { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --max-old-space-size=10240`.trim() };
  const extra = eslintExtraArgs(prune);
  const started = Date.now();
  let worst = 0;
  for (const group of groupArgs(extra)) {
    const t0 = Date.now();
    const code = exitOf(spawnSync(process.execPath, [eslintBin, ...group.args], { cwd: root, env, stdio: "inherit" }));
    console.log(`lint:eslint ${group.name}: exit ${code} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    worst = Math.max(worst, code);
  }
  record = JSON.parse(readFileSync(recordPath, "utf8"));
  const totals = ruleTotals(record);
  const sum = Object.values(totals).reduce((a, b) => a + b, 0);
  console.log(`lint:eslint: recorded debt ${sum} findings in ${Object.keys(record).length} files, per rule:`);
  for (const [rule, n] of Object.entries(totals)) console.log(`  ${String(n).padStart(6)}  ${rule}`);
  console.log(`lint:eslint: ${worst === 0 ? "PASS" : "FAIL"} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  return worst;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = main(process.argv.slice(2));
