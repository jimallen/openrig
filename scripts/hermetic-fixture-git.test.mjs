import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hermeticGitEnv, scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();

test("fixture Git cannot inherit repository routing", () => {
  const env = hermeticGitEnv({ PATH: "/bin", GIT_DIR: "/outside/.git", GIT_WORK_TREE: "/outside", GIT_INDEX_FILE: "/outside/index", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.worktree", GIT_CONFIG_VALUE_0: "/outside" });
  assert.equal(env["PATH"], "/bin");
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"]) assert.equal(env[key], undefined, key);
});

test("initializing a fixture leaves an unrelated repository untouched", () => {
  const root = mkdtempSync(join(tmpdir(), "fixture-git-env-"));
  try {
    const sentinel = join(root, "sentinel");
    const fixture = join(root, "fixture");
    execFileSync("git", ["init", "--quiet", sentinel], { env: hermeticGitEnv() });
    const config = join(sentinel, ".git", "config");
    const before = readFileSync(config);
    const env = hermeticGitEnv({ ...process.env, GIT_DIR: join(sentinel, ".git"), GIT_WORK_TREE: join(root, "misdirected") });
    execFileSync("git", ["init", "--quiet", fixture], { env });
    assert.deepEqual(readFileSync(config), before);
    assert.equal(existsSync(join(fixture, ".git")), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
