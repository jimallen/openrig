import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
// workspaces-ggqr: (1) a LOCKED worktree (`git worktree lock --reason ...`) is counted like LIVE and not listed;
// (2) no new sweep row is filed for a rig when the listed set (path + class) is unchanged since its previous sweep row,
// even if `why` (dirty count, age) changes; a changed set (new tree, removed tree, class change) still files one.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ledgerFileName, WORKTREE_SWEEP_LEDGER_DIR } from "../src/adapters/file-worktree-sweep-ledger.js";
import { logicalId } from "../src/domain/logical-id.js";
import { rigId, type RigId } from "../src/domain/rig-id.js";
import {
  extractSweepNoticeKey,
  renderSweep,
  sweepRepo,
  type LiveSeats,
  type ProcessCwds,
  type RepoListing,
  type SweepRepo,
  type WorktreeFacts,
} from "../src/domain/worktree-sweep.js";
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

const repo: SweepRepo = { commonDir: "/r/.git", mainWorktree: "/r", mergeTarget: "origin/main" };
const none: LiveSeats = { sessions: new Set(), nodeIds: new Set() };
const noProcs: ProcessCwds = { ok: true, cwds: [] };
const ownerMarker = "session=build-impl@dobby-backend\nnode=01M8NX6AYH5V8XB1ZQJ356XVAN\ncreated=2026-12-08T10:00:00Z\n";

function makeTree(over: Partial<WorktreeFacts> = {}): WorktreeFacts {
  return {
    path: "/r/.rig-worktrees/exp-1",
    prunable: false,
    locked: false,
    branch: "exp-1",
    head: "abc123",
    dirtyEntries: 0,
    ownerMarker,
    factError: null,
    ...over,
  };
}

describe("workspaces-ggqr: LOCKED trees are kept quietly and sweep dedup keys on listed (path + class)", () => {
  it("does not list LOCKED trees, counts them like LIVE, and yields an empty fingerprint when only LOCKED/LIVE trees exist", () => {
    const lockedTree = makeTree({ path: "/r/.rig-worktrees/exp-locked", locked: true, dirtyEntries: 3 });
    const liveTree = makeTree({ path: "/r/.rig-worktrees/live-seat" });
    const onlyKept = renderSweep(
      { rigName: "dobby-backend", repos: [sweepRepo(repo, { trees: [lockedTree, liveTree], rigWorktreeEntries: [] }, none, { ok: true, cwds: [liveTree.path] })], errors: [] },
      "daemon start",
      "2026-12-08T20:35:00.000Z",
      "footer",
    );
    expect(onlyKept.listed).toBe(0);
    expect(onlyKept.live).toBe(1);
    expect(onlyKept.fingerprint).toBe("");
    expect(onlyKept.body).not.toContain("/r/.rig-worktrees/exp-locked");
    expect(onlyKept.body).toContain("1 kept with git worktree lock are not listed");
    expect(onlyKept.summary).toContain("0 to look at, 1 held by a live seat, 1 kept with git worktree lock");

    const dirtyTree = makeTree({ path: "/r/.rig-worktrees/dirty-1", dirtyEntries: 2 });
    const mixed = renderSweep(
      { rigName: "dobby-backend", repos: [sweepRepo(repo, { trees: [lockedTree, dirtyTree], rigWorktreeEntries: [] }, none, noProcs)], errors: [] },
      "seat launch",
      "2026-12-08T20:48:00.000Z",
      "footer",
    );
    expect(mixed.listed).toBe(1);
    expect(mixed.body).toContain("/r/.rig-worktrees/dirty-1");
    expect(mixed.body).not.toContain("/r/.rig-worktrees/exp-locked");
    expect(mixed.body).not.toContain("| LOCKED |");
    expect(mixed.body).toContain("1 kept with git worktree lock are not listed");
    expect(mixed.summary).toBe("dobby-backend: worktree sweep after seat launch: 1 to look at (dirty 1), 0 held by a live seat, 1 kept with git worktree lock");
  });

  it("deduplicates by listed (path + class): dirty-count drift, age/why drift, legacy 5-column ledger, and closed notices do not re-file; a new tree or class change does", async () => {
    const rigA = rigId("rig-dobby");
    const rigs: SweepRig[] = [{ rigId: rigA, rigName: "dobby-backend", seatCwds: ["/r/.workspaces/exec-cos"] }];
    const filed: SweepNotice[] = [];
    const ledger: Map<RigId, string> = new Map();
    const closedBodies: string[] = [];
    let ageMinutes = 12;
    const dirtyExp = makeTree({ path: "/r/.rig-worktrees/exp-dirty", dirtyEntries: 1 });
    const stoppedExp = makeTree({ path: "/r/.rig-worktrees/exp-stopped", dirtyEntries: 0 });
    let listing: RepoListing = { trees: [dirtyExp, stoppedExp], rigWorktreeEntries: [] };

    const ports: WorktreeSweepPorts = {
      rigs: () => rigs,
      rig: (id) => rigs.find((r) => r.rigId === id) ?? null,
      liveSeats: () => none,
      existingSeats: () => none,
      inventory: {
        repoOf: () => Promise.resolve(repo),
        list: () => Promise.resolve(listing),
      },
      processCwds: () => Promise.resolve(noProcs),
      assessRemoval: () => Promise.resolve([{ code: "too-recent", detail: `last git activity ${String(ageMinutes)}m ago (< 24h)` }]),
      recipient: () => ({ ok: true, session: "exec-cos@dobby-backend", basis: "agent_ref" }),
      ledger: { lastFiled: (id) => ledger.get(id) ?? null, record: (id, fp) => { ledger.set(id, fp); } },
      closedNoticeBodies: () => closedBodies,
      file: (n) => { filed.push(n); return Promise.resolve(); },
      subscribe: () => () => { return; },
      defer: (run) => { run(); return { cancel: () => { return; } }; },
      clock: { now: () => parseInstant("2026-12-08T20:35:00.000Z") },
      log: () => { return; },
    };

    const service = new WorktreeSweepService(ports);

    // 1. Initial sweep files once.
    const first = await service.sweepAndFile(rigA, "daemon start");
    expect(first.filed).toBe(true);
    expect(filed).toHaveLength(1);

    // 2. Dirty count changes (1 -> 5) and age changes (12m -> 25m), plus a LOCKED tree is added: same (path + class) -> NO new row.
    ageMinutes = 25;
    listing = {
      trees: [
        { ...dirtyExp, dirtyEntries: 5 },
        stoppedExp,
        makeTree({ path: "/r/.rig-worktrees/exp-locked", locked: true, dirtyEntries: 4 }),
      ],
      rigWorktreeEntries: [],
    };
    const unchanged = await service.sweepAndFile(rigA, "seat launch");
    expect(unchanged.filed).toBe(false);
    expect(unchanged.reason).toBe("same as the last notice");
    expect(filed).toHaveLength(1);

    // 3. CoS closes the notice and ledger is lost; next sweep with different dirty count (9) and age (40m) STILL does not re-file.
    closedBodies.push(must(filed[0]).body);
    ledger.delete(rigA);
    ageMinutes = 40;
    listing = { trees: [{ ...dirtyExp, dirtyEntries: 9 }, stoppedExp], rigWorktreeEntries: [] };
    const afterClose = await service.sweepAndFile(rigA, "daemon start");
    expect(afterClose.filed).toBe(false);
    expect(afterClose.reason).toBe("already closed unchanged");
    expect(filed).toHaveLength(1);
    expect(extractSweepNoticeKey(must(filed[0]).body)?.fingerprint).toBe(afterClose.rendered?.fingerprint);

    // 4. Legacy 5-column ledger written before ggqr suppresses re-filing on first daemon start after upgrade.
    closedBodies.length = 0;
    ledger.set(
      rigA,
      [
        "/r/.rig-worktrees/exp-dirty | build-impl@dobby-backend | DIRTY | 1 changed or untracked path(s) | rig worktree gc --repo /r --merged --older-than 24h --into origin/main --dry-run",
        "/r/.rig-worktrees/exp-stopped | build-impl@dobby-backend | OWNER_STOPPED | owner absent; not safe to remove: last git activity 12m ago (< 24h) | rig worktree gc --repo /r --merged --older-than 24h --into origin/main --dry-run",
      ].join("\n"),
    );
    const afterUpgrade = await service.sweepAndFile(rigA, "daemon start");
    expect(afterUpgrade.filed).toBe(false);
    expect(afterUpgrade.reason).toBe("same as the last notice");
    expect(filed).toHaveLength(1);

    // 5. A new tree appears -> DOES file a new row.
    listing = {
      trees: [{ ...dirtyExp, dirtyEntries: 9 }, stoppedExp, makeTree({ path: "/r/.rig-worktrees/exp-new", dirtyEntries: 1 })],
      rigWorktreeEntries: [],
    };
    const withNewTree = await service.sweepAndFile(rigA, "seat launch");
    expect(withNewTree.filed).toBe(true);
    expect(filed).toHaveLength(2);

    // 6. A tree changes class (exp-dirty becomes clean -> OWNER_STOPPED) -> DOES file a new row.
    listing = {
      trees: [{ ...dirtyExp, dirtyEntries: 0 }, stoppedExp, makeTree({ path: "/r/.rig-worktrees/exp-new", dirtyEntries: 1 })],
      rigWorktreeEntries: [],
    };
    const withClassChange = await service.sweepAndFile(rigA, "seat launch");
    expect(withClassChange.filed).toBe(true);
    expect(filed).toHaveLength(3);
  });

  it("real git worktree lock --reason keeps an experiment tree quietly without filing or removing it", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "ggqr-lock-")));
    let ledgerPath: string | null = null;
    let daemon: Awaited<ReturnType<typeof createDaemon>> | undefined;
    try {
      const repoDir = path.join(root, "repo");
      mkdirSync(path.join(repoDir, ".workspaces", "exec-cos"), { recursive: true });
      git(repoDir, "init", "-q", "-b", "main");
      git(repoDir, "commit", "-q", "--allow-empty", "-m", "init");
      const expTree = path.join(repoDir, ".rig-worktrees", "experiment");
      git(repoDir, "worktree", "add", "-q", "--detach", expTree);
      writeFileSync(path.join(expTree, "scratch.txt"), "experiment");
      git(repoDir, "worktree", "lock", "--reason", "keeping experiment", expTree);

      daemon = await createDaemon({ dbPath: ":memory:" });
      const { deps } = daemon;
      const rig = deps.rigRepo.createRig("dobby-backend");
      ledgerPath = path.join(OPENRIG_HOME, WORKTREE_SWEEP_LEDGER_DIR, ledgerFileName(rig.id));
      deps.rigRepo.addNode(rig.id, logicalId("exec.cos"), {
        cwd: path.join(repoDir, ".workspaces", "exec-cos"),
        role: "chief-of-staff",
      });

      const out = await must(deps.worktreeSweep).sweepAndFile(rig.id, "daemon start");
      expect(out.filed).toBe(false);
      expect(out.reason).toBe("nothing to tell");
      expect(out.rendered?.listed).toBe(0);
      expect(out.rendered?.body).toContain("1 kept with git worktree lock are not listed");
      expect(must(deps.queueRepo).list({ tag: "worktree-sweep" })).toHaveLength(0);
      expect(existsSync(path.join(expTree, "scratch.txt"))).toBe(true);
    } finally {
      daemon?.eventLoopMonitor.stop();
      daemon?.contextMonitor.stop();
      daemon?.db.close();
      if (ledgerPath && existsSync(ledgerPath)) unlinkSync(ledgerPath);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
