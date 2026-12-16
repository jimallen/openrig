#!/usr/bin/env node
// merge-gate-graph.mjs: run the merge gate as chained Executable Decision Graphs (workspaces-r5ix2).
// The graphs and the chain rule live in merge-gate-graph-core.mjs; this file is the file system / process edge.
//
// Usage:
//   node scripts/merge-gate-graph.mjs print --part <setup|daemon|clitui> <gate options>
//   node scripts/merge-gate-graph.mjs run <gate options>
// Gate options: --sha <40-hex> --label <gNNN> --worktree <abs> --log-dir <abs> --heavy-run <abs> [--workers 1..6]
//
// `run` needs the worktree already checked out at --sha (the verify-head node refuses anything else) and a log dir
// that does not exist yet or is empty. It writes each part's spec to <log-dir>/graph-<part>.json, runs
// `rig graph run --file` from the worktree, and keeps the packet in <log-dir>/graph-<part>.out. The merge itself
// (update-ref, push, ls-remote read-back) stays manual. It exits 0 only when all three parts completed; it prints
// one `graph <id> exit=<n>` line per part and a final `graph-gate exit=<n>` line. A halted part prints the
// `rig graph resume <id> --from <stage>` to run after the fix. Set MERGE_GATE_RIG to use another rig binary.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PARTS, buildGateGraph, chainContinues, gateOptionProblems, graphIdOf, SETUP_FAIL_FAST_STAGES } from "./merge-gate-graph-core.mjs";

const USAGE = "usage: merge-gate-graph.mjs print --part <setup|daemon|clitui> | run; with --sha --label --worktree --log-dir --heavy-run [--workers 1..6]";

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = { workers: 6 };
  const names = { "--part": "part", "--sha": "sha", "--label": "label", "--worktree": "worktree", "--log-dir": "logDir", "--heavy-run": "heavyRun", "--workers": "workers" };
  for (let i = 0; i < rest.length; i += 2) {
    const key = names[rest[i]];
    const value = rest[i + 1];
    if (key === undefined || value === undefined) return { error: `unknown or incomplete argument: ${rest[i]}` };
    opts[key] = key === "workers" ? Number(value) : value;
  }
  return { command, opts };
}

function readStageExit(logDir, stage) {
  const file = join(logDir, `${stage}.exit`);
  if (!existsSync(file)) return null;
  const text = readFileSync(file, "utf8").trim();
  return /^[0-9]+$/.test(text) ? Number(text) : null;
}

function runChain(opts) {
  if (existsSync(opts.logDir) && readdirSync(opts.logDir).length > 0) {
    console.error(`merge-gate-graph: log dir ${opts.logDir} is not empty; each gate needs a fresh one`);
    return 2;
  }
  mkdirSync(opts.logDir, { recursive: true });
  const rig = process.env.MERGE_GATE_RIG ?? "rig";
  let gateExit = 0;
  for (const part of PARTS) {
    const id = graphIdOf(opts.label, part);
    const specFile = join(opts.logDir, `graph-${part}.json`);
    writeFileSync(specFile, `${JSON.stringify(buildGateGraph({ ...opts, part }), null, 2)}\n`);
    const r = spawnSync(rig, ["graph", "run", "--file", specFile], { cwd: opts.worktree, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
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
  console.log(`graph-gate exit=${gateExit}`);
  return gateExit;
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error || (parsed.command !== "print" && parsed.command !== "run")) {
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
