import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  CONCURRENCY_ENV,
  DEFAULT_CONCURRENCY,
  DEFAULT_PROJECTS,
  TEST_TYPECHECK_PROJECTS,
  buildTypecheckJobs,
  exitOf,
  main,
  parseProjectArgs,
  resolveConcurrency,
  runJobsWithinConcurrency,
  worstExitCode,
} from "./run-typechecks.mjs";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();


const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Positional census helper: classify every tracked `*tsconfig*.json` against the covered run-typechecks set.
 *  A file is covered if it is (a) directly in `covered`, (b) `tsconfig.base.json` with no `include`/`files`, or
 *  (c) a pure forwarding shim whose non-comment keys are strictly `["extends"]` pointing to a file in `covered`.
 *  @typedef {{ extends?: unknown, [key: string]: unknown }} TsconfigShape
 *  @param {string[]} trackedFiles
 *  @param {Set<string>} covered
 *  @param {(file: string) => TsconfigShape} readJson */
function classifyTsconfigs(trackedFiles, covered, readJson) {
  /** @type {string[]} */
  const uncovered = [];
  let direct = 0;
  let shims = 0;
  let base = 0;
  for (const file of trackedFiles) {
    if (covered.has(file)) {
      direct += 1;
      continue;
    }
    const raw = readJson(file);
    const keys = Object.keys(raw).filter((k) => k !== "//");
    if (file === "tsconfig.base.json") {
      if (!("include" in raw) && !("files" in raw)) {
        base += 1;
        continue;
      }
      uncovered.push(`${file}: base config declares include/files and is not type-checked`);
      continue;
    }
    if (keys.length === 1 && keys[0] === "extends" && typeof raw.extends === "string") {
      const target = relative(ROOT, resolve(ROOT, dirname(file), raw.extends)).replace(/\\/g, "/");
      if (covered.has(target)) {
        shims += 1;
        continue;
      }
      uncovered.push(`${file}: forwarding shim extends uncovered ${target}`);
      continue;
    }
    uncovered.push(`${file}: not listed in scripts/run-typechecks.mjs`);
  }
  return { total: trackedFiles.length, direct, shims, base, uncovered };
}

/**
 * @param {number} ms
 * @param {Promise<unknown>} promise
 */
const within = (ms, promise) => {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`still pending after ${ms} ms`)), ms); }),
  ]).finally(() => clearTimeout(timer));
};

test("resolveConcurrency parses CLI flag, env var, and rejects bad CLI values", () => {
  assert.equal(resolveConcurrency([], {}), DEFAULT_CONCURRENCY);
  assert.equal(resolveConcurrency([], { [CONCURRENCY_ENV]: "6" }), 6);
  assert.equal(resolveConcurrency(["--concurrency", "2"], { [CONCURRENCY_ENV]: "6" }), 2);
  assert.equal(resolveConcurrency([], { [CONCURRENCY_ENV]: "0" }), DEFAULT_CONCURRENCY);
  assert.equal(resolveConcurrency([], { [CONCURRENCY_ENV]: "99" }), DEFAULT_CONCURRENCY);
  assert.throws(() => resolveConcurrency(["--concurrency"], {}), /--concurrency requires/);
  assert.throws(() => resolveConcurrency(["--concurrency", "0"], {}), /1\.\.8/);
  assert.throws(() => resolveConcurrency(["--concurrency", "9"], {}), /1\.\.8/);
});

test("buildTypecheckJobs includes daemon-tests first plus all 4 package tsconfigs, 3 test tsconfigs, ui-twin, the 3 declaration projects, and checkjs-skill-scripts (5773m, dizfe, oi4t.23.506)", () => {
  const projects = parseProjectArgs(["--concurrency", "3", ...DEFAULT_PROJECTS]);
  assert.deepEqual(projects, DEFAULT_PROJECTS);
  const jobs = buildTypecheckJobs(projects, "/tsc");
  assert.equal(jobs.length, 13);
  assert.equal(jobs[0]?.name, "daemon-tests");
  assert.deepEqual(jobs[0]?.args, ["scripts/check-daemon-test-types.mjs"]);
  assert.deepEqual(
    jobs.map((j) => j.name),
    ["daemon-tests", "daemon", "ui", "cli", "tui", "ui-tests", "ui-twin", "tui-tests", "cli-tests", "scripts-mts", "cli-scripts-mts", "hook-transport-types", "checkjs-skill-scripts"],
  );
  for (const job of jobs.slice(1)) {
    assert.ok(job.args.includes("--noEmit"), `${job.name} must run --noEmit`);
  }
});

test("runJobsWithinConcurrency runs every job once, never exceeds limit, and collects non-zero exits", async () => {
  const jobs = Array.from({ length: 8 }, (_, i) => ({ name: `j${i}`, args: [] }));
  for (const limit of [1, 3, 8]) {
    let active = 0;
    let peak = 0;
    /** @type {string[]} */
    const ran = [];
    const codes = await runJobsWithinConcurrency(jobs, limit, (job) => {
      active += 1;
      peak = Math.max(peak, active);
      ran.push(job.name);
      return new Promise((resolve) => {
        setTimeout(() => {
          active -= 1;
          resolve(job.name === "j4" ? 2 : 0);
        }, 5);
      });
    });
    assert.deepEqual([...ran].sort(), jobs.map((j) => j.name).sort());
    assert.ok(peak <= limit, `peak ${peak} exceeded limit ${limit}`);
    if (limit === 1) assert.equal(peak, 1);
    assert.equal(codes["j4"], 2);
    assert.equal(codes["j0"], 0);
  }
  await assert.rejects(
    within(5_000, runJobsWithinConcurrency(jobs, 3, () => Promise.reject(new Error("spawn failed")))),
    /spawn failed/,
    "M2b: a rejected job runner must reject runJobsWithinConcurrency instead of being swallowed",
  );
});

test("worstExitCode and main return non-zero on any failing project and 0 only when all 13 pass (M3a)", async () => {
  assert.equal(worstExitCode({ a: 0, b: 0 }), 0);
  assert.equal(worstExitCode({ a: 0, b: 2, c: 1 }), 2);
  assert.equal(worstExitCode({ a: -1 }), 1);

  /** @type {string[]} */
  const logsPass = [];
  const rcPass = await main(["--concurrency", "4"], {
    env: {},
    log: (line) => logsPass.push(line),
    start: async () => 0,
  });
  assert.equal(rcPass, 0);
  assert.ok(logsPass.some((l) => /typecheck: PASS/.test(l)));

  /** @type {string[]} */
  const logsFail = [];
  /** @type {string[]} */
  const seen = [];
  const rcFail = await main(["--concurrency", "4"], {
    env: {},
    log: (line) => logsFail.push(line),
    start: async (job) => {
      seen.push(job.name);
      return job.name === "cli-tests" ? 2 : 0;
    },
  });
  assert.equal(rcFail, 2, "M3a: partial failure in main() must return non-zero");
  assert.equal(seen.length, 13, "all 13 projects still run to completion");
  assert.ok(logsFail.some((l) => /typecheck: FAIL/.test(l)));
});

test("exitOf fails closed on signal, spawn error, or non-zero status", () => {
  assert.equal(exitOf({ status: 0, signal: null }), 0);
  assert.equal(exitOf({ status: 2, signal: null }), 2);
  assert.equal(exitOf({ status: null, signal: "SIGTERM" }), 1);
  assert.equal(exitOf({ status: null, signal: null, error: new Error("ENOENT") }), 1);
});

// workspaces-dizfe: positional census over every tracked tsconfig*.json so no project silently escapes the typecheck gate.
test("positional tsconfig census flags unlisted projects, non-pure shims, and shims targeting uncovered projects (controls)", () => {
  const covered = new Set(["packages/ui/tsconfig.json", "packages/ui/tsconfig.twin.json"]);
  /** @type {Record<string, { extends?: unknown, [key: string]: unknown }>} */
  const fixtures = {
    "tsconfig.base.json": { compilerOptions: { strict: true } },
    "packages/ui/tsconfig.json": { extends: "../../tsconfig.base.json", include: ["src"] },
    "packages/ui/tsconfig.twin.json": { extends: "./tsconfig.json", include: ["src", "twin"] },
    "packages/ui/twin/tsconfig.json": { "//": "editor shim", extends: "../tsconfig.twin.json" },
    "packages/extra/tsconfig.json": { extends: "../../tsconfig.base.json", include: ["src"] },
    "packages/ui/custom-shim/tsconfig.json": { extends: "../tsconfig.twin.json", compilerOptions: { noUnusedLocals: false } },
    "packages/extra/sub/tsconfig.json": { extends: "../tsconfig.json" },
  };
  const result = classifyTsconfigs(Object.keys(fixtures), covered, (f) => fixtures[f] ?? {});
  assert.equal(result.direct, 2);
  assert.equal(result.shims, 1);
  assert.equal(result.base, 1);
  assert.deepEqual(result.uncovered, [
    "packages/extra/tsconfig.json: not listed in scripts/run-typechecks.mjs",
    "packages/ui/custom-shim/tsconfig.json: not listed in scripts/run-typechecks.mjs",
    "packages/extra/sub/tsconfig.json: forwarding shim extends uncovered packages/extra/tsconfig.json",
  ]);
});

test("every tracked tsconfig*.json in the repo is covered by scripts/run-typechecks.mjs (workspaces-dizfe)", () => {
  const tracked = execFileSync("git", ["-c", "core.hooksPath=/dev/null", "ls-files", "*tsconfig*.json"], { cwd: ROOT, encoding: "utf8" })
    .split("\n")
    .filter(Boolean)
    .sort();
  assert.ok(tracked.length >= 14, `expected full tracked tsconfig population, found ${tracked.length}`);
  const covered = new Set([
    ...DEFAULT_PROJECTS,
    ...TEST_TYPECHECK_PROJECTS.map((entry) => entry.project),
    "packages/daemon/tsconfig.test.json",
  ]);
  const result = classifyTsconfigs(tracked, covered, (file) => JSON.parse(readFileSync(join(ROOT, file), "utf8")));
  console.log(`tsconfig census: ${result.total} tracked (${result.direct} run-typechecks projects, ${result.shims} pure forwarding shims, ${result.base} base)`);
  assert.deepEqual(result.uncovered, []);
});
