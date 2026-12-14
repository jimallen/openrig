import { describe, expect, it } from "vitest";
import { seatWorktreeWarnings } from "../src/domain/seat-worktree-processes.js";
import type { WorktreeInventory } from "../src/domain/worktree-sweep-service.js";
import type { WorktreeFacts } from "../src/domain/worktree-sweep.js";

describe("removed seat worktree process reporting", () => {
  it("reports only processes in this node's trees, with a per-PID identity check and stop command", async () => {
    const facts = (path: string, ownerMarker: string): WorktreeFacts => ({ path, ownerMarker, prunable: false, locked: false, branch: null, head: null, dirtyEntries: 0, factError: null });
    const inventory: WorktreeInventory = {
      repoOf: () => Promise.resolve({ commonDir: "/r/.git", mainWorktree: "/r", mergeTarget: "origin/main" }),
      list: () => Promise.resolve({ trees: [facts("/r/.rig-worktrees/a", "node=01M8NX6AYH5V8XB1ZQJ356XVAN\nsession=s@r"), facts("/r/.rig-worktrees/b", "node=01M8NX6AYH5V8XB1ZQJ356XVAQ\nsession=s@r")], rigWorktreeEntries: [] }),
    };
    const processes = [
      { pid: 12, ppid: 2, startedAt: "Mon Nov 30 12:00:00 2026", cwd: "/r/.rig-worktrees/a/sub", command: "sleep 60" },
      { pid: 13, ppid: 2, startedAt: "time", cwd: "/r/.rig-worktrees/b", command: "other" },
      { pid: 14, ppid: 2, startedAt: "time", cwd: "/r/.rig-worktrees/ab", command: "sibling" },
    ];
    const warnings = await seatWorktreeWarnings({ cwds: ["/r", "/r"], nodeId: "01M8NX6AYH5V8XB1ZQJ356XVAN", sessionNames: ["s@r"], inventory, processCwds: () => Promise.resolve({ ok: true, cwds: processes.map((p) => p.cwd), processes }) });
    const pids = warnings.filter((w) => w.startsWith("pid "));
    expect(pids).toHaveLength(1);
    expect(pids[0]).toContain("pid 12 parent 2 started Mon Nov 30 12:00:00 2026 cwd /r/.rig-worktrees/a/sub command sleep 60");
    expect(pids[0]).toContain("ps -o lstart= -p 12; stop: kill 12");
    expect(pids[0]).toContain("nothing was stopped automatically");
  });

  it("reports an inspection failure instead of saying no processes exist", async () => {
    const warnings = await seatWorktreeWarnings({ cwds: [], nodeId: "01M8NX6AYH5V8XB1ZQJ356XVAN", sessionNames: [], inventory: { repoOf: () => Promise.resolve(null), list: () => Promise.resolve({ trees: [], rigWorktreeEntries: [] }) }, processCwds: () => Promise.resolve({ ok: false, reason: "unavailable" }) });
    expect(warnings).toEqual(["Could not inspect all seat worktree processes: unavailable"]);
  });
  it("reports a readable held process as well as an incomplete survey", async () => {
    const tree: WorktreeFacts = { path: "/r/.rig-worktrees/a", ownerMarker: "node=01M8NX6AYH5V8XB1ZQJ356XVAN", prunable: false, locked: false, branch: null, head: null, dirtyEntries: 0, factError: null };
    const p = { pid: 12, ppid: 1, startedAt: "time", cwd: tree.path, command: "sleep" };
    const inventory: WorktreeInventory = { repoOf: () => Promise.resolve({ commonDir: "/r/.git", mainWorktree: "/r", mergeTarget: "origin/main" }), list: () => Promise.resolve({ trees: [tree], rigWorktreeEntries: [] }) };
    const warnings = await seatWorktreeWarnings({ cwds: ["/r"], nodeId: "01M8NX6AYH5V8XB1ZQJ356XVAN", sessionNames: [], inventory, processCwds: () => Promise.resolve({ ok: false, reason: "EACCES", cwds: [p.cwd], processes: [p] }) });
    expect(warnings.join("\n")).toContain("EACCES");
    expect(warnings.join("\n")).toContain("pid 12 parent");
  });
});

// workspaces-2kk9 U1: a seat's removal lists every worktree it leaves behind (warn, never refuse), with the class the sweep gives it and the sweep's
// next command, so a retired seat's trees are named at the moment they lose their owner.
describe("2kk9 U1: a removed seat's worktrees are listed as left behind", () => {
  const tree = (path: string, ownerMarker: string | null, extra: Partial<WorktreeFacts> = {}): WorktreeFacts =>
    ({ path, ownerMarker, prunable: false, locked: false, branch: "b", head: "h", dirtyEntries: 0, factError: null, ...extra });
  const repo = { commonDir: "/r/.git", mainWorktree: "/r", mergeTarget: "origin/main" };
  const inventoryOf = (trees: WorktreeFacts[]): WorktreeInventory => ({ repoOf: () => Promise.resolve(repo), list: () => Promise.resolve({ trees, rigWorktreeEntries: [] }) });
  const noProcesses = () => Promise.resolve({ ok: true as const, cwds: [], processes: [] });
  const left = (warnings: string[]) => warnings.filter((w) => w.startsWith("Worktree "));

  it.each([
    ["LIVE", {}, { ok: true as const, cwds: ["/r/.rig-worktrees/a/sub"], processes: [] }],
    ["LOCKED", { locked: true }, { ok: true as const, cwds: [], processes: [] }],
    ["DIRTY", { dirtyEntries: 2 }, { ok: true as const, cwds: [], processes: [] }],
  ] as const)("reports independently established %s for a malformed owner", async (expected, facts, processes) => {
    const candidate = tree("/r/.rig-worktrees/a", "session=\uFFFD\nnode=01M8NX6AYH5V8XB1ZQJ356XVAN\n", facts);
    const warnings = await seatWorktreeWarnings({ cwds: ["/r"], nodeId: "01M8NX6AYH5V8XB1ZQJ356XVAN", sessionNames: [], inventory: inventoryOf([candidate]), processCwds: () => Promise.resolve(processes) });
    expect(left(warnings)).toHaveLength(1);
    expect(left(warnings)[0]).toContain(`is left behind: ${expected},`);
  });

  it("names each tree the seat owns (by node id, by session, or holding its cwd when unmarked) and no other, with branch, class and next command", async () => {
    const trees = [
      tree("/r/.rig-worktrees/by-node", "node=01M8NX6AYH5V8XB1ZQJ356XVAN\nsession=other@r"),
      tree("/r/.rig-worktrees/by-session", "session=s@r"),
      tree("/r/.rig-worktrees/seat/inside", null, { branch: null }),
      tree("/r/.rig-worktrees/theirs", "node=01M8NX6AYH5V8XB1ZQJ356XVAP\nsession=s@r"),
      tree("/r/.rig-worktrees/unmarked-elsewhere", null),
    ];
    const warnings = await seatWorktreeWarnings({ cwds: ["/r"], seatCwd: "/r/.rig-worktrees/seat/inside/pkg", nodeId: "01M8NX6AYH5V8XB1ZQJ356XVAN", sessionNames: ["s@r"], inventory: inventoryOf(trees), processCwds: noProcesses });
    expect(left(warnings)).toEqual([
      "Worktree /r/.rig-worktrees/by-node (branch b) is left behind: OWNER_STOPPED, clean; its owner seat is not running and no process is inside; next: rig worktree gc --repo /r --merged --older-than 24h --into origin/main --dry-run",
      "Worktree /r/.rig-worktrees/by-session (branch b) is left behind: OWNER_STOPPED, clean; its owner seat is not running and no process is inside; next: rig worktree gc --repo /r --merged --older-than 24h --into origin/main --dry-run",
      "Worktree /r/.rig-worktrees/seat/inside (detached HEAD) is left behind: UNKNOWN_OWNER, no owner marker (made before markers, or outside the shim); next: rig worktree gc --repo /r --merged --older-than 24h --into origin/main --dry-run",
    ]);
  });

  it("gives a dirty, a locked and an unreadable tree their own class, and escapes a path's control characters", async () => {
    const trees = [
      tree("/r/.rig-worktrees/dirty", "node=01M8NX6AYH5V8XB1ZQJ356XVAN", { dirtyEntries: 3 }),
      tree("/r/.rig-worktrees/locked", "node=01M8NX6AYH5V8XB1ZQJ356XVAN", { locked: true }),
      tree("/r/.rig-worktrees/odd\u001b[2Jname", "node=01M8NX6AYH5V8XB1ZQJ356XVAN", { dirtyEntries: null, factError: "status failed" }),
    ];
    const lines = left(await seatWorktreeWarnings({ cwds: ["/r"], nodeId: "01M8NX6AYH5V8XB1ZQJ356XVAN", sessionNames: [], inventory: inventoryOf(trees), processCwds: noProcesses }));
    expect(lines[0]).toContain("is left behind: DIRTY, 3 changed or untracked path(s)");
    expect(lines[1]).toContain("is left behind: LOCKED, locked with git worktree lock");
    expect(lines[2]).toContain("/r/.rig-worktrees/odd\\x1b[2Jname");
    expect(lines[2]).toContain("is left behind: UNREADABLE, status failed");
    expect(lines.join("\n")).not.toContain("\u001b");
  });

  it("still lists the trees when the process table cannot be read at all, and never calls one idle", async () => {
    const warnings = await seatWorktreeWarnings({ cwds: ["/r"], nodeId: "01M8NX6AYH5V8XB1ZQJ356XVAN", sessionNames: [], inventory: inventoryOf([tree("/r/.rig-worktrees/a", "node=01M8NX6AYH5V8XB1ZQJ356XVAN")]),
      processCwds: () => Promise.resolve({ ok: false as const, reason: "EACCES" }) });
    expect(warnings).toContain("Could not inspect all seat worktree processes: EACCES");
    expect(left(warnings)).toEqual([expect.stringContaining("Worktree /r/.rig-worktrees/a (branch b) is left behind: UNREADABLE, the process table could not be read (EACCES)")]);
  });

  it("says the inventory failed instead of listing nothing", async () => {
    const inventory: WorktreeInventory = { repoOf: () => Promise.resolve(repo), list: () => Promise.reject(new Error("git worktree list failed")) };
    const warnings = await seatWorktreeWarnings({ cwds: ["/r"], nodeId: "01M8NX6AYH5V8XB1ZQJ356XVAN", sessionNames: [], inventory, processCwds: noProcesses });
    expect(warnings).toEqual(["Could not inspect worktrees for /r: git worktree list failed"]);
  });

  // verify-qa F2: no cap. Every owned tree is named with its path, branch, class and next command, however long the reply.
  it("names every tree the seat owns, with no cap and no count line", async () => {
    const trees = Array.from({ length: 23 }, (_, i) => tree(`/r/.rig-worktrees/t${String(i)}`, "node=01M8NX6AYH5V8XB1ZQJ356XVAN"));
    const warnings = await seatWorktreeWarnings({ cwds: ["/r"], nodeId: "01M8NX6AYH5V8XB1ZQJ356XVAN", sessionNames: [], inventory: inventoryOf(trees), processCwds: noProcesses });
    expect(warnings).toEqual(trees.map((t) =>
      `Worktree ${t.path} (branch b) is left behind: OWNER_STOPPED, clean; its owner seat is not running and no process is inside; next: rig worktree gc --repo /r --merged --older-than 24h --into origin/main --dry-run`));
  });

  // workspaces-r80k: seatWorktreeWarnings asks inventory.list to read git status ONLY for trees owned by the removed seat,
  // avoiding hundreds of git status spawns on unrelated repos while still warning fail-closed on unreadable owner markers.
  it("passes includeStatus matching only the removed seat's trees and preserves fail-closed warnings for unreadable unowned trees", async () => {
    const ownedNode = tree("/r/.rig-worktrees/mine", "node=01M8NX6AYH5V8XB1ZQJ356XVAN", { dirtyEntries: 1 });
    const ownedCwd = tree("/r/.rig-worktrees/cwd-tree", null, { dirtyEntries: 0 });
    const unowned = tree("/r/.rig-worktrees/other", "node=01M8NX6AYH5V8XB1ZQJ356XVAP", { dirtyEntries: null });
    const unreadableUnowned = tree("/r/.rig-worktrees/broken", null, { dirtyEntries: null, factError: "owner marker: EACCES" });
    const statusChecked: string[] = [];
    const inventory: WorktreeInventory = {
      repoOf: () => Promise.resolve(repo),
      list: (_r, opts) => {
        expect(opts?.includeStatus).toBeTypeOf("function");
        for (const t of [ownedNode, ownedCwd, unowned, unreadableUnowned]) {
          if (opts?.includeStatus?.(t)) statusChecked.push(t.path);
        }
        return Promise.resolve({ trees: [ownedNode, ownedCwd, unowned, unreadableUnowned], rigWorktreeEntries: [] });
      },
    };
    const warnings = await seatWorktreeWarnings({
      cwds: ["/r"],
      seatCwd: "/r/.rig-worktrees/cwd-tree/sub",
      nodeId: "01M8NX6AYH5V8XB1ZQJ356XVAN",
      sessionNames: ["s@r"],
      inventory,
      processCwds: noProcesses,
    });
    expect(statusChecked).toEqual(["/r/.rig-worktrees/mine", "/r/.rig-worktrees/cwd-tree"]);
    expect(warnings.join("\n")).toContain("Worktree /r/.rig-worktrees/mine (branch b) is left behind: DIRTY, 1 changed or untracked path(s)");
    expect(warnings.join("\n")).toContain("Worktree /r/.rig-worktrees/cwd-tree (branch b) is left behind: UNKNOWN_OWNER");
    expect(warnings.join("\n")).toContain("Could not fully inspect worktree /r/.rig-worktrees/broken: owner marker: EACCES");
    expect(warnings.join("\n")).not.toContain("/r/.rig-worktrees/other");
  });

  it("collapses sibling host processes under the same .rig-worktrees parent to one repoOf probe (falling back to cwd if parent is not a repo)", async () => {
    const repoOfCalls: string[] = [];
    const inventory: WorktreeInventory = {
      repoOf: (cwd) => {
        repoOfCalls.push(cwd);
        if (cwd === "/host-repo") return Promise.resolve({ commonDir: "/host-repo/.git", mainWorktree: "/host-repo", mergeTarget: null });
        if (cwd === "/non-repo") return Promise.resolve(null);
        if (cwd === "/non-repo/.rig-worktrees/nested") return Promise.resolve({ commonDir: "/nested/.git", mainWorktree: "/nested", mergeTarget: null });
        return Promise.resolve(null);
      },
      list: () => Promise.resolve({ trees: [], rigWorktreeEntries: [] }),
    };
    const procs = [
      { pid: 101, ppid: 1, startedAt: "t", cwd: "/host-repo/.rig-worktrees/wt1/packages/daemon", command: "node" },
      { pid: 102, ppid: 1, startedAt: "t", cwd: "/host-repo/.rig-worktrees/wt2/packages/cli", command: "node" },
      { pid: 103, ppid: 1, startedAt: "t", cwd: "/host-repo/.rig-worktrees/wt3", command: "node" },
      { pid: 104, ppid: 1, startedAt: "t", cwd: "/non-repo/.rig-worktrees/nested", command: "node" },
    ];
    await seatWorktreeWarnings({
      cwds: [],
      nodeId: "01M8NX6AYH5V8XB1ZQJ356XVAN",
      sessionNames: [],
      inventory,
      processCwds: () => Promise.resolve({ ok: true, cwds: procs.map((p) => p.cwd), processes: procs }),
    });
    expect(repoOfCalls).toEqual(["/host-repo", "/non-repo", "/non-repo/.rig-worktrees/nested"]);
  });
});
