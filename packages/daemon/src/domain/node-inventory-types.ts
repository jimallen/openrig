import type { SeatLastRestart } from "./seat-restart-outcome.js";
import type { SeatIdentityVerdict } from "./seat/ports.js";
import type { LogicalId } from "./logical-id.js";
import type { RigId } from "./rig-id.js";
import type { NodeId } from "./node-id.js";
import type { Instant } from "./time-values.js";
import type { OccupantGeneration } from "./occupant-generation.js";
import type { SessionName } from "./session-name.js";
import type { AgentActivity } from "./agent-activity.js";
import type { NodeLifecycleState, NodeOriented, NodeRecoveryGuidance, NodeRestoreOutcome } from "./lifecycle-state-types.js";
import type { NodeWorkspaceInfo } from "./workspace/ports.js";
import type { ContextUsage } from "./context-usage-types.js";
import type { BindingAttachmentType, OccupantLifecycle, ContinuityOutcome, HandoverResult } from "./types.js";

/** The facts of an entry that take a look outside the registry for each seat: at its conversation record, at its launch record and the deployed release. A reader that names
 *  the looks it needs gets an entry without the others: absent means not looked at, never unknown. */
export type SeatLook = "conversationSize" | "personaRelease";

export interface NodeInventoryEntry {
  /** Size of this seat's current conversation record, or an explicit unknown. */
  conversationSize?: import("./seat-conversation-size.js").ConversationSize;
  /** Current occupant's persona compared with the deployed release. */
  personaRelease?: import("./persona-release-drift.js").PersonaReleaseDrift;
  /** workspaces-vf4pb.1: whether this running seat's live Code Mode launch (`sessions.code_mode`) matches its effective declared Code Mode. */
  codeModeDrift?: import("./code-mode-drift.js").CodeModeDrift;
  /** Stable daemon node identity. Health scopes and other canonical records
   * key seats by this value; logicalId remains the human-facing address. */
  nodeId: NodeId;
  rigId: RigId;
  rigName: string;
  logicalId: LogicalId;
  podId: string | null;
  podNamespace?: string | null;
  /**
   * OPR.0.4.6.FAC1: the seat's declared role (`nodes.role`, written by
   * the pod-member path). The workflow binding layer's role→seat
   * candidate filter reads exactly this. null = role-less.
   */
  role: string | null;
  canonicalSessionName: SessionName | null;
  attachmentType?: BindingAttachmentType | null;
  nodeKind: "agent" | "infrastructure";
  runtime: string | null;
  /** The saved runtime is not registered by this daemon. */
  runtimeSupport?: "unsupported";
  /** Effective current status; confirmed session absence projects as detached. */
  sessionStatus: string | null;
  /** Persisted session status, retained for history and registry-based rollups. */
  storedSessionStatus?: string | null;
  /** The latest session was explicitly stopped and has no replacement binding.
   * It remains non-running, but is not a missing member in the rig lifecycle. */
  intentionallyStopped?: boolean;
  // Current projection: an applicable identity failure down-ranks a running
  // session to attention_required; the stored startup result stays unchanged.
  startupStatus: "pending" | "ready" | "attention_required" | "failed" | null;
  /** Persisted startup outcome, before current identity projection. */
  storedStartupStatus?: "pending" | "ready" | "attention_required" | "failed" | null;
  restoreOutcome: NodeRestoreOutcome;
  /** kox5 F1 re-review: the seat's newest in-place restart result, with its cause when one was recorded;
   *  absent when it has none (or the newest is damaged). `rig ps --nodes` shows a failed one. */
  lastRestart?: SeatLastRestart;
  // OPR.0.4.3.06 — challenge-verified orientation, surfaced beside (never
  // folded into) startupStatus.
  oriented: NodeOriented;
  lifecycleState: NodeLifecycleState;
  occupantLifecycle: OccupantLifecycle;
  continuityOutcome: ContinuityOutcome | null;
  handoverResult: HandoverResult;
  previousOccupant: string | null;
  handoverAt: string | null;
  tmuxAttachCommand: string | null;
  resumeCommand: string | null;
  recoveryGuidance: NodeRecoveryGuidance | null;
  latestError: string | null;
  // Extended fields
  model: string | null;
  agentRef: string | null;
  profile: string | null;
  codexConfigProfile?: string | null;
  /** OPR.0.4.8.3 Seam B: attached permission_policy REF, or null when none is attached. */
  permissionPolicy?: string | null;
  resolvedSpecName: string | null;
  resolvedSpecVersion: string | null;
  resolvedSpecHash: string | null;
  cwd: string | null;
  restorePolicy: string | null;
  resumeType: string | null;
  resumeToken: string | null;
  startupCompletedAt: string | null;
  agentActivity?: AgentActivity | undefined;
  /** OF-267 — what the seat's newest runtime hook supports saying about busy or idle (never busy from a stale hook). */
  seatPosture?: import("./seat-posture.js").SeatPosture;
  /** OF-278: messages waiting for this seat, when there is a wait worth saying (domain/seat-messaging/held-messages.ts). */
  heldMessages?: import("./seat-messaging/ports.js").HeldMessages;
  /** workspaces-9oyay: present on a running seat whose Claude was launched without the accept setting, unless `heldMessages.line` already says so. */
  lacksSetting?: { line: string };
  /** OF-286: present while a Pi or OMP seat is flagged as looping on model errors (3 failed requests in 15 min). It marks the seat in `rig ps`
   *  (ATTN and the reason); the seat's activity, readiness and send gating are unchanged. */
  modelErrorLoop?: import("./seat-model-error-loop.js").SeatModelErrorLoop;
  /** workspaces-0yz3: the seat's table status, decided once by the daemon (seat-status.ts, which holds the order of the rungs). Set where the
   *  activity is attached; absent on an entry that has not been through that step. Readers render it and never re-derive it. */
  seatStatus?: import("./seat-status.js").SeatStatus;
  contextUsage?: ContextUsage;
  /** Health of the daemon-owned transcript capture for this seat. */
  transcriptIngest?: import("./transcript-store.js").TranscriptIngestHealth & {
    runtime: string | null;
  };
  /**
   * Slice 15 — `terminal-active` primitive (tmux byte-stream).
   *
   *   true  → seat is currently producing tmux output (window_activity
   *           timestamp within the silence window)
   *   false → seat is silent past the threshold
   *   null  → no signal (not tmux-bound, or transient read error).
   *           Distinct from `false`: consumers
   *           treat `null` as "no observation right now", not "definitely
   *           idle".
   *
   * MUST NOT be derived from `hasAssignedWork` or queue/assignment state.
   * The non-inference contract (slice 15 README + IMPL-PRD §2.3) is the
   * core correctness item: this field is computed independently from
   * `hasAssignedWork`.
   */
  terminalActive?: boolean | null | undefined;
  /** S19 — the arbitrated three-axis taxonomy state served from the ONE oracle
   *  (SeatActivityService ladder). `display` is computed server-side via the single
   *  deriveDisplayActivity bridge so no consumer re-derives vocabulary. Absent = old
   *  enrichment path; null = oracle has no state for this seat (honest). */
  activityState?: {
    activity: string;
    display: string;
    needsInput: { count: number; reason: string | null };
    /** workspaces-de3o: the arbitrated needs-input answer (arbitratedNeedsInputSignal, seat-status.ts) over the oracle's state: true (the
     *  seat waits), false (an authoritative rung observed it clear), null (no answer; the hook store decides). Absent on an older
     *  enrichment path. */
    needsInputSignal?: boolean | null | undefined;
    decidedBy: string | null;
    seq: number;
    lastSwap: { generation: OccupantGeneration; at: Instant } | null;
  } | null | undefined;
  /**
   * ARCH RULING 3a947fb1 (FR-7 additive) — the seat's RAW `lastActivityAt`
   * fact (SeatActivity.lastActivityAt), projected per-seat alongside
   * `terminalActive`. ISO string when an observation exists; `null` when
   * the seat has no observation (never polled / non-tmux); `undefined`
   * when no SeatActivityService is wired — exactly the honest-absence
   * ladder `terminalActive` uses. NO `ageSeconds` sibling: age is a VIEW
   * derived at the renderer from this fact + a reader clock (C3).
   */
  lastActivityAt?: string | null | undefined;
  /**
   * Slice 15 — `has-work-to-do` primitive. Derived from queue/assignment
   * projection (pending, in-progress, or blocked qitems whose
   * `destination_session` matches this seat's canonical coordinate).
   *
   * MUST NOT be derived from `terminalActive` or tmux output. Two
   * orthogonal primitives, never one inferred from the other.
   */
  hasAssignedWork?: boolean;
  /** Total active qitems assigned to this seat (pending + in-progress + blocked). */
  assignedWorkCount?: number;
  /** Optional count of pending qitems assigned to this seat (cheap aggregate). */
  pendingWorkCount?: number;
  /** Optional count of claimed in-progress qitems assigned to this seat. */
  inProgressWorkCount?: number;
  /** Optional count of blocked qitems still assigned to this seat. */
  blockedWorkCount?: number;
  /**
   * OPR.0.4.3.19 — liveness identity verdict (the THIRD axis). Present when
   * the SeatIdentityReconciler has recorded a verdict for this node; absent
   * (undefined) when never polled. A `mismatch`/`pane_missing` verdict
   * down-ranks the node's `lifecycleState`/`occupantLifecycle` away from
   * running/active and carries the evidence. MUST NOT be derived from
   * `terminalActive`, `hasAssignedWork`, or any queue/classifier/hook
   * heartbeat — process identity only.
   */
  identityVerdict?: SeatIdentityVerdict | null;
  /** OPR.0.3.4.11 — held reason derived from the latest `node.held` event.
   *  Null when no held event, or superseded by a running session / later launch. */
  heldReason?: string | null;
  /** PL-007: per-node workspace block when the rig declares a workspace.
   *  workspaceRoot mirrors RigSpec.workspace.workspaceRoot. activeRepo is
   *  the repo whose path contains the node's cwd, or RigSpec.workspace.
   *  defaultRepo when no containing repo is found. kind is the kind of
   *  the active repo, or `knowledge` when cwd is under knowledgeRoot.
   *  null when the rig does not declare a workspace. */
  workspace?: NodeWorkspaceInfo | null;
}
