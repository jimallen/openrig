// The sweep's read-only adapter for the same safety rule used by worktree gc.
import { readTreeFacts } from "./node-worktree-removal-facts.js";
import { removalKeepReasons, type KeepReason } from "../domain/worktree-removal.js";
import type { ProcessCwds, RepoListing, SweepRepo, WorktreeFacts } from "../domain/worktree-sweep.js";

/** A sweep is a snapshot, not an authorization to remove. The operator's gc run rechecks every fact. */
export async function assessSweepRemoval(repo: SweepRepo, tree: WorktreeFacts, listing: RepoListing, processes: ProcessCwds): Promise<readonly KeepReason[]> {
  if (repo.mergeTarget === null) return [{ code: "merge-check-failed", detail: "no merge target is known" }];
  const probe = processes.ok
    ? { result: { cwds: [...processes.cwds], unreadable: 0 }, error: null }
    : { result: null, error: processes.reason };
  const facts = await readTreeFacts({ path: tree.path, head: tree.head, branch: tree.branch, bare: false,
    locked: tree.locked ? "locked" : null, prunable: tree.prunable ? "missing" : null }, tree.path,
  listing.trees.filter((other) => other.path !== tree.path).map((other) => other.path), repo.mainWorktree, probe, {}, repo.mergeTarget);
  // The request does not impose an age floor; gc's own requested floor is rechecked when it runs.
  return removalKeepReasons(facts, { mergeTarget: repo.mergeTarget, olderThanMs: 0, nowMs: Date.now() });
}
