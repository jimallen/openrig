// workspaces-hcp4: `rig worktree gc --merged --older-than <age> [--into <branch>] [--dry-run]`. Opt-in and bounded: it removes only the
// linked worktrees of the named repo that sit in <main checkout>/.rig-worktrees, judged by the seat worktree placement rule
// (domain/worktree-removal.ts) plus gc's own conditions (domain/worktree-gc.ts): merged into the target as an ancestor or with every commit
// patch-equivalent, every commit still reachable from a surviving ref, and no symlink in the registered path. Threat line (CoS 2026-12-02,
// rulings Q1-Q3 on the bead): never a dirty, locked, unmerged, in-use or other repo's tree; never through a symlink out of .rig-worktrees;
// no recursive delete of a computed path (the delete is `git worktree remove` without --force); --dry-run deletes nothing.
// Every test drives REAL git on private temp repositories through the CLI program; the process probe and the clock are the real ones, so
// each tree is aged by setting its git-dir timestamps back ten days.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Command } from "commander";
import { fileURLToPath } from "node:url";
import { createProgram } from "../src/index.js";

const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [k, v] of Object.entries({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" })) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

const roots: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const c of children.splice(0)) c.kill("SIGKILL");
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

const TEN_DAYS = 10 * 86_400_000;

interface Fixture {
  root: string;
  repo: string;
  /** A linked worktree on a new branch `name`, at <repo>/.rig-worktrees/<name> unless `at` says otherwise. */
  add: (name: string, opts?: { at?: string; detach?: boolean }) => string;
  commit: (tree: string, file: string) => string;
  /** Fast-forward main to `branch` and push it, so the branch is an ancestor of origin/main. */
  mergeToMain: (branch: string) => void;
  /** Set the tree's git-dir activity (HEAD, index, logs/HEAD) ten days back, past any --older-than the tests use. */
  age: (tree: string) => void;
}

function makeFixture(): Fixture {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hcp4-gc-")));
  roots.push(root);
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "repo");
  git(root, "init", "--bare", "-b", "main", origin);
  git(root, "init", "-b", "main", repo);
  fs.writeFileSync(path.join(repo, "README.md"), "seed\n");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".rig-worktrees/\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "seed");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-u", "origin", "main");
  git(repo, "remote", "set-head", "origin", "main");
  fs.mkdirSync(path.join(repo, ".rig-worktrees"));
  return {
    root,
    repo,
    add: (name, opts = {}) => {
      const at = opts.at ?? path.join(repo, ".rig-worktrees", name);
      if (opts.detach) git(repo, "worktree", "add", "--detach", at);
      else git(repo, "worktree", "add", "-b", name, at);
      return at;
    },
    commit: (tree, file) => {
      fs.writeFileSync(path.join(tree, file), `${file}\n`);
      git(tree, "add", file);
      git(tree, "commit", "-m", `add ${file}`);
      return git(tree, "rev-parse", "HEAD");
    },
    mergeToMain: (branch) => {
      git(repo, "merge", "--ff-only", branch);
      git(repo, "push", "origin", "main");
    },
    age: (tree) => {
      const gitDir = git(tree, "rev-parse", "--path-format=absolute", "--git-dir");
      const then = new Date(Date.now() - TEN_DAYS);
      for (const rel of ["HEAD", "index", path.join("logs", "HEAD")]) {
        const p = path.join(gitDir, rel);
        if (fs.existsSync(p)) fs.utimesSync(p, then, then);
      }
    },
  };
}

interface Verdict { path: string; branch: string | null; outcome: "would-remove" | "removed" | "kept"; reasons: { code: string; detail: string }[] }
interface Report { apply: boolean; repos: { repo: string; error: string | null; worktrees: Verdict[] }[] }

async function gc(args: string[]): Promise<{ out: string; exitCode: number | undefined; report: Report | null }> {
  const p: Command = createProgram();
  p.exitOverride();
  const logs: string[] = [];
  const log = console.log;
  const errl = console.error;
  const prevExit = process.exitCode;
  process.exitCode = undefined;
  console.log = (...a: unknown[]) => void logs.push(a.join(" "));
  console.error = (...a: unknown[]) => void logs.push(a.join(" "));
  try {
    await p.parseAsync(["node", "rig", "worktree", "gc", ...args]);
    const out = logs.join("\n");
    let report: Report | null = null;
    try { report = JSON.parse(out) as Report; } catch { report = null; }
    return { out, exitCode: process.exitCode as number | undefined, report };
  } finally {
    console.log = log;
    console.error = errl;
    process.exitCode = prevExit;
  }
}

function verdictOf(report: Report | null, tree: string): Verdict | undefined {
  return report?.repos.flatMap((r) => r.worktrees).find((w) => w.path === tree);
}
const codes = (v: Verdict | undefined): string[] => (v?.reasons ?? []).map((r) => r.code);
const branchExists = (repo: string, branch: string): boolean => {
  try { git(repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`); return true; } catch { return false; }
};

/** Every path under the root with its kind and size, plus git's worktree list: what --dry-run must leave unchanged. */
function snapshot(root: string, repo: string): string {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(dir, e.name);
      const st = fs.lstatSync(p);
      out.push(`${path.relative(root, p)} ${e.isSymbolicLink() ? "link" : e.isDirectory() ? "dir" : `file ${st.size}`}`);
      if (e.isDirectory() && !e.isSymbolicLink()) walk(p);
    }
  };
  walk(root);
  return `${out.join("\n")}\n${git(repo, "worktree", "list", "--porcelain")}`;
}

describe("workspaces-hcp4: rig worktree gc removes only what it may", () => {
  it("removes a merged, clean, old tree under .rig-worktrees and keeps its branch", async () => {
    const f = makeFixture();
    const t = f.add("done");
    f.commit(t, "done.txt");
    f.mergeToMain("done");
    f.age(t);
    const res = await gc(["--repo", f.repo, "--merged", "--older-than", "24h", "--json"]);
    expect(res.exitCode ?? 0).toBe(0);
    expect(verdictOf(res.report, t)).toMatchObject({ outcome: "removed", reasons: [] });
    expect(fs.existsSync(t)).toBe(false);
    expect(git(f.repo, "worktree", "list", "--porcelain")).not.toContain(t);
    expect(branchExists(f.repo, "done")).toBe(true);
  });

  it("--dry-run deletes nothing: every path and git's worktree list are unchanged, and the tree is reported would-remove", async () => {
    const f = makeFixture();
    const t = f.add("done");
    f.commit(t, "done.txt");
    f.mergeToMain("done");
    f.age(t);
    const before = snapshot(f.root, f.repo);
    const res = await gc(["--repo", f.repo, "--merged", "--older-than", "24h", "--dry-run", "--json"]);
    expect(res.report?.apply).toBe(false);
    expect(verdictOf(res.report, t)?.outcome).toBe("would-remove");
    expect(snapshot(f.root, f.repo)).toBe(before);
  });

  it("is opt-in: without --merged, without --older-than, or with --older-than 0s it exits 2 and touches nothing", async () => {
    const f = makeFixture();
    const t = f.add("done");
    f.commit(t, "done.txt");
    f.mergeToMain("done");
    f.age(t);
    const before = snapshot(f.root, f.repo);
    for (const args of [["--older-than", "24h"], ["--merged"], ["--merged", "--older-than", "0s"]]) {
      const res = await gc(["--repo", f.repo, ...args]);
      expect(res.exitCode, args.join(" ")).toBe(2);
    }
    expect(snapshot(f.root, f.repo)).toBe(before);
  });
});

describe("workspaces-hcp4: rig worktree gc keeps", () => {
  it("a dirty, a locked, an unmerged, an in-use and a recent tree, each with its reason", async () => {
    const f = makeFixture();
    const dirty = f.add("dirty");
    const locked = f.add("locked");
    const unmerged = f.add("unmerged");
    const inUse = f.add("in-use");
    const recent = f.add("recent");
    f.commit(unmerged, "only-here.txt");
    fs.writeFileSync(path.join(dirty, "scratch.txt"), "x\n");
    git(f.repo, "worktree", "lock", "--reason", "hcp4 fixture", locked);
    for (const t of [dirty, locked, unmerged, inUse]) f.age(t);
    const sleeper = spawn("sleep", ["60"], { cwd: inUse, stdio: "ignore" });
    children.push(sleeper);
    await new Promise<void>((resolve, reject) => { sleeper.once("spawn", () => resolve()); sleeper.once("error", reject); });
    const res = await gc(["--repo", f.repo, "--merged", "--older-than", "24h", "--json"]);
    expect(codes(verdictOf(res.report, dirty))).toEqual(["uncommitted-changes"]);
    expect(codes(verdictOf(res.report, locked))).toEqual(["locked"]);
    expect(codes(verdictOf(res.report, unmerged))).toEqual(["not-merged"]);
    expect(codes(verdictOf(res.report, inUse))).toEqual(["in-use"]);
    expect(codes(verdictOf(res.report, recent))).toEqual(["too-recent"]);
    for (const t of [dirty, locked, unmerged, inUse, recent]) expect(fs.existsSync(t), t).toBe(true);
    expect(fs.readFileSync(path.join(dirty, "scratch.txt"), "utf8")).toBe("x\n");
  });

  it("a tree outside .rig-worktrees, even merged, clean and old", async () => {
    const f = makeFixture();
    const t = f.add("outside", { at: path.join(f.root, "outside-tree") });
    f.commit(t, "o.txt");
    f.mergeToMain("outside");
    f.age(t);
    const res = await gc(["--repo", f.repo, "--merged", "--older-than", "24h", "--json"]);
    expect(codes(verdictOf(res.report, t))).toEqual(["outside-rig-worktrees"]);
    expect(fs.existsSync(path.join(t, "o.txt"))).toBe(true);
  });

  it("a registered tree whose path is now a symlink to another place: the symlink and the place it names stay", async () => {
    const f = makeFixture();
    const t = f.add("swapped");
    f.commit(t, "s.txt");
    f.mergeToMain("swapped");
    f.age(t);
    const moved = path.join(f.root, "moved");
    fs.mkdirSync(moved);
    fs.renameSync(t, path.join(moved, "swapped"));
    fs.symlinkSync(path.join(moved, "swapped"), t);
    const res = await gc(["--repo", f.repo, "--merged", "--older-than", "24h", "--json"]);
    expect(codes(verdictOf(res.report, t))).toContain("symlinked-path");
    expect(verdictOf(res.report, t)?.outcome).toBe("kept");
    expect(fs.lstatSync(t).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(moved, "swapped", "s.txt"))).toBe(true);
  });

  it("another repo's tree inside .rig-worktrees: never listed, never touched", async () => {
    const f = makeFixture();
    const other = path.join(f.root, "other");
    git(f.root, "init", "-b", "main", other);
    fs.writeFileSync(path.join(other, "o.txt"), "o\n");
    git(other, "add", ".");
    git(other, "commit", "-m", "o");
    const foreign = path.join(f.repo, ".rig-worktrees", "foreign");
    git(other, "worktree", "add", "--detach", foreign);
    f.age(foreign);
    const res = await gc(["--repo", f.repo, "--merged", "--older-than", "24h", "--json"]);
    expect(res.exitCode ?? 0).toBe(0);
    expect(verdictOf(res.report, foreign)).toBeUndefined();
    expect(fs.existsSync(path.join(foreign, "o.txt"))).toBe(true);
    expect(git(other, "worktree", "list", "--porcelain")).toContain(foreign);
  });
});

describe("workspaces-hcp4: the merge proof and reachability (rulings Q1, Q2)", () => {
  /** An integration branch `integ` that has moved past main, so a cherry-pick onto it makes a new sha. */
  function withIntegration(f: Fixture): void {
    git(f.repo, "branch", "integ", "main");
    const tmp = f.add("integ-work");
    git(tmp, "checkout", "--detach", "integ");
    f.commit(tmp, "integ-only.txt");
    git(f.repo, "branch", "-f", "integ", git(tmp, "rev-parse", "HEAD"));
    git(f.repo, "worktree", "remove", "--force", tmp);
    git(f.repo, "branch", "-D", "integ-work");
  }

  it("--into names the integration branch: a tree whose commits were cherry-picked onto it is removed and its branch is kept", async () => {
    const f = makeFixture();
    withIntegration(f);
    const t = f.add("picked");
    const sha = f.commit(t, "picked.txt");
    f.age(t);
    git(f.repo, "checkout", "integ");
    git(f.repo, "cherry-pick", sha);
    git(f.repo, "checkout", "main");
    expect(git(f.repo, "merge-base", "integ", "picked")).not.toBe(sha);
    const withoutInto = await gc(["--repo", f.repo, "--merged", "--older-than", "24h", "--dry-run", "--json"]);
    expect(codes(verdictOf(withoutInto.report, t))).toEqual(["not-merged"]);
    const res = await gc(["--repo", f.repo, "--merged", "--older-than", "24h", "--into", "integ", "--json"]);
    expect(verdictOf(res.report, t)).toMatchObject({ outcome: "removed", reasons: [] });
    expect(fs.existsSync(t)).toBe(false);
    expect(branchExists(f.repo, "picked")).toBe(true);
    expect(git(f.repo, "rev-parse", "picked")).toBe(sha);
  });

  it("a tree with a commit that is not patch-equivalent on the --into branch is kept", async () => {
    const f = makeFixture();
    withIntegration(f);
    const t = f.add("half");
    const first = f.commit(t, "half-1.txt");
    f.commit(t, "half-2.txt");
    f.age(t);
    git(f.repo, "checkout", "integ");
    git(f.repo, "cherry-pick", first);
    git(f.repo, "checkout", "main");
    const res = await gc(["--repo", f.repo, "--merged", "--older-than", "24h", "--into", "integ", "--json"]);
    expect(codes(verdictOf(res.report, t))).toEqual(["not-merged"]);
    expect(fs.existsSync(path.join(t, "half-2.txt"))).toBe(true);
  });

  it("a detached HEAD whose commit no other ref reaches is kept, even when patch-equivalent on the target", async () => {
    const f = makeFixture();
    withIntegration(f);
    const t = f.add("loose", { detach: true });
    const sha = f.commit(t, "loose.txt");
    f.age(t);
    git(f.repo, "checkout", "integ");
    git(f.repo, "cherry-pick", sha);
    git(f.repo, "checkout", "main");
    const res = await gc(["--repo", f.repo, "--merged", "--older-than", "24h", "--into", "integ", "--json"]);
    expect(codes(verdictOf(res.report, t))).toEqual(["unreachable-after-removal"]);
    expect(fs.existsSync(path.join(t, "loose.txt"))).toBe(true);
    expect(git(t, "rev-parse", "HEAD")).toBe(sha);
  });

  it("a detached HEAD that another ref reaches (an ancestor of the target) is removed", async () => {
    const f = makeFixture();
    const t = f.add("parked", { detach: true });
    f.age(t);
    const res = await gc(["--repo", f.repo, "--merged", "--older-than", "24h", "--json"]);
    expect(verdictOf(res.report, t)).toMatchObject({ outcome: "removed", reasons: [] });
    expect(fs.existsSync(t)).toBe(false);
  });
});

describe("workspaces-hcp4: gc deletes only through git worktree remove, never with --force (threat: no recursive delete of a computed path)", () => {
  it("gc's source files make no file-system delete call and pass no --force; the remover's argv is there exactly once", () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const files = ["packages/cli/src/worktree-gc.ts", "packages/daemon/src/domain/worktree-gc.ts", "packages/cli/src/commands/worktree.ts"];
    const lines = files.flatMap((file) => fs.readFileSync(path.join(repoRoot, file), "utf8").split("\n").map((text, i) => ({ file, line: i + 1, text })));
    const DELETE = /\b(rm|rmSync|rmdir|rmdirSync|unlink|unlinkSync|rimraf|trash)\s*\(|["'`](--force|-f|--force-force)["'`]/;
    const hits = lines.filter((l) => DELETE.test(l.text)).map((l) => `${l.file}:${l.line}: ${l.text.trim()}`);
    console.log(`hcp4 delete census: ${files.length} files, ${lines.length} lines, ${hits.length} delete or --force hits`);
    expect(lines.length).toBeGreaterThan(200);
    expect(lines.filter((l) => l.text.includes('["worktree", "remove", tree.registeredPath]'))).toHaveLength(1);
    expect(hits).toEqual([]);
  });
});
