import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import { serve, type ServerType } from "@hono/node-server";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { createDaemon } from "../src/startup.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { must } from "./helpers/must.js";

// The private daemon uses an explicit empty process snapshot; the host process
// table is outside this fixture and must not determine its verdict.
vi.mock("../src/adapters/host-process-cwds.js", () => ({ hostProcessCwds: () => () => Promise.resolve({ ok: true, cwds: [] }) }));

const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd, encoding: "utf8", env: { ...hermeticGitEnv(), ...GIT_ENV },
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
      for (const name of ["gone-merged", "bad-utf8", "fresh", "live", "stopped", "other", "archived", "dirty", "unmerged", "ignored-secret"]) git(root, "worktree", "add", "-q", "--detach", wt(name));
      writeFileSync(path.join(wt("dirty"), "change"), "untracked");
      writeFileSync(path.join(wt("ignored-secret"), ".env"), "fixture-not-a-secret");
      git(wt("unmerged"), "commit", "-q", "--allow-empty", "-m", "not merged");
      const { app, deps } = await createDaemon({ dbPath: ":memory:" });
      const rig = deps.rigRepo.createRig("sweep-private");
      const gone = deps.rigRepo.addNode(rig.id, logicalId("build.gone"), { cwd: root });
      const live = deps.rigRepo.addNode(rig.id, logicalId("build.live"), { cwd: root });
      const stopped = deps.rigRepo.addNode(rig.id, logicalId("build.stopped"), { cwd: root });
      const otherRig = deps.rigRepo.createRig("other-private");
      const other = deps.rigRepo.addNode(otherRig.id, logicalId("build.other"), { cwd: root });
      const archivedRig = deps.rigRepo.createRig("archived-private");
      const archived = deps.rigRepo.addNode(archivedRig.id, logicalId("build.archived"), { cwd: root });
      expect(deps.rigRepo.archiveRig(archivedRig.id)).toBe(true);
      const session = deps.sessionRegistry.registerSession(live.id, sessionName("build-live@sweep-private"));
      forceSessionStatus(deps.sessionRegistry, session.id, "running");
      for (const name of ["gone-merged", "bad-utf8", "fresh", "live", "stopped", "other", "archived", "dirty", "unmerged", "ignored-secret"]) {
        const owner = name === "live" ? live : name === "stopped" ? stopped : name === "other" ? other : name === "archived" ? archived : gone;
        const dir = git(wt(name), "rev-parse", "--path-format=absolute", "--git-dir").trim();
        const marker = name === "other" ? "session=build-other@other-private\n"
          : name === "archived" ? `node=${owner.id}\n`
            : `node=${owner.id}\nsession=build-${name === "live" ? "live" : name === "stopped" ? "stopped" : "gone"}@sweep-private\n`;
        writeFileSync(path.join(dir, "openrig-owner"), marker);
      }
      const badDir = git(wt("bad-utf8"), "rev-parse", "--path-format=absolute", "--git-dir").trim();
      writeFileSync(path.join(badDir, "openrig-owner"), Buffer.concat([Buffer.from("session="), Buffer.from([0xff]), Buffer.from("\n")]));
      const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
      for (const name of ["gone-merged", "bad-utf8", "stopped", "other", "archived", "unmerged", "ignored-secret"]) {
        const dir = git(wt(name), "rev-parse", "--path-format=absolute", "--git-dir").trim();
        for (const file of ["HEAD", "index", "logs/HEAD"]) utimesSync(path.join(dir, file), old, old);
      }
      const removed = await must(deps.rigLifecycleService).removeNode(rig.id, gone.id);
      expect(removed.ok).toBe(true);
      const response = await app.request("/api/worktree/seat-inventory");
      expect(response.status).toBe(200);
      const seats = await response.json() as { sessions: string[]; nodeIds: string[] };
      expect(seats.nodeIds).toContain(stopped.id);
      expect(seats.nodeIds).toContain(other.id);
      expect(seats.nodeIds).toContain(archived.id);
      expect(seats.nodeIds).not.toContain(gone.id);
      expect(seats.sessions).toContain("build-other@other-private");
      let server!: ServerType;
      const port = await new Promise<number>((resolve) => {
        server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, (info) => { resolve(info.port); });
      });
      try {
        const url = `http://127.0.0.1:${String(port)}/api/worktree/seat-inventory`;
        // workspaces-06u5: no token guards the inventory. A request from this host is served; one that came through a proxy is an
        // outside peer, which the peer-trust gate refuses every request.
        expect((await fetch(url, { headers: { "x-forwarded-for": "198.51.100.7" } })).status).toBe(403);
        const allowed = await fetch(url);
        expect(allowed.status).toBe(200);
        const liveSeats = await allowed.json() as { sessions: string[]; nodeIds: string[] };
        expect(liveSeats.nodeIds).toContain(archived.id);
        expect(liveSeats.nodeIds).not.toContain(gone.id);
        const inventory = vi.spyOn(must(deps.worktreeSweep), "existingSeatInventory").mockImplementation(() => { throw new Error("database unavailable"); });
        try { expect((await fetch(url)).status).toBe(503); }
        finally { inventory.mockRestore(); }
      } finally { await new Promise<void>((resolve, reject) => { server.close((err) => { if (err) reject(err); else resolve(); }); }); }
      const result = await must(deps.worktreeSweep).report({ rigId: rig.id, rigName: "sweep-private", seatCwds: [root] });
      const rows = new Map(result.repos.flatMap((r) => r.rows).map((r) => [path.basename(r.path), r]));
      expect(rows.get("gone-merged")?.cls, JSON.stringify(rows.get("gone-merged"))).toBe("SAFE_TO_REMOVE");
      expect(rows.get("bad-utf8")?.cls).toBe("UNREADABLE");
      expect(rows.get("fresh")?.cls).toBe("OWNER_STOPPED");
      expect(rows.get("fresh")?.why).toContain("last git activity");
      expect(rows.get("live")?.cls).toBe("LIVE");
      for (const name of ["stopped", "other", "archived"]) expect(rows.get(name)?.cls, name).toBe("OWNER_STOPPED");
      expect(rows.get("dirty")?.cls).toBe("DIRTY");
      expect(rows.get("unmerged")?.why).toContain("not an ancestor");
      expect(rows.get("ignored-secret")?.why).toContain(".env");
      for (const name of ["gone-merged", "bad-utf8", "fresh", "live", "stopped", "other", "archived", "dirty", "unmerged", "ignored-secret"]) expect(git(wt(name), "rev-parse", "--is-inside-work-tree").trim()).toBe("true");
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 60_000);

});
