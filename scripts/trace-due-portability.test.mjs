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
 */
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "trace-due-portability-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stamp = join(root, ".last-trace");
  writeFileSync(stamp, "");
  return { root, stamp };
}

test("a recent existing stamp exits silently on the host stat implementation", (t) => {
  const { root } = fixture(t);
  const result = spawnSync("bash", [script, root], { encoding: "utf8", env: { ...process.env, TRACE_MIN_HOURS: "6", TRACE_FORCE_HOURS: "72" } });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
});

test("an old existing stamp triggers the force threshold", (t) => {
  const { root, stamp } = fixture(t);
  const old = new Date(Date.now() - 3 * 3600 * 1000);
  utimesSync(stamp, old, old);
  const result = spawnSync("bash", [script, root], { encoding: "utf8", env: { ...process.env, TRACE_MIN_HOURS: "0", TRACE_FORCE_HOURS: "1" } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^DUE: .*force threshold/);
  assert.equal(result.stderr, "");
});

test("falls back to BSD stat when GNU format is unavailable", (t) => {
  const { root } = fixture(t);
  const bin = join(root, "bin");
  mkdirSync(bin);
  const stat = join(bin, "stat");
  writeFileSync(stat, '#!/bin/sh\n[ "$1" = "-f" ] || exit 1\nprintf "0\\n"\n');
  chmodSync(stat, 0o755);
  const result = spawnSync("bash", [script, root], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env["PATH"]}`, TRACE_MIN_HOURS: "0", TRACE_FORCE_HOURS: "1" } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^DUE: .*force threshold/);
});
