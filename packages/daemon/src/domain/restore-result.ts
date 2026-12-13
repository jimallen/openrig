import type { LogicalId } from "./logical-id.js";
import type { NodeId } from "./node-id.js";

/**
 * The restore aggregate's result vocabulary (workspaces-pocg.10 C3 Restore): what a restore reports about the snapshot it chose, the seats it
 * brought back and the roster it left out. A value-object module: it imports only the id brands, so the restore orchestrator, the snapshot
 * port, the startup orchestrator, the runtime adapter, the post-restart notifier and `domain/rig-event-types.ts` (the event union) all depend on it and
 * it depends on none of them.
 */

export interface RestoreSnapshotSummary {
  snapshotId: string;
  kind: string;
  createdAt: string;
  ageMs: number;
}

export interface RestoreSnapshotSelection extends RestoreSnapshotSummary {
  mode: "explicit" | "automatic";
  rationale: string;
  newerUsableAlternative: RestoreSnapshotSummary | null;
}

export interface RestoreExcludedNode {
  nodeId: NodeId;
  logicalId: LogicalId;
  reason: "historical_not_in_intended_roster";
}

export interface RestoreResult {
  snapshotId: string;
  preRestoreSnapshotId: string | null;
  rigResult: RestoreRigResult;
  nodes: RestoreNodeResult[];
  warnings: string[];
  blockers?: RestoreValidationBlocker[];
  snapshotSelection?: RestoreSnapshotSelection | undefined;
  intendedRoster?: Array<{ nodeId: NodeId; logicalId: LogicalId }>;
  excludedNodes?: RestoreExcludedNode[];
}

export type RestoreRigResult = "fully_restored" | "partially_restored" | "failed" | "not_attempted";

export interface RestoreValidationBlocker {
  code: string;
  severity: "critical";
  nodeId?: NodeId;
  logicalId?: LogicalId;
  target?: string;
  path?: string;
  message: string;
  remediation: string;
}

/** OF-32 stage 3: the startup source a restore gave a seat it started fresh, as `rig seat launch --fresh` reports its
 *  own (`startupSource`), plus the snapshot's copy, which only restore can use. */
export type RestoreStartupSource =
  /** Re-read from the rig's recorded spec as it is now. The seat's agent spec version before this launch, and the one read. */
  | { kind: "spec"; specSource: string; specPath: string; previousSpecVersion: string | null; specVersion: string }
  /** The context saved by the seat's last successful launch. `not_fresh_listed`: the restore started the seat fresh
   *  without its being listed with --fresh, so it comes back on its saved setup and the spec is not re-read. */
  | { kind: "stored"; reason: "requested" | "no_recorded_source" | "not_in_spec" | "not_fresh_listed" }
  /** A snapshot's copy: the seat has no saved context of its own, or it cannot be used (not JSON, the wrong shape,
   *  another runtime). `snapshotId` (OF-36): the copy came from another snapshot than the restored one, the newest
   *  whose copy can be used; absent when it is the restored snapshot's own copy. `requested` (OF-36 Q2): the operator
   *  named it with `--startup-from snapshot:<id>`. */
  | { kind: "snapshot"; reason: "no_saved_context" | "saved_context_unreadable" | "requested"; snapshotId?: string };

export interface RestoreNodeResult {
  nodeId: NodeId;
  logicalId: LogicalId;
  // L3: `attention_required` is set when the post-launch probe detects a
  // Claude resume-selection prompt. `operator_recovered` is the terminal
  // outcome after `restore.outcome_reconciled`; never produced directly by
  // the orchestrator's restore pipeline (only by reconcileNodeRuntimeTruth).
  //
  // OPR.0.3.4.2 — the ratified five-term restore vocabulary:
  // `resumed` (original session resumed) / `fresh-primed` (deliberate
  // blank-slate launch, policy- or --fresh-driven; replaces the old `fresh`
  // for launches) / `awaiting-decision` (original unresumable + no --fresh:
  // STOPPED with ZERO session running — operator must choose) /
  // `attention_required` (a LIVE session parked on a runtime prompt) /
  // `failed` (genuine harness error only). `awaiting-decision` is never
  // emitted while a session is live. (`fresh` is retained for the legacy
  // continuity-restoring skip path only; `rebuilt`/`operator_recovered` sit
  // outside the five-term split.)
  status: "resumed" | "rebuilt" | "fresh" | "fresh-primed" | "awaiting-decision" | "failed" | "attention_required" | "operator_recovered";
  error?: string;
  /** The operator named this seat in `--fresh` and it was started fresh as asked: a requested fresh start is a clean
   *  outcome, so the rig roll-up does not count it as partial. Absent for a blank-slate start nobody asked for. */
  requestedFresh?: boolean;
  /** The launcher's refusal code when the launch itself was refused (OF-69: `seat_cwd_unusable`), so a caller can branch on it. */
  errorCode?: string;
  /** OF-32 stage 3: where a seat this restore started fresh (not an exact resume) took its startup files from, set
   *  once the seat was launched. Absent for a resumed seat, and when no adapter was available (nothing was given). */
  startupSource?: RestoreStartupSource;
  /** Pane evidence captured when status is `attention_required` (L3, optional). */
  attentionEvidence?: string | null;
  /** workspaces-o9o.3: a failed startup's pane tail (redacted), TRANSIENT: the restore response carries it, and both
   *  persisting emits (restore.completed, restore.subset_completed) strip it. */
  paneTail?: string;
  /** Managed guidance block ids the seat's guidance file still lacks after restore. The seat keeps
   *  its own status (a resumed session is still running); this only discloses the gap. */
  guidanceGaps?: string[];
}
