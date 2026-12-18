import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
// workspaces-o2ic U2: the composition root wires the worktree sweep to the real rig repository, sessions, event bus, queue and adapters
// (startup.ts). A real daemon on an in-memory database, one rig whose seat works in a temp repo with a dirty worktree: one sweep files one
// notice into the real queue, and a seat launch on the real event bus reaches the sweep as a request for that rig.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requiredFixturePid } from "./helpers/required-fixture-pid.js";
import { logicalId } from "../src/domain/logical-id.js";
import { escapeSweepField, type ProcessCwds } from "../src/domain/worktree-sweep.js";
import { createDaemon } from "../src/startup.js";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut, censusTimeout } from "./helpers/wait-timeout.js";
import { must } from "./helpers/must.js";

// workspaces-9c17j: keep the Linux surviving-child test on the real host process reader (/proc), while isolating
// wiring tests that do not spawn a worktree process from ambient host process-table churn (e.g. macOS lsof
// transiently returning UNREADABLE on one sweep and DIRTY on the next).
let processCwdsOverride: (() => Promise<ProcessCwds>) | null = null;
const hostProcessCwdsCalls: Parameters<typeof import("../src/adapters/host-process-cwds.js").hostProcessCwds>[] = [];
vi.mock("../src/adapters/host-process-cwds.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/adapters/host-process-cwds.js")>();
  return {
    ...actual,
    hostProcessCwds: (...args: Parameters<typeof actual.hostProcessCwds>) => {
      hostProcessCwdsCalls.push(args);
      const real = actual.hostProcessCwds(...args);
      return () => (processCwdsOverride ? processCwdsOverride() : real());
    },
  };
});

// workspaces-8or4: this census costs 10.0 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(10_000) });

// Real-process wiring rows spawn git, createDaemon, ps/proc scans, and (in rows 1-2) a live node child
// whose waitBound(10_000) stretches up to 4x under load. Scale the Vitest row ceiling by MAX_LOAD_SCALE
// matching delivery-review / wait-timeout convention so host load never causes spurious 20 s timeouts.
const WIRING_ROW_TIMEOUT_MS = 20_000 * MAX_LOAD_SCALE;

const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd, encoding: "utf8", env: { ...hermeticGitEnv(), ...GIT_ENV },
  });
}

const noTarget = (repo: string): string => escapeSweepField("none runnable: the repo has no origin/HEAD and OpenRig records no integration branch, so no merge target can be named; "
  + `add --into <branch> to "rig worktree gc --repo ${repo} --merged --older-than 24h --dry-run"`);

beforeEach(() => {
  processCwdsOverride = null;
  hostProcessCwdsCalls.length = 0;
  for (const [k, v] of Object.entries(GIT_ENV)) vi.stubEnv(k, v);
});
afterEach(() => {
  processCwdsOverride = null;
  hostProcessCwdsCalls.length = 0;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("worktree sweep wiring (startup.ts)", () => {
  it.skipIf(process.platform !== "linux").each([true, false])("reports a removed seat's surviving child with owner marker=%s", async (marked) => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "7ph1-private-")));
    let child: ReturnType<typeof spawn> | undefined;
    let daemon: Awaited<ReturnType<typeof createDaemon>> | undefined;
    try {
      const repoDir = path.join(root, "repo");
      mkdirSync(repoDir);
      git(repoDir, "init", "-q", "-b", "main");
      git(repoDir, "commit", "-q", "--allow-empty", "-m", "one");
      const tree = path.join(repoDir, ".rig-worktrees", "removed");
      git(repoDir, "worktree", "add", "-q", "--detach", tree);
      daemon = await createDaemon({ dbPath: ":memory:" });
      const { deps } = daemon;
      const rig = deps.rigRepo.createRig("7ph1-private");
      const node = deps.rigRepo.addNode(rig.id, logicalId("build.removed"), { cwd: tree });
      deps.rigRepo.addNode(rig.id, logicalId("build.remaining"), { cwd: repoDir });
      const gitDir = git(tree, "rev-parse", "--path-format=absolute", "--git-dir").trim();
      if (marked) writeFileSync(path.join(gitDir, "openrig-owner"), `node=${node.id}\nsession=build-removed@7ph1-private\n`);
      child = spawn(process.execPath, ["-e", "process.stdout.write(require('node:fs').readFileSync('/proc/self/comm', 'utf8')); setTimeout(() => {}, 60000)", "--", "--token=fixture-not-a-secret"], { cwd: tree, stdio: ["ignore", "pipe", "ignore"] });
      const childPid = requiredFixturePid(child.pid, "fixture child did not start");
      let childCommand = "";
      must(child.stdout).setEncoding("utf8");
      must(child.stdout).on("data", (text: string) => { childCommand += text; });
      // workspaces-ikmp6: waitBound uses 1.00x below load 20; spawning `node -e` hit 2,456 ms (81.9% of 3,000 ms)
      // in g87 at load 13.92. 10,000 ms base gives 4x low-load headroom (<= 40 s at 4x vs 80 s row ceiling).
      const ready = waitBound(10_000);
      while (!childCommand.includes("\n")) {
        if (child.exitCode !== null || child.signalCode !== null || ready.expired()) throw waitTimedOut("child did not report its process name", ready);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      childCommand = childCommand.trim();
      expect(childCommand).not.toBe("");
      expect(readFileSync(`/proc/${String(childPid)}/cmdline`, "utf8")).toContain("fixture-not-a-secret");
      const result = await must(deps.rigLifecycleService).removeNode(rig.id, node.id);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error);
      expect(result.warnings?.join("\n")).toContain(`pid ${String(childPid)} parent ${String(process.pid)}`);
      expect(result.warnings?.join("\n")).toContain(`stop: kill ${String(childPid)}`);
      const swept = await must(deps.worktreeSweep).sweepAndFile(rig.id, "private test");
      expect(swept.rendered?.body).toContain(`pid ${String(childPid)} parent ${String(process.pid)}`);
      expect(swept.rendered?.body).toContain(`cwd ${escapeSweepField(tree)}`);
      expect(swept.rendered?.body).toContain(`command ${escapeSweepField(childCommand)};`);
      expect(swept.rendered?.body).not.toContain("fixture-not-a-secret");
      expect(result.warnings?.join("\n")).not.toContain("fixture-not-a-secret");
      expect(child.exitCode).toBeNull();
    } finally {
      if (child?.exitCode === null) {
        child.kill("SIGTERM");
        await new Promise<void>((resolve) => must(child).once("exit", () => { resolve(); }));
      }
      daemon?.eventLoopMonitor.stop();
      daemon?.contextMonitor.stop();
      daemon?.db.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, WIRING_ROW_TIMEOUT_MS);
  it("a sweep of a rig reads its seat's repo and files one notice to human@kernel (no Chief of Staff); a seat launch requests a sweep", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "o2ic-wire-")));
    let daemon: Awaited<ReturnType<typeof createDaemon>> | undefined;
    try {
      // Explicit empty process snapshot: no process lives in this fixture's worktree, so ambient host
      // process-table churn must not flip UNREADABLE <-> DIRTY between consecutive sweeps (workspaces-9c17j).
      processCwdsOverride = () => Promise.resolve({ ok: true, cwds: [] });
      const repoDir = path.join(root, "repo");
      mkdirSync(path.join(repoDir, ".workspaces", "build-impl"), { recursive: true });
      git(repoDir, "init", "-q", "-b", "main");
      git(repoDir, "commit", "-q", "--allow-empty", "-m", "one");
      const tree = path.join(repoDir, ".rig-worktrees", "left-behind");
      git(repoDir, "worktree", "add", "-q", "--detach", tree);
      writeFileSync(path.join(tree, "scratch.txt"), "x");

      daemon = await createDaemon({ dbPath: ":memory:" });
      expect(hostProcessCwdsCalls.length).toBeGreaterThanOrEqual(1);
      expect(typeof hostProcessCwdsCalls[0]?.[1]?.openrigRootPids).toBe("function");
      const { deps } = daemon;
      const sweep = must(deps.worktreeSweep);
      expect(sweep).toBeDefined();
      const rig = deps.rigRepo.createRig("o2ic-wire");
      const node = deps.rigRepo.addNode(rig.id, logicalId("build.impl"), { cwd: path.join(repoDir, ".workspaces", "build-impl") });

      const out = await sweep.sweepAndFile(rig.id, "a test");
      expect(out).toMatchObject({ filed: true });
      const queue = deps.queueRepo;
      expect(queue).toBeDefined();
      const items = must(queue).list().filter((q) => q.sourceSession === "daemon@kernel" && (q.tags ?? []).includes("worktree-sweep"));
      expect(items).toHaveLength(1);
      expect(must(items[0]).destinationSession).toBe("human@kernel");
      expect(must(items[0]).body).not.toContain("the process table could not be read");
      expect(must(items[0]).body).toContain(`${escapeSweepField(tree)} | unknown | DIRTY | 1 changed or untracked path(s) | ${noTarget(repoDir)}`);
      expect(must(items[0]).body).toContain("Sent to human@kernel: the rig has no Chief of Staff");
      // The same leftovers again: nothing new is filed.
      expect(await sweep.sweepAndFile(rig.id, "a test")).toMatchObject({ filed: false, reason: "same as the last notice" });

      const request = vi.spyOn(sweep, "request");
      sweep.start();
      try {
        deps.eventBus.emit({ type: "node.launched", rigId: rig.id, nodeId: node.id, logicalId: node.logicalId, sessionName: "build-impl@o2ic-wire" });
        expect(request).toHaveBeenCalledWith(rig.id, "seat launch", []);
      } finally {
        sweep.stop();
      }
    } finally {
      daemon?.eventLoopMonitor.stop();
      daemon?.contextMonitor.stop();
      daemon?.db.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, WIRING_ROW_TIMEOUT_MS);

  it("an UNREADABLE -> DIRTY process-table transition re-files honestly, and the ledger deduplicates once the snapshot stabilizes", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "9c17j-flip-")));
    let daemon: Awaited<ReturnType<typeof createDaemon>> | undefined;
    try {
      let sweepCalls = 0;
      processCwdsOverride = () => {
        sweepCalls += 1;
        if (sweepCalls === 1) {
          return Promise.resolve({
            ok: false,
            reason: "lsof gave no cwd for 1 running process(es) of this uid (pid 99999): transient host process",
          });
        }
        return Promise.resolve({ ok: true, cwds: [] });
      };
      const repoDir = path.join(root, "repo");
      mkdirSync(path.join(repoDir, ".workspaces", "build-impl"), { recursive: true });
      git(repoDir, "init", "-q", "-b", "main");
      git(repoDir, "commit", "-q", "--allow-empty", "-m", "one");
      const tree = path.join(repoDir, ".rig-worktrees", "left-behind");
      git(repoDir, "worktree", "add", "-q", "--detach", tree);
      writeFileSync(path.join(tree, "scratch.txt"), "x");

      daemon = await createDaemon({ dbPath: ":memory:" });
      const { deps } = daemon;
      const sweep = must(deps.worktreeSweep);
      const rig = deps.rigRepo.createRig("9c17j-flip");
      deps.rigRepo.addNode(rig.id, logicalId("build.impl"), { cwd: path.join(repoDir, ".workspaces", "build-impl") });

      const first = await sweep.sweepAndFile(rig.id, "a test");
      expect(first).toMatchObject({ filed: true, reason: "filed" });
      expect(first.rendered?.body).toContain("the process table could not be read");
      expect(first.rendered?.body).toContain(`${escapeSweepField(tree)} | unknown | UNREADABLE |`);

      // When the process table recovers on the next sweep, the fingerprint changes (UNREADABLE -> DIRTY) and re-files honestly.
      const second = await sweep.sweepAndFile(rig.id, "a test");
      expect(second).toMatchObject({ filed: true, reason: "filed" });
      expect(second.rendered?.body).not.toContain("the process table could not be read");
      expect(second.rendered?.body).toContain(`${escapeSweepField(tree)} | unknown | DIRTY | 1 changed or untracked path(s) | ${noTarget(repoDir)}`);

      // With the process snapshot stable, the third sweep matches the ledger and files nothing.
      const third = await sweep.sweepAndFile(rig.id, "a test");
      expect(third).toMatchObject({ filed: false, reason: "same as the last notice" });

      const items = must(deps.queueRepo).list().filter((q) => q.sourceSession === "daemon@kernel" && (q.tags ?? []).includes("worktree-sweep"));
      expect(items).toHaveLength(2);
    } finally {
      daemon?.eventLoopMonitor.stop();
      daemon?.contextMonitor.stop();
      daemon?.db.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, WIRING_ROW_TIMEOUT_MS);

  // workspaces-2kk9 U1 (verify-qa F1): the rig's other seat works in another repo, so after the removal the rig lists no cwd in this one; the
  // removal's event carries the removed seat's cwd to the sweep, and the notice still names its tree. The control is the defect: a sweep of the
  // rig alone, without that cwd, does not reach the repo.
  it("removing the only seat in its repo: the removal requests a sweep carrying its cwd, and that sweep names the tree it left", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "2kk9-only-")));
    let daemon: Awaited<ReturnType<typeof createDaemon>> | undefined;
    try {
      processCwdsOverride = () => Promise.resolve({ ok: true, cwds: [] });
      const only = path.join(root, "only");
      const other = path.join(root, "other");
      for (const dir of [only, other]) {
        mkdirSync(path.join(dir, ".workspaces", "seat"), { recursive: true });
        git(dir, "init", "-q", "-b", "main");
        git(dir, "commit", "-q", "--allow-empty", "-m", "one");
      }
      const tree = path.join(only, ".rig-worktrees", "left");
      git(only, "worktree", "add", "-q", "--detach", tree);
      writeFileSync(path.join(tree, "scratch.txt"), "x");
      const seatCwd = path.join(only, ".workspaces", "seat");

      daemon = await createDaemon({ dbPath: ":memory:" });
      const { deps } = daemon;
      const sweep = must(deps.worktreeSweep);
      const rig = deps.rigRepo.createRig("2kk9-only");
      const node = deps.rigRepo.addNode(rig.id, logicalId("dev.only"), { cwd: seatCwd });
      deps.rigRepo.addNode(rig.id, logicalId("dev.other"), { cwd: path.join(other, ".workspaces", "seat") });
      const request = vi.spyOn(sweep, "request").mockImplementation(() => undefined);
      sweep.start();
      try {
        const result = await must(deps.rigLifecycleService).removeNode(rig.id, node.id);
        expect(result.ok).toBe(true);
        expect(request.mock.calls.filter((c) => c[1] === "seat removed")).toEqual([[rig.id, "seat removed", [seatCwd]]]);
      } finally {
        sweep.stop();
      }
      const carried = await sweep.sweepAndFile(rig.id, "seat removed", [seatCwd]);
      expect(carried.rendered?.body).toContain(`${escapeSweepField(tree)} | unknown |`);
      const without = await must(deps.worktreeSweep).report({ rigId: rig.id, rigName: "2kk9-only", seatCwds: [path.join(other, ".workspaces", "seat")] });
      expect(without.repos.map((r) => r.repo.mainWorktree)).toEqual([other]);
    } finally {
      daemon?.eventLoopMonitor.stop();
      daemon?.contextMonitor.stop();
      daemon?.db.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, WIRING_ROW_TIMEOUT_MS);

  it("an rsi build tree (openrig-deploy: worktree add --detach $HOME/.openrig/rsi/build/<sha> <sha>, then npm ci and a build in it) is OUTSIDE, listed with z3's dry run, and left as it was", async () => {
    const home = realpathSync(mkdtempSync(path.join(tmpdir(), "o2ic-rsi-")));
    let daemon: Awaited<ReturnType<typeof createDaemon>> | undefined;
    try {
      processCwdsOverride = () => Promise.resolve({ ok: true, cwds: [] });
      const repoDir = path.join(home, "Code", "openrig");
      mkdirSync(path.join(repoDir, ".workspaces", "verify-ops"), { recursive: true });
      git(repoDir, "init", "-q", "-b", "main");
      writeFileSync(path.join(repoDir, ".gitignore"), "node_modules/\ndist/\n");
      git(repoDir, "add", ".gitignore");
      git(repoDir, "commit", "-q", "-m", "one");
      const sha = git(repoDir, "rev-parse", "HEAD").trim();
      const build = path.join(home, ".openrig", "rsi", "build", sha);
      git(repoDir, "worktree", "add", "-q", "--detach", build, sha);
      // what npm ci and the package build leave behind: ignored, so not dirty
      mkdirSync(path.join(build, "node_modules", "x"), { recursive: true });
      writeFileSync(path.join(build, "node_modules", "x", "package.json"), "{}");
      mkdirSync(path.join(build, "dist"));
      writeFileSync(path.join(build, "dist", "index.js"), "");
      const before = git(repoDir, "worktree", "list", "--porcelain");

      daemon = await createDaemon({ dbPath: ":memory:" });
      const { deps } = daemon;
      const rig = deps.rigRepo.createRig("o2ic-rsi");
      deps.rigRepo.addNode(rig.id, logicalId("verify.ops"), { cwd: path.join(repoDir, ".workspaces", "verify-ops") });
      const out = await must(deps.worktreeSweep).sweepAndFile(rig.id, "a test");
      expect(out.filed).toBe(true);
      // Pin the formatter's default cap as well as using it for the dynamic path.
      expect(escapeSweepField("x".repeat(241))).toBe(`${"x".repeat(239)}…`);
      const rows = must(out.rendered).body.split("\n").filter((l) => l.includes(" | unknown | OUTSIDE |"));
      expect(rows).toEqual([`${escapeSweepField(build)} | unknown | OUTSIDE | registered outside .rig-worktrees; the sweep never removes it | ${noTarget(repoDir)}`]);
      expect(git(repoDir, "worktree", "list", "--porcelain")).toBe(before);
      expect(git(build, "status", "--porcelain", "--ignored").split("\n").filter(Boolean).sort()).toEqual(["!! dist/", "!! node_modules/"]);
    } finally {
      daemon?.eventLoopMonitor.stop();
      daemon?.contextMonitor.stop();
      daemon?.db.close();
      rmSync(home, { recursive: true, force: true });
    }
  }, WIRING_ROW_TIMEOUT_MS);
});
