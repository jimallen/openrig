#!/usr/bin/env node
// handback-check-graph.mjs: generate and run Layer-1 EDG graphs for owner hand-back checks and
// architect Step-Pack acceptance checks (workspaces-hq6or).
//
// Usage:
//   node scripts/handback-check-graph.mjs print|run \
//     --label <id> --sha <40-hex> --base <40-hex> --worktree <abs> --log-dir <abs> \
//     --ddd-report <abs> [--reaching <rel>...] \
//     [--reaching-none --reaching-none-reason <text>] \
//     [--ddd-validator <abs>] [--heavy-run <abs>] [--skip-python-lint]
//
//   node scripts/handback-check-graph.mjs print-step|run-step \
//     --label <id> --step <step-N> --base <40-hex> --worktree <abs> --log-dir <abs> \
//     --test <rel> [--test <rel>...] --touched <rel> [--touched <rel>...] \
//     [--sha <40-hex>] [--heavy-run <abs>] [--skip-build]
//
// `run` / `run-step` writes the spec to <log-dir>/graph-<suffix>.json, runs `rig graph run --file`
// from --worktree (`rig` found on PATH), writes the packet to <log-dir>/graph-<suffix>.out, and
// prints exact `rig graph inspect <graph_id>` (and `rig graph resume` on halt) lines.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  areHandbackOptions,
  areStepPackOptions,
  buildHandbackGraph,
  buildStepPackGraph,
  handbackOptionProblems,
  stepPackOptionProblems,
} from "./handback-check-graph-core.mjs";

/** @import { GraphSpec, HandbackOptionInput, StepPackOptionInput } from "./handback-check-graph-core.mjs" */

/**
 * Command-line options of both graph shapes, not validated yet.
 * @typedef {HandbackOptionInput & StepPackOptionInput & {
 *   reaching: string[], tests: string[], touched: string[],
 * }} CliOptions
 */

const USAGE = [
  "usage:",
  "  handback-check-graph.mjs print|run --label <id> --sha <40-hex> --base <40-hex> --worktree <abs> --log-dir <abs> --ddd-report <abs> [--reaching <rel>] [--reaching-none --reaching-none-reason <text>] [--heavy-run <abs>] [--ddd-validator <abs>] [--skip-python-lint]",
  "  handback-check-graph.mjs print-step|run-step --label <id> --step <step-N> --base <40-hex> --worktree <abs> --log-dir <abs> --test <rel> --touched <rel> [--sha <40-hex>] [--heavy-run <abs>] [--skip-build]",
].join("\n");

/**
 * @param {readonly string[]} argv
 * @returns {{ error: string } | { error?: undefined, command: string | undefined, opts: CliOptions }}
 */
function parseArgs(argv) {
  const [command, ...rest] = argv;
  /** @type {CliOptions} */
  const opts = { reaching: [], tests: [], touched: [] };
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i];
    if (flag === "--skip-python-lint") {
      opts.skipPythonLint = true;
      continue;
    }
    if (flag === "--skip-build") {
      opts.skipBuild = true;
      continue;
    }
    if (flag === "--reaching-none") {
      opts.reachingNone = true;
      continue;
    }
    const val = rest[i + 1];
    if (val === undefined) return { error: `unknown or incomplete argument: ${flag}` };
    i += 1;
    if (flag === "--label") opts.label = val;
    else if (flag === "--step") opts.step = val;
    else if (flag === "--sha") opts.sha = val;
    else if (flag === "--base") opts.base = val;
    else if (flag === "--worktree") opts.worktree = val;
    else if (flag === "--log-dir") opts.logDir = val;
    else if (flag === "--ddd-report") opts.dddReport = val;
    else if (flag === "--ddd-validator") opts.dddValidator = val;
    else if (flag === "--heavy-run") opts.heavyRun = val;
    else if (flag === "--reaching-none-reason") opts.reachingNoneReason = val;
    else if (flag === "--reaching") opts.reaching.push(...val.split(",").filter(Boolean));
    else if (flag === "--test") opts.tests.push(...val.split(",").filter(Boolean));
    else if (flag === "--touched") opts.touched.push(...val.split(",").filter(Boolean));
    else return { error: `unknown or incomplete argument: ${flag}` };
  }
  return { command, opts };
}

/**
 * @param {GraphSpec} spec
 * @param {{ logDir: string, worktree: string }} opts
 * @param {string} suffix
 * @returns {number} the exit code
 */
function runSpec(spec, opts, suffix) {
  if (existsSync(opts.logDir) && readdirSync(opts.logDir).length > 0) {
    console.error(`handback-check-graph: log dir ${opts.logDir} is not empty; each run needs a fresh one`);
    return 2;
  }
  mkdirSync(opts.logDir, { recursive: true });
  const specFile = join(opts.logDir, `graph-${suffix}.json`);
  writeFileSync(specFile, `${JSON.stringify(spec, null, 2)}\n`);
  const r = spawnSync("rig", ["graph", "run", "--file", specFile], {
    cwd: opts.worktree,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const packet = `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? `${r.error.message}\n` : ""}`;
  writeFileSync(join(opts.logDir, `graph-${suffix}.out`), packet);
  process.stdout.write(packet);
  const exit = r.status ?? 128;
  console.log(`graph ${spec.graph_id} exit=${exit}  ${new Date().toISOString().slice(11, 19)}Z`);
  console.log(`inspect: rig graph inspect ${spec.graph_id}`);
  return exit;
}

/** @returns {number} the exit code */
function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error !== undefined) {
    console.error(parsed.error);
    return 2;
  }
  const { command, opts } = parsed;
  if (command === "print" || command === "run") {
    if (!areHandbackOptions(opts)) {
      console.error(`handback-check-graph: ${handbackOptionProblems(opts).join("; ")}`);
      return 2;
    }
    const spec = buildHandbackGraph(opts);
    if (command === "print") {
      process.stdout.write(`${JSON.stringify(spec, null, 2)}\n`);
      return 0;
    }
    return runSpec(spec, opts, "handback");
  }
  if (command === "print-step" || command === "run-step") {
    if (!areStepPackOptions(opts)) {
      console.error(`step-pack-graph: ${stepPackOptionProblems(opts).join("; ")}`);
      return 2;
    }
    const spec = buildStepPackGraph(opts);
    if (command === "print-step") {
      process.stdout.write(`${JSON.stringify(spec, null, 2)}\n`);
      return 0;
    }
    return runSpec(spec, opts, opts.step);
  }
  console.error(USAGE);
  return 2;
}

process.exitCode = main();
