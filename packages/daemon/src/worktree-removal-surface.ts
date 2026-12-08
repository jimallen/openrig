// The one rule that decides whether a seat worktree may be removed, for the CLI's `rig worktree sweep`, which reads the facts and does the removal
// behind its own adapters (workspaces-o2ic.2).
export { OPERATION_MARKERS, PYTHON_DIST_INFO_DIR, dependencyTreeCandidate, dependencyTreeCandidates, dependencyTreeParents, dependencyTreeRootParent, isDependencyTreeRoot, isUnderDependencyTree, looksSecret, removalKeepReasons, assessWorktreeRemoval, within, type DependencyTreeCandidate, type DependencyTreeKind, type KeepCode, type KeepReason, type OperationMarker, type PresentTreeFacts,
  type Read, type RemovalPolicy, type WorktreeRemovalFacts, type WorktreeRemovalFactsReader, surelyWithin } from "./domain/worktree/worktree-removal.js";
// workspaces-hcp4 / workspaces-re00: `rig worktree gc`, the opt-in removal built on that rule; the CLI supplies its three ports.
export { checkOwnerPresence, collectMergedWorktrees, evaluateOwnerPresence, gcKeepReasons, scopeKeepReasons, ownerScopeOf, ownerScopeOfSelf, seatMatchesSelf, seatOwnsTree, type DaemonSeatInventorySnapshot, type OwnerScope, type SelfSeatIdentity, type TreeOwnership, type GcInventory, type GcKeepCode, type GcKeepReason, type GcListedTree, type GcPolicy,
  type GcReport, type GcTreeFacts, type GcVerdict, type WorktreeGcPorts, type WorktreeOwnerPresence } from "./domain/worktree/worktree-gc.js";
// workspaces-2kk9 U3: where the shim records a tree's owner, for `--owner` on gc and sweep.
export { OWNER_MARKER_FILE, parseOwnerMarker, validOwnerMarker } from "./domain/worktree-sweep.js";
