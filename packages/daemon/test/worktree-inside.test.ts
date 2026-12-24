import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
// workspaces-j98a: the worktree sweep report (domain/worktree-sweep.ts) and the removal rule (domain/worktree/worktree-removal.ts) must agree on whether a
// path is inside a worktree, because a process standing in a tree must be LIVE in the report exactly when the rule keeps the tree as in-use.
// They had two predicates: the report's read `<tree>/..cache` (a child whose name begins with two dots) as outside, the rule's read
// `/elsewhere/../<tree>/x` (a real traversal) as outside, so each could call a tree idle that the other kept. One predicate now serves both
// (`pathPlacement` in worktree-removal.ts). Paths reach it canonical from the adapters (realpath, /proc cwd links); a path that is not
// (relative, or with a `..` segment, which no pure function can resolve through a symlink) is in doubt, and each site reads doubt its safe way:
// a process in doubt keeps the tree (LIVE, in-use; `within`), a tree path in doubt is OUTSIDE and a stray stays listed (`surelyWithin`).
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linuxProcCwds } from "../src/adapters/linux-proc-cwds.js";
import { nodeWorktreeInventory } from "../src/adapters/node-worktree-inventory.js";
import { pathPlacement, removalKeepReasons, surelyWithin, within, type WorktreeRemovalFacts } from "../src/domain/worktree/worktree-removal.js";
import { classifyWorktree, sweepRepo, type ProcessCwds, type SweepRepo, type WorktreeFacts } from "../src/domain/worktree-sweep.js";
import { must } from "./helpers/must.js";

const REPO: SweepRepo = { commonDir: "/repo/.git", mainWorktree: "/repo", mergeTarget: "origin/main" };
const TREE = "/repo/.rig-worktrees/unit-a";
const NOBODY_LIVE = { sessions: new Set<string>(), nodeIds: new Set<string>() };
const POLICY = { mergeTarget: "origin/main", olderThanMs: 1, nowMs: 100 };

function reportTree(treePath: string): WorktreeFacts {
  return { path: treePath, prunable: false, locked: false, branch: null, head: "abc123", dirtyEntries: 0, ownerMarker: "session=owner@r\n", factError: null };
}

function removalFacts(realPath: string, cwds: readonly string[], otherWorktreeRealPaths: readonly string[] = []): WorktreeRemovalFacts {
  return {
    realPath, locked: null, mainRealPath: "/repo", otherWorktreeRealPaths,
    directory: { present: {
      processCwds: { ok: true, value: cwds }, unplaced: { ok: true, value: [] }, status: { changedPaths: 0, error: null },
      ignored: { files: [], packageJsonDirs: [], nestedRepos: [], error: null }, indexEntries: { ok: true, value: [] },
      gitDir: { ok: true, value: { operations: [], activity: { ms: 0, error: null } } }, merge: "merged",
    } },
  };
}

const reportClass = (treePath: string, cwds: readonly string[]): string => classifyWorktree(reportTree(treePath), REPO, NOBODY_LIVE, { ok: true, cwds } satisfies ProcessCwds).cls;
const ruleKeepsInUse = (treePath: string, cwds: readonly string[]): boolean => removalKeepReasons(removalFacts(treePath, cwds), POLICY).some((r) => r.code === "in-use");

// [label, the one process cwd, inside the tree?]
const CWD_ROWS: readonly [string, string, boolean][] = [
  ["the tree itself", TREE, true],
  ["a plain child", `${TREE}/src`, true],
  ["a child whose name begins with two dots", `${TREE}/..cache`, true],
  ["a child named ... (three dots)", `${TREE}/...`, true],
  ["the tree with a trailing slash", `${TREE}/`, true],
  ["a doubled slash before the tree's last segment", "/repo//.rig-worktrees/unit-a/src", true],
  ["a . segment before the tree's last segment", "/repo/./.rig-worktrees/unit-a/src", true],
  ["a sibling sharing the name as a prefix", `${TREE}b`, false],
  ["a sibling sharing the name and a dash", `${TREE}-b/src`, false],
  ["the parent folder", "/repo/.rig-worktrees", false],
  ["an unrelated tree", "/repo/.rig-worktrees/unit-b", false],
  // In doubt (not canonical): kept, by both.
  ["a real .. traversal out of the tree", `${TREE}/../unit-b`, true],
  ["a real .. traversal into the tree", `/elsewhere/../repo/.rig-worktrees/unit-a/x`, true],
  ["a .. that climbs above the tree", `${TREE}/../..`, true],
  ["a relative cwd", "unit-a/src", true],
];

describe("workspaces-j98a: one definition of inside a worktree", () => {
  it.each(CWD_ROWS)("cwd %s: the report says LIVE exactly when the rule keeps the tree in-use", (_label, cwd, inside) => {
    expect(reportClass(TREE, [cwd])).toBe(inside ? "LIVE" : "OWNER_STOPPED");
    expect(ruleKeepsInUse(TREE, [cwd])).toBe(inside);
  });

  it("the census rows are the population: 15 rows, 11 canonical, 4 in doubt", () => {
    expect(CWD_ROWS).toHaveLength(15);
    expect(CWD_ROWS.filter(([, cwd]) => !cwd.startsWith("/") || cwd.split("/").includes("..")).length).toBe(4);
  });

  it("a tree whose own name begins with two dots is under .rig-worktrees, not OUTSIDE", () => {
    expect(classifyWorktree(reportTree("/repo/.rig-worktrees/..name"), REPO, NOBODY_LIVE, { ok: true, cwds: [] }).cls).toBe("OWNER_STOPPED");
    // control: a real sibling of .rig-worktrees is still OUTSIDE, and so is the folder itself
    expect(classifyWorktree(reportTree("/repo/.rig-worktrees-old/x"), REPO, NOBODY_LIVE, { ok: true, cwds: [] }).cls).toBe("OUTSIDE");
    expect(classifyWorktree(reportTree("/repo/.rig-worktrees"), REPO, NOBODY_LIVE, { ok: true, cwds: [] }).cls).toBe("OUTSIDE");
    expect(classifyWorktree(reportTree("/elsewhere/x"), REPO, NOBODY_LIVE, { ok: true, cwds: [] }).cls).toBe("OUTSIDE");
  });

  it("a folder that holds a tree named ..inner is that tree's parent, not a STRAY", () => {
    const listing = { trees: [reportTree("/repo/.rig-worktrees/grp/..inner")], rigWorktreeEntries: ["/repo/.rig-worktrees/grp", "/repo/.rig-worktrees/empty"] };
    const strays = sweepRepo(REPO, listing, NOBODY_LIVE, { ok: true, cwds: [] }).rows.filter((r) => r.cls === "STRAY").map((r) => r.path);
    expect(strays).toEqual(["/repo/.rig-worktrees/empty"]);
  });

  // verify-qa3 N1 (65fb629af): at OUTSIDE and STRAY the safe answer to a path in doubt is the other one. OUTSIDE is the class the sweep
  // never touches, and a stray left unlisted is the miss, so there doubt reads as "not surely inside".
  it("a tree path in doubt (a .. segment, or relative) is OUTSIDE, never counted as under .rig-worktrees", () => {
    for (const p of ["/repo/.rig-worktrees/../elsewhere/x", "/repo/.rig-worktrees/a/../b", "repo/.rig-worktrees/a"]) {
      expect(classifyWorktree(reportTree(p), REPO, NOBODY_LIVE, { ok: true, cwds: [] }).cls, p).toBe("OUTSIDE");
    }
  });

  it("an entry beside a tree whose path is in doubt is still a STRAY", () => {
    const listing = { trees: [reportTree("/repo/.rig-worktrees/grp/../other")], rigWorktreeEntries: ["/repo/.rig-worktrees/grp"] };
    const strays = sweepRepo(REPO, listing, NOBODY_LIVE, { ok: true, cwds: [] }).rows.filter((r) => r.cls === "STRAY").map((r) => r.path);
    expect(strays).toEqual(["/repo/.rig-worktrees/grp"]);
  });

  it("the rule keeps a tree that holds another checkout named ..nested, and not one beside it", () => {
    const contains = (other: string): boolean => removalKeepReasons(removalFacts(TREE, [], [other]), POLICY).some((r) => r.code === "contains-another-worktree");
    expect(contains(`${TREE}/..nested`)).toBe(true);
    expect(contains(`${TREE}-b`)).toBe(false);
    expect(contains(`${TREE}/x/../y`)).toBe(true); // in doubt: kept
  });

  it("pathPlacement has three answers, and within and surelyWithin read doubt opposite ways", () => {
    expect([pathPlacement("/a/b", "/a/b/c"), pathPlacement("/a/b", "/a/bc"), pathPlacement("/a/b", "/a/b/../c"), pathPlacement("a/b", "/a/b")]).toEqual(["inside", "outside", "in-doubt", "in-doubt"]);
    expect([surelyWithin("/a/b", "/a/b/c"), surelyWithin("/a/b", "/a/bc"), surelyWithin("/a/b", "/a/b/../c"), surelyWithin("a/b", "/a/b")]).toEqual([true, false, false, false]);
  });

  it("within: by segment on canonical paths; the root holds everything; not canonical is inside", () => {
    expect(within("/a/b", "/a/b")).toBe(true);
    expect(within("/a/b", "/a/b/..c")).toBe(true);
    expect(within("/a/b", "/a/bc")).toBe(false);
    expect(within("/a/b", "/a")).toBe(false);
    expect(within("/", "/a")).toBe(true);
    expect(within("/a/b/", "/a/b/c")).toBe(true);
    expect(within("/a/b", "/a/b/../c")).toBe(true);
    expect(within("/a/../x", "/y")).toBe(true);
    expect(within("a/b", "/a/b/c")).toBe(true);
  });
});

// A symlink cannot be resolved by a pure function, so the adapters hand the core canonical paths. Real git and a real process here, in a
// private mkdtemp folder this test removes; the only process stopped is the one this test started.
const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd, encoding: "utf8", env: { ...hermeticGitEnv(), ...GIT_ENV },
  });
}

describe.skipIf(process.platform !== "linux")("workspaces-j98a: a repo reached through a symlink (Linux: /proc cwds)", () => {
  beforeEach(() => {
    for (const [k, v] of Object.entries(GIT_ENV)) vi.stubEnv(k, v);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("a process standing in <tree>/..cache through the symlink is LIVE in the report and in-use for the rule", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "j98a-")));
    const child = { proc: null as ReturnType<typeof spawn> | null };
    try {
      const main = path.join(root, "repo");
      mkdirSync(main);
      git(main, "init", "-q", "-b", "main");
      git(main, "commit", "-q", "--allow-empty", "-m", "one");
      const tree = path.join(main, ".rig-worktrees", "unit-a");
      git(main, "worktree", "add", "-q", "--detach", tree);
      mkdirSync(path.join(tree, "..cache"));
      const link = path.join(root, "link");
      symlinkSync(main, link);
      const viaLink = path.join(link, ".rig-worktrees", "unit-a", "..cache");

      child.proc = spawn("sleep", ["60"], { cwd: viaLink, stdio: "ignore" });
      await new Promise<void>((resolve, reject) => { must(child.proc).once("spawn", () => { resolve(); }); must(child.proc).once("error", reject); });

      const inventory = nodeWorktreeInventory();
      const repo = await inventory.repoOf(link);
      expect(repo).not.toBeNull();
      expect(must(repo).mainWorktree).toBe(main);
      const listing = await inventory.list(must(repo));
      expect(listing.trees.map((t) => t.path)).toEqual([tree]);
      const processes = await linuxProcCwds()();
      expect(processes.cwds?.includes(path.join(tree, "..cache"))).toBe(true);
      expect(processes.processes?.some((p) => p.pid === must(child.proc).pid && p.cwd === path.join(tree, "..cache"))).toBe(true);
      const row = sweepRepo(must(repo), listing, NOBODY_LIVE, processes).rows.find((r) => r.path === tree);
      expect(row?.cls).toBe("LIVE");
      const cwds = processes.cwds ?? [];
      expect(removalKeepReasons({ ...removalFacts(realpathSync(path.join(link, ".rig-worktrees", "unit-a")), cwds), mainRealPath: main }, POLICY).map((r) => r.code)).toContain("in-use");
    } finally {
      child.proc?.kill("SIGTERM");
      rmSync(root, { recursive: true, force: true });
    }
  });
});
