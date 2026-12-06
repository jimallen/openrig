// workspaces-dl9r: (1) dot-prefixed non-worktree dirs under .rig-worktrees (e.g. .ui-run.lock.*) are not reported as STRAY;
// (2) an unchanged row set the CoS already closed is not re-sent on the next seat launch, even if the ledger moved on or was reset.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logicalId } from "../src/domain/logical-id.js";
import { rigId } from "../src/domain/rig-id.js";
import { sweepRepo, type ProcessCwds, type RepoListing, type SweepRepo, type WorktreeFacts } from "../src/domain/worktree-sweep.js";
import { WorktreeSweepService, type SweepNotice, type SweepRig, type WorktreeSweepPorts } from "../src/domain/worktree-sweep-service.js";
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

describe("workspaces-dl9r: dot-prefixed non-worktree dirs and closed-unchanged sweep suppression", () => {
  const repo: SweepRepo = { commonDir: "/r/.git", mainWorktree: "/r", mergeTarget: "origin/main" };
  const live = { sessions: new Set<string>(), nodeIds: new Set<string>() };
  const procs: ProcessCwds = { ok: true, cwds: [] };

  it("ignores dot-prefixed non-worktree directories under .rig-worktrees (e.g. .ui-run.lock.*) while keeping real strays and registered dot-prefixed worktrees", () => {
    const registeredDotTree: WorktreeFacts = {
      path: "/r/.rig-worktrees/.registered-wt",
      prunable: false,
      locked: false,
      branch: "dot-branch",
      head: "abc",
      dirtyEntries: 1,
      ownerMarker: null,
      factError: null,
    };
    const listing: RepoListing = {
      trees: [registeredDotTree],
      rigWorktreeEntries: [
        "/r/.rig-worktrees/.ui-run.lock.1234",
        "/r/.rig-worktrees/.ui-run.lock.5678",
        "/r/.rig-worktrees/.registered-wt",
        "/r/.rig-worktrees/real-stray-dir",
      ],
    };

    const swept = sweepRepo(repo, listing, live, procs);
    const strays = swept.rows.filter((r) => r.cls === "STRAY").map((r) => r.path);
    expect(strays).toEqual(["/r/.rig-worktrees/real-stray-dir"]);
    // A git-registered worktree whose name happens to start with `.` is still classified as a worktree.
    expect(swept.rows.find((r) => r.path === "/r/.rig-worktrees/.registered-wt")?.cls).toBe("DIRTY");
  });

  it("does not re-file an unchanged row set the CoS already closed on the next seat launch, even after ledger reset or transient drift; files when rows change or for another rig", async () => {
    const rigA = rigId("rig-eztrack");
    const rigB = rigId("rig-other");
    const dirtyTree: WorktreeFacts = {
      path: "/r/.rig-worktrees/kept-evidence",
      prunable: false,
      locked: false,
      branch: null,
      head: "abc",
      dirtyEntries: 1,
      ownerMarker: null,
      factError: null,
    };
    const filed: SweepNotice[] = [];
    const closedBodiesByRecipient = new Map<string, string[]>();
    const ledger = new Map<typeof rigA, string>();
    let listing: RepoListing = { trees: [dirtyTree], rigWorktreeEntries: [] };
    const rigs: SweepRig[] = [
      { rigId: rigA, rigName: "eztrack", seatCwds: ["/r/.workspaces/exec-cos"] },
      { rigId: rigB, rigName: "other", seatCwds: ["/r/.workspaces/exec-cos"] },
    ];

    const ports: WorktreeSweepPorts = {
      rigs: () => rigs,
      rig: (id) => rigs.find((r) => r.rigId === id) ?? null,
      liveSeats: () => live,
      existingSeats: () => live,
      inventory: {
        repoOf: () => Promise.resolve(repo),
        list: () => Promise.resolve(listing),
      },
      processCwds: () => Promise.resolve(procs),
      assessRemoval: () => Promise.resolve([]),
      recipient: () => ({ ok: true, session: "exec-cos@eztrack", basis: "agent_ref" }),
      ledger: { lastFiled: (id) => ledger.get(id) ?? null, record: (id, fp) => { ledger.set(id, fp); } },
      closedNoticeBodies: (destination) => closedBodiesByRecipient.get(destination) ?? [],
      file: (n) => { filed.push(n); return Promise.resolve(); },
      subscribe: () => () => {},
      defer: (run) => { run(); return { cancel: () => {} }; },
      now: () => new Date("2026-12-06T00:00:00.000Z"),
      log: () => {},
    };

    const service = new WorktreeSweepService(ports);

    // 1. Initial daemon-start sweep files the notice.
    const first = await service.sweepAndFile(rigA, "daemon start");
    expect(first.filed).toBe(true);
    expect(filed).toHaveLength(1);

    // 2. CoS closes the notice unchanged; ledger is then cleared / overwritten by a transient clear sweep.
    closedBodiesByRecipient.set("exec-cos@eztrack", [filed[0]!.body]);
    ledger.delete(rigA);

    // 3. Next seat launch sees the exact same row set -> must NOT re-file.
    const second = await service.sweepAndFile(rigA, "seat launch");
    expect(second.filed).toBe(false);
    expect(second.reason).toContain("already closed");
    expect(filed).toHaveLength(1);

    // 4. Different rig sharing the same recipient (e.g. human@kernel) is NOT suppressed by rigA's closed notice.
    const otherRig = await service.sweepAndFile(rigB, "seat launch");
    expect(otherRig.filed).toBe(true);
    expect(filed).toHaveLength(2);

    // 5. When the row set changes (e.g. dirtyEntries changes 1 -> 2), rigA DOES file a new notice.
    listing = { trees: [{ ...dirtyTree, dirtyEntries: 2 }], rigWorktreeEntries: [] };
    const changed = await service.sweepAndFile(rigA, "seat launch");
    expect(changed.filed).toBe(true);
    expect(filed).toHaveLength(3);
  });

  it("wiring (startup.ts): skips .ui-run.lock.* dirs and does not re-file an unchanged notice after the CoS closes it and ledger is cleared", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "dl9r-wire-")));
    const openrigHome = path.join(root, "openrig-home");
    mkdirSync(openrigHome, { recursive: true });
    vi.stubEnv("OPENRIG_HOME", openrigHome);
    try {
      const repoDir = path.join(root, "repo");
      mkdirSync(path.join(repoDir, ".workspaces", "exec-cos"), { recursive: true });
      git(repoDir, "init", "-q", "-b", "main");
      git(repoDir, "commit", "-q", "--allow-empty", "-m", "init");
      const keptTree = path.join(repoDir, ".rig-worktrees", "kept-tree");
      git(repoDir, "worktree", "add", "-q", "--detach", keptTree);
      writeFileSync(path.join(keptTree, "note.txt"), "kept");
      // Dot-prefixed UI-test guard lock dirs (not git worktrees)
      mkdirSync(path.join(repoDir, ".rig-worktrees", ".ui-run.lock.1001"), { recursive: true });
      mkdirSync(path.join(repoDir, ".rig-worktrees", ".ui-run.lock.1002"), { recursive: true });

      const { deps } = await createDaemon({ dbPath: ":memory:" });
      const rig = deps.rigRepo.createRig("eztrack");
      deps.rigRepo.addNode(rig.id, logicalId("exec.cos"), {
        cwd: path.join(repoDir, ".workspaces", "exec-cos"),
        role: "chief-of-staff",
      });

      const first = await deps.worktreeSweep!.sweepAndFile(rig.id, "daemon start");
      expect(first.filed).toBe(true);
      expect(first.rendered?.body).not.toContain(".ui-run.lock.1001");
      expect(first.rendered?.body).not.toContain(".ui-run.lock.1002");
      expect(first.rendered?.body).not.toContain("| STRAY |");

      const itemsBefore = deps.queueRepo!.list({ tag: "worktree-sweep" });
      expect(itemsBefore).toHaveLength(1);
      const qitemId = itemsBefore[0]!.qitemId;

      // CoS closes the notice unchanged.
      deps.queueRepo!.update({ qitemId, state: "done", closureReason: "no-follow-on", actorSession: itemsBefore[0]!.destinationSession });

      // Simulate ledger loss / intermediate overwrite (e.g. daemon restart or transient clear sweep).
      rmSync(path.join(openrigHome, "worktree-sweep"), { recursive: true, force: true });

      // Next seat launch with unchanged rows must NOT re-file.
      const second = await deps.worktreeSweep!.sweepAndFile(rig.id, "seat launch");
      expect(second.filed).toBe(false);
      expect(deps.queueRepo!.list({ tag: "worktree-sweep" })).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
