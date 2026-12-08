// Lifecycle-projection value types (workspaces-pocg.10.19): pure leaf definitions for node
// restore outcomes, startup orientation, recovery guidance, and node/rig lifecycle states.

// L3 extends with `attention_required` (Claude resume-selection prompt proxy)
// and `operator_recovered` (terminal post-reconciliation outcome — never produced
// directly by restore, only emitted via `restore.outcome_reconciled`).
// OPR.0.3.4.2 - carries the five-term restore vocabulary into `rig ps`.
export type NodeRestoreOutcome = "resumed" | "rebuilt" | "fresh" | "fresh-primed" | "awaiting-decision" | "failed" | "attention_required" | "operator_recovered" | "n-a";

// OPR.0.4.3.06 — challenge-verified startup orientation, DISTINCT from
// startupStatus (`ready` = delivered/interactive only). `verified` = a proof
// answering this launch's challenge was accepted; `missing` = challenged, not
// yet proven; `rejected` = the latest proof for this challenge was rejected;
// `n-a` = never challenged (resumed restore / non-agent / skip-harness).
export type NodeOriented = "verified" | "missing" | "rejected" | "n-a";

export interface NodeRecoveryGuidance {
  summary: string;
  commands: string[];
  notes: string[];
}

// Per-node lifecycle projection derived from session/restore state plus snapshot resume metadata.
// L2 cold-start truth model: distinguishes a recoverable detached node from a node that would
// fresh-launch, and surfaces "attention required" for the post-L3 Claude resume-prompt proxy.
export type NodeLifecycleState = "running" | "detached" | "recoverable" | "attention_required";

// Per-rig lifecycle aggregate folded from per-node states.
//   running           — every node is running.
//   recoverable       — every node is non-running and at least one node has a usable snapshot token.
//   stopped           — every node is non-running and no node has a usable snapshot token.
//   degraded          — mixed running + non-running on the same rig.
//   attention_required — any node is attention_required (priority over above).
export type RigLifecycleState = "running" | "recoverable" | "stopped" | "degraded" | "attention_required";
