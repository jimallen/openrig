// workspaces-hsx5w: Linux hides the working directory of some processes of this very user (a live Codex). Such a process may stand in any
// tree, so neither the merged-tree cleanup nor the sweep run with --apply removes one while it lives. Real repositories in private folders;
// the process survey is always handed in, never read from the host.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gcWorktrees } from "../src/worktree-gc.js";
import { sweepWorktrees, type CwdProbeResult } from "../src/worktree-sweep.js";
import type { WorktreeSeatInventory } from "../src/worktree-seat-inventory.js";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import { must } from "./helpers/must.js";
import { restoreGitFixtureEnv } from "./helpers/restore-git-fixture-env.js";

const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"]) {
    savedEnv[k] = process.env[k];
    process.env[k] = "/dev/null";
  }
});
afterAll(() => { restoreGitFixtureEnv(savedEnv); });

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

const FIXED = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "core.hooksPath=/dev/null"];
const run = (cwd: string, ...args: string[]): string =>
  execFileSync("git", [...FIXED, ...args], { env: hermeticGitEnv(), cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A repository with one merged, clean tree whose owner seat is gone. */
function mergedTree(): { repo: string; tree: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hsx5w-")));
  roots.push(root);
  const repo = path.join(root, "repo");
  const tree = path.join(repo, ".rig-worktrees", "done");
  run(root, "init", "-b", "main", repo);
  fs.writeFileSync(path.join(repo, ".gitignore"), ".rig-worktrees/\n");
  run(repo, "add", ".");
  run(repo, "commit", "-m", "seed");
  run(repo, "worktree", "add", "-b", "done", tree);
  fs.writeFileSync(path.join(run(tree, "rev-parse", "--path-format=absolute", "--git-dir"), "openrig-owner"), "session=gone@rig\n");
  return { repo, tree };
}

const seatInventory: WorktreeSeatInventory = { read: () => Promise.resolve({ ok: true, value: { sessions: [], nodeIds: [] } }) };
const later = (): number => Date.now() + 10 * 86_400_000;
const CODEX: CwdProbeResult = { cwds: ["/elsewhere"], unreadable: 1, unplaced: [{ pid: 4242, command: "codex" }] };

const remove = {
  gc: (repo: string, survey: CwdProbeResult) =>
    gcWorktrees({ repos: [repo], into: "main", seatInventory, olderThanMs: 0, apply: true, now: later, cwdProbe: () => Promise.resolve(survey) }),
  "sweep --apply": (repo: string, survey: CwdProbeResult) =>
    sweepWorktrees({ repos: [repo], into: "main", seatInventory, olderThanMs: 0, apply: true, now: later, cwdProbe: () => Promise.resolve(survey) }),
};

describe.each(["gc", "sweep --apply"] as const)("%s and a process of this user whose working directory is hidden", (command) => {
  const only = async (repo: string, survey: CwdProbeResult) => must(must((await remove[command](repo, survey)).repos[0]).worktrees[0]);

  it("keeps the tree while it lives and names it", async () => {
    const { repo, tree } = mergedTree();
    const verdict = await only(repo, CODEX);
    expect(fs.existsSync(tree)).toBe(true);
    expect(verdict.outcome).toBe("kept");
    expect(verdict.reasons).toEqual([{ code: "in-use-unknown", detail: expect.stringContaining("pid 4242 codex") as string }]);
  });
  it("keeps the tree when the processes of this user could not all be inspected", async () => {
    const { repo, tree } = mergedTree();
    const verdict = await only(repo, { cwds: ["/elsewhere"], unreadable: 1, processDetailsError: "EIO" });
    expect(fs.existsSync(tree)).toBe(true);
    expect(verdict.reasons.map((r) => r.code)).toEqual(["in-use-unknown"]);
  });
  it("removes the tree while a Codex seat runs that was launched elsewhere, and keeps it when it was launched inside", async () => {
    const { repo, tree } = mergedTree();
    const seat = (launchCwd: string): CwdProbeResult => ({ ...CODEX, processDetailsError: "EACCES", unplaced: [{ pid: 4242, command: "codex", launchCwd }] });
    expect((await only(repo, seat(path.join(tree, "packages")))).outcome).toBe("kept");
    expect(fs.existsSync(tree)).toBe(true);
    expect((await only(repo, seat(repo))).outcome).toBe("removed");
    expect(fs.existsSync(tree)).toBe(false);
  });
  it("control: removes the same tree when only other users have hidden ones", async () => {
    const { repo, tree } = mergedTree();
    expect((await only(repo, { cwds: ["/elsewhere"], unreadable: 7 })).outcome).toBe("removed");
    expect(fs.existsSync(tree)).toBe(false);
  });
});
