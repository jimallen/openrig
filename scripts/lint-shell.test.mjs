import { hermeticGitEnv, scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

scrubInheritedGitEnv();

/** @import { TestContext } from "node:test" */

const gate = resolve("scripts/lint-shell.mjs");
/** @param {TestContext} t */
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "openrig-shell-gate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  /** @param {...string} args */
  const git = (...args) => {
    const result = spawnSync("git", args, { env: hermeticGitEnv(), cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  git("init", "-q");
  const file = join(root, "extensionless");
  writeFileSync(file, "#!/bin/sh\nprintf '%s\\n' \"${HOME}\"\n");
  git("add", "extensionless");
  const check = (env = {}) => spawnSync(process.execPath, [gate], {
    cwd: root, encoding: "utf8", env: { ...process.env, ...env },
  });
  return { root, file, check };
}

test("tracked extensionless scripts are checked and clean input passes", (t) => {
  const { file, check } = fixture(t);
  const clean = check();
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /checking 1 tracked shell scripts/);
  writeFileSync(file, "#!/bin/sh\nprintf '%s\\n' ${HOME}\n");
  const bad = check();
  assert.notEqual(bad.status, 0);
  assert.match(bad.stdout + bad.stderr, /SC2086/);
});

for (const directive of ["disable=SC2086", "shell=sh disable=SC2086", "source=/dev/null disable=SC2086"]) {
  test(`refuses suppression directive ${directive}`, (t) => {
    const { file, check } = fixture(t);
    writeFileSync(file, `#!/bin/sh\n# shellcheck ${directive}\nprintf '%s\\n' \${HOME}\n`);
    const result = check();
    assert.notEqual(result.status, 0, "a suppression directive must fail the gate");
    assert.match(result.stderr, /ShellCheck directive/);
  });
}

test("refuses a directive trailing shell code", (t) => {
  const { file, check } = fixture(t);
  writeFileSync(file, "#!/bin/sh\n{ # shellcheck disable=SC2086\nprintf '%s\\n' ${HOME}\n}\n");
  const result = check();
  assert.notEqual(result.status, 0, "a trailing directive must fail the gate");
  assert.match(result.stderr, /directive/);
});

test("refuses shell dialect override directives", (t) => {
  const { file, check } = fixture(t);
  writeFileSync(file, '#!/bin/sh\n# shellcheck shell=bash\n[[ -n "${HOME}" ]]\n');
  const result = check();
  assert.notEqual(result.status, 0, "a shell override must fail the gate");
  assert.match(result.stderr, /directive/);
});

test("ambient ShellCheck options cannot suppress a finding", (t) => {
  const { file, check } = fixture(t);
  writeFileSync(file, "#!/bin/sh\nprintf '%s\\n' ${HOME}\n");
  const result = check({ SHELLCHECK_OPTS: "--exclude=SC2086" });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /SC2086/);
});

test("the gate ignores ShellCheck rc exclusions", (t) => {
  const { root, file, check } = fixture(t);
  writeFileSync(join(root, ".shellcheckrc"), "disable=SC2086\n");
  writeFileSync(file, "#!/bin/sh\nprintf '%s\\n' ${HOME}\n");
  const result = check();
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /SC2086/);
});

test("optional ShellCheck findings are enforced", (t) => {
  const { file, check } = fixture(t);
  writeFileSync(file, "#!/bin/sh\nprintf '%s\\n' \"$HOME\"\n");
  const result = check();
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /SC2250/);
});


test("the gate rejects a checker that reports a different version", (t) => {
  const { root } = fixture(t);
  const dir = join(root, "scripts");
  mkdirSync(dir);
  copyFileSync(gate, join(dir, "lint-shell.mjs"));
  const fake = join(root, "wrong-checker");
  writeFileSync(fake, '#!/bin/sh\nprintf "version: 0.9.0\\n"\n');
  chmodSync(fake, 0o755);
  writeFileSync(join(dir, "shellcheck-tool.mjs"), `export async function ensureShellcheck() { return ${JSON.stringify(fake)}; }\n`);
  const result = spawnSync(process.execPath, [join(dir, "lint-shell.mjs")], { cwd: root, encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /ShellCheck 0\.11\.0 is required/);
});

test("the gate uses its managed checker rather than a PATH executable", (t) => {
  const { root, file, check } = fixture(t);
  const bin = join(root, "bin");
  mkdirSync(bin);
  const marker = join(root, "path-checker-ran");
  const fake = join(bin, "shellcheck");
  writeFileSync(fake, `#!/bin/sh\nprintf x > '${marker}'\nexit 0\n`);
  chmodSync(fake, 0o755);
  writeFileSync(file, "#!/bin/sh\nprintf '%s\\n' ${HOME}\n");
  const result = check({ PATH: `${bin}:${process.env["PATH"]}` });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /SC2086/);
  assert.equal(existsSync(marker), false);
});
