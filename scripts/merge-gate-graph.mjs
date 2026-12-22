#!/usr/bin/env node
// merge-gate-graph.mjs: run the merge gate as chained Executable Decision Graphs (workspaces-r5ix2).
// The graphs and the chain rule live in merge-gate-graph-core.mjs; this file is the file system / process edge.
//
// Usage:
//   node scripts/merge-gate-graph.mjs print --part <setup|daemon-1|daemon-2|clitui> <gate options>
//   node scripts/merge-gate-graph.mjs run <gate options>
// Gate options: --sha <40-hex> --label <gNNN> --worktree <abs> --log-dir <abs> --heavy-run <abs> [--workers 1..6]
//
// `run` needs the worktree already checked out at --sha (the verify-head node refuses anything else) and a log dir
// that does not exist yet or is empty. It writes each part's spec to <log-dir>/graph-<part>.json, runs
// `rig graph run --file` from the worktree, and keeps the packet in <log-dir>/graph-<part>.out. The merge itself
// (update-ref, push, ls-remote read-back) stays manual. It exits 0 only when all four parts completed; it prints
// one `graph <id> exit=<n>` line per part and a final `graph-gate exit=<n>` line. A halted part prints the
// `rig graph resume <id> --from <stage>` to run after the fix. `rig` is found on PATH.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PARTS, buildGateGraph, chainContinues, gateOptionProblems, graphIdOf, SETUP_FAIL_FAST_STAGES } from "./merge-gate-graph-core.mjs";
import { resolveGateMode, summarizeSelectionPlan } from "./gate-selector-core.mjs";

const USAGE = "usage: merge-gate-graph.mjs print --part <setup|daemon-1|daemon-2|clitui> | run; with --sha --label --worktree --log-dir --heavy-run [--workers 1..6] [--full|--reach-only] [--base <ref>] [--nightly-dir <abs>]";

/** @typedef {import("./merge-gate-graph-core.mjs").GatePartOptions} GatePartOptions */

/**
 * A required option that is not given stays an empty string, which gateOptionProblems refuses.
 * @param {string[]} argv
 */
function parseArgs(argv) {
  const [command, ...rest] = argv;
  /** @type {GatePartOptions} */
  const opts = { part: "", sha: "", label: "", worktree: "", logDir: "", heavyRun: "", workers: 6 };
  let sawFull = false;
  let sawReachOnly = false;
  /** @type {Record<string, "part" | "sha" | "label" | "worktree" | "logDir" | "heavyRun" | "workers" | "base" | "nightlyDir">} */
  const names = {
    "--part": "part",
    "--sha": "sha",
    "--label": "label",
    "--worktree": "worktree",
    "--log-dir": "logDir",
    "--heavy-run": "heavyRun",
    "--workers": "workers",
    "--base": "base",
    "--nightly-dir": "nightlyDir",
  };
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i] ?? "";
    if (flag === "--full") {
      sawFull = true;
      continue;
    }
    if (flag === "--reach-only") {
      sawReachOnly = true;
      continue;
    }
    const key = names[flag];
    const value = rest[i + 1];
    if (key === undefined || value === undefined) return { error: `unknown or incomplete argument: ${flag}` };
    if (key === "workers") opts.workers = Number(value);
    else opts[key] = value;
    i += 1;
  }
  const mode = resolveGateMode({ envReachOnly: process.env["MERGE_GATE_REACH_ONLY"], sawFull, sawReachOnly });
  if (!mode.ok) return { error: mode.error };
  opts.full = mode.full;
  return { command, opts };
}

/**
 * @param {string} logDir
 * @param {boolean} requestedFull
 * @param {string} expectedHead
 */
function summarizeGateMode(logDir, requestedFull, expectedHead) {
  if (requestedFull) return summarizeSelectionPlan(null, { requestedFull: true }).label;
  const selPath = join(logDir, "gate-selection.json");
  if (!existsSync(selPath)) return summarizeSelectionPlan(null, { missing: true }).label;
  let plan;
  try {
    plan = JSON.parse(readFileSync(selPath, "utf8"));
  } catch {
    return summarizeSelectionPlan(null, { unreadable: true }).label;
  }
  return summarizeSelectionPlan(plan, { expectedHead }).label;
}

/**
 * @param {string} logDir
 * @param {string} stage
 */
function readStageExit(logDir, stage) {
  const file = join(logDir, `${stage}.exit`);
  if (!existsSync(file)) return null;
  const text = readFileSync(file, "utf8").trim();
  return /^[0-9]+$/.test(text) ? Number(text) : null;
}

/** @param {GatePartOptions} opts */
function runChain(opts) {
  if (existsSync(opts.logDir) && readdirSync(opts.logDir).length > 0) {
    console.error(`merge-gate-graph: log dir ${opts.logDir} is not empty; each gate needs a fresh one`);
    return 2;
  }
  mkdirSync(opts.logDir, { recursive: true });
  let gateExit = 0;
  for (const part of PARTS) {
    const id = graphIdOf(opts.label, part);
    const specFile = join(opts.logDir, `graph-${part}.json`);
    writeFileSync(specFile, `${JSON.stringify(buildGateGraph({ ...opts, part }), null, 2)}\n`);
    const r = spawnSync("rig", ["graph", "run", "--file", specFile], { cwd: opts.worktree, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    const packet = `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? `${r.error.message}\n` : ""}`;
    writeFileSync(join(opts.logDir, `graph-${part}.out`), packet);
    process.stdout.write(packet);
    const exit = r.status ?? 128;
    console.log(`graph ${id} exit=${exit}  ${new Date().toISOString().slice(11, 19)}Z`);
    if (exit !== 0) gateExit = 1;
    const stageExits = Object.fromEntries(SETUP_FAIL_FAST_STAGES.map((s) => [s, readStageExit(opts.logDir, s)]));
    if (!chainContinues(part, stageExits)) {
      console.log(`graph-gate: setup failed (${SETUP_FAIL_FAST_STAGES.map((s) => `${s}=${stageExits[s] ?? "not run"}`).join(" ")}); the suites were not started`);
      break;
    }
  }
  console.log(`graph-gate ${summarizeGateMode(opts.logDir, opts.full === true, opts.sha)} exit=${gateExit}`);
  console.log(`graph-gate exit=${gateExit}`);
  return gateExit;
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error !== undefined || (parsed.command !== "print" && parsed.command !== "run")) {
    console.error(parsed.error ?? USAGE);
    return 2;
  }
  const { command, opts } = parsed;
  const problems = gateOptionProblems(command === "run" ? { ...opts, part: "setup" } : opts);
  if (problems.length > 0) {
    console.error(`merge-gate-graph: ${problems.join("; ")}`);
    return 2;
  }
  if (command === "print") {
    process.stdout.write(`${JSON.stringify(buildGateGraph(opts), null, 2)}\n`);
    return 0;
  }
  return runChain(opts);
}

process.exitCode = main();
