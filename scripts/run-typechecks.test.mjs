import assert from "node:assert/strict";
import test from "node:test";
import {
  CONCURRENCY_ENV,
  DEFAULT_CONCURRENCY,
  DEFAULT_PROJECTS,
  buildTypecheckJobs,
  exitOf,
  main,
  parseProjectArgs,
  resolveConcurrency,
  runJobsWithinConcurrency,
  worstExitCode,
} from "./run-typechecks.mjs";

const within = (ms, promise) => {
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

test("buildTypecheckJobs includes daemon-tests first plus all 4 package tsconfigs, 3 test tsconfigs and the 2 .mts projects (5773m)", () => {
  const projects = parseProjectArgs(["--concurrency", "3", ...DEFAULT_PROJECTS]);
  assert.deepEqual(projects, DEFAULT_PROJECTS);
  const jobs = buildTypecheckJobs(projects, "/tsc");
  assert.equal(jobs.length, 10);
  assert.equal(jobs[0].name, "daemon-tests");
  assert.deepEqual(jobs[0].args, ["scripts/check-daemon-test-types.mjs"]);
  assert.deepEqual(
    jobs.map((j) => j.name),
    ["daemon-tests", "daemon", "ui", "cli", "tui", "ui-tests", "tui-tests", "cli-tests", "scripts-mts", "cli-scripts-mts"],
  );
  for (const job of jobs.slice(1)) {
    assert.ok(job.args.includes("--noEmit"), `${job.name} must run --noEmit`);
  }
});

test("runJobsWithinConcurrency runs every job once, never exceeds limit, and collects non-zero exits", async () => {
  const jobs = Array.from({ length: 8 }, (_, i) => ({ name: `j${i}` }));
  for (const limit of [1, 3, 8]) {
    let active = 0;
    let peak = 0;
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
    assert.equal(codes.j4, 2);
    assert.equal(codes.j0, 0);
  }
  await assert.rejects(
    within(5_000, runJobsWithinConcurrency(jobs, 3, () => Promise.reject(new Error("spawn failed")))),
    /spawn failed/,
    "M2b: a rejected job runner must reject runJobsWithinConcurrency instead of being swallowed",
  );
});

test("worstExitCode and main return non-zero on any failing project and 0 only when all 10 pass (M3a)", async () => {
  assert.equal(worstExitCode({ a: 0, b: 0 }), 0);
  assert.equal(worstExitCode({ a: 0, b: 2, c: 1 }), 2);
  assert.equal(worstExitCode({ a: -1 }), 1);

  const logsPass = [];
  const rcPass = await main(["--concurrency", "4"], {
    env: {},
    log: (line) => logsPass.push(line),
    start: async () => 0,
  });
  assert.equal(rcPass, 0);
  assert.ok(logsPass.some((l) => /typecheck: PASS/.test(l)));

  const logsFail = [];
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
  assert.equal(seen.length, 10, "all 10 projects still run to completion");
  assert.ok(logsFail.some((l) => /typecheck: FAIL/.test(l)));
});

test("exitOf fails closed on signal, spawn error, or non-zero status", () => {
  assert.equal(exitOf({ status: 0, signal: null }), 0);
  assert.equal(exitOf({ status: 2, signal: null }), 2);
  assert.equal(exitOf({ status: null, signal: "SIGTERM" }), 1);
  assert.equal(exitOf({ status: null, signal: null, error: new Error("ENOENT") }), 1);
});
