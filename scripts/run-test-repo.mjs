#!/usr/bin/env node
// workspaces-uhju: runs OpenRig's test:repo checks without repeating the daemon build
// when invoked from run-merge-gate.sh (--skip-daemon-build), and runs independent
// scripts/*.test.mjs files concurrently while keeping build-output-sharing packaging
// tests strictly serialized.
import { REPO_TEST_VARIABLES } from "./repo-test-env.mjs";
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_CONCURRENCY = 4;
export const MAX_CONCURRENCY = 6;

// Script tests that write or inspect shared repo build outputs (packages/cli/daemon, packages/<pkg>/dist).
export const SERIAL_SCRIPT_TESTS = new Set([
  "scripts/build-testbed-cli-pack.test.mjs",
  "scripts/check-cli-daemon-freshness.test.mjs",
  "scripts/check-packing.test.mjs",
  "scripts/check-packing-policies.test.mjs",
]);

export function parseArgs(argv) {
  let skipDaemonBuild = false;
  let concurrency = DEFAULT_CONCURRENCY;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--skip-daemon-build") {
      skipDaemonBuild = true;
    } else if (arg === "--concurrency" || arg.startsWith("--concurrency=")) {
      const raw = arg === "--concurrency" ? argv[++i] : arg.slice("--concurrency=".length);
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1 || n > MAX_CONCURRENCY) {
        throw new Error(`--concurrency must be an integer in 1..${MAX_CONCURRENCY}, got ${raw}`);
      }
      concurrency = n;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { skipDaemonBuild, concurrency };
}

/** Partition sorted `scripts/*.test.mjs` paths into disjoint `{ parallel, serial }` arrays. */
export function partitionScriptTests(files) {
  const sorted = [...new Set(files)].sort();
  const parallel = [];
  const serial = [];
  for (const file of sorted) {
    if (SERIAL_SCRIPT_TESTS.has(file)) serial.push(file);
    else parallel.push(file);
  }
  return { parallel, serial };
}

export function listScriptTests(root, readDir = readdirSync) {
  return readDir(join(root, "scripts"))
    .filter((name) => name.endsWith(".test.mjs"))
    .sort()
    .map((name) => `scripts/${name}`);
}

export function exitOf(result) {
  if (result.error || result.signal || typeof result.status !== "number") return 1;
  return result.status;
}

/** Pure orchestration plan for test:repo stages (HEX-005: isolated from process/FS effects). */
export function planTestRepoStages({ skipDaemonBuild, concurrency, testFiles }) {
  const { parallel, serial } = partitionScriptTests(testFiles);
  const buildStage = skipDaemonBuild
    ? null
    : { name: "build-daemon", runner: "npm", args: ["run", "build", "-w", "packages/daemon"], bufferOutput: false };
  const testStages = [];
  if (parallel.length > 0) {
    testStages.push({
      name: "script-tests-parallel",
      runner: "node",
      args: ["--test", `--test-concurrency=${concurrency}`, "--import", "./scripts/seat-path-preload.mjs", ...parallel],
      bufferOutput: false,
    });
  }
  if (serial.length > 0) {
    testStages.push({
      name: "script-tests-serial",
      runner: "node",
      args: ["--test", "--test-concurrency=1", "--import", "./scripts/seat-path-preload.mjs", ...serial],
      bufferOutput: false,
    });
  }
  const guardStages = [
    { name: "first-run-references", runner: "node", args: ["--import", "tsx", "scripts/check-first-run-references.mjs"], bufferOutput: true },
    { name: "docs-guard", runner: "node", args: ["scripts/check-docs-guard.mjs"], bufferOutput: true },
    { name: "mirror-skills", runner: "node", args: ["scripts/mirror-skills.mjs", "--check"], bufferOutput: true },
    { name: "context-packs", runner: "node", args: ["scripts/generate-context-packs.mjs", "--check"], bufferOutput: true },
  ];
  return { buildStage, testStages, guardStages };
}

/** Execute a test:repo plan through an injected runner port; fails fast only on buildStage. */
export async function executeTestRepoPlan(plan, runStage) {
  if (plan.buildStage) {
    const buildRc = await runStage(plan.buildStage);
    if (buildRc !== 0) return buildRc;
  }
  const testCodes = [];
  for (const stage of plan.testStages) {
    testCodes.push(await runStage(stage));
  }
  const guardCodes = await Promise.all(plan.guardStages.map((stage) => runStage(stage)));
  return [...testCodes, ...guardCodes].some((c) => c !== 0) ? 1 : 0;
}

function spawnStage(stage, cwd, env) {
  return new Promise((resolve) => {
    const out = [];
    const opts = { cwd, env, stdio: stage.bufferOutput ? ["ignore", "pipe", "pipe"] : "inherit" };
    const child = stage.runner === "npm" ? spawn("npm", stage.args, opts) : spawn(process.execPath, stage.args, opts);
    if (stage.bufferOutput) {
      child.stdout.on("data", (d) => out.push(d));
      child.stderr.on("data", (d) => out.push(d));
    }
    let ended = false;
    const done = (result) => {
      if (ended) return;
      ended = true;
      if (stage.bufferOutput && out.length > 0) process.stdout.write(Buffer.concat(out));
      resolve(exitOf(result));
    };
    child.on("error", (error) => done({ error }));
    child.on("close", (status, signal) => done({ status, signal }));
  });
}

async function main(argv) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const { skipDaemonBuild, concurrency } = parseArgs(argv);
  const env = { ...process.env, ...REPO_TEST_VARIABLES };
  const testFiles = listScriptTests(root);
  if (testFiles.length === 0) {
    console.error("run-test-repo: no scripts/*.test.mjs files found");
    return 1;
  }
  const plan = planTestRepoStages({ skipDaemonBuild, concurrency, testFiles });
  return executeTestRepoPlan(plan, (stage) => spawnStage(stage, root, env));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
