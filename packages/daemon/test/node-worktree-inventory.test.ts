import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
// workspaces-o2ic U2: the git and file-system adapter of the worktree sweep (src/adapters/node-worktree-inventory.ts), against a real repo in a
// temp folder: every fact the core judges is read from git as git states it, and the strays under .rig-worktrees are found. Real git, isolated
// from the user's config (GIT_CONFIG_GLOBAL and the system config are /dev/null, hooks off), so no global hook runs on `worktree add`.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { countStatusEntries, mapBounded, nodeWorktreeInventory, parseWorktreePorcelain, resolveGitDirFromPointer, resolveWorktreeGitDir } from "../src/adapters/node-worktree-inventory.js";
import { git as runWorktreeRemovalGit } from "../src/adapters/node-worktree-removal-facts.js";
import { sweepRepo } from "../src/domain/worktree-sweep.js";
import { must } from "./helpers/must.js";

const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd, encoding: "utf8", env: { ...hermeticGitEnv(), ...GIT_ENV },
  });
}

beforeEach(() => {
  for (const [k, v] of Object.entries(GIT_ENV)) vi.stubEnv(k, v);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("node worktree inventory: a real repo", () => {
  it("reads each tree's facts and the strays, and the core classes them", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "o2ic-inv-")));
    try {
      const main = path.join(root, "repo");
      mkdirSync(main);
      git(main, "init", "-q", "-b", "main");
      writeFileSync(path.join(main, "f.txt"), "1\n");
      git(main, "add", "f.txt");
      git(main, "commit", "-q", "-m", "one");
      const wt = (name: string) => path.join(main, ".rig-worktrees", name);

      // clean, detached at main's tip, with an owner marker
      git(main, "worktree", "add", "-q", "--detach", wt("safe"));
      const safeGitDir = git(wt("safe"), "rev-parse", "--path-format=absolute", "--git-dir").trim();
      writeFileSync(path.join(safeGitDir, "openrig-owner"), "session=build-impl@openrig\nnode=01M8NX6AYH5V8XB1ZQJ356XVAN\ncreated=2026-11-25T10:00:00Z\n");
      // dirty: an untracked file and a changed tracked one
      git(main, "worktree", "add", "-q", "--detach", wt("dirty"));
      writeFileSync(path.join(wt("dirty"), "new.txt"), "x");
      writeFileSync(path.join(wt("dirty"), "f.txt"), "2\n");
      // unique: a detached commit no ref holds
      git(main, "worktree", "add", "-q", "--detach", wt("unique"));
      git(wt("unique"), "commit", "-q", "--allow-empty", "-m", "only here");
      // unmerged: a branch whose tip no other ref holds
      git(main, "worktree", "add", "-q", "-b", "wip", wt("unmerged"));
      git(wt("unmerged"), "commit", "-q", "--allow-empty", "-m", "wip");
      // merged branch: its tip is main's
      git(main, "worktree", "add", "-q", "-b", "done", wt("merged"));
      // locked
      git(main, "worktree", "add", "-q", "--detach", wt("locked"));
      git(main, "worktree", "lock", "--reason", "keep", wt("locked"));
      // prunable: its directory moved away (git still lists it)
      git(main, "worktree", "add", "-q", "--detach", wt("gone"));
      renameSync(wt("gone"), path.join(root, "gone-elsewhere"));
      // outside .rig-worktrees
      git(main, "worktree", "add", "-q", "--detach", path.join(root, "outside"));
      // nested: the shim's placement allows .rig-worktrees/<a>/<b>; its parent folder is not a stray (DDD review Q001)
      git(main, "worktree", "add", "-q", "--detach", wt("nest/inner"));
      // Only directories git does not know are worktree strays; files remain untouched.
      writeFileSync(wt("stray.log"), "log");
      writeFileSync(wt(".ui-run.lock"), "lock");
      mkdirSync(wt("not-a-tree"));
      symlinkSync(wt("not-a-tree"), wt("stray-link"));

      const inv = nodeWorktreeInventory();
      const repo = await inv.repoOf(path.join(wt("safe")));
      expect(repo).toEqual({ commonDir: path.join(main, ".git"), mainWorktree: main, mergeTarget: null });
      expect(await inv.repoOf(path.join(main, "sub-does-not-exist"))).toBeNull();
      expect(await inv.repoOf(root)).toBeNull();

      const listing = await inv.list(must(repo));
      const byName = Object.fromEntries(listing.trees.map((t) => [path.basename(t.path), t]));
      expect(Object.keys(byName).sort()).toEqual(["dirty", "gone", "inner", "locked", "merged", "outside", "safe", "unique", "unmerged"]);
      expect(byName["safe"]).toMatchObject({ dirtyEntries: 0, branch: null, factError: null });
      expect(must(byName["safe"]).ownerMarker).toContain("session=build-impl@openrig");
      expect(byName["dirty"]).toMatchObject({ dirtyEntries: 2 });
      expect(byName["unique"]).toMatchObject({ dirtyEntries: 0, branch: null, factError: null });
      expect(byName["unmerged"]).toMatchObject({ dirtyEntries: 0, branch: "wip", factError: null });
      expect(byName["merged"]).toMatchObject({ dirtyEntries: 0, branch: "done", factError: null });
      expect(byName["locked"]).toMatchObject({ locked: true });
      expect(byName["gone"]).toMatchObject({ prunable: true });
      expect(listing.rigWorktreeEntries).toEqual(["dirty", "locked", "merged", "nest", "not-a-tree", "safe", "unique", "unmerged"].map(wt));

      const live = { sessions: new Set<string>(), nodeIds: new Set<string>() };
      const classes = Object.fromEntries(sweepRepo(must(repo), listing, live, { ok: true, cwds: [] }).rows.map((r) => [path.basename(r.path), r.cls]));
      expect(classes).toEqual({
        safe: "OWNER_STOPPED", dirty: "DIRTY", unique: "UNKNOWN_OWNER", unmerged: "UNKNOWN_OWNER", merged: "UNKNOWN_OWNER", locked: "LOCKED", gone: "PRUNABLE",
        inner: "UNKNOWN_OWNER", outside: "OUTSIDE", "not-a-tree": "STRAY",
      });
      // Read only: the sweep's reads left every tree as it was.
      expect(git(wt("dirty"), "status", "--porcelain").split("\n").filter(Boolean)).toHaveLength(2);
      expect(git(main, "worktree", "list", "--porcelain")).toContain("prunable");
      // The report remains read-only for both the stray directory and ignored files.
      expect(existsSync(wt("not-a-tree"))).toBe(true);
      expect(existsSync(wt("stray.log"))).toBe(true);
      expect(existsSync(wt(".ui-run.lock"))).toBe(true);
      expect(readFileSync(wt("stray.log"), "utf8")).toBe("log");
      expect(readFileSync(wt(".ui-run.lock"), "utf8")).toBe("lock");
      expect(existsSync(wt("stray-link"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // workspaces-2kk9 U1 (verify-qa F3): the merge target a gc dry run names with --into is the ref origin/HEAD points at, as gc itself resolves it.
  it("a repo whose origin/HEAD is set names that ref as its merge target, from the main tree and from a linked one", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "2kk9-inv-")));
    try {
      git(root, "init", "-q", "-b", "main");
      git(root, "commit", "-q", "--allow-empty", "-m", "one");
      git(root, "update-ref", "refs/remotes/origin/trunk", "HEAD");
      git(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
      git(root, "worktree", "add", "-q", "--detach", path.join(root, ".rig-worktrees", "t"));
      const inv = nodeWorktreeInventory();
      expect(await inv.repoOf(root)).toMatchObject({ mainWorktree: root, mergeTarget: "origin/trunk" });
      expect(await inv.repoOf(path.join(root, ".rig-worktrees", "t"))).toMatchObject({ mainWorktree: root, mergeTarget: "origin/trunk" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("the main work tree is never a row, and a repo with no .rig-worktrees has no strays", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "o2ic-inv-")));
    try {
      git(root, "init", "-q", "-b", "main");
      git(root, "commit", "-q", "--allow-empty", "-m", "one");
      const inv = nodeWorktreeInventory();
      const repo = await inv.repoOf(root);
      expect(await inv.list(must(repo))).toEqual({ trees: [], rigWorktreeEntries: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // workspaces-r80k: includeStatus filters expensive git status reads after reading ownerMarker.
  it("list(repo, { includeStatus }) reads ownerMarker for every tree and runs git status only for included trees", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "r80k-filter-")));
    try {
      const main = path.join(root, "repo");
      mkdirSync(main);
      git(main, "init", "-q", "-b", "main");
      writeFileSync(path.join(main, "f.txt"), "1\n");
      git(main, "add", "f.txt");
      git(main, "commit", "-q", "-m", "one");

      const mine = path.join(main, ".rig-worktrees", "mine");
      const theirs = path.join(main, ".rig-worktrees", "theirs");
      git(main, "worktree", "add", "-q", "--detach", mine);
      git(main, "worktree", "add", "-q", "--detach", theirs);
      writeFileSync(path.join(mine, "dirty-mine.txt"), "m\n");
      writeFileSync(path.join(theirs, "dirty-theirs.txt"), "t\n");

      const mineGitDir = git(mine, "rev-parse", "--path-format=absolute", "--git-dir").trim();
      const theirsGitDir = git(theirs, "rev-parse", "--path-format=absolute", "--git-dir").trim();
      writeFileSync(path.join(mineGitDir, "openrig-owner"), "node=MINE\n");
      writeFileSync(path.join(theirsGitDir, "openrig-owner"), "node=THEIRS\n");

      const inv = nodeWorktreeInventory();
      const repo = await inv.repoOf(main);
      const listing = await inv.list(must(repo), {
        includeStatus: (tree) => tree.ownerMarker?.includes("node=MINE") === true,
      });
      const byName = Object.fromEntries(listing.trees.map((t) => [path.basename(t.path), t]));
      expect(byName["mine"]).toMatchObject({ dirtyEntries: 1, factError: null });
      expect(must(byName["mine"]).ownerMarker).toContain("node=MINE");
      expect(byName["theirs"]).toMatchObject({ dirtyEntries: null, factError: null });
      expect(must(byName["theirs"]).ownerMarker).toContain("node=THEIRS");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // workspaces-r80k F1: relative pointers resolve properly; broken and non-git-dir pointers fail closed even when includeStatus returns false.
  it("resolves relative .git pointers and fails closed on broken or non-git-dir pointers when includeStatus is false", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "r80k-ptrs-")));
    try {
      const main = path.join(root, "repo");
      mkdirSync(main);
      git(main, "init", "-q", "-b", "main");
      writeFileSync(path.join(main, "f.txt"), "1\n");
      git(main, "add", "f.txt");
      git(main, "commit", "-q", "-m", "one");

      const wtAbs = path.join(main, ".rig-worktrees", "abs");
      const wtRel = path.join(main, ".rig-worktrees", "rel");
      const wtBroken = path.join(main, ".rig-worktrees", "broken");
      const wtNonGit = path.join(main, ".rig-worktrees", "nongit");
      git(main, "worktree", "add", "-q", "--detach", wtAbs);
      git(main, "worktree", "add", "-q", "--detach", wtRel);
      git(main, "worktree", "add", "-q", "--detach", wtBroken);
      git(main, "worktree", "add", "-q", "--detach", wtNonGit);

      const absGitDir = git(wtAbs, "rev-parse", "--path-format=absolute", "--git-dir").trim();
      const relGitDir = git(wtRel, "rev-parse", "--path-format=absolute", "--git-dir").trim();
      writeFileSync(path.join(absGitDir, "openrig-owner"), "node=ABS\n");
      writeFileSync(path.join(relGitDir, "openrig-owner"), "node=REL\n");
      // Rewrite rel's .git pointer to a relative path matching git's relative worktree format.
      writeFileSync(path.join(wtRel, ".git"), `gitdir: ${path.relative(wtRel, relGitDir)}\n`);
      // Break broken's pointer to a nonexistent target.
      writeFileSync(path.join(wtBroken, ".git"), `gitdir: ${path.join(root, "does-not-exist")}\n`);
      // Point nongit to an existing non-git directory.
      const notAGitDir = path.join(root, "not-a-gitdir");
      mkdirSync(notAGitDir);
      writeFileSync(path.join(wtNonGit, ".git"), `gitdir: ${notAGitDir}\n`);

      const inv = nodeWorktreeInventory();
      const repo = await inv.repoOf(main);
      const listing = await inv.list(must(repo), { includeStatus: () => false });
      const byName = Object.fromEntries(listing.trees.map((t) => [path.basename(t.path), t]));

      expect(byName["abs"]).toMatchObject({ ownerMarker: "node=ABS\n", dirtyEntries: null, factError: null });
      expect(byName["rel"]).toMatchObject({ ownerMarker: "node=REL\n", dirtyEntries: null, factError: null });
      expect(must(byName["broken"]).ownerMarker).toBeNull();
      expect(must(byName["broken"]).factError).toContain("owner marker:");
      expect(must(byName["nongit"]).ownerMarker).toBeNull();
      expect(must(byName["nongit"]).factError).toContain("owner marker:");

      // Symlinked worktree with relative pointer in a different directory depth must match git rev-parse.
      const deep = path.join(root, "deep", "nested");
      mkdirSync(deep, { recursive: true });
      const wtSym = path.join(deep, "rel-link");
      symlinkSync(wtRel, wtSym);
      const symRevParse = realpathSync(git(wtSym, "rev-parse", "--path-format=absolute", "--git-dir").trim());
      // Fast path (resolveGitDirFromPointer) resolves valid abs, rel, and symlink+rel pointers without spawning git;
      // returns null (signaling git rev-parse fallback) for .git dir, broken pointer, and non-git-dir pointer.
      expect(await resolveGitDirFromPointer(wtAbs)).toBe(realpathSync(absGitDir));
      expect(await resolveGitDirFromPointer(wtRel)).toBe(realpathSync(relGitDir));
      expect(await resolveGitDirFromPointer(wtSym)).toBe(symRevParse);
      expect(await resolveGitDirFromPointer(main)).toBeNull();
      expect(await resolveGitDirFromPointer(wtBroken)).toBeNull();
      expect(await resolveGitDirFromPointer(wtNonGit)).toBeNull();
      expect(await resolveWorktreeGitDir(wtAbs)).toBe(realpathSync(absGitDir));
      expect(await resolveWorktreeGitDir(wtRel)).toBe(realpathSync(relGitDir));
      expect(await resolveWorktreeGitDir(main)).toBe(realpathSync(path.join(main, ".git")));
      expect(await resolveWorktreeGitDir(wtSym)).toBe(symRevParse);
      await expect(resolveWorktreeGitDir(wtBroken)).rejects.toThrow();
      await expect(resolveWorktreeGitDir(wtNonGit)).rejects.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // workspaces-r80k F2 & F3: mapBounded preserves input order under staggered delays and drains in-flight work on error without starting queued items.
  it("mapBounded preserves input order under staggered async completion and stops/drains on first error", async () => {
    const items = Array.from({ length: 16 }, (_, i) => i);
    let active = 0;
    let maxActive = 0;
    const ordered = await mapBounded(items, 4, async (n) => {
      active++;
      if (active > maxActive) maxActive = active;
      await new Promise((resolve) => setTimeout(resolve, (16 - n) * 4));
      active--;
      return `item-${String(n)}`;
    });
    expect(ordered).toEqual(items.map((n) => `item-${String(n)}`));
    expect(maxActive).toBeLessThanOrEqual(4);
    expect(active).toBe(0);

    const started: number[] = [];
    let inflight = 0;
    let settledBeforeReject = false;
    await expect(
      mapBounded(items, 4, async (n) => {
        started.push(n);
        inflight++;
        try {
          if (n === 1) {
            await new Promise((resolve) => setTimeout(resolve, 10));
            throw new Error("boom-at-1");
          }
          await new Promise((resolve) => setTimeout(resolve, 40));
          return n;
        } finally {
          inflight--;
          if (inflight === 0) settledBeforeReject = true;
        }
      }),
    ).rejects.toThrow("boom-at-1");
    expect(inflight).toBe(0);
    expect(settledBeforeReject).toBe(true);
    expect(started.length).toBeLessThanOrEqual(4);
  });

  // workspaces-r80k F2 & F3: >8 worktrees preserve git worktree list order, and an error stops queued work and drains before rejecting.
  it("preserves git worktree list order across >8 trees and stops/drains on error without leaking later iterations", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "r80k-conc-")));
    try {
      const main = path.join(root, "repo");
      mkdirSync(main);
      git(main, "init", "-q", "-b", "main");
      writeFileSync(path.join(main, "f.txt"), "1\n");
      git(main, "add", "f.txt");
      git(main, "commit", "-q", "-m", "one");

      for (let i = 0; i < 14; i++) {
        git(main, "worktree", "add", "-q", "--detach", path.join(main, ".rig-worktrees", `wt-${String(i).padStart(2, "0")}`));
      }

      const inv = nodeWorktreeInventory();
      const repo = await inv.repoOf(main);
      const expectedOrder = parseWorktreePorcelain(git(main, "worktree", "list", "--porcelain", "-z"))
        .slice(1)
        .filter((t) => !t.bare)
        .map((t) => realpathSync(t.path));

      const ordered = await inv.list(must(repo), { includeStatus: () => false });
      expect(ordered.trees.map((t) => t.path)).toEqual(expectedOrder);

      let callsBeforeReject = 0;
      let callsAfterReject = 0;
      let rejected = false;
      await expect(
        inv.list(must(repo), {
          includeStatus: () => {
            if (rejected) {
              callsAfterReject++;
              return false;
            }
            callsBeforeReject++;
            if (callsBeforeReject === 1) throw new Error("boom-on-first");
            return false;
          },
        }),
      ).rejects.toThrow("boom-on-first");
      rejected = true;
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(callsAfterReject).toBe(0);
      expect(callsBeforeReject).toBeLessThanOrEqual(8);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("node worktree inventory: the parsers", () => {
  it("porcelain -z: records end with an empty field; locked and prunable carry optional reasons", () => {
    const text = "worktree /r\0HEAD a\0branch refs/heads/main\0\0worktree /r/.rig-worktrees/x\0HEAD b\0detached\0locked why\0\0worktree /g\0HEAD c\0detached\0prunable gitdir file points to non-existent location\0\0";
    expect(parseWorktreePorcelain(text)).toEqual([
      { path: "/r", head: "a", branch: "main", bare: false, locked: false, prunable: false },
      { path: "/r/.rig-worktrees/x", head: "b", branch: null, bare: false, locked: true, prunable: false },
      { path: "/g", head: "c", branch: null, bare: false, locked: false, prunable: true },
    ]);
  });

  it("status -z: a rename's source field is not counted as an entry", () => {
    expect(countStatusEntries("")).toBe(0);
    expect(countStatusEntries(" M a\0?? b\0")).toBe(2);
    expect(countStatusEntries("R  new\0old\0 M c\0")).toBe(2);
  });

  // workspaces-39r49 (L481, oi4t.9): adapters/node-worktree-removal-facts.ts git() strips GIT_DIR so an ambient GIT_DIR cannot redirect probes into another repo.
  it("worktree removal git() strips ambient GIT_DIR from the child environment", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "l481-gitdir-")));
    try {
      const repoA = path.join(root, "repo-a");
      const repoB = path.join(root, "repo-b");
      mkdirSync(repoA);
      mkdirSync(repoB);
      git(repoA, "init", "-q", "-b", "main");
      git(repoB, "init", "-q", "-b", "main");
      vi.stubEnv("GIT_DIR", path.join(repoA, ".git"));
      const res = await runWorktreeRemovalGit(["rev-parse", "--path-format=absolute", "--git-dir"], repoB);
      expect(res.code).toBe(0);
      expect(realpathSync(res.stdout.trim())).toBe(realpathSync(path.join(repoB, ".git")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
