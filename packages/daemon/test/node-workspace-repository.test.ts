import { execFileSync } from "node:child_process";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";

/**
 * workspaces-pocg.3 step 4b: the node WorkspaceRepository answers each question as git does, against a real throwaway repository (and a second work tree of it). The domain readers
 * that use it (generated-file hygiene, the project rig's exclude entry, the workflow guidance, the Codex git directories, the review's lineage facts, the execution view) keep
 * their own tests; these rows pin the adapter's answers one by one.
 */
let root: string;
let repo: string;
const sh = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { encoding: "utf8", env: hermeticGitEnv() }).trim();

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nwr-"));
  repo = fs.realpathSync(root);
  sh(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "tracked.txt"), "t\n");
  sh(repo, "add", "tracked.txt");
  sh(repo, "commit", "-qm", "first");
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe("the work tree", () => {
  const r = createNodeWorkspaceRepository();
  it("topLevel: the root of a repository, not_a_repository outside one", () => {
    fs.mkdirSync(path.join(repo, "sub"));
    expect(r.topLevel(path.join(repo, "sub"))).toEqual({ kind: "root", path: repo });
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "nwr-out-"));
    try {
      expect(r.topLevel(outside, 5000)).toEqual({ kind: "not_a_repository" });
    } finally { fs.rmSync(outside, { recursive: true, force: true }); }
  });

  it("metadataPaths: the absolute info/exclude and common directory", () => {
    const { excludePath, commonDir } = r.metadataPaths(repo);
    expect(excludePath).toBe(path.join(repo, ".git", "info", "exclude"));
    expect(commonDir).toBe(path.join(repo, ".git"));
  });

  it("ignoresCase follows core.ignorecase, false when unset", () => {
    sh(repo, "config", "core.ignorecase", "false");
    expect(r.ignoresCase(repo)).toBe(false);
    try { sh(repo, "config", "--unset-all", "core.ignorecase"); } catch { /* already unset on this host */ }
    expect(r.ignoresCase(repo)).toBe(false); // unset: git exits 1, which reads as false
    sh(repo, "config", "core.ignorecase", "true");
    expect(r.ignoresCase(repo)).toBe(true);
  });

  it("workTreeFiles lists tracked and untracked files at literal paths, with or without case folding", () => {
    fs.writeFileSync(path.join(repo, "Untracked.txt"), "u\n");
    expect(r.workTreeFiles(repo, ["tracked.txt", "Untracked.txt", "absent.txt"], false)).toEqual(
      expect.arrayContaining([{ tracked: true, name: "tracked.txt" }, { tracked: false, name: "Untracked.txt" }]));
    expect(r.workTreeFiles(repo, ["absent.txt"], false)).toEqual([]);
    expect(r.workTreeFiles(repo, ["UNTRACKED.TXT"], true)).toEqual([{ tracked: false, name: "Untracked.txt" }]);
    expect(r.workTreeFiles(repo, ["UNTRACKED.TXT"], false)).toEqual([]);
  });

  it("ignoredAmong names the ignored of the files it is given, none when none is", () => {
    fs.writeFileSync(path.join(repo, ".gitignore"), "skip.me\n");
    const skip = path.join(repo, "skip.me");
    const keep = path.join(repo, "keep.me");
    fs.writeFileSync(skip, "x");
    fs.writeFileSync(keep, "x");
    // git prints each ignored path as it was given (here absolute).
    expect(r.ignoredAmong(repo, [skip, keep]).has(skip)).toBe(true);
    expect(r.ignoredAmong(repo, [skip, keep]).has(keep)).toBe(false);
    expect([...r.ignoredAmong(repo, [keep])].filter(Boolean)).toEqual([]);
  });

  it("worktreePaths lists the repository's work trees", () => {
    const peer = path.join(repo, "..", `${path.basename(repo)}-peer`);
    sh(repo, "worktree", "add", "-q", "-b", "peer", peer);
    try {
      const paths = r.worktreePaths(repo).map((p) => fs.realpathSync(p));
      expect(paths).toEqual(expect.arrayContaining([repo, fs.realpathSync(peer)]));
    } finally { sh(repo, "worktree", "remove", "--force", peer); }
  });

  it("gitDirectories: the git directory of a plain repository; the git and common directories of a linked work tree; null outside one", async () => {
    expect(await r.gitDirectories(repo, 5000)).toEqual([path.join(repo, ".git")]);
    const peer = path.join(repo, "..", `${path.basename(repo)}-peer2`);
    sh(repo, "worktree", "add", "-q", "-b", "peer2", peer);
    try {
      const dirs = await r.gitDirectories(peer, 5000);
      expect(dirs).toEqual(expect.arrayContaining([path.join(repo, ".git")]));
      expect(dirs).toHaveLength(2);
    } finally { sh(repo, "worktree", "remove", "--force", peer); }
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "nwr-out-"));
    try { expect(await r.gitDirectories(outside, 5000)).toBeNull(); } finally { fs.rmSync(outside, { recursive: true, force: true }); }
  });

  // B4 (the 4b review): git names the directories; the adapter keeps only those that exist as directories. A stub git on PATH names a directory, a regular file and a missing
  // path, in that order, so each half of the filter is observed.
  it("gitDirectories keeps only what exists as a directory: a file and a missing path git names are dropped", async () => {
    const stub = fs.mkdtempSync(path.join(os.tmpdir(), "nwr-stub-"));
    try {
      const dir = path.join(stub, "gitdir");
      const file = path.join(stub, "gitfile");
      fs.mkdirSync(dir);
      fs.writeFileSync(file, "gitdir: elsewhere\n");
      fs.writeFileSync(path.join(stub, "git"), `#!/bin/sh\nprintf '%s\\n' '${dir}' '${file}' '${path.join(stub, "missing")}'\n`, { mode: 0o755 });
      vi.stubEnv("PATH", stub);
      expect(await createNodeWorkspaceRepository().gitDirectories(repo, 5000)).toEqual([dir]);
    } finally { vi.unstubAllEnvs(); fs.rmSync(stub, { recursive: true, force: true }); }
  });
});

describe("the main line", () => {
  const r = createNodeWorkspaceRepository();
  it("tipShort, findMergeCommit, isOnTip and commitsBehindTip", () => {
    const first = sh(repo, "rev-parse", "HEAD");
    expect(r.tipShort(repo)).toBe(sh(repo, "rev-parse", "--short", "HEAD"));
    sh(repo, "commit", "--allow-empty", "-qm", "Merge SLICE.1 into main");
    const second = sh(repo, "rev-parse", "HEAD");
    expect(r.findMergeCommit(repo, "SLICE.1")).toBe(sh(repo, "rev-parse", "--short", second));
    expect(r.findMergeCommit(repo, "SLICE.2")).toBeNull();
    expect(r.isOnTip(repo, first)).toBe(true);
    sh(repo, "checkout", "-q", "-b", "side", first);
    sh(repo, "commit", "--allow-empty", "-qm", "side work");
    const side = sh(repo, "rev-parse", "HEAD");
    sh(repo, "checkout", "-q", "main");
    expect(r.isOnTip(repo, side)).toBe(false);
    expect(r.isOnTip(repo, "0000000000000000000000000000000000000000")).toBe(false);
    expect(r.commitsBehindTip(repo, side)).toBe(1);
    expect(r.commitsBehindTip(repo, "0000000000000000000000000000000000000000")).toBeNull();
  });

  it("answers null or false for a folder that is not a repository", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "nwr-out-"));
    try {
      expect(r.tipShort(outside)).toBeNull();
      expect(r.findMergeCommit(outside, "S")).toBeNull();
      expect(r.isOnTip(outside, "abc")).toBe(false);
      expect(r.commitsBehindTip(outside, "abc")).toBeNull();
    } finally { fs.rmSync(outside, { recursive: true, force: true }); }
  });
});

describe("the execution view's reads", () => {
  const r = createNodeWorkspaceRepository();
  it("resolveCommit lowercases a full id, answers null for an unknown or ambiguous token", async () => {
    const head = sh(repo, "rev-parse", "HEAD");
    expect(await r.resolveCommit(repo, head.slice(0, 8))).toBe(head);
    expect(await r.resolveCommit(repo, head.toUpperCase())).toBe(head);
    expect(await r.resolveCommit(repo, "deadbeefdeadbeef")).toBeNull();
  });

  it("isRepository and branchAndHead", async () => {
    expect(await r.isRepository(repo)).toBe(true);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "nwr-out-"));
    try {
      expect(await r.isRepository(outside)).toBe(false);
      await expect(r.branchAndHead(outside)).rejects.toThrow();
    } finally { fs.rmSync(outside, { recursive: true, force: true }); }
    expect(await r.branchAndHead(repo)).toEqual({ branch: "main", head: sh(repo, "rev-parse", "HEAD") });
  });

  it("ancestry: ancestor, not_ancestor (exit 1) and failed (any other exit)", async () => {
    const first = sh(repo, "rev-parse", "HEAD");
    sh(repo, "commit", "--allow-empty", "-qm", "second");
    sh(repo, "checkout", "-q", "-b", "side", first);
    sh(repo, "commit", "--allow-empty", "-qm", "side");
    const side = sh(repo, "rev-parse", "HEAD");
    expect(await r.ancestry(repo, first, "main")).toEqual({ kind: "ancestor" });
    expect(await r.ancestry(repo, side, "main")).toEqual({ kind: "not_ancestor" });
    expect(await r.ancestry(repo, "no-such-commit", "main")).toMatchObject({ kind: "failed" });
  });
});
