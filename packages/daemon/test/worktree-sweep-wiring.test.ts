// workspaces-o2ic U2: the composition root wires the worktree sweep to the real rig repository, sessions, event bus, queue and adapters
// (startup.ts). A real daemon on an in-memory database, one rig whose seat works in a temp repo with a dirty worktree: one sweep files one
// notice into the real queue, and a seat launch on the real event bus reaches the sweep as a request for that rig.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logicalId } from "../src/domain/logical-id.js";
import { createDaemon } from "../src/startup.js";

const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd, encoding: "utf8", env: { ...process.env, ...GIT_ENV },
  });
}

beforeEach(() => {
  for (const [k, v] of Object.entries(GIT_ENV)) vi.stubEnv(k, v);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("worktree sweep wiring (startup.ts)", () => {
  it.skipIf(process.platform !== "linux").each([true, false])("reports a removed seat's surviving child with owner marker=%s", async (marked) => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "7ph1-private-")));
    let child: ReturnType<typeof spawn> | undefined;
    try {
      const repoDir = path.join(root, "repo");
      mkdirSync(repoDir);
      git(repoDir, "init", "-q", "-b", "main");
      git(repoDir, "commit", "-q", "--allow-empty", "-m", "one");
      const tree = path.join(repoDir, ".rig-worktrees", "removed");
      git(repoDir, "worktree", "add", "-q", "--detach", tree);
      const { deps } = await createDaemon({ dbPath: ":memory:" });
      const rig = deps.rigRepo.createRig("7ph1-private");
      const node = deps.rigRepo.addNode(rig.id, logicalId("build.removed"), { cwd: tree });
      deps.rigRepo.addNode(rig.id, logicalId("build.remaining"), { cwd: repoDir });
      const gitDir = git(tree, "rev-parse", "--path-format=absolute", "--git-dir").trim();
      if (marked) writeFileSync(path.join(gitDir, "openrig-owner"), `node=${node.id}\nsession=build-removed@7ph1-private\n`);
      child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", "--", "--token=fixture-not-a-secret"], { cwd: tree, stdio: "ignore" });
      await new Promise<void>((resolve, reject) => { child!.once("spawn", resolve); child!.once("error", reject); });
      const result = await deps.rigLifecycleService!.removeNode(rig.id, node.id);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error);
      expect(result.warnings?.join("\n")).toContain(`pid ${child.pid} parent ${process.pid}`);
      expect(result.warnings?.join("\n")).toContain(`stop: kill ${child.pid}`);
      const swept = await deps.worktreeSweep!.sweepAndFile(rig.id, "private test");
      expect(swept.rendered?.body).toContain(`pid ${child.pid} parent ${process.pid}`);
      expect(swept.rendered?.body).toContain(`cwd ${tree}`);
      expect(swept.rendered?.body).toContain(`command ${path.basename(process.execPath)};`);
      expect(swept.rendered?.body).not.toContain("fixture-not-a-secret");
      expect(result.warnings?.join("\n")).not.toContain("fixture-not-a-secret");
      expect(child.exitCode).toBeNull();
    } finally {
      if (child && child.exitCode === null) {
        child.kill("SIGTERM");
        await new Promise<void>((resolve) => child!.once("exit", () => resolve()));
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("a sweep of a rig reads its seat's repo and files one notice to human@kernel (no Chief of Staff); a seat launch requests a sweep", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "o2ic-wire-")));
    try {
      const repoDir = path.join(root, "repo");
      mkdirSync(path.join(repoDir, ".workspaces", "build-impl"), { recursive: true });
      git(repoDir, "init", "-q", "-b", "main");
      git(repoDir, "commit", "-q", "--allow-empty", "-m", "one");
      const tree = path.join(repoDir, ".rig-worktrees", "left-behind");
      git(repoDir, "worktree", "add", "-q", "--detach", tree);
      writeFileSync(path.join(tree, "scratch.txt"), "x");

      const { deps } = await createDaemon({ dbPath: ":memory:" });
      const sweep = deps.worktreeSweep!;
      expect(sweep).toBeDefined();
      const rig = deps.rigRepo.createRig("o2ic-wire");
      const node = deps.rigRepo.addNode(rig.id, logicalId("build.impl"), { cwd: path.join(repoDir, ".workspaces", "build-impl") });

      const out = await sweep.sweepAndFile(rig.id, "a test");
      expect(out).toMatchObject({ filed: true });
      const queue = deps.queueRepo;
      expect(queue).toBeDefined();
      const items = queue!.list().filter((q) => q.sourceSession === "daemon@kernel" && (q.tags ?? []).includes("worktree-sweep"));
      expect(items).toHaveLength(1);
      expect(items[0]!.destinationSession).toBe("human@kernel");
      if (items[0]!.body.includes("the process table could not be read")) {
        expect(items[0]!.body).toContain(`${tree} | unknown | UNREADABLE |`);
      } else {
        expect(items[0]!.body).toContain(`${tree} | unknown | DIRTY | 1 changed or untracked path(s) | rig worktree sweep --repo ${repoDir}`);
      }
      expect(items[0]!.body).toContain("Sent to human@kernel: the rig has no Chief of Staff");
      // The same leftovers again: nothing new is filed.
      expect(await sweep.sweepAndFile(rig.id, "a test")).toMatchObject({ filed: false, reason: "same as the last notice" });

      const request = vi.spyOn(sweep, "request");
      sweep.start();
      try {
        deps.eventBus.emit({ type: "node.launched", rigId: rig.id, nodeId: node.id, logicalId: node.logicalId, sessionName: "build-impl@o2ic-wire" });
        expect(request).toHaveBeenCalledWith(rig.id, "seat launch");
      } finally {
        sweep.stop();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("an rsi build tree (openrig-deploy: worktree add --detach $HOME/.openrig/rsi/build/<sha> <sha>, then npm ci and a build in it) is OUTSIDE, listed with z3's dry run, and left as it was", async () => {
    const home = realpathSync(mkdtempSync(path.join(tmpdir(), "o2ic-rsi-")));
    try {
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

      const { deps } = await createDaemon({ dbPath: ":memory:" });
      const rig = deps.rigRepo.createRig("o2ic-rsi");
      deps.rigRepo.addNode(rig.id, logicalId("verify.ops"), { cwd: path.join(repoDir, ".workspaces", "verify-ops") });
      const out = await deps.worktreeSweep!.sweepAndFile(rig.id, "a test");
      expect(out.filed).toBe(true);
      const rows = out.rendered!.body.split("\n").filter((l) => l.startsWith(home));
      expect(rows).toEqual([`${build} | unknown | OUTSIDE | registered outside .rig-worktrees; the sweep never removes it | rig worktree sweep --repo ${repoDir}`]);
      expect(git(repoDir, "worktree", "list", "--porcelain")).toBe(before);
      expect(git(build, "status", "--porcelain", "--ignored").split("\n").filter(Boolean).sort()).toEqual(["!! dist/", "!! node_modules/"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
