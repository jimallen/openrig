import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assessSweepRemoval } from "../src/adapters/node-worktree-sweep-safety.js";
import { nodeWorktreeInventory } from "../src/adapters/node-worktree-inventory.js";
import { seatWorktreeWarnings } from "../src/domain/seat-worktree-processes.js";
import { nextCommand, sweepRepo } from "../src/domain/worktree-sweep.js";
import { must } from "./helpers/must.js";

const env = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8", env: { ...hermeticGitEnv(), ...env } });
}
beforeEach(() => { for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v); });
afterEach(() => vi.unstubAllEnvs());

describe("configured repository integration branch", () => {
  it.each(["sweep", "seat removal"] as const)("%s preview names the configured branch instead of origin/HEAD", async (surface) => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "rq9z-")));
    try {
      git(root, "init", "-q", "-b", "main");
      git(root, "commit", "-q", "--allow-empty", "-m", "base");
      git(root, "branch", "release-7");
      git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
      git(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      git(root, "config", "--local", "openrig.integrationBranch", "release-7");
      const wt = path.join(root, ".rig-worktrees", "seat");
      git(root, "worktree", "add", "-q", "--detach", wt);
      const dir = git(wt, "rev-parse", "--path-format=absolute", "--git-dir").trim();
      writeFileSync(path.join(dir, "openrig-owner"), "session=build-impl@openrig\n");
      const inventory = nodeWorktreeInventory();
      const repo = must(await inventory.repoOf(wt));
      const listing = await inventory.list(repo);
      const processes = { ok: true as const, cwds: [], processes: [] };
      const text = surface === "sweep"
        ? sweepRepo(repo, listing, { sessions: new Set<string>(), nodeIds: new Set<string>() }, processes).rows.map(row => row.command).join("\n")
        : (await seatWorktreeWarnings({ cwds: [wt], nodeId: "seat", sessionNames: ["build-impl@openrig"], inventory, processCwds: () => Promise.resolve(processes) })).join("\n");
      expect(text).toContain("--into release-7 --dry-run");
      expect(text).not.toContain("--into origin/main");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it.each([
    ["unset", null, "origin/main", false],
    ["valid local", ["release-7"], "release-7", false],
    ["missing branch", ["missing"], null, true],
    ["remote branch only", ["origin/main"], null, true],
    ["malformed", ["bad..branch"], null, true],
    ["option-like", ["-danger"], null, true],
    ["empty", [""], null, true],
    ["multiple", ["release-7", "main"], null, true],
  ] as const)("%s resolves consistently from main and linked trees", async (_case, values, expected, invalid) => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "rq9z-target-")));
    try {
      git(root, "init", "-q", "-b", "main");
      git(root, "commit", "-q", "--allow-empty", "-m", "base");
      git(root, "branch", "release-7");
      if (_case === "option-like") git(root, "update-ref", "refs/heads/-danger", "HEAD");
      git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
      git(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      for (const value of values ?? []) git(root, "config", "--local", "--add", "openrig.integrationBranch", value);
      const wt = path.join(root, ".rig-worktrees", "seat");
      git(root, "worktree", "add", "-q", "--detach", wt);
      const inventory = nodeWorktreeInventory();
      for (const cwd of [root, wt]) {
        const repo = must(await inventory.repoOf(cwd));
        expect(repo.mergeTarget).toBe(expected);
        const command = nextCommand("OWNER_STOPPED", repo, wt);
        if (invalid) {
          expect(command).toContain("none runnable: ");
          expect(command).toContain("openrig.integrationBranch");
          expect(command).not.toContain("--into origin/main");
        } else expect(command).toContain(`--into ${expected} --dry-run`);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("leaves no runnable command when both the setting and origin/HEAD are absent", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "rq9z-none-")));
    try {
      git(root, "init", "-q", "-b", "main");
      git(root, "commit", "-q", "--allow-empty", "-m", "base");
      const repo = must(await nodeWorktreeInventory().repoOf(root));
      expect(repo.mergeTarget).toBeNull();
      expect(nextCommand("OWNER_STOPPED", repo, root)).toContain("none runnable:");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("assesses ancestry against the same configured branch the preview names", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "rq9z-assess-")));
    try {
      git(root, "init", "-q", "-b", "main");
      git(root, "commit", "-q", "--allow-empty", "-m", "base");
      git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
      git(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      git(root, "checkout", "-q", "-b", "release-7");
      git(root, "commit", "-q", "--allow-empty", "-m", "integrated");
      git(root, "config", "--local", "openrig.integrationBranch", "release-7");
      const wt = path.join(root, ".rig-worktrees", "seat");
      git(root, "worktree", "add", "-q", "--detach", wt);
      const inventory = nodeWorktreeInventory();
      const repo = must(await inventory.repoOf(wt));
      const listing = await inventory.list(repo);
      const tree = must(listing.trees[0]);
      const processes = { ok: true as const, cwds: [] };
      const configured = await assessSweepRemoval(repo, tree, listing, processes);
      const oldDefault = await assessSweepRemoval({ ...repo, mergeTarget: "origin/main" }, tree, listing, processes);
      expect(configured.map(reason => reason.code)).not.toContain("not-merged");
      expect(oldDefault.map(reason => reason.code)).toContain("not-merged");
      expect(nextCommand("OWNER_STOPPED", repo, wt)).toContain("--into release-7 --dry-run");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("refuses an ambiguous short name rather than assess a tag in place of the local branch", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "rq9z-ambiguous-")));
    try {
      git(root, "init", "-q", "-b", "main");
      git(root, "commit", "-q", "--allow-empty", "-m", "base");
      git(root, "branch", "release-7");
      git(root, "tag", "release-7");
      git(root, "config", "--local", "openrig.integrationBranch", "release-7");
      const repo = must(await nodeWorktreeInventory().repoOf(root));
      expect(repo.mergeTarget).toBeNull();
      expect(nextCommand("OWNER_STOPPED", repo, root)).toContain("openrig.integrationBranch");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("reports an unreadable local configuration without using origin/HEAD", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "rq9z-unreadable-")));
    const bin = realpathSync(mkdtempSync(path.join(tmpdir(), "rq9z-git-")));
    try {
      git(root, "init", "-q", "-b", "main");
      git(root, "commit", "-q", "--allow-empty", "-m", "base");
      git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
      git(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      const originalPath = process.env["PATH"] ?? "";
      const wrapper = path.join(bin, "git");
      writeFileSync(wrapper, `#!${process.execPath}\nconst {spawnSync}=require("node:child_process"); const args=process.argv.slice(2); if(args[2]==="config") process.exit(19); const r=spawnSync("git",args,{stdio:"inherit",env:{...process.env,PATH:${JSON.stringify(originalPath)}}}); process.exit(r.status ?? 127);\n`);
      chmodSync(wrapper, 0o755);
      vi.stubEnv("PATH", `${bin}${path.delimiter}${originalPath}`);
      const repo = must(await nodeWorktreeInventory().repoOf(root));
      expect(repo.mergeTarget).toBeNull();
      expect(nextCommand("OWNER_STOPPED", repo, root)).toContain("could not read openrig.integrationBranch");
      expect(nextCommand("OWNER_STOPPED", repo, root)).not.toContain("--into origin/main");
    } finally { rmSync(bin, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); }
  });

  it("refuses a local ref that does not resolve to a commit", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "rq9z-noncommit-")));
    try {
      git(root, "init", "-q", "-b", "main");
      git(root, "commit", "-q", "--allow-empty", "-m", "base");
      writeFileSync(path.join(root, "object"), "not a commit");
      const blob = git(root, "hash-object", "-w", "object").trim();
      writeFileSync(path.join(root, ".git", "refs", "heads", "broken"), `${blob}\n`);
      git(root, "config", "--local", "openrig.integrationBranch", "broken");
      const repo = must(await nodeWorktreeInventory().repoOf(root));
      expect(repo.mergeTarget).toBeNull();
      expect(nextCommand("OWNER_STOPPED", repo, root)).toContain("openrig.integrationBranch");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

});
