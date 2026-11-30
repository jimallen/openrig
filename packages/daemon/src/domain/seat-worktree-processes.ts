import { formatWorktreeProcess, parseOwnerMarker, type ProcessCwds } from "./worktree-sweep.js";
import { surelyWithin } from "./worktree-removal.js";
import type { WorktreeInventory } from "./worktree-sweep-service.js";

/** Inspect only worktrees attributed to this seat. Failures are warnings, not evidence that nothing is running. */
export async function seatWorktreeProcessWarnings(input: {
  cwds: readonly string[]; seatCwd?: string | null; nodeId: string; sessionNames: readonly string[];
  inventory: WorktreeInventory; processCwds(): Promise<ProcessCwds>;
}): Promise<string[]> {
  const warnings: string[] = [];
  const processes = await input.processCwds();
  if (!processes.ok) warnings.push(`Could not inspect all seat worktree processes: ${processes.reason}`);
  if (!processes.processes) return warnings.length ? warnings : ["Could not inspect seat worktree process identities."];
  const seen = new Set<string>();
  const found = new Set<number>();
  // A seat can create a worktree in another repository; discover its repo from each live process inside the placement root too.
  const processTreeCwds = processes.processes.map((p) => p.cwd).filter((cwd) => cwd.split("/").includes(".rig-worktrees"));
  for (const cwd of new Set([...input.cwds, ...processTreeCwds])) {
    try {
      const repo = await input.inventory.repoOf(cwd);
      if (!repo || seen.has(repo.commonDir)) continue;
      seen.add(repo.commonDir);
      const listing = await input.inventory.list(repo);
      for (const tree of listing.trees) {
        if (tree.factError) warnings.push(`Could not fully inspect worktree ${tree.path}: ${tree.factError}`);
        const owner = tree.ownerMarker && parseOwnerMarker(tree.ownerMarker);
        const owned = owner ? (owner.node ? owner.node === input.nodeId : !!owner.session && input.sessionNames.includes(owner.session))
          : !!input.seatCwd && surelyWithin(tree.path, input.seatCwd);
        if (!owned) continue;
        for (const p of processes.processes) {
          if (!found.has(p.pid) && surelyWithin(tree.path, p.cwd)) {
            found.add(p.pid);
            warnings.push(`${formatWorktreeProcess(p)}. Check start time and parent before stopping this PID; nothing was stopped automatically.`);
          }
        }
      }
    } catch (err) { warnings.push(`Could not inspect worktrees for ${cwd}: ${err instanceof Error ? err.message : String(err)}`); }
  }
  return warnings;
}
