import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_CONCURRENCY,
  SERIAL_SCRIPT_TESTS,
  executeTestRepoPlan,
  exitOf,
  listScriptTests,
  parseArgs,
  partitionScriptTests,
  planTestRepoStages,
} from "./run-test-repo.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

test("parseArgs parses --skip-daemon-build and bounded --concurrency (space and equals forms)", () => {
  assert.deepEqual(parseArgs([]), { skipDaemonBuild: false, concurrency: DEFAULT_CONCURRENCY });
  assert.deepEqual(parseArgs(["--skip-daemon-build", "--concurrency", "6"]), { skipDaemonBuild: true, concurrency: 6 });
  assert.deepEqual(parseArgs(["--concurrency=3"]), { skipDaemonBuild: false, concurrency: 3 });
  assert.throws(() => parseArgs(["--concurrency", "0"]), /1\.\.6/);
  assert.throws(() => parseArgs(["--concurrency=7"]), /1\.\.6/);
  assert.throws(() => parseArgs(["--bogus"]), /unknown argument/);
});

test("partitionScriptTests splits every scripts/*.test.mjs into disjoint parallel + serial sets with exact union", () => {
  const all = listScriptTests(ROOT);
  assert.ok(all.length >= 40, `expected at least 40 script tests, got ${all.length}`);
  const { parallel, serial } = partitionScriptTests(all);
  assert.deepEqual([...parallel, ...serial].sort(), [...all].sort());
  const parallelSet = new Set(parallel);
  for (const s of serial) assert.equal(parallelSet.has(s), false, `${s} must not appear in both sets`);
  for (const required of SERIAL_SCRIPT_TESTS) {
    assert.ok(serial.includes(required), `${required} must stay in the serial packaging phase`);
  }
});

test("planTestRepoStages and executeTestRepoPlan honor build fail-fast and run all test + guard stages", async () => {
  const files = ["scripts/a.test.mjs", "scripts/build-testbed-cli-pack.test.mjs"];
  const withBuild = planTestRepoStages({ skipDaemonBuild: false, concurrency: 4, testFiles: files, nodeBin: "/node" });
  assert.equal(withBuild.buildStage?.name, "build-daemon");
  assert.deepEqual(withBuild.testStages.map((s) => s.name), ["script-tests-parallel", "script-tests-serial"]);
  assert.equal(withBuild.guardStages.length, 4);

  const seenOnBuildFail = [];
  const rcBuildFail = await executeTestRepoPlan(withBuild, async (stage) => {
    seenOnBuildFail.push(stage.name);
    return stage.name === "build-daemon" ? 2 : 0;
  });
  assert.equal(rcBuildFail, 2);
  assert.deepEqual(seenOnBuildFail, ["build-daemon"]);

  const skipBuild = planTestRepoStages({ skipDaemonBuild: true, concurrency: 4, testFiles: files, nodeBin: "/node" });
  assert.equal(skipBuild.buildStage, null);
  const seenOnTestFail = [];
  const rcTestFail = await executeTestRepoPlan(skipBuild, async (stage) => {
    seenOnTestFail.push(stage.name);
    return stage.name === "script-tests-parallel" ? 1 : 0;
  });
  assert.equal(rcTestFail, 1);
  assert.equal(seenOnTestFail[0], "script-tests-parallel");
  assert.equal(seenOnTestFail[1], "script-tests-serial");
  assert.equal(seenOnTestFail.length, 6, "all test and guard stages report results even after a test failure");
});

test("exitOf fails closed on signal, spawn error, or non-zero status", () => {
  assert.equal(exitOf({ status: 0, signal: null }), 0);
  assert.equal(exitOf({ status: 1, signal: null }), 1);
  assert.equal(exitOf({ status: null, signal: "SIGKILL" }), 1);
  assert.equal(exitOf({ status: null, signal: null, error: new Error("EACCES") }), 1);
});
