// workspaces-wm5tu: which directory holds each file of a linked worktree, and which pointers are accepted. Pure rules, in-memory files.
import { describe, expect, it } from "vitest";
import { GitReadError } from "../src/domain/code-mode-exec/git-read/git-objects.js";
import { LinkedWorktreeFiles, assertRegisteredWorktree, worktreeRegistration } from "../src/domain/code-mode-exec/git-read/linked-worktree.js";
import type { RepositoryFiles } from "../src/domain/code-mode-exec/git-read/repository-files.js";
import { isAtOrUnder, isRepositoryCopiesDir, isRigWorktreePath, repositoryOfSeatLayout } from "../src/domain/code-mode-exec/ports.js";

/** Files that answer every question with their own name, so a test sees which side was asked. */
function named(name: string, seconds: number): RepositoryFiles {
  return {
    readGitFile: (rel) => Buffer.from(`${name}:${rel}`),
    readGitRange: (rel, offset, length) => Buffer.from(`${name}:${rel}:${String(offset)}:${String(length)}`),
    gitFileSize: () => seconds,
    gitFileMtime: () => ({ sec: seconds, nsec: 0 }),
    listGitDir: (rel) => [`${name}:${rel}`],
  };
}

const SHARED = ["config", "packed-refs", "shallow", "info/exclude", "info/attributes", "objects/ab/cd", "refs/heads/main", "refs/worktrees-notes", "reftable", "commondir"];
const OWN = ["HEAD", "index", "ORIG_HEAD", "MERGE_HEAD", "refs/bisect/bad", "refs/worktree/x", "refs/rewritten/y", "refs/bisect", "config.worktree"];

describe("a linked worktree's files", () => {
  const files = new LinkedWorktreeFiles(named("shared", 1), named("own", 2));

  it.each([...SHARED.map((rel) => [rel, "shared", 1] as const), ...OWN.map((rel) => [rel, "own", 2] as const)])("%s is read from the %s directory", (rel, side, seconds) => {
    expect(files.readGitFile(rel, 10)?.toString()).toBe(`${side}:${rel}`);
    expect(files.readGitRange(rel, 3, 4)?.toString()).toBe(`${side}:${rel}:3:4`);
    expect(files.gitFileSize(rel)).toBe(seconds);
    expect(files.gitFileMtime(rel)).toEqual({ sec: seconds, nsec: 0 });
    expect(files.listGitDir(rel, 5)).toEqual([`${side}:${rel}`]);
  });
});

describe("a linked worktree's pointers", () => {
  const code = (act: () => unknown): string => {
    try {
      return `ok:${String(act())}`;
    } catch (error) {
      return error instanceof GitReadError ? error.code : String(error);
    }
  };
  const registered = (pointer: string): string => code(() => worktreeRegistration("/r", "/r/.rig-worktrees/t", Buffer.from(pointer)));

  it("names one registration directly inside the repository's own metadata directory", () => {
    expect(registered("gitdir: /r/.git/worktrees/t\n")).toBe("ok:worktrees/t");
    expect(registered("gitdir: ../../.git/worktrees/t\r\n")).toBe("ok:worktrees/t");
    for (const pointer of [
      "", "gitdir: ", "gitdir:/r/.git/worktrees/t", "/r/.git/worktrees/t", "gitdir: /r/.git", "gitdir: /r/.git/worktrees", "gitdir: /r/.git/worktrees/t/x",
      "gitdir: /r/.git/worktrees/../t", "gitdir: /other/.git/worktrees/t", "gitdir: /r/.git/worktrees/t ", "gitdir: /r/.git/modules/t",
    ]) expect(registered(pointer), pointer).toBe("git_repo_denied");
  });

  it("belongs to this worktree and shares this repository's directory", () => {
    const check = (gitdir: string | null, commondir: string | null): string => code(() => {
      assertRegisteredWorktree("/r", "/r/.rig-worktrees/t", "worktrees/t", {
        gitdir: gitdir === null ? null : Buffer.from(gitdir),
        commondir: commondir === null ? null : Buffer.from(commondir),
      });
    });
    expect(check("/r/.rig-worktrees/t/.git\n", "../..\n")).toBe("ok:undefined");
    expect(check("../../../.rig-worktrees/t/.git", "/r/.git")).toBe("ok:undefined");
    expect(check("/r/.rig-worktrees/other/.git", "../..")).toBe("git_repo_denied");
    expect(check("/r/.rig-worktrees/t/.git", "/other/.git")).toBe("git_repo_denied");
    expect(check(null, "../..")).toBe("git_repo_denied");
    expect(check("/r/.rig-worktrees/t/.git", null)).toBe("git_repo_denied");
  });
});

describe("the seat layout", () => {
  it("names the repository two levels above the seat, and only there", () => {
    expect(repositoryOfSeatLayout("/r/.workspaces/seat", "/home/u")).toBe("/r");
    for (const home of ["/r", "/r/u", "/r/.workspaces/seat"]) expect(repositoryOfSeatLayout("/r/.workspaces/seat", home), home).toBeNull();
    for (const root of ["/r", "/r/.workspaces", "/r/.workspaces/seat/deeper", "/r/workspaces/seat", "/r/.rig-worktrees/t"]) expect(repositoryOfSeatLayout(root, "/home/u"), root).toBeNull();
  });

  it("compares whole path components", () => {
    expect(["/r", "/r/a", "/r/..a"].map((candidate) => isAtOrUnder("/r", candidate))).toEqual([true, true, true]);
    expect(["/", "/r2", "/q/r"].map((candidate) => isAtOrUnder("/r", candidate))).toEqual([false, false, false]);
    expect(["/r/.rig-worktrees/t", "/r/.rig-worktrees/a/b"].map((candidate) => isRigWorktreePath("/r", candidate))).toEqual([true, true]);
    expect(["/r/.rig-worktrees", "/r/.rig-worktrees-x/t", "/r/src"].map((candidate) => isRigWorktreePath("/r", candidate))).toEqual([false, false, false]);
    expect([".rig-worktrees", ".workspaces", "src", "src/.workspaces"].map(isRepositoryCopiesDir)).toEqual([true, true, false, false]);
  });
});
