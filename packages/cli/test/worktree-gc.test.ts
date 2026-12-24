// workspaces-hcp4: `rig worktree gc --merged --older-than <age> [--into <branch>] [--dry-run]`. Opt-in and bounded: it removes only the
// linked worktrees of the named repo that sit in <main checkout>/.rig-worktrees, judged by the seat worktree placement rule
// (domain/worktree/worktree-removal.ts) plus gc's own conditions (domain/worktree/worktree-gc.ts): merged into the target as an ancestor or with every commit
// patch-equivalent, every commit still reachable from a surviving ref, and no symlink in the registered path. Threat line (CoS 2026-12-02,
// rulings Q1-Q3 on the bead): never a dirty, locked, unmerged, in-use or other repo's tree; never through a symlink out of .rig-worktrees;
// no recursive delete of a computed path (the delete is `git worktree remove` without --force); --dry-run deletes nothing.
// Every test drives REAL git on private temp repositories through the CLI program; the process probe and the clock are the real ones, so
// each tree is aged by setting its git-dir timestamps back ten days.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { restoreGitFixtureEnv } from "./helpers/restore-git-fixture-env.js";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import { must } from "./helpers/must.js";
import { serve, type ServerType } from "@hono/node-server";
import { createDaemon } from "../../daemon/src/startup.js";
import { logicalId } from "../../daemon/src/domain/logical-id.js";
import { sessionName } from "../../daemon/src/domain/session-name.js";
import { forceSessionStatus } from "../../daemon/test/helpers/force-session-status.js";
import { seedSeatBinding } from "../../daemon/test/helpers/test-seat-binding.js";
import { gcWorktrees } from "../src/worktree-gc.js";
import { sweepWorktrees } from "../src/worktree-sweep.js";
import type { SweepRow } from "../../daemon/src/domain/worktree-sweep.js";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Command } from "commander";
import { fileURLToPath } from "node:url";
import { createProgram } from "../src/index.js";
import { worktreeSeatInventory, type WorktreeSeatInventory } from "../src/worktree-seat-inventory.js";

vi.mock("@openrig/daemon/worktree-removal-facts", async (importOriginal) => {
  const { withoutHiddenProcesses } = await import("./helpers/without-hidden-processes.js");
  return withoutHiddenProcesses(await importOriginal<typeof import("@openrig/daemon/worktree-removal-facts")>());
});
vi.mock("../../daemon/src/adapters/host-process-cwds.js", () => ({ hostProcessCwds: () => () => Promise.resolve({ ok: true, cwds: [] }) }));

const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [k, v] of Object.entries({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" })) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
});

describe("workspaces-i56ym: the sweep's advice agrees with gc for a stopped owner that still exists", () => {
  it("names --self (gc keeps it owner-present) while the seat exists, and --owner-gone (gc removes it) once it is removed", async () => {
    const f = makeFixture();
    const home = path.join(f.root, "private-openrig-home");
    fs.mkdirSync(home);
    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_NO_KERNEL", "1");
    vi.stubEnv("OPENRIG_URL", "http://192.0.2.1:7433");
    const daemon = await createDaemon({ dbPath: ":memory:" });
    try {
      const rig = daemon.deps.rigRepo.createRig("i56ym-private");
      const node = daemon.deps.rigRepo.addNode(rig.id, logicalId("build.stopped"), { cwd: f.repo });
      const tree = f.add("stopped-owner", { detach: true });
      const dir = git(tree, "rev-parse", "--path-format=absolute", "--git-dir");
      fs.writeFileSync(path.join(dir, "openrig-owner"), `node=${node.id}\nsession=build-stopped@i56ym-private\n`);
      f.age(tree);
      const seatInventory: WorktreeSeatInventory = { read: async () => {
        const response = await daemon.app.request("/api/worktree/seat-inventory");
        if (response.status !== 200) return { ok: false, error: `HTTP ${String(response.status)}` };
        return { ok: true, value: await response.json() as { sessions: string[]; nodeIds: string[] } };
      } };
      const cwdProbe = (): Promise<{ cwds: string[]; unreadable: number }> => Promise.resolve({ cwds: [], unreadable: 0 });
      const sweep = must(daemon.deps.worktreeSweep);
      const rowOf = async (): Promise<SweepRow | undefined> =>
        (await sweep.report({ rigId: rig.id, rigName: rig.name, seatCwds: [f.repo] })).repos.flatMap((r) => r.rows).find((r) => r.path === tree);

      // The seat is stopped but still in the node inventory: gc keeps the tree as owner-present, and the sweep must say so rather than
      // advise a gc dry run that would keep it again.
      const stopped = must(await rowOf());
      const kept = (await gcWorktrees({ repos: [f.repo], seatInventory, olderThanMs: 86_400_000, apply: false, cwdProbe }))
        .repos.flatMap((r) => r.worktrees).find((r) => r.path === tree);
      expect(stopped.cls).toBe("OWNER_STOPPED");
      expect(kept?.outcome).not.toBe("would-remove");
      expect((kept?.reasons ?? []).map((r) => r.code)).toContain("owner-present");
      expect(stopped.why).toContain("owner-present");
      expect(stopped.command.startsWith("rig worktree gc")).toBe(false);
      expect(stopped.command).toContain(" --self ");

      // Control: the seat removed, the sweep advises --owner-gone, and gc run that way would remove the tree.
      expect((await must(daemon.deps.rigLifecycleService).removeNode(rig.id, node.id)).ok).toBe(true);
      const gone = must(await rowOf());
      const removed = (await gcWorktrees({ repos: [f.repo], seatInventory, olderThanMs: 86_400_000, apply: false, ownerGone: true, cwdProbe }))
        .repos.flatMap((r) => r.worktrees).find((r) => r.path === tree);
      expect(gone.cls).toBe("SAFE_TO_REMOVE");
      expect(gone.command).toContain(" --owner-gone ");
      expect(removed?.outcome).toBe("would-remove");
      expect(fs.existsSync(tree)).toBe(true);
    } finally {
      daemon.contextMonitor.stop(); daemon.eventLoopMonitor.stop(); daemon.deps.seatActivityService?.stop(); daemon.db.close();
      vi.unstubAllEnvs();
    }
  }, 60_000);
});

describe("workspaces-cbpmh: a same-named archived rig does not answer for a removed seat with a node marker", () => {
  type Case = "removed-owner" | "archived-node" | "name-only" | "live-name";
  async function judge(kase: Case): Promise<{ sweep: string | undefined; gc: string | undefined; reasons: string[] }> {
    const f = makeFixture();
    const home = path.join(f.root, "private-openrig-home");
    fs.mkdirSync(home);
    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_NO_KERNEL", "1");
    vi.stubEnv("OPENRIG_URL", "http://192.0.2.1:7433");
    const daemon = await createDaemon({ dbPath: ":memory:" });
    try {
      const archived = daemon.deps.rigRepo.createRig("dup");
      const archivedNode = daemon.deps.rigRepo.addNode(archived.id, logicalId("verify.sec"), { cwd: f.repo });
      expect(daemon.deps.rigRepo.archiveRig(archived.id)).toBe(true);
      const rig = daemon.deps.rigRepo.createRig(kase === "live-name" ? "other" : "dup");
      const owner = daemon.deps.rigRepo.addNode(rig.id, logicalId("verify.sec"), { cwd: f.repo });
      if (kase === "live-name") {
        const live = daemon.deps.rigRepo.createRig("live");
        daemon.deps.rigRepo.addNode(live.id, logicalId("build.impl"), { cwd: f.repo });
      }
      const tree = f.add("owned", { detach: true });
      const dir = git(tree, "rev-parse", "--path-format=absolute", "--git-dir");
      const marker = {
        "removed-owner": `node=${owner.id}\nsession=verify-sec@dup\n`,
        "archived-node": `node=${archivedNode.id}\nsession=verify-sec@dup\n`,
        "name-only": "session=verify-sec@dup\n",
        "live-name": `node=${owner.id}\nsession=build-impl@live\n`,
      }[kase];
      fs.writeFileSync(path.join(dir, "openrig-owner"), marker);
      f.age(tree);
      expect((await must(daemon.deps.rigLifecycleService).removeNode(rig.id, owner.id)).ok).toBe(true);
      const seatInventory: WorktreeSeatInventory = { read: async () => {
        const response = await daemon.app.request("/api/worktree/seat-inventory");
        if (response.status !== 200) return { ok: false, error: `HTTP ${String(response.status)}` };
        return { ok: true, value: await response.json() as { sessions: string[]; nodeIds: string[]; activeRigSessions?: string[] } };
      } };
      const row = (await must(daemon.deps.worktreeSweep).report({ rigId: rig.id, rigName: rig.name, seatCwds: [f.repo] }))
        .repos.flatMap((r) => r.rows).find((r) => r.path === tree);
      const verdict = (await gcWorktrees({ repos: [f.repo], seatInventory, olderThanMs: 86_400_000, apply: false, ownerGone: true,
        cwdProbe: () => Promise.resolve({ cwds: [], unreadable: 0 }) })).repos.flatMap((r) => r.worktrees).find((r) => r.path === tree);
      expect(fs.existsSync(tree)).toBe(true);
      return { sweep: row?.cls, gc: verdict?.outcome, reasons: (verdict?.reasons ?? []).map((r) => r.code) };
    } finally {
      daemon.contextMonitor.stop(); daemon.eventLoopMonitor.stop(); daemon.deps.seatActivityService?.stop(); daemon.db.close();
      vi.unstubAllEnvs();
    }
  }

  it("RED: the removed seat's tree is SAFE_TO_REMOVE and gc --owner-gone would remove it", async () => {
    expect(await judge("removed-owner")).toEqual({ sweep: "SAFE_TO_REMOVE", gc: "would-remove", reasons: [] });
  }, 60_000);
  it.each<Case>(["archived-node", "name-only", "live-name"])("control %s: the owner is still known, so the tree stays kept", async (kase) => {
    const judged = await judge(kase);
    expect(judged.sweep).not.toBe("SAFE_TO_REMOVE");
    expect(judged.gc).toBe("kept");
    expect(judged.reasons).toContain("owner-present");
  }, 60_000);
});
afterAll(() => { restoreGitFixtureEnv(savedEnv); });

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: hermeticGitEnv() }).trim();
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
      const gitDir = git(at, "rev-parse", "--path-format=absolute", "--git-dir");
      fs.writeFileSync(path.join(gitDir, "openrig-owner"), "session=fixture@rig\nnode=\n");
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
interface Report { apply: boolean; owner?: string | null; repos: { repo: string; error: string | null; worktrees: Verdict[] }[] }

async function gc(args: string[], seatInventory: WorktreeSeatInventory | null = { read: () => Promise.resolve({ ok: true as const, value: { sessions: [], nodeIds: [] } }) }): Promise<{ out: string; err: string; exitCode: number | undefined; report: Report | null }> {
  const p: Command = createProgram(seatInventory === null ? {} : { worktreeSeatInventory: seatInventory });
  p.exitOverride();
  const stdoutLogs: string[] = [];
  const stderrLogs: string[] = [];
  const log = console.log;
  const errl = console.error;
  const prevExit = process.exitCode;
  process.exitCode = undefined;
  console.log = (...a: unknown[]) => void stdoutLogs.push(a.join(" "));
  console.error = (...a: unknown[]) => void stderrLogs.push(a.join(" "));
  try {
    await p.parseAsync(["node", "rig", "worktree", "gc", ...args]);
    const stdout = stdoutLogs.join("\n");
    const stderr = stderrLogs.join("\n");
    const out = [...stdoutLogs, ...stderrLogs].join("\n");
    let report: Report | null = null;
    try { report = JSON.parse(stdout) as Report; } catch { report = null; }
    return { out, err: stderr, exitCode: process.exitCode as number | undefined, report };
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
      out.push(`${path.relative(root, p)} ${e.isSymbolicLink() ? "link" : e.isDirectory() ? "dir" : `file ${String(st.size)}`}`);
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
    await new Promise<void>((resolve, reject) => { sleeper.once("spawn", () => { resolve(); }); sleeper.once("error", reject); });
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
    const files = ["packages/cli/src/worktree-gc.ts", "packages/cli/src/worktree-seat-inventory.ts", "packages/daemon/src/domain/worktree/worktree-gc.ts", "packages/cli/src/commands/worktree.ts"];
    const lines = files.flatMap((file) => fs.readFileSync(path.join(repoRoot, file), "utf8").split("\n").map((text, i) => ({ file, line: i + 1, text })));
    const DELETE = /\b(rm|rmSync|rmdir|rmdirSync|unlink|unlinkSync|rimraf|trash)\s*\(|["'`](--force|-f|--force-force)["'`]/;
    const hits = lines.filter((l) => DELETE.test(l.text)).map((l) => `${l.file}:${String(l.line)}: ${l.text.trim()}`);
    console.log(`hcp4 delete census: ${String(files.length)} files, ${String(lines.length)} lines, ${String(hits.length)} delete or --force hits`);
    expect(lines.length).toBeGreaterThan(200);
    expect(lines.filter((l) => l.text.includes('["worktree", "remove", tree.registeredPath]'))).toHaveLength(1);
    expect(hits).toEqual([]);
  });
});

// workspaces-2kk9 U3: `--owner <seat>` narrows gc to the trees whose owner marker names the seat (session name or node id). Each marker is
// written here, over whatever a PATH git shim wrote at `worktree add`, so the test owns every tree's ownership.
describe("workspaces-2kk9 U3: rig worktree gc --owner", () => {
  const SEAT = "build-arch@openrig";
  const NODE = "01M8NX6AYH5V8XB1ZQJ356XVAN";
  const mark = (tree: string, text: string): string => {
    const file = path.join(git(tree, "rev-parse", "--path-format=absolute", "--git-dir"), "openrig-owner");
    fs.writeFileSync(file, text);
    return file;
  };
  /** No marker file at all, as for a tree made before the shim or by a shell it does not wrap (one file, never a tree). */
  const unmark = (tree: string): void => {
    const file = path.join(git(tree, "rev-parse", "--path-format=absolute", "--git-dir"), "openrig-owner");
    if (fs.existsSync(file)) fs.unlinkSync(file);
    expect(fs.existsSync(file)).toBe(false);
  };
  const owned = (session: string, node: string): string => `session=${session}\nnode=${node}\ncreated=2026-12-01T00:00:00Z\n`;
  /** Three merged, old trees: the seat's, another seat's, and one with no owner marker file. Each is added after the last merge, so each fast-forwards. */
  function three(f: Fixture): { mine: string; theirs: string; unmarked: string } {
    const made = (name: string): string => {
      const tree = f.add(name);
      f.commit(tree, `${name}.txt`);
      f.mergeToMain(name);
      return tree;
    };
    const t = { mine: made("mine"), theirs: made("theirs"), unmarked: made("unmarked") };
    mark(t.mine, owned(SEAT, "01M8NX6AYH5V8XB1ZQJ356XVAP"));
    mark(t.theirs, owned("build-impl@openrig", NODE));
    unmark(t.unmarked);
    for (const tree of Object.values(t)) f.age(tree);
    return t;
  }

  it("removes only the seat's merged tree; another seat's and an unmarked tree stay on disk and out of the report", async () => {
    const f = makeFixture();
    const t = three(f);
    const res = await gc(["--repo", f.repo, "--merged", "--older-than", "24h", "--owner", SEAT, "--json"]);
    expect(res.exitCode ?? 0).toBe(0);
    expect(res.report?.repos[0]?.worktrees.map((w) => [w.path, w.outcome])).toEqual([[t.mine, "removed"]]);
    expect(res.report?.owner).toBe(SEAT);
    expect([fs.existsSync(t.mine), fs.existsSync(t.theirs), fs.existsSync(t.unmarked)]).toEqual([false, true, true]);
    expect(branchExists(f.repo, "mine")).toBe(true);
  });

  it("--dry-run by node id names the header's scope and lists only that seat's tree", async () => {
    const f = makeFixture();
    const t = three(f);
    const res = await gc(["--repo", f.repo, "--merged", "--older-than", "24h", "--dry-run", "--owner", NODE]);
    expect(res.out.split("\n")[0]).toBe(`rig worktree gc: DRY RUN (nothing removed), only trees whose owner marker names ${NODE}`);
    expect(res.out).toContain(`REMOVE  ${t.theirs} (theirs)`);
    expect(res.out).not.toContain(t.mine);
    expect(res.out).not.toContain(t.unmarked);
    expect(fs.existsSync(t.theirs)).toBe(true);
  });

  it("a seat that owns nothing gets 'no linked worktrees owned by' it, and nothing is removed", async () => {
    const f = makeFixture();
    const t = three(f);
    const res = await gc(["--repo", f.repo, "--merged", "--older-than", "24h", "--owner", "verify-qa@openrig"]);
    expect(res.out).toContain("  no linked worktrees owned by verify-qa@openrig");
    expect(Object.values(t).every((tree) => fs.existsSync(tree))).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)("a marker that cannot be read keeps its tree, with the reason (skipped as root, which reads any mode)", async () => {
    const f = makeFixture();
    const t = three(f);
    const file = mark(t.unmarked, owned(SEAT, "01M8NX6AYH5V8XB1ZQJ356XVAP"));
    fs.chmodSync(file, 0o000);
    try {
      const res = await gc(["--repo", f.repo, "--merged", "--older-than", "24h", "--owner", SEAT, "--json"]);
      expect(verdictOf(res.report, t.unmarked)).toMatchObject({ outcome: "kept" });
      expect(codes(verdictOf(res.report, t.unmarked))).toEqual(["owner-unreadable"]);
      expect(verdictOf(res.report, t.unmarked)?.reasons[0]?.detail).toContain("EACCES");
      expect(fs.existsSync(t.unmarked)).toBe(true);
      expect(verdictOf(res.report, t.mine)?.outcome).toBe("removed");
    } finally {
      fs.chmodSync(file, 0o600);
    }
  });

  it("a tree whose directory is gone is still found by its marker in the admin dir, and is kept", async () => {
    const f = makeFixture();
    const t = three(f);
    fs.renameSync(t.mine, `${t.mine}-moved`);
    const res = await gc(["--repo", f.repo, "--merged", "--older-than", "24h", "--owner", SEAT, "--json"]);
    const v = verdictOf(res.report, t.mine);
    expect(v?.outcome).toBe("kept");
    expect(codes(v)).not.toContain("owner-unreadable");
    expect(res.report?.repos[0]?.worktrees.map((w) => w.path)).toEqual([t.mine]);
  });

  it("--owner with no seat is refused before anything is read: exit 2, nothing removed", async () => {
    const f = makeFixture();
    const t = three(f);
    const res = await gc(["--repo", f.repo, "--merged", "--older-than", "24h", "--owner", " "]);
    expect(res.exitCode).toBe(2);
    expect(res.out).toContain("--owner needs a seat");
    expect(Object.values(t).every((tree) => fs.existsSync(tree))).toBe(true);
  });
});


describe("workspaces-2kk9: gc rechecks owner presence", () => {
  it.each(["colliding aliases", "bound node"] as const)("keeps a private tree for %s until every matching owner is gone", async (scenario) => {
    const f = makeFixture();
    const home = path.join(f.root, "openrig-home");
    fs.mkdirSync(home);
    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_NO_KERNEL", "1");
    vi.stubEnv("OPENRIG_URL", "http://192.0.2.1:7433");
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "fixture-token");
    const daemon = await createDaemon({ dbPath: ":memory:" });
    let server: ServerType | undefined;
    try {
      const rig = daemon.deps.rigRepo.createRig("khm-nits");
      const first = daemon.deps.rigRepo.addNode(rig.id, logicalId("k.l-m.n"), { cwd: f.repo });
      const second = scenario === "colliding aliases"
        ? daemon.deps.rigRepo.addNode(rig.id, logicalId("k-l.m.n"), { cwd: f.repo }) : null;
      for (const node of [first, ...(second ? [second] : [])]) {
        const session = daemon.deps.sessionRegistry.registerSession(node.id, sessionName(`live-${node.id}@khm-nits`));
        forceSessionStatus(daemon.deps.sessionRegistry, session.id, "running");
      }
      if (!second) seedSeatBinding(daemon.deps.sessionRegistry, first.id, { tmuxSession: "bound@khm-nits" });
      const tree = f.add("alias-nit", { detach: true });
      const dir = git(tree, "rev-parse", "--path-format=absolute", "--git-dir");
      fs.writeFileSync(path.join(dir, "openrig-owner"), "session=k-l-m.n@khm-nits\n");
      f.age(tree);
      const port = await new Promise<number>((resolve) => { server = serve({ fetch: daemon.app.fetch, hostname: "127.0.0.1", port: 0 }, (info) => { resolve(info.port); }); });
      fs.writeFileSync(path.join(home, "daemon.json"), JSON.stringify({ pid: process.pid, port, host: "127.0.0.1" }), { mode: 0o600 });
      const check = async () => verdictOf((await gc(["--repo", f.repo, "--merged", "--older-than", "24h", "--owner-gone", "--dry-run", "--json"], null)).report, tree);
      expect(codes(await check())).toContain("owner-present");
      if (second) {
        daemon.deps.rigRepo.deleteNode(first.id);
        expect(codes(await check())).toContain("owner-present");
      }
      daemon.deps.rigRepo.deleteNode((second ?? first).id);
      expect((await check())?.outcome).toBe("would-remove");
      expect(fs.existsSync(tree)).toBe(true);
    } finally {
      if (server) {
        const running = server;
        await new Promise<void>((resolve, reject) => running.close((err) => { if (err) reject(err); else resolve(); }));
      }
      daemon.contextMonitor.stop(); daemon.eventLoopMonitor.stop(); daemon.deps.seatActivityService?.stop(); daemon.db.close();
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it("keeps a private tree owned by a live unbound multi-dot seat's first-dot name", async () => {
    const f = makeFixture();
    const home = path.join(f.root, "openrig-home");
    fs.mkdirSync(home);
    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_NO_KERNEL", "1");
    vi.stubEnv("OPENRIG_URL", "http://192.0.2.1:7433");
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "fixture-token");
    const daemon = await createDaemon({ dbPath: ":memory:" });
    let server: ServerType | undefined;
    try {
      const rig = daemon.deps.rigRepo.createRig("khm-private");
      const node = daemon.deps.rigRepo.addNode(rig.id, logicalId("a.b.c"), { cwd: f.repo });
      daemon.deps.rigRepo.addNode(rig.id, logicalId("a-b.c"), { cwd: f.repo });
      const archivedRig = daemon.deps.rigRepo.createRig("khm-archived");
      daemon.deps.rigRepo.addNode(archivedRig.id, logicalId("s.t.u"), { cwd: f.repo });
      expect(daemon.deps.rigRepo.archiveRig(archivedRig.id)).toBe(true);
      const session = daemon.deps.sessionRegistry.registerSession(node.id, sessionName("a-b-c@khm-private"));
      forceSessionStatus(daemon.deps.sessionRegistry, session.id, "running");
      const tree = f.add("alias-owner", { detach: true });
      const dir = git(tree, "rev-parse", "--path-format=absolute", "--git-dir");
      fs.writeFileSync(path.join(dir, "openrig-owner"), "session=a-b.c@khm-private\n");
      f.age(tree);
      const port = await new Promise<number>((resolve) => { server = serve({ fetch: daemon.app.fetch, hostname: "127.0.0.1", port: 0 }, (info) => { resolve(info.port); }); });
      fs.writeFileSync(path.join(home, "daemon.json"), JSON.stringify({ pid: process.pid, port, host: "127.0.0.1" }), { mode: 0o600 });
      const worktreeSweep = must(daemon.deps.worktreeSweep, "daemon.deps.worktreeSweep");
      const sweep = await worktreeSweep.report({ rigId: rig.id, rigName: "khm-private", seatCwds: [f.repo] });
      const sweepRow = sweep.repos.flatMap((repo) => repo.rows).find((row) => row.path === tree);
      const result = await gc(["--repo", f.repo, "--merged", "--older-than", "24h", "--owner-gone", "--dry-run", "--json"], null);
      const row = verdictOf(result.report, tree);
      const seats = worktreeSweep.existingSeatInventory();
      fs.writeFileSync(path.join(dir, "openrig-owner"), "session=a-b.c@another-rig\n");
      const otherRig = await gc(["--repo", f.repo, "--merged", "--older-than", "24h", "--owner-gone", "--dry-run", "--json"], null);
      console.log("khm1 private result", JSON.stringify({ sweep: sweepRow, gc: row, otherRig: verdictOf(otherRig.report, tree) }));
      expect(sweepRow?.cls).toBe("LIVE");
      expect(codes(row)).toContain("owner-present");
      expect(row?.outcome).toBe("kept");
      expect(seats.sessions).toEqual(expect.arrayContaining(["a-b.c@khm-private", "a-b-c@khm-private", "s-t.u@khm-archived"]));
      expect(seats.sessions).not.toContain("a-b.c@another-rig");
      expect(verdictOf(otherRig.report, tree)?.outcome).toBe("would-remove");
      expect(fs.existsSync(tree)).toBe(true);
    } finally {
      if (server) {
        const running = server;
        await new Promise<void>((resolve, reject) => running.close((err) => { if (err) reject(err); else resolve(); }));
      }
      daemon.contextMonitor.stop(); daemon.eventLoopMonitor.stop(); daemon.deps.seatActivityService?.stop(); daemon.db.close();
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it("uses the recorded private daemon to keep active and archived owners, then permits removal after both are gone", async () => {
    const f = makeFixture();
    const home = path.join(f.root, "openrig-home");
    fs.mkdirSync(home);
    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_NO_KERNEL", "1");
    vi.stubEnv("OPENRIG_URL", "http://192.0.2.1:7433");
    const daemon = await createDaemon({ dbPath: ":memory:" });
    let server: ServerType | undefined;
    try {
      const activeRig = daemon.deps.rigRepo.createRig("active-gc");
      const active = daemon.deps.rigRepo.addNode(activeRig.id, logicalId("build.active"));
      const archivedRig = daemon.deps.rigRepo.createRig("archived-gc");
      const archived = daemon.deps.rigRepo.addNode(archivedRig.id, logicalId("build.archived"));
      expect(daemon.deps.rigRepo.archiveRig(archivedRig.id)).toBe(true);
      const activeTree = f.add("active-owner"), archivedTree = f.add("archived-owner");
      for (const [tree, owner] of [[activeTree, active], [archivedTree, archived]] as const) {
        const dir = git(tree, "rev-parse", "--path-format=absolute", "--git-dir");
        fs.writeFileSync(path.join(dir, "openrig-owner"), `node=${owner.id}\n`);
        f.age(tree);
      }
      const port = await new Promise<number>((resolve) => { server = serve({ fetch: daemon.app.fetch, hostname: "127.0.0.1", port: 0 }, (info) => { resolve(info.port); }); });
      fs.writeFileSync(path.join(home, "daemon.json"), JSON.stringify({ pid: process.pid, port, host: "127.0.0.1" }), { mode: 0o600 });
      const kept = await gc(["--repo", f.repo, "--merged", "--older-than", "24h", "--owner-gone", "--json"], null);
      expect(codes(verdictOf(kept.report, activeTree))).toContain("owner-present");
      expect(codes(verdictOf(kept.report, archivedTree))).toContain("owner-present");
      expect(fs.existsSync(activeTree)).toBe(true);
      expect(fs.existsSync(archivedTree)).toBe(true);
      const lifecycle = must(daemon.deps.rigLifecycleService, "daemon.deps.rigLifecycleService");
      expect((await lifecycle.removeNode(activeRig.id, active.id)).ok).toBe(true);
      expect((await lifecycle.removeNode(archivedRig.id, archived.id)).ok).toBe(true);
      const removed = await gc(["--repo", f.repo, "--merged", "--older-than", "24h", "--owner-gone", "--json"], null);
      expect(verdictOf(removed.report, activeTree)?.outcome).toBe("removed");
      expect(verdictOf(removed.report, archivedTree)?.outcome).toBe("removed");
    } finally {
      if (server) {
        const running = server;
        await new Promise<void>((resolve, reject) => running.close((err) => { if (err) reject(err); else resolve(); }));
      }
      daemon.contextMonitor.stop(); daemon.eventLoopMonitor.stop(); daemon.deps.seatActivityService?.stop(); daemon.db.close();
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it.each((["initial", "recheck"] as const).flatMap((phase) => [false, true].map((json) => ({ phase, json }))))("keeps and reports a hinted $phase inventory refusal when json=$json", async ({ phase, json }) => {
    const f = makeFixture();
    const tree = f.add(`refusal-${phase}-${String(json)}`);
    f.age(tree);
    const hint = "Resolve the owner inventory peer trust.";
    let reads = 0;
    const inventory = worktreeSeatInventory({
      recordedUrl: () => "http://127.0.0.1:1",
      localAddresses: () => [],
      request: () => {
        reads += 1;
        return Promise.resolve(phase === "recheck" && reads === 1
          ? { status: 200, data: { sessions: [], nodeIds: [] } }
          : { status: 403, data: { error: "outside_tailnet", message: "Denied", what_to_do: hint } });
      },
    });
    const args = ["--repo", f.repo, "--merged", "--older-than", "24h", "--owner-gone", ...(json ? ["--json"] : [])];
    const result = await gc(args, inventory);
    expect(reads).toBe(phase === "initial" ? 1 : 2);
    expect(fs.existsSync(tree)).toBe(true);
    if (json) {
      expect(result.exitCode).toBe(1);
      expect(result.report).toMatchObject({ ok: false, error: "outside_tailnet", what_to_do: hint });
      expect(result.err).toContain(`what to do: ${hint}`);
      const verdict = verdictOf(result.report, tree);
      expect(verdict?.outcome).toBe("kept");
      expect(codes(verdict)).toContain("owner-unreadable");
      expect(verdict?.reasons.find((reason) => reason.code === "owner-unreadable")?.detail).toContain(hint);
    } else {
      expect(result.out).toContain("owner-unreadable");
      expect(result.out).toContain(hint);
    }
  });

  it("keeps a private tree when its owner returns after the first check", async () => {
    const f = makeFixture();
    const t = f.add("owner-returned");
    f.age(t);
    let reads = 0;
    const seats: WorktreeSeatInventory = { read: () => Promise.resolve({ ok: true, value: { sessions: ++reads === 1 ? [] : ["fixture@rig"], nodeIds: [] } }) };
    const result = await gc(["--repo", f.repo, "--merged", "--older-than", "24h", "--owner-gone", "--json"], seats);
    expect(verdictOf(result.report, t)?.outcome).toBe("kept");
    expect(codes(verdictOf(result.report, t))).toEqual(["changed-since-check", "owner-present"]);
    expect(reads).toBe(2);
    expect(fs.existsSync(t)).toBe(true);
  });

  it("rereads the marker before removal", async () => {
    const f = makeFixture();
    const t = f.add("owner-changed");
    f.age(t);
    const marker = path.join(git(t, "rev-parse", "--path-format=absolute", "--git-dir"), "openrig-owner");
    let reads = 0;
    const seats: WorktreeSeatInventory = { read: () => {
      reads++;
      if (reads === 1) fs.writeFileSync(marker, "session=returned@rig\n");
      return Promise.resolve({ ok: true, value: { sessions: ["returned@rig"], nodeIds: [] } });
    } };
    const result = await gc(["--repo", f.repo, "--merged", "--older-than", "24h", "--owner-gone", "--json"], seats);
    expect(codes(verdictOf(result.report, t))).toEqual(["changed-since-check", "owner-present"]);
    expect(reads).toBe(2);
    expect(fs.existsSync(t)).toBe(true);
  });

  it("keeps a private tree when the inventory fails at the second check", async () => {
    const f = makeFixture();
    const t = f.add("inventory-failed");
    f.age(t);
    let reads = 0;
    const seats: WorktreeSeatInventory = { read: () => Promise.resolve(++reads === 1
      ? { ok: true, value: { sessions: [], nodeIds: [] } } : { ok: false, error: "inventory unavailable" }) };
    const result = await gc(["--repo", f.repo, "--merged", "--older-than", "24h", "--owner-gone", "--json"], seats);
    expect(codes(verdictOf(result.report, t))).toEqual(["changed-since-check", "owner-unreadable"]);
    expect(fs.existsSync(t)).toBe(true);
  });

  it.each(["missing", "invalid UTF-8", "malformed session"] as const)("keeps a private tree with a %s marker", async (kind) => {
    const f = makeFixture();
    const t = f.add("unverifiable");
    f.age(t);
    const marker = path.join(git(t, "rev-parse", "--path-format=absolute", "--git-dir"), "openrig-owner");
    if (kind === "missing") fs.unlinkSync(marker);
    else fs.writeFileSync(marker, kind === "invalid UTF-8" ? Buffer.from([0x73, 0x65, 0x73, 0x73, 0x69, 0x6f, 0x6e, 0x3d, 0xff, 0x0a]) : "session=@rig\n");
    const result = await gc(["--repo", f.repo, "--merged", "--older-than", "24h", "--owner-gone", "--json"]);
    expect(verdictOf(result.report, t)?.outcome).toBe("kept");
    expect(codes(verdictOf(result.report, t))).toEqual(["owner-unreadable"]);
    expect(fs.existsSync(t)).toBe(true);
  });
});

// workspaces-48op: private repo and daemon only; a live owner's clean tree must survive both removal paths.
describe("workspaces-48op private live-owner reproduction", () => {
  it("keeps a live owner's trees on sweep apply and gc without owner-gone", async () => {
    const f = makeFixture();
    const home = path.join(f.root, "private-home");
    fs.mkdirSync(home);
    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_NO_KERNEL", "1");
    const daemon = await createDaemon({ dbPath: ":memory:" });
    try {
      const rig = daemon.deps.rigRepo.createRig("private-48op");
      const node = daemon.deps.rigRepo.addNode(rig.id, logicalId("build.live"));
      const session = daemon.deps.sessionRegistry.registerSession(node.id, sessionName("build-live@private-48op"));
      forceSessionStatus(daemon.deps.sessionRegistry, session.id, "running");
      const trees = [f.add("sweep-live"), f.add("gc-live"), f.add("control-live")];
      for (const tree of trees) {
        const dir = git(tree, "rev-parse", "--path-format=absolute", "--git-dir");
        fs.writeFileSync(path.join(dir, "openrig-owner"), `node=${node.id}\nsession=build-live@private-48op\n`);
        f.age(tree);
      }
      const seatInventory: WorktreeSeatInventory = { read: async () => {
        const response = await daemon.app.request("/api/worktree/seat-inventory");
        if (response.status !== 200) return { ok: false, error: `HTTP ${String(response.status)}` };
        const value = await response.json() as { sessions: string[]; nodeIds: string[] };
        return { ok: true, value };
      } };
      const inventory = await seatInventory.read();
      expect(inventory.ok && inventory.value.nodeIds.includes(node.id)).toBe(true);
      const cwdProbe = () => Promise.resolve({ cwds: [], unreadable: 0 });
      const control = await gcWorktrees({ repos: [f.repo], seatInventory, olderThanMs: 86400000, apply: true, ownerGone: true, owner: node.id, cwdProbe });
      expect(control.repos[0]?.worktrees.every((v) => v.outcome === "kept" && v.reasons.some((r) => r.code === "owner-present"))).toBe(true);
      const swept = await sweepWorktrees({ repos: [f.repo], seatInventory, olderThanMs: 86400000, apply: true, owner: node.id, cwdProbe });
      const gcTree = f.add("gc-after-sweep");
      const gcDir = git(gcTree, "rev-parse", "--path-format=absolute", "--git-dir");
      fs.writeFileSync(path.join(gcDir, "openrig-owner"), `node=${node.id}\nsession=build-live@private-48op\n`);
      f.age(gcTree);
      const gcResult = await gcWorktrees({ repos: [f.repo], seatInventory, olderThanMs: 86400000, apply: true, ownerGone: false, owner: node.id, cwdProbe });
      console.log("48op private reproduction", JSON.stringify({ sweep: swept.repos[0]?.worktrees.map((v) => v.outcome), gc: gcResult.repos[0]?.worktrees.map((v) => v.outcome), remaining: [...trees, gcTree].map((tree) => fs.existsSync(tree)) }));
      expect([...trees, gcTree].every((tree) => fs.existsSync(tree))).toBe(true);
    } finally {
      daemon.contextMonitor.stop(); daemon.eventLoopMonitor.stop(); daemon.deps.seatActivityService?.stop(); daemon.db.close();
      vi.unstubAllEnvs();
    }
  }, 60_000);
});

describe("workspaces-48op owner presence through the worktree parser", () => {
  const commands = [
    ["sweep apply", ["sweep", "--apply", "--older-than", "24h"]],
    ["gc", ["gc", "--merged", "--older-than", "24h"]],
    ["gc owner-gone", ["gc", "--merged", "--older-than", "24h", "--owner-gone"]],
  ] as const;
  const previews = [
    ["sweep preview", ["sweep", "--older-than", "24h"]],
    ["gc preview", ["gc", "--merged", "--older-than", "24h", "--dry-run"]],
    ["gc owner-gone preview", ["gc", "--merged", "--older-than", "24h", "--owner-gone", "--dry-run"]],
  ] as const;

  async function run(args: readonly string[], repo: string, seatInventory: WorktreeSeatInventory): Promise<Report> {
    const p = createProgram({ worktreeSeatInventory: seatInventory });
    const logs: string[] = [];
    const log = console.log;
    const previousExit = process.exitCode;
    console.log = (...values: unknown[]) => void logs.push(values.join(" "));
    const resetExitCode = (): void => {
      process.exitCode = undefined;
    };
    resetExitCode();
    try {
      await p.parseAsync(["node", "rig", "worktree", ...args, "--repo", repo, "--json"]);
      expect(process.exitCode ?? 0).toBe(0);
      return JSON.parse(logs.join("\n")) as Report;
    } finally {
      console.log = log;
      process.exitCode = previousExit;
    }
  }

  it.each(commands)("%s keeps a live owner and removes an absent owner", async (_name, args) => {
    const f = makeFixture();
    const live = f.add("live-owner");
    const gone = f.add("gone-owner");
    const goneDir = git(gone, "rev-parse", "--path-format=absolute", "--git-dir");
    fs.writeFileSync(path.join(goneDir, "openrig-owner"), "session=departed@rig\n");
    f.age(live); f.age(gone);
    const inventory: WorktreeSeatInventory = { read: () => Promise.resolve({ ok: true, value: { sessions: ["fixture@rig"], nodeIds: [] } }) };
    const report = await run(args, f.repo, inventory);
    expect(verdictOf(report, live)?.outcome).toBe("kept");
    expect(codes(verdictOf(report, live))).toContain("owner-present");
    expect(verdictOf(report, gone)?.outcome).toBe("removed");
    expect([fs.existsSync(live), fs.existsSync(gone)]).toEqual([true, false]);
  });

  it.each(previews)("%s reports a live owner as kept and an absent owner as removable", async (_name, args) => {
    const f = makeFixture();
    const live = f.add("preview-live");
    const gone = f.add("preview-gone");
    fs.writeFileSync(path.join(git(gone, "rev-parse", "--path-format=absolute", "--git-dir"), "openrig-owner"), "session=departed@rig\n");
    f.age(live); f.age(gone);
    const inventory: WorktreeSeatInventory = { read: () => Promise.resolve({ ok: true, value: { sessions: ["fixture@rig"], nodeIds: [] } }) };
    const report = await run(args, f.repo, inventory);
    expect(codes(verdictOf(report, live))).toContain("owner-present");
    expect(verdictOf(report, gone)?.outcome).toBe("would-remove");
    expect([fs.existsSync(live), fs.existsSync(gone)]).toEqual([true, true]);
  });

  it.each(commands)("%s keeps a tree when its owner appears before removal", async (_name, args) => {
    const f = makeFixture();
    const tree = f.add("owner-returned");
    f.age(tree);
    let reads = 0;
    const inventory: WorktreeSeatInventory = { read: () => Promise.resolve({ ok: true, value: { sessions: ++reads === 1 ? [] : ["fixture@rig"], nodeIds: [] } }) };
    const report = await run(args, f.repo, inventory);
    expect(reads).toBe(2);
    expect(verdictOf(report, tree)?.outcome).toBe("kept");
    expect(codes(verdictOf(report, tree))).toContain("owner-present");
    expect(fs.existsSync(tree)).toBe(true);
  });

  it.each(commands)("%s keeps a live owner even with --owner", async (_name, args) => {
    const f = makeFixture();
    const tree = f.add("owner-filtered");
    f.age(tree);
    const inventory: WorktreeSeatInventory = { read: () => Promise.resolve({ ok: true, value: { sessions: ["fixture@rig"], nodeIds: [] } }) };
    const report = await run([...args, "--owner", "fixture@rig"], f.repo, inventory);
    expect(codes(verdictOf(report, tree))).toContain("owner-present");
    expect(fs.existsSync(tree)).toBe(true);
  });

  it.each(commands)("%s rereads a changed owner marker before removal", async (_name, args) => {
    const f = makeFixture();
    const tree = f.add("owner-marker-changed");
    const marker = path.join(git(tree, "rev-parse", "--path-format=absolute", "--git-dir"), "openrig-owner");
    f.age(tree);
    let reads = 0;
    const inventory: WorktreeSeatInventory = { read: () => {
      reads++;
      if (reads === 1) fs.writeFileSync(marker, "session=returned@rig\n");
      return Promise.resolve({ ok: true, value: { sessions: ["returned@rig"], nodeIds: [] } });
    } };
    const report = await run(args, f.repo, inventory);
    expect(reads).toBe(2);
    expect(codes(verdictOf(report, tree))).toContain("owner-present");
    expect(fs.existsSync(tree)).toBe(true);
  });

  it.each(commands)("%s keeps a tree when inventory cannot be read", async (_name, args) => {
    const f = makeFixture();
    const tree = f.add("inventory-unavailable");
    f.age(tree);
    const inventory: WorktreeSeatInventory = { read: () => Promise.resolve({ ok: false, error: "private inventory unavailable" }) };
    const report = await run(args, f.repo, inventory);
    expect(verdictOf(report, tree)?.outcome).toBe("kept");
    expect(codes(verdictOf(report, tree))).toContain("owner-unreadable");
    expect(fs.existsSync(tree)).toBe(true);
  });

  it.each(commands.flatMap(([name, args]) => (["missing", "invalid UTF-8", "malformed session"] as const)
    .map((kind) => [name, kind, args] as const)))("%s keeps a tree whose owner marker is %s", async (_name, kind, args) => {
    const f = makeFixture();
    const tree = f.add("owner-unknown");
    const marker = path.join(git(tree, "rev-parse", "--path-format=absolute", "--git-dir"), "openrig-owner");
    if (kind === "missing") fs.unlinkSync(marker);
    else fs.writeFileSync(marker, kind === "invalid UTF-8" ? Buffer.from([0x73, 0x65, 0x73, 0x73, 0x69, 0x6f, 0x6e, 0x3d, 0xff, 0x0a]) : "session=@rig\n");
    f.age(tree);
    const inventory: WorktreeSeatInventory = { read: () => Promise.resolve({ ok: true, value: { sessions: [], nodeIds: [] } }) };
    const report = await run(args, f.repo, inventory);
    expect(verdictOf(report, tree)?.outcome).toBe("kept");
    expect(codes(verdictOf(report, tree))).toContain("owner-unreadable");
    expect(fs.existsSync(tree)).toBe(true);
  });

  it("keeps a private live node's first-dot alias through every parser route", async () => {
    const f = makeFixture();
    const home = path.join(f.root, "alias-home");
    fs.mkdirSync(home);
    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_NO_KERNEL", "1");
    const daemon = await createDaemon({ dbPath: ":memory:" });
    try {
      const rig = daemon.deps.rigRepo.createRig("alias-private");
      const node = daemon.deps.rigRepo.addNode(rig.id, logicalId("a.b.c"));
      const session = daemon.deps.sessionRegistry.registerSession(node.id, sessionName("a-b-c@alias-private"));
      forceSessionStatus(daemon.deps.sessionRegistry, session.id, "running");
      const tree = f.add("alias-protected");
      fs.writeFileSync(path.join(git(tree, "rev-parse", "--path-format=absolute", "--git-dir"), "openrig-owner"), "session=a-b.c@alias-private\n");
      f.age(tree);
      const inventory: WorktreeSeatInventory = { read: async () => {
        const response = await daemon.app.request("/api/worktree/seat-inventory");
        if (response.status !== 200) return { ok: false, error: `HTTP ${String(response.status)}` };
        return { ok: true, value: await response.json() as { sessions: string[]; nodeIds: string[] } };
      } };
      for (const [, args] of commands) {
        const report = await run(args, f.repo, inventory);
        expect(codes(verdictOf(report, tree))).toContain("owner-present");
        expect(fs.existsSync(tree)).toBe(true);
      }
    } finally {
      daemon.contextMonitor.stop(); daemon.eventLoopMonitor.stop(); daemon.deps.seatActivityService?.stop(); daemon.db.close();
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it.each([
    ["0400 read-only marker (workspaces-0aen)", 0o400],
    ["existing 0600 marker (workspaces-0aen)", 0o600],
  ] as const)("gc reads and removes a tree with %s identically", async (_label, mode) => {
    const f = makeFixture();
    const liveTree = f.add(`live-${mode.toString(8)}`);
    const goneTree = f.add(`gone-${mode.toString(8)}`);
    const liveMarker = path.join(git(liveTree, "rev-parse", "--path-format=absolute", "--git-dir"), "openrig-owner");
    const goneMarker = path.join(git(goneTree, "rev-parse", "--path-format=absolute", "--git-dir"), "openrig-owner");
    fs.writeFileSync(liveMarker, "session=verify-qa@openrig\nnode=01M8NX6AYH5V8XB1ZQJ356XVAN\n");
    fs.chmodSync(liveMarker, mode);
    fs.writeFileSync(goneMarker, "session=departed@openrig\nnode=01M8NVC0FP5Y2G0PZY4K5JV0S0\n");
    fs.chmodSync(goneMarker, mode);
    f.age(liveTree);
    f.age(goneTree);
    const inventory: WorktreeSeatInventory = {
      read: () => Promise.resolve({ ok: true, value: { sessions: ["verify-qa@openrig"], nodeIds: ["01M8NX6AYH5V8XB1ZQJ356XVAN"] } }),
    };

    const dry = await run(["gc", "--merged", "--older-than", "24h", "--owner-gone", "--dry-run"], f.repo, inventory);
    expect(verdictOf(dry, liveTree)?.outcome).toBe("kept");
    expect(codes(verdictOf(dry, liveTree))).toContain("owner-present");
    expect(verdictOf(dry, goneTree)?.outcome).toBe("would-remove");

    const applied = await run(["gc", "--merged", "--older-than", "24h", "--owner-gone"], f.repo, inventory);
    expect(verdictOf(applied, liveTree)?.outcome).toBe("kept");
    expect(fs.existsSync(liveTree)).toBe(true);
    expect(fs.statSync(liveMarker).mode & 0o777).toBe(mode);
    expect(verdictOf(applied, goneTree)?.outcome).toBe("removed");
    expect(fs.existsSync(goneTree)).toBe(false);
    expect(fs.existsSync(goneMarker)).toBe(false);
  });

  it("keeps an unmerged tree with patch-check-failed when git cherry fails (workspaces-39r49 L223)", async () => {
    const f = makeFixture();
    const tree = f.add("cherry-fails");
    f.commit(tree, "unmerged.txt");
    f.age(tree);
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const binDir = path.join(f.root, "fake-bin");
    fs.mkdirSync(binDir);
    const gitShim = path.join(binDir, "git");
    fs.writeFileSync(
      gitShim,
      `#!/bin/sh\nif [ "$1" = "cherry" ]; then\n  echo "fatal: simulated cherry failure" >&2\n  exit 128\nfi\nexec "${realGit}" "$@"\n`,
      { mode: 0o755 },
    );
    const originalPath = process.env["PATH"];
    process.env["PATH"] = `${binDir}${path.delimiter}${originalPath ?? ""}`;
    const inventory: WorktreeSeatInventory = {
      read: () => Promise.resolve({ ok: true, value: { sessions: [], nodeIds: [] } }),
    };
    try {
      const dry = await run(["gc", "--merged", "--older-than", "24h", "--dry-run"], f.repo, inventory);
      const v = verdictOf(dry, tree);
      expect(v?.outcome).toBe("kept");
      expect(codes(v)).toEqual(["not-merged", "patch-check-failed"]);
      expect(fs.existsSync(tree)).toBe(true);
    } finally {
      if (originalPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = originalPath;
    }
  });
});
