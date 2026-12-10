import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const gate = resolve("scripts/lint-shell.mjs");
test("tracked extensionless shebang scripts are checked and findings fail the gate", (t) => {
  const root = mkdtempSync(join(tmpdir(), "openrig-shell-gate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  git("init", "-q");
  const file = join(root, "extensionless");
  writeFileSync(file, "#!/bin/sh\nprintf '%s\\n' \"${HOME}\"\n");
  git("add", "extensionless");
  const check = () => spawnSync(process.execPath, [gate], { cwd: root, encoding: "utf8" });
  const clean = check();
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /checking 1 tracked shell scripts/);
  writeFileSync(file, "#!/bin/sh\nprintf '%s\\n' $HOME\n");
  const bad = check();
  assert.notEqual(bad.status, 0);
  assert.match(bad.stdout + bad.stderr, /SC2086/);
  writeFileSync(file, "#!/bin/sh\n# shellcheck disable=SC2086\nprintf '%s\\n' $HOME\n");
  const suppressed = check();
  assert.notEqual(suppressed.status, 0);
  assert.match(suppressed.stderr, /disable directive/);
});
