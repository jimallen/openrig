import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
// 39r49 L393: the sweep's branch exclusions come from the repo's own Git config only. A value in the user's global config (or any
// non-local scope) must never silence a repo's worktree notices. Real git, a temp repo, hooks off; the global config is a temp file.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nodeWorktreeInventory } from "../src/adapters/node-worktree-inventory.js";

let root: string;
let repo: string;
let globalConfig: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd, encoding: "utf8", env: { ...hermeticGitEnv(), GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "39r49-l393-")));
  repo = path.join(root, "repo");
  globalConfig = path.join(root, "global-gitconfig");
  writeFileSync(globalConfig, "");
  vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);
  vi.stubEnv("GIT_CONFIG_SYSTEM", "/dev/null");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(path.join(repo, "f.txt"), "1\n");
  git(repo, "add", "f.txt");
  git(repo, "commit", "-q", "-m", "one");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("the sweep's branch exclusions are read from the repo's local Git config only", () => {
  it("a global exclusion does not exclude any branch of a repo that sets none", async () => {
    git(repo, "config", "--file", globalConfig, "--add", "openrig.sweepExcludeBranch", "release-*");
    const found = await nodeWorktreeInventory().repoOf(repo);
    expect(found).not.toBeNull();
    expect(found?.sweepExcludeBranches).toBeUndefined();
    expect(found?.sweepExcludeBranchError).toBeUndefined();
  });

  it("only the repo's own exclusions apply when a global one also exists", async () => {
    git(repo, "config", "--file", globalConfig, "--add", "openrig.sweepExcludeBranch", "global-*");
    git(repo, "config", "--local", "--add", "openrig.sweepExcludeBranch", "release-*");
    const found = await nodeWorktreeInventory().repoOf(repo);
    expect(found?.sweepExcludeBranches).toEqual(["release-*"]);
  });

  it("an invalid global exclusion does not fail the repo's sweep with an error", async () => {
    git(repo, "config", "--file", globalConfig, "--add", "openrig.sweepExcludeBranch", "");
    const found = await nodeWorktreeInventory().repoOf(repo);
    expect(found?.sweepExcludeBranchError).toBeUndefined();
    expect(found?.sweepExcludeBranches).toBeUndefined();
  });
});
