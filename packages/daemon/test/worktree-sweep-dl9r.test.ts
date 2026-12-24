import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
// workspaces-dl9r: (1) dot-prefixed non-worktree dirs under .rig-worktrees (e.g. .ui-run.lock.*) are not reported as STRAY;
// (2) an unchanged row set the CoS already closed is not re-sent on the next seat launch, even if the ledger moved on or was reset.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ledgerFileName, WORKTREE_SWEEP_LEDGER_DIR } from "../src/adapters/file-worktree-sweep-ledger.js";
import { logicalId } from "../src/domain/logical-id.js";
import { rigId } from "../src/domain/rig-id.js";
import { extractSweepNoticeKey, renderSweep, SWEEP_ROWS_MAX, sweepRepo, type ProcessCwds, type RepoListing, type SweepRepo, type WorktreeFacts } from "../src/domain/worktree-sweep.js";
import { WorktreeSweepService, type SweepNotice, type SweepRig, type WorktreeSweepPorts } from "../src/domain/worktree-sweep-service.js";
import { parseInstant } from "../src/domain/time-values.js";
import { OPENRIG_HOME } from "../src/openrig-compat.js";
import { createDaemon } from "../src/startup.js";
import { must } from "./helpers/must.js";

// workspaces-31yzx: the real-daemon row reads a fake process table; the host's own processes (a live Codex) must not decide it.
vi.mock("../src/adapters/host-process-cwds.js", () => ({ hostProcessCwds: () => () => Promise.resolve({ ok: true, cwds: [] }) }));

const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd, encoding: "utf8", env: { ...hermeticGitEnv(), ...GIT_ENV },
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

  it("ignores .ui-run.lock.* and non-git dot dirs while keeping stray dot-dirs with .git, real strays, and registered dot-prefixed worktrees", () => {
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
        "/r/.rig-worktrees/.stray-dot-with-git",
        "/r/.rig-worktrees/.registered-wt",
        "/r/.rig-worktrees/real-stray-dir",
      ],
    };

    const swept = sweepRepo(repo, listing, live, procs);
    const strays = swept.rows.filter((r) => r.cls === "STRAY").map((r) => r.path);
    expect(strays).toEqual(["/r/.rig-worktrees/.stray-dot-with-git", "/r/.rig-worktrees/real-stray-dir"]);
    // When inventory provides nonGitDotEntries, only dot-dirs proved to have no .git are skipped (even a .ui-run.lock.* with .git stays STRAY).
    const withInventoryProbe = sweepRepo(repo, {
      trees: [registeredDotTree],
      rigWorktreeEntries: [
        "/r/.rig-worktrees/.ui-run.lock.1234",
        "/r/.rig-worktrees/.ui-run.lock.with-git",
        "/r/.rig-worktrees/.cache-no-git",
        "/r/.rig-worktrees/.stray-dot-with-git",
      ],
      nonGitDotEntries: ["/r/.rig-worktrees/.ui-run.lock.1234", "/r/.rig-worktrees/.cache-no-git"],
    }, live, procs);
    expect(withInventoryProbe.rows.filter((r) => r.cls === "STRAY").map((r) => r.path)).toEqual([
      "/r/.rig-worktrees/.ui-run.lock.with-git",
      "/r/.rig-worktrees/.stray-dot-with-git",
    ]);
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
    const closedBodiesByRecipient: Map<string, string[]> = new Map();
    const ledger: Map<typeof rigA, string> = new Map();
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
      subscribe: () => () => { return; },
      defer: (run) => { run(); return { cancel: () => { return; } }; },
      clock: { now: () => parseInstant("2026-12-06T00:00:00.000Z") },
      log: () => { return; },
    };

    const service = new WorktreeSweepService(ports);

    // 1. Initial daemon-start sweep files the notice.
    const first = await service.sweepAndFile(rigA, "daemon start");
    expect(first.filed).toBe(true);
    expect(filed).toHaveLength(1);

    // 2. CoS closes the notice unchanged; ledger is then cleared / overwritten by a transient clear sweep.
    closedBodiesByRecipient.set("exec-cos@eztrack", [must(filed[0]).body]);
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

    // 5. When the listed (path + class) set changes (e.g. a new tree appears), rigA DOES file a new notice.
    listing = { trees: [dirtyTree, { ...dirtyTree, path: "/r/.rig-worktrees/kept-evidence-2" }], rigWorktreeEntries: [] };
    const changed = await service.sweepAndFile(rigA, "seat launch");
    expect(changed.filed).toBe(true);
    expect(filed).toHaveLength(3);

    // 6. D5 pin: a truncated closed notice (`… and N more row(s) not shown (cap 40).`) returns null from extractSweepNoticeKey and never suppresses re-filing.
    const truncatedListing: RepoListing = {
      trees: Array.from({ length: SWEEP_ROWS_MAX + 2 }, (_, i) => ({
        ...dirtyTree,
        path: `/r/.rig-worktrees/tree-${String(i).padStart(3, "0")}`,
      })),
      rigWorktreeEntries: [],
    };
    const truncatedRendered = renderSweep(
      { rigName: "eztrack", repos: [sweepRepo(repo, truncatedListing, live, procs)], errors: [] },
      "daemon start",
      "2026-12-06T00:00:00.000Z",
      "note",
    );
    expect(truncatedRendered.body).toContain(`… and 2 more row(s) not shown (cap ${String(SWEEP_ROWS_MAX)}).`);
    expect(extractSweepNoticeKey(truncatedRendered.body)).toBeNull();
    listing = truncatedListing;
    closedBodiesByRecipient.set("exec-cos@eztrack", [truncatedRendered.body]);
    ledger.delete(rigA);
    const afterTruncated = await service.sweepAndFile(rigA, "seat launch");
    expect(afterTruncated.filed).toBe(true);
    expect(filed).toHaveLength(4);

    // 7. D6 pin: if closedNoticeBodies lookup throws, fail open to filing (never silently suppress).
    listing = { trees: [{ ...dirtyTree, dirtyEntries: 2 }], rigWorktreeEntries: [] };
    const throwingService = new WorktreeSweepService({
      ...ports,
      closedNoticeBodies: () => { throw new Error("queue lookup failed"); },
    });
    ledger.delete(rigA);
    const afterLookupFailure = await throwingService.sweepAndFile(rigA, "seat launch");
    expect(afterLookupFailure.filed).toBe(true);
    expect(filed).toHaveLength(5);
  });

  it("wiring (startup.ts): skips non-git .ui-run.lock.* dirs, reports stray dot-dir with .git, does not suppress on pending notice (D7), and suppresses after done or canceled", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "dl9r-wire-")));
    let ledgerPath: string | null = null;
    try {
      const repoDir = path.join(root, "repo");
      mkdirSync(path.join(repoDir, ".workspaces", "exec-cos"), { recursive: true });
      git(repoDir, "init", "-q", "-b", "main");
      git(repoDir, "commit", "-q", "--allow-empty", "-m", "init");
      const keptTree = path.join(repoDir, ".rig-worktrees", "kept-tree");
      git(repoDir, "worktree", "add", "-q", "--detach", keptTree);
      writeFileSync(path.join(keptTree, "note.txt"), "kept");
      // Dot-prefixed UI-test guard lock dirs (no .git -> skipped)
      mkdirSync(path.join(repoDir, ".rig-worktrees", ".ui-run.lock.1001"), { recursive: true });
      mkdirSync(path.join(repoDir, ".rig-worktrees", ".ui-run.lock.1002"), { recursive: true });
      // Stray dot-prefixed dir carrying a .git entry -> MUST still be reported as STRAY
      const strayDotGit = path.join(repoDir, ".rig-worktrees", ".stray-dot-checkout");
      mkdirSync(strayDotGit, { recursive: true });
      writeFileSync(path.join(strayDotGit, ".git"), "gitdir: /nonexistent\n");

      const { deps } = await createDaemon({ dbPath: ":memory:" });
      const rig = deps.rigRepo.createRig("eztrack");
      ledgerPath = path.join(OPENRIG_HOME, WORKTREE_SWEEP_LEDGER_DIR, ledgerFileName(rig.id));
      deps.rigRepo.addNode(rig.id, logicalId("exec.cos"), {
        cwd: path.join(repoDir, ".workspaces", "exec-cos"),
        role: "chief-of-staff",
      });

      const first = await must(deps.worktreeSweep).sweepAndFile(rig.id, "daemon start");
      expect(first.filed).toBe(true);
      expect(first.rendered?.body).not.toContain(".ui-run.lock.1001");
      expect(first.rendered?.body).not.toContain(".ui-run.lock.1002");
      expect(first.rendered?.body).toContain(".stray-dot-checkout");
      expect(first.rendered?.body).toContain("| STRAY |");
      expect(existsSync(ledgerPath)).toBe(true);

      const itemsAfterFirst = must(deps.queueRepo).list({ tag: "worktree-sweep" });
      expect(itemsAfterFirst).toHaveLength(1);
      expect(must(itemsAfterFirst[0]).state).toBe("pending");

      // D7 pin: while the notice is still `pending` (not `done`/`canceled`), clearing the ledger does NOT suppress filing.
      unlinkSync(ledgerPath);
      const whilePending = await must(deps.worktreeSweep).sweepAndFile(rig.id, "seat launch");
      expect(whilePending.filed).toBe(true);
      const itemsAfterPending = must(deps.queueRepo).list({ tag: "worktree-sweep" });
      expect(itemsAfterPending).toHaveLength(2);
      expect(existsSync(ledgerPath)).toBe(true);

      // CoS closes the notice unchanged (`done`).
      const qitemId = must(itemsAfterPending[0]).qitemId;
      must(deps.queueRepo).update({ qitemId, state: "done", closureReason: "no-follow-on", actorSession: must(itemsAfterPending[0]).destinationSession });

      // Simulate ledger loss / intermediate overwrite (e.g. daemon restart or transient clear sweep).
      unlinkSync(ledgerPath);

      // Next seat launch with unchanged rows must NOT re-file.
      const afterDone = await must(deps.worktreeSweep).sweepAndFile(rig.id, "seat launch");
      expect(afterDone.filed).toBe(false);
      expect(must(deps.queueRepo).list({ tag: "worktree-sweep" })).toHaveLength(2);

      // Change the listed (path + class) set so a new notice files, then close it as `canceled` -> also suppresses on next sweep.
      const keptTree2 = path.join(repoDir, ".rig-worktrees", "kept-tree-2");
      git(repoDir, "worktree", "add", "-q", "--detach", keptTree2);
      writeFileSync(path.join(keptTree2, "note2.txt"), "second tree");
      const changed = await must(deps.worktreeSweep).sweepAndFile(rig.id, "seat launch");
      expect(changed.filed).toBe(true);
      const itemsAfterChange = must(deps.queueRepo).list({ tag: "worktree-sweep" });
      expect(itemsAfterChange).toHaveLength(3);
      const newest = must(itemsAfterChange.find((i) => i.state === "pending" && i.qitemId !== must(itemsAfterPending[1]).qitemId));
      must(deps.queueRepo).update({ qitemId: newest.qitemId, state: "canceled", actorSession: newest.destinationSession });
      unlinkSync(ledgerPath);
      const afterCanceled = await must(deps.worktreeSweep).sweepAndFile(rig.id, "seat launch");
      expect(afterCanceled.filed).toBe(false);
      expect(must(deps.queueRepo).list({ tag: "worktree-sweep" })).toHaveLength(3);
    } finally {
      if (ledgerPath && existsSync(ledgerPath)) unlinkSync(ledgerPath);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
