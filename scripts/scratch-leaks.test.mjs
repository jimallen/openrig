// workspaces-d3fx: the test files that left scratch directories in the shared temp dir (13,583 of them in /tmp on 2026-11-28) leave none.
// Each row runs one such file as a child, with a temp dir of its own (a fresh mkdtemp, so nothing another process makes lands in it), and
// asserts the file ran tests (exit 0 and a nonzero count, so an empty or skipped run cannot pass) and left nothing behind but the
// fixed-name shared directories that every run reuses by design.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();


const REPO = fileURLToPath(new URL("..", import.meta.url));
const DAEMON = join(REPO, "packages", "daemon");

/** One fixed name each, reused by every run, never one per run: the lane's runtime dir (scripts/gate-lane.mjs), the port-claim registry
 *  (packages/daemon/test/helpers/test-ports-core.mjs) and Node's compile cache. */
const SHARED = new Set(["openrig-gate", "openrig-test-ports", "node-compile-cache"]);

/** The child's environment: this process's, with its own temp dir, and without node:test's context (a nested `node --test` that inherits
 *  NODE_TEST_CONTEXT reports to its parent instead and runs no tests of its own).
 *  @param {string} tmp */
function childEnv(tmp) {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, TMPDIR: tmp, NO_COLOR: "1" };
  delete env["NODE_TEST_CONTEXT"];
  return env;
}

/** @param {string} tmp */
function leftIn(tmp) {
  return readdirSync(tmp).filter((n) => !SHARED.has(n)).sort();
}

/**
 * @template T
 * @param {(tmp: string) => T} run
 */
function inOwnTemp(run) {
  const tmp = mkdtempSync(join(tmpdir(), "scratch-leaks-"));
  try {
    return run(tmp);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const NODE_FILES = [
  "scripts/gate-lane-lock.test.mjs",
  "scripts/gate-lane-hermeticity.test.mjs",
  "scripts/gate-lane-candidate-binding.test.mjs",
  "scripts/gate-lane-run.test.mjs",
];

for (const file of NODE_FILES) {
  test(`${file} leaves no scratch directory in the temp dir`, () => inOwnTemp((tmp) => {
    const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1", "--import", "./scripts/seat-path-preload.mjs", file], {
      cwd: REPO, env: childEnv(tmp), encoding: "utf8", timeout: 300_000,
    });
    const out = `${r.stdout}\n${r.stderr}`;
    assert.equal(r.status, 0, `${file} failed:\n${out.slice(-4000)}`);
    const ran = Number(/^# tests (\d+)$/m.exec(r.stdout)?.[1] ?? 0);
    assert.ok(ran > 0, `${file} ran no tests:\n${out.slice(-4000)}`);
    assert.deepEqual(leftIn(tmp), [], `${file} left these in its temp dir`);
  }));
}

/** Daemon files, run by the daemon's own vitest. `filter` narrows a file to the case that leaked, where the file's other cases build
 *  large fixtures (process-table-large-output writes tables of up to 66 MiB). */
const VITEST_FILES = [
  { file: "test/reply-path.test.ts" },
  { file: "test/process-table-large-output.test.ts", filter: "rejects as unavailable" },
];

for (const { file, filter } of VITEST_FILES) {
  test(`packages/daemon/${file}${filter ? ` (${filter})` : ""} leaves no scratch directory in the temp dir`, () => inOwnTemp((tmp) => {
    const args = ["vitest", "run", file, ...(filter ? ["-t", filter] : [])];
    const r = spawnSync("npx", args, { cwd: DAEMON, env: childEnv(tmp), encoding: "utf8", timeout: 300_000 });
    const out = `${r.stdout}\n${r.stderr}`;
    assert.equal(r.status, 0, `${file} failed:\n${out.slice(-4000)}`);
    const passed = Number(/Tests\s+(\d+) passed/.exec(out)?.[1] ?? 0);
    assert.ok(passed > 0, `${file} passed no tests:\n${out.slice(-4000)}`);
    assert.deepEqual(leftIn(tmp), [], `${file} left these in its temp dir`);
  }));
}
