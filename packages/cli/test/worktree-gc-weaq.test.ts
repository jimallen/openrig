// workspaces-weaq: end-to-end verification that `openrig.sweepExcludeBranch` excludes matching branches from daemon
// worktree-sweep notices while leaving `rig worktree gc --dry-run` decisions and keep reasons completely unchanged.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { restoreGitFixtureEnv } from "./helpers/restore-git-fixture-env.js";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import { must } from "./helpers/must.js";
import { logicalId } from "../../daemon/src/domain/logical-id.js";
import { escapeSweepField } from "../../daemon/src/domain/worktree-sweep.js";
import { createDaemon } from "../../daemon/src/startup.js";
import { gcWorktrees } from "../src/worktree-gc.js";
import type { WorktreeSeatInventory } from "../src/worktree-seat-inventory.js";

vi.mock("../../daemon/src/adapters/host-process-cwds.js", () => ({
  hostProcessCwds: () => () => Promise.resolve({ ok: true, cwds: [], processes: [] }),
}));

const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [k, v] of Object.entries({
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  })) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => { restoreGitFixtureEnv(savedEnv); });

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: hermeticGitEnv(),
  }).trim();
}

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

const emptyInventory: WorktreeSeatInventory = {
  read: () => Promise.resolve({ ok: true, value: { sessions: [], nodeIds: [] } }),
};

describe("workspaces-weaq: gc dry-run parity with daemon branch exclusion globs", () => {
  it("rig worktree gc --dry-run classes and keep reasons are identical with and without openrig.sweepExcludeBranch while daemon sweep excludes the matching branch", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "weaq-gc-")));
    roots.push(root);
    const origin = path.join(root, "origin.git");
    const repo = path.join(root, "repo");
    git(root, "init", "--bare", "-b", "main", origin);
    git(root, "init", "-b", "main", repo);
    fs.writeFileSync(path.join(repo, "README.md"), "seed\n");
    fs.writeFileSync(path.join(repo, ".gitignore"), ".rig-worktrees/\n.workspaces/\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "seed");
    git(repo, "remote", "add", "origin", origin);
    git(repo, "push", "-u", "origin", "main");
    git(repo, "remote", "set-head", "origin", "main");
    fs.mkdirSync(path.join(repo, ".workspaces", "exec-cos"), { recursive: true });
    fs.mkdirSync(path.join(repo, ".rig-worktrees"), { recursive: true });

    const releaseTree = path.join(repo, ".rig-worktrees", "release-7");
    const featureTree = path.join(repo, ".rig-worktrees", "feature-wip");
    git(repo, "worktree", "add", "-b", "release-7", releaseTree);
    git(repo, "worktree", "add", "-b", "feature-wip", featureTree);
    // Keep releaseTree dirty and featureTree clean+unowned so gc exercises distinct KEEP classes.
    fs.writeFileSync(path.join(releaseTree, "dirty.txt"), "keep\n");

    const runSweep = async () => {
      const daemon = await createDaemon({ dbPath: ":memory:" });
      try {
        const rig = daemon.deps.rigRepo.createRig("weaq-gc-rig");
        daemon.deps.rigRepo.addNode(rig.id, logicalId("exec.cos"), {
          cwd: path.join(repo, ".workspaces", "exec-cos"),
          role: "chief-of-staff",
        });
        return await must(daemon.deps.worktreeSweep, "daemon.deps.worktreeSweep").sweepAndFile(rig.id, "seat launch");
      } finally {
        daemon.eventLoopMonitor.stop();
        daemon.contextMonitor.stop();
        daemon.db.close();
      }
    };

    const runGcDryRun = async () => gcWorktrees({
      seatInventory: emptyInventory,
      repos: [repo],
      olderThanMs: 24 * 60 * 60 * 1000,
      apply: false,
      cwdProbe: () => Promise.resolve({ cwds: [], unreadable: 0 }),
      now: () => Date.UTC(2026, 11, 9, 8, 0, 0),
    });

    // Without config: sweep lists both trees; capture gc dry-run baseline.
    const sweepWithout = await runSweep();
    const gcWithout = await runGcDryRun();
    expect(sweepWithout.filed).toBe(true);
    expect(sweepWithout.rendered?.listed).toBe(2);
    expect(sweepWithout.rendered?.body).toContain(escapeSweepField(releaseTree));
    expect(sweepWithout.rendered?.body).toContain(escapeSweepField(featureTree));
    expect(gcWithout.repos).toHaveLength(1);
    const repoWithout = must(gcWithout.repos[0], "gcWithout repo");
    expect(repoWithout.worktrees).toHaveLength(2);

    // With config: sweep excludes `release-7` and reports 1 excluded; gc dry-run verdicts are identical.
    git(repo, "config", "--local", "--add", "openrig.sweepExcludeBranch", "release-*");
    const sweepWith = await runSweep();
    const gcWith = await runGcDryRun();

    expect(sweepWith.filed).toBe(true);
    expect(sweepWith.rendered?.listed).toBe(1);
    expect(sweepWith.rendered?.body).not.toContain(escapeSweepField(releaseTree));
    expect(sweepWith.rendered?.body).toContain(escapeSweepField(featureTree));
    expect(sweepWith.rendered?.summary).toContain("1 excluded by branch glob (release-*: 1)");
    expect(sweepWith.rendered?.body).toContain("1 excluded by branch glob (release-*: 1)");
    expect(must(gcWith.repos[0], "gcWith repo").worktrees).toEqual(repoWithout.worktrees);
  });
});
