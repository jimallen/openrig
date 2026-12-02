// The one rule that decides whether a seat worktree may be removed, for the CLI's `rig worktree sweep`, which reads the facts and does the removal
// behind its own adapters (workspaces-o2ic.2).
export { OPERATION_MARKERS, dependencyTreeParents, dependencyTreeRootParent, isDependencyTreeRoot, isUnderDependencyTree, looksSecret, removalKeepReasons, assessWorktreeRemoval, within, type KeepCode, type KeepReason, type OperationMarker, type PresentTreeFacts,
  type Read, type RemovalPolicy, type WorktreeRemovalFacts, type WorktreeRemovalFactsReader, surelyWithin } from "./domain/worktree-removal.js";
// workspaces-hcp4: `rig worktree gc`, the opt-in removal built on that rule; the CLI supplies its three ports.
export { collectMergedWorktrees, gcKeepReasons, scopeKeepReasons, type GcInventory, type GcKeepCode, type GcKeepReason, type GcListedTree, type GcPolicy,
  type GcReport, type GcTreeFacts, type GcVerdict, type WorktreeGcPorts } from "./domain/worktree-gc.js";
