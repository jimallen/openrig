#!/usr/bin/env node
// workspaces-uhju: runs OpenRig's 13 read-only typecheck projects (two added by workspaces-5773m, ui-twin added by workspaces-dizfe, hook-transport-types added by workspaces-oi4t.23.505, checkjs added by workspaces-oi4t.23.506, every tracked JavaScript file since workspaces-oi4t.23.519.21) in parallel after
// `typecheck:prep` (or `npm run build`) has emitted packages/daemon/dist.
//
// Every project runs to completion so a failure in one still reports the others;
// any non-zero exit, signal, or spawn error fails closed (exit 1).
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const CONCURRENCY_ENV = "TYPECHECK_CONCURRENCY";
export const DEFAULT_CONCURRENCY = 4;
export const MAX_CONCURRENCY = 8;

/**
 * @typedef {{ name: string, args: string[] }} TypecheckJob
 * @typedef {{ error?: Error | null, signal?: NodeJS.Signals | null, status?: number | null }} ChildResult
 * @typedef {(job: TypecheckJob) => number | Promise<number>} StartJob
 * @typedef {{ env?: NodeJS.ProcessEnv, start?: StartJob, log?: (message: string) => void }} MainOptions
 */

export const DEFAULT_PROJECTS = [
  "packages/daemon/tsconfig.json",
  "packages/ui/tsconfig.json",
  "packages/cli/tsconfig.json",
  "packages/tui/tsconfig.json",
];

export const TEST_TYPECHECK_PROJECTS = [
  { name: "ui-tests", project: "packages/ui/test/tsconfig.json" },
  // workspaces-dizfe: UI twin sources (packages/ui/twin/tsconfig.json forwards to this project).
  { name: "ui-twin", project: "packages/ui/tsconfig.twin.json" },
  { name: "tui-tests", project: "packages/tui/test/tsconfig.json" },
  { name: "cli-tests", project: "packages/cli/test/tsconfig.json" },
  // workspaces-5773m: the declaration files beside the .mjs scripts (.mts), each folder's own narrow project.
  { name: "scripts-mts", project: "scripts/tsconfig.json" },
  { name: "cli-scripts-mts", project: "packages/cli/scripts/tsconfig.json" },
  { name: "hook-transport-types", project: "packages/daemon/assets/plugins/openrig-core/hooks/scripts/tsconfig.json" },
  // workspaces-oi4t.23.506, .519.21: CheckJS type-checking for every tracked JavaScript file (scripts/checkjs-census.test.mjs).
  { name: "checkjs", project: "tsconfig.checkjs.json" },
];

/**
 * Parse a bounded concurrency in 1..MAX_CONCURRENCY from CLI or env.
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} env
 * @returns {number}
 */
export function resolveConcurrency(argv, env) {
  /** @type {string | undefined} */
  let raw;
  let fromCli = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "--concurrency") {
      fromCli = true;
      raw = argv[i + 1];
      if (!raw || raw.startsWith("--")) {
        throw new Error(`--concurrency requires an integer in 1..${MAX_CONCURRENCY}`);
      }
      break;
    }
    if (arg.startsWith("--concurrency=")) {
      fromCli = true;
      raw = arg.slice("--concurrency=".length);
      break;
    }
  }
  if (!fromCli) raw = env[CONCURRENCY_ENV];
  if (raw === undefined || raw === "") return DEFAULT_CONCURRENCY;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_CONCURRENCY) {
    if (fromCli) throw new Error(`--concurrency must be an integer in 1..${MAX_CONCURRENCY}, got ${raw}`);
    return DEFAULT_CONCURRENCY;
  }
  return n;
}

/**
 * Extract positional tsconfig paths from argv (skipping flags and their values).
 * @param {string[]} argv
 * @returns {string[]}
 */
export function parseProjectArgs(argv) {
  /** @type {string[]} */
  const projects = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "--concurrency") {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    projects.push(arg);
  }
  return projects.length > 0 ? projects : DEFAULT_PROJECTS;
}

/**
 * A child's exit: its status, or 1 when killed or unable to start (never a pass).
 * @param {ChildResult} result
 * @returns {number}
 */
export function exitOf(result) {
  if (result.error || result.signal || typeof result.status !== "number") return 1;
  return result.status;
}

/**
 * Build the ordered typecheck jobs (heaviest first so it overlaps with faster tsc runs).
 * @param {string[]} projects
 * @param {string} tscBin
 * @returns {TypecheckJob[]}
 */
export function buildTypecheckJobs(projects, tscBin) {
  /** @type {TypecheckJob[]} */
  const jobs = [
    {
      name: "daemon-tests",
      args: ["scripts/check-daemon-test-types.mjs"],
    },
  ];
  for (const project of projects) {
    const label = project.replace(/^packages\//, "").replace(/\/tsconfig\.json$/, "");
    jobs.push({
      name: label,
      args: [tscBin, "--noEmit", "--project", project],
    });
  }
  for (const entry of TEST_TYPECHECK_PROJECTS) {
    jobs.push({
      name: entry.name,
      args: [tscBin, "--noEmit", "-p", entry.project],
    });
  }
  return jobs;
}

/**
 * Run every job once with at most `concurrency` in flight; resolves to { [name]: code }.
 * @param {TypecheckJob[]} jobs
 * @param {number} concurrency
 * @param {StartJob} start
 * @returns {Promise<Record<string, number>>}
 */
export async function runJobsWithinConcurrency(jobs, concurrency, start) {
  const limit = Math.max(1, concurrency);
  const queue = [...jobs];
  /** @type {Record<string, number>} */
  const codes = {};
  let active = 0;
  /** @type {Promise<void>} */
  const drained = new Promise((resolve, reject) => {
    const pump = () => {
      if (queue.length === 0 && active === 0) {
        resolve();
        return;
      }
      while (active < limit && queue.length > 0) {
        const job = queue.shift();
        if (job === undefined) break;
        active += 1;
        Promise.resolve(start(job)).then((code) => {
          codes[job.name] = code;
          active -= 1;
          pump();
        }, reject);
      }
    };
    pump();
  });
  await drained;
  return codes;
}

/**
 * Aggregate per-job exit codes fail-closed: 0 only when every job exited 0.
 * @param {Record<string, unknown>} codes
 * @returns {number}
 */
export function worstExitCode(codes) {
  let worst = 0;
  for (const code of Object.values(codes)) {
    if (typeof code !== "number" || code !== 0) {
      worst = Math.max(worst, typeof code === "number" && code > 0 ? code : 1);
    }
  }
  return worst;
}

/**
 * @param {string[]} argv
 * @param {MainOptions} [options]
 * @returns {Promise<number>}
 */
export async function main(argv, { env = process.env, start: startOverride, log = console.log } = {}) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const concurrency = resolveConcurrency(argv, env);
  const projects = parseProjectArgs(argv);
  const tsPkg = createRequire(import.meta.url).resolve("typescript/package.json");
  const tscBin = join(dirname(tsPkg), "bin", "tsc");
  const jobs = buildTypecheckJobs(projects, tscBin);
  const started = Date.now();
  log(`typecheck: running ${jobs.length} projects (concurrency=${concurrency})`);

  /** @type {StartJob} */
  const start = startOverride ?? ((job) => new Promise((resolve) => {
    const t0 = Date.now();
    /** @type {Buffer[]} */
    const out = [];
    const child = spawn(process.execPath, job.args, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => out.push(d));
    let ended = false;
    /** @param {ChildResult} result */
    const done = (result) => {
      if (ended) return;
      ended = true;
      const code = exitOf(result);
      const buf = Buffer.concat(out);
      if (buf.length > 0) process.stdout.write(buf);
      log(`typecheck ${job.name}: exit ${code} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
      resolve(code);
    };
    child.on("error", (error) => done({ error }));
    child.on("close", (status, signal) => done({ status, signal }));
  }));

  const codes = await runJobsWithinConcurrency(jobs, concurrency, start);
  const worst = worstExitCode(codes);
  log(`typecheck: ${worst === 0 ? "PASS" : "FAIL"} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  return worst;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
