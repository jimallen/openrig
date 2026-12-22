import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();


const script = resolve("packages/daemon/assets/plugins/openrig-core/skills/openrig-operating-model/scripts/trace-due.sh");
/**
 * @param {import("node:test").TestContext} t
 * @returns {{ seat: string, active: string, missing: string, run: (...dirs: string[]) => import("node:child_process").SpawnSyncReturns<string> }}
 */
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "openrig-trace-due-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const seat = join(root, "seat"), active = join(root, "active"), bin = join(root, "bin");
  mkdirSync(seat); mkdirSync(active); mkdirSync(bin);
  writeFileSync(join(active, "work"), "work\n");
  writeFileSync(join(bin, "stat"), '#!/bin/sh\nprintf "%s\\n" "$TRACE_TEST_STAMP"\n');
  chmodSync(join(bin, "stat"), 0o755);
  const env = { ...process.env, PATH: `${bin}:${process.env["PATH"]}`, TRACE_TEST_STAMP: String(Math.floor(Date.now() / 1000) - 10 * 3600) };
  /** @param {...string} dirs */
  const run = (...dirs) => spawnSync("bash", [script, seat, ...dirs], { env, encoding: "utf8" });
  return { seat, active, missing: join(root, "missing"), run };
}

test("missing work directory does not hide later activity after a trace", (t) => {
  const { seat, active, missing, run } = fixture(t);
  writeFileSync(join(seat, ".last-trace"), "");
  const old = new Date(Date.now() - 10 * 3600 * 1000);
  // The shim controls the age; the file timestamp controls find's newer-than comparison.
  utimesSync(join(seat, ".last-trace"), old, old);
  const result = run(missing, active);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /DUE: .*new activity under/);
});

test("missing work directory does not hide activity before the first trace", (t) => {
  const { active, missing, run } = fixture(t);
  const result = run(missing, active);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /DUE: no trace on record and recent activity exists/);
});
