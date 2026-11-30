import { describe, expect, it } from "vitest";
import { seatWorktreeProcessWarnings } from "../src/domain/seat-worktree-processes.js";
import type { WorktreeInventory } from "../src/domain/worktree-sweep-service.js";
import type { WorktreeFacts } from "../src/domain/worktree-sweep.js";

describe("removed seat worktree process reporting", () => {
  it("reports only processes in this node's trees, with a per-PID identity check and stop command", async () => {
    const facts = (path: string, ownerMarker: string): WorktreeFacts => ({ path, ownerMarker, prunable: false, locked: false, branch: null, head: null, dirtyEntries: 0, factError: null });
    const inventory: WorktreeInventory = {
      repoOf: () => Promise.resolve({ commonDir: "/r/.git", mainWorktree: "/r" }),
      list: () => Promise.resolve({ trees: [facts("/r/.rig-worktrees/a", "node=one\nsession=s@r"), facts("/r/.rig-worktrees/b", "node=other\nsession=s@r")], rigWorktreeEntries: [] }),
    };
    const processes = [
      { pid: 12, ppid: 2, startedAt: "Mon Nov 30 12:00:00 2026", cwd: "/r/.rig-worktrees/a/sub", command: "sleep 60" },
      { pid: 13, ppid: 2, startedAt: "time", cwd: "/r/.rig-worktrees/b", command: "other" },
      { pid: 14, ppid: 2, startedAt: "time", cwd: "/r/.rig-worktrees/ab", command: "sibling" },
    ];
    const warnings = await seatWorktreeProcessWarnings({ cwds: ["/r", "/r"], nodeId: "one", sessionNames: ["s@r"], inventory, processCwds: () => Promise.resolve({ ok: true, cwds: processes.map((p) => p.cwd), processes }) });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("pid 12 parent 2 started Mon Nov 30 12:00:00 2026 cwd /r/.rig-worktrees/a/sub command sleep 60");
    expect(warnings[0]).toContain("ps -o lstart= -p 12; stop: kill 12");
    expect(warnings[0]).toContain("nothing was stopped automatically");
  });

  it("reports an inspection failure instead of saying no processes exist", async () => {
    const warnings = await seatWorktreeProcessWarnings({ cwds: [], nodeId: "one", sessionNames: [], inventory: { repoOf: () => Promise.resolve(null), list: () => Promise.resolve({ trees: [], rigWorktreeEntries: [] }) }, processCwds: () => Promise.resolve({ ok: false, reason: "unavailable" }) });
    expect(warnings).toEqual(["Could not inspect all seat worktree processes: unavailable"]);
  });
  it("reports a readable held process as well as an incomplete survey", async () => {
    const tree: WorktreeFacts = { path: "/r/.rig-worktrees/a", ownerMarker: "node=one", prunable: false, locked: false, branch: null, head: null, dirtyEntries: 0, factError: null };
    const p = { pid: 12, ppid: 1, startedAt: "time", cwd: tree.path, command: "sleep" };
    const inventory: WorktreeInventory = { repoOf: () => Promise.resolve({ commonDir: "/r/.git", mainWorktree: "/r" }), list: () => Promise.resolve({ trees: [tree], rigWorktreeEntries: [] }) };
    const warnings = await seatWorktreeProcessWarnings({ cwds: ["/r"], nodeId: "one", sessionNames: [], inventory, processCwds: () => Promise.resolve({ ok: false, reason: "EACCES", cwds: [p.cwd], processes: [p] }) });
    expect(warnings.join("\n")).toContain("EACCES");
    expect(warnings.join("\n")).toContain("pid 12 parent");
  });
});
