// A seat's worktrees, read when the seat is removed (rig remove, rig shrink, rig-here remove-seat). Bounded context: seat worktree placement, beside
// the sweep (worktree-sweep.ts), whose owner rule, classes and next command it reuses. Report only: nothing here removes a tree or stops a process.
//
// workspaces-2kk9 U1 (CoS go 2026-12-03 07:08Z, warn only): every tree the seat owns is named as left behind, with the class the sweep gives it once
// its owner is gone and the sweep's next command, so a retired seat's trees are seen when they lose their owner. Before this only the processes
// still running inside them were reported. A failed read is a line saying so, never "no trees".
import { classifyWorktree, escapeSweepField, formatWorktreeProcess, nextCommand, parseOwnerMarker, type LiveSeats, type ProcessCwds, type WorktreeFacts } from "./worktree-sweep.js";
import { surelyWithin } from "./worktree-removal.js";
import type { WorktreeInventory } from "./worktree-sweep-service.js";

/** The most trees one removal names; the rest are counted, and the sweep notice lists them all. */
export const SEAT_LEFT_TREES_MAX = 20;

/** The seat being removed is no longer live, so its own trees are judged as the sweep will judge them once it is gone. */
const NO_LIVE_SEATS: LiveSeats = { sessions: new Set<string>(), nodeIds: new Set<string>() };

function ownedBy(tree: WorktreeFacts, nodeId: string, sessionNames: readonly string[], seatCwd: string | null | undefined): boolean {
  const owner = tree.ownerMarker && parseOwnerMarker(tree.ownerMarker);
  return owner ? (owner.node ? owner.node === nodeId : !!owner.session && sessionNames.includes(owner.session))
    : !!seatCwd && surelyWithin(tree.path, seatCwd);
}

/** The warnings for a seat's removal: each worktree it owns, left behind, with the processes still inside it. Failures are warnings, not evidence that nothing is there. */
export async function seatWorktreeWarnings(input: {
  cwds: readonly string[]; seatCwd?: string | null; nodeId: string; sessionNames: readonly string[];
  inventory: WorktreeInventory; processCwds(): Promise<ProcessCwds>;
}): Promise<string[]> {
  const warnings: string[] = [];
  const processes = await input.processCwds();
  if (!processes.ok) warnings.push(`Could not inspect all seat worktree processes: ${processes.reason}`);
  else if (!processes.processes) warnings.push("Could not inspect seat worktree process identities.");
  const seen = new Set<string>();
  const found = new Set<number>();
  let listed = 0;
  let unlisted = 0;
  // A seat can create a worktree in another repository; discover its repo from each live process inside the placement root too.
  const processTreeCwds = (processes.processes ?? []).map((p) => p.cwd).filter((cwd) => cwd.split("/").includes(".rig-worktrees"));
  for (const cwd of new Set([...input.cwds, ...processTreeCwds])) {
    try {
      const repo = await input.inventory.repoOf(cwd);
      if (!repo || seen.has(repo.commonDir)) continue;
      seen.add(repo.commonDir);
      const listing = await input.inventory.list(repo);
      for (const tree of listing.trees) {
        if (!ownedBy(tree, input.nodeId, input.sessionNames, input.seatCwd)) {
          if (tree.factError) warnings.push(`Could not fully inspect worktree ${escapeSweepField(tree.path)}: ${escapeSweepField(tree.factError)}`);
          continue;
        }
        if (listed < SEAT_LEFT_TREES_MAX) {
          const { cls, why } = classifyWorktree(tree, repo, NO_LIVE_SEATS, processes);
          const branch = tree.branch === null ? "detached HEAD" : `branch ${escapeSweepField(tree.branch)}`;
          warnings.push(`Worktree ${escapeSweepField(tree.path)} (${branch}) is left behind: ${cls}, ${why}; next: ${nextCommand(cls, repo, tree.path)}`);
          listed++;
        } else unlisted++;
        for (const p of processes.processes ?? []) {
          if (!found.has(p.pid) && surelyWithin(tree.path, p.cwd)) {
            found.add(p.pid);
            warnings.push(`${formatWorktreeProcess(p)}. Check start time and parent before stopping this PID; nothing was stopped automatically.`);
          }
        }
      }
    } catch (err) { warnings.push(`Could not inspect worktrees for ${cwd}: ${err instanceof Error ? err.message : String(err)}`); }
  }
  if (unlisted > 0) warnings.push(`${unlisted} more worktree(s) this seat made are left behind; the worktree sweep notice to the rig's Chief of Staff lists them all.`);
  return warnings;
}
