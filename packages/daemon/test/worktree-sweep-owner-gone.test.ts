import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { createDaemon } from "../src/startup.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";

// The private daemon uses an explicit empty process snapshot; the host process
// table is outside this fixture and must not determine its verdict.
vi.mock("../src/adapters/host-process-cwds.js", () => ({ hostProcessCwds: () => async () => ({ ok: true, cwds: [] }) }));

const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd, encoding: "utf8", env: { ...process.env, ...GIT_ENV },
  });
}
beforeEach(() => { for (const [k, v] of Object.entries(GIT_ENV)) vi.stubEnv(k, v); });
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("worktree sweep: owner removed", () => {
  it("reports only a removed owner's clean, merged and otherwise removable tree as safe", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "2kk9-owner-")));
    try {
      git(root, "init", "-q", "-b", "main");
      writeFileSync(path.join(root, ".gitignore"), ".env\n");
      git(root, "add", ".gitignore");
      git(root, "commit", "-q", "-m", "base");
      git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
      git(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      const wt = (name: string) => path.join(root, ".rig-worktrees", name);
      for (const name of ["gone-merged", "live", "stopped", "dirty", "unmerged", "ignored-secret"]) git(root, "worktree", "add", "-q", "--detach", wt(name));
      writeFileSync(path.join(wt("dirty"), "change"), "untracked");
      writeFileSync(path.join(wt("ignored-secret"), ".env"), "fixture-not-a-secret");
      git(wt("unmerged"), "commit", "-q", "--allow-empty", "-m", "not merged");
      const { deps } = await createDaemon({ dbPath: ":memory:" });
      const rig = deps.rigRepo.createRig("sweep-private");
      const gone = deps.rigRepo.addNode(rig.id, logicalId("build.gone"), { cwd: root });
      const live = deps.rigRepo.addNode(rig.id, logicalId("build.live"), { cwd: root });
      const stopped = deps.rigRepo.addNode(rig.id, logicalId("build.stopped"), { cwd: root });
      const session = deps.sessionRegistry.registerSession(live.id, sessionName("build-live@sweep-private"));
      forceSessionStatus(deps.sessionRegistry, session.id, "running");
      for (const name of ["gone-merged", "live", "stopped", "dirty", "unmerged", "ignored-secret"]) {
        const owner = name === "live" ? live : name === "stopped" ? stopped : gone;
        const dir = git(wt(name), "rev-parse", "--path-format=absolute", "--git-dir").trim();
        writeFileSync(path.join(dir, "openrig-owner"), `node=${owner.id}\nsession=build-${name === "live" ? "live" : name === "stopped" ? "stopped" : "gone"}@sweep-private\n`);
      }
      const removed = await deps.rigLifecycleService!.removeNode(rig.id, gone.id);
      expect(removed.ok).toBe(true);
      const result = await deps.worktreeSweep!.report({ rigId: rig.id, rigName: "sweep-private", seatCwds: [root] });
      const rows = new Map(result.repos.flatMap((r) => r.rows).map((r) => [path.basename(r.path), r]));
      expect(rows.get("gone-merged")?.cls, JSON.stringify(rows.get("gone-merged"))).toBe("SAFE_TO_REMOVE");
      for (const name of ["live", "stopped", "dirty", "unmerged", "ignored-secret"]) expect(rows.get(name)?.cls, name).not.toBe("SAFE_TO_REMOVE");
      for (const name of ["gone-merged", "live", "stopped", "dirty", "unmerged", "ignored-secret"]) expect(git(wt(name), "rev-parse", "--is-inside-work-tree").trim()).toBe("true");
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 60_000);

});
