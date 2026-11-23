import type { StartupSubmissionDiagnostic } from "./startup-submission-evidence.js";
import type { QitemId } from "./qitem-id.js";
import type { LogicalId } from "./logical-id.js";
import { RigId } from "./rig-id.js";
import type { NodeId } from "./node-id.js";
import type { SessionName } from "./session-name.js";
import type { PluginType, Vendor } from "./runtime.js";

export interface Rig {
  id: RigId;
  name: string;
  createdAt: string;
  updatedAt: string;
}

export interface Pod {
  id: string;
  rigId: RigId;
  namespace: string;
  label: string;
  summary: string | null;
  continuityPolicyJson: string | null;
  createdAt: string;
}

export interface ContinuityState {
  podId: string;
  nodeId: NodeId;
  status: "healthy" | "degraded" | "restoring";
  artifactsJson: string | null;
  lastSyncAt: string | null;
  updatedAt: string;
}

export interface Node {
  id: NodeId;
  rigId: RigId;
  logicalId: LogicalId;
  role: string | null;
  runtime: string | null;
  model: string | null;
  effort?: string | null;
  /** The seat declared `remote_control: true`; persisted so restore and successor launches know it. */
  remoteControl?: boolean;
  /** The seat declared `ask_in_modal: true` (nodes.ask_in_modal); persisted so restore and successor launches know it. */
  askInModal?: boolean;
  /** The seat declared `code_mode: true` (nodes.code_mode); persisted so restore, handover and the resume probe know it. */
  codeMode?: boolean;
  /** The seat's own Claude config home (nodes.claude_config_dir, canonical absolute path); absent = the daemon's own. */
  claudeConfigDir?: string;
  /** The pda agent this seat drives (runtime pda only; nodes.pda_binding). Absent for every other seat. */
  pda?: import("./runner-vocabulary.js").PdaBinding;
  /** Set (to the reason) ONLY when nodes.pda_binding is damaged: the value above then reads as absent, but a
   *  damaged column is not an absent one, so a launch or a copy that needs the binding must refuse on this. */
  pdaBindingUnreadable?: string;
  /** OPR.0.7.0.7: the seat's explicit effort choice (rig seat set-effort); null = none. */
  effortChoice?: string | null;
  codexConfigProfile?: string | null;
  /** OPR.0.4.8.3 Seam B: attached permission_policy REF (builtin:<name> or spec-relative custom
   *  path), or null when none is attached (= the floor). */
  permissionPolicy?: string | null;
  cwd: string | null;
  surfaceHint: string | null;
  workspace: string | null;
  restorePolicy: string | null;
  packageRefs: string[];
  podId: string | null;
  agentRef: string | null;
  profile: string | null;
  label: string | null;
  /** Exact validated RigSpec declaration retained for export/recreate fidelity. */
  sessionSource?: SessionSourceSpec | null;
  /** OF-45: set (to the reason) ONLY when the saved package_refs / session_source_json column is damaged (not JSON, or
   *  the wrong shape). The matching value above then reads as empty, but a damaged column is not an absent one: a
   *  decision or a copy that depends on the value must refuse on this marker (a literal JSON null is a real "none"). */
  packageRefsUnreadable?: string;
  sessionSourceUnreadable?: string;
  resolvedSpecName: string | null;
  resolvedSpecVersion: string | null;
  resolvedSpecHash: string | null;
  occupantLifecycle: OccupantLifecycle | null;
  continuityOutcome: ContinuityOutcome | null;
  handoverResult: HandoverResult;
  previousOccupant: string | null;
  handoverAt: string | null;
  createdAt: string;
}

export interface Edge {
  id: string;
  rigId: RigId;
  sourceId: NodeId;
  targetId: NodeId;
  kind: string;
  createdAt: string;
}

/** How a seat is attached: a tmux pane (until cutover), an hc terminal, or an outbound-only external CLI. The column default stays
 *  'tmux' (SQLite cannot change one), so a writer of an hc seat must name `hc` itself. */
export type BindingAttachmentType = "tmux" | "hc" | "external_cli";

export interface Binding {
  id: string;
  nodeId: NodeId;
  attachmentType?: BindingAttachmentType;
  tmuxSession: SessionName | null;
  tmuxWindow: string | null;
  tmuxPane: string | null;
  /** The address of the seat's hc terminal (`t7`) once it is bound under hc; NULL on a tmux row and on an hc row not yet launched. */
  terminalAddress?: string | null;
  externalSessionName?: SessionName | null;
  updatedAt: string;
}

export interface Session {
  id: string;
  nodeId: NodeId;
  sessionName: SessionName;
  status: string;
  resumeType: string | null;
  resumeToken: string | null;
  // OPR.0.4.3.20 FR-3/FR-6 — resume ledger provenance + verification freshness.
  // Optional so pre-45 rows and old serialized snapshots degrade (undefined →
  // treated as missing/unverified in the restore plan), never a crash.
  resumeProvenance?: string | null;
  resumeLastVerified?: string | null;
  resumeLastProbeStatus?: string | null;
  restorePolicy: string;
  lastSeenAt: string | null;
  createdAt: string;
  origin: "launched" | "claimed";
  startupStatus: "pending" | "ready" | "attention_required" | "failed";
  startupCompletedAt: string | null;
  /** True when the launch was a deliberate fresh start (OF-30). Absent on rows and snapshots written before it. */
  freshStart?: boolean;
}

// -- Event types --

export type RigEvent =
  | { type: "proof.judged" | "proof.sources_changed"; scope: string; revision: string }
  | { type: "event.delivery_poisoned"; poisonedSeq: number; error: string; payloadSha: string }
  | { type: "rig.created"; rigId: RigId }
  /** OF-102: an operator recorded or replaced the rig's spec source (rigs.spec_source_path); from is null when none was recorded. */
  | { type: "rig.spec_source_changed"; rigId: RigId; from: string | null; to: string; operator: string;
      /** Whether the operator name is proven by the transport session header or only claimed in the request body. */
      operatorIdentity: "transport:v1" | "claimed:v1";
      /** What admitted the write: the operator bearer (when the daemon has one) or, with none configured, the trusted spec root alone. */
      authorizedBy: "operator_bearer" | "trusted_spec_root" }
  // B8 / slice-07 A3 — the durable model-divergence proclamation record: effective vs pinned at the
  // earliest reliable read, with every channel's delivery outcome (delivered/failed/deferred) named.
  | {
      type: "seat.model_divergence";
      rigId: RigId;
      nodeId: NodeId;
      sessionName: string;
      runtime: string | null;
      pinnedModel: string;
      effectiveModel: string;
      diagnosis: string | null;
      channels: Array<{ channel: string; target: string | null; status: string; detail?: string }>;
    }
  | { type: "rig.deleted"; rigId: RigId }
  | { type: "node.added"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId }
  | { type: "node.removed"; rigId: RigId; nodeId: NodeId }
  /** OF-208: a seat's iOS simulator was erased (`simctl erase`; the udid stays). `reason` is why; `capBytes` is set for over_size_cap. */
  | { type: "simulator.erased"; rigId: RigId; nodeId: NodeId; seat: string; udid: string; name: string; sizeBytes: number | null; reason: "seat_removed" | "rig_deleted" | "over_size_cap"; capBytes?: number }
  | { type: "rig.edge_added"; rigId: RigId; edgeId: string; from: string; to: string; kind: string; reason: string | null; operator: string | null }
  | { type: "binding.updated"; rigId: RigId; nodeId: NodeId }
  | { type: "session.status_changed"; rigId: RigId; nodeId: NodeId; status: string }
  | { type: "session.detached"; rigId: RigId; nodeId: NodeId; sessionName: string }
  // S5 (OPR.0.5.4.7) — seat-lifecycle audit trail: the three supported seat verbs each persist
  // their mutation with actor + reason in the same transaction as the mutation itself.
  | { type: "node.model_changed"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; from: string | null; to: string; reason: string; operator: string | null }
  | { type: "node.effort_changed"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; from: string | null; to: string | null; reason: string; operator: string | null }
  // A seat's own Claude config home set or cleared (rig seat set-claude-home); paths only (null = the daemon's own).
  | { type: "node.claude_home_changed"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; from: string | null; to: string | null; reason: string; operator: string | null }
  // Per-seat Codex MCP servers (rig seat set-mcp): one server switched on or off for one seat instance.
  | { type: "node.mcp_server_changed"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; server: string; from: "on" | "off"; to: "on" | "off"; reason: string; actor: string; declaredIn: string | null; declarationSha256: string | null; commandSha256: string | null; warning: string | null; specSource: "recorded" | "operator" | null; specSha256: string | null }
  // OF-283 (rig seat apply-spec): a seat's retained spec fields rewritten from the spec, on an explicit apply (a Pi seat's three, a
  // Claude Code seat's remote_control, ask_in_modal and code_mode). Names only: never an environment value. `fields` are the ones that changed;
  // envAdded and envRemoved are empty for a Claude Code seat.
  | { type: "node.spec_fields_applied"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; fields: Array<"env_passthrough" | "model_overrides" | "pi.link_operator_models" | "remote_control" | "ask_in_modal" | "code_mode">; envAdded: string[]; envRemoved: string[]; actor: string; reason: string | null; declaredIn: string; specSource: "recorded" | "operator"; specSha256: string;
      // agent_ref / profile realigned to the spec member, old -> new (present only when one changed). A ref is a path, never a secret.
      identity?: Array<{ field: "agent_ref" | "profile"; from: string | null; to: string | null }>;
      // A surge seat (<member><N>): the spec member it was read from. Its own per-seat fields are not rewritten.
      surgeOf?: string }
  | { type: "node.permissions_changed"; rigId: RigId; nodeId: NodeId; from: unknown; to: unknown; actor: string; reason: string; source: "seat_selection"; effect: "future_launches_only" }
  | { type: "session.stopped"; rigId: RigId; nodeId: NodeId; sessionName: string; reason: string; operator: string | null }
  | { type: "session.cleaned"; rigId: RigId; nodeId: NodeId; sessionName: string | null; reason: string; operator: string | null; actions: { sessionsExited: string[]; bindingCleared: boolean } }
  | { type: "node.launched"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; sessionName: string }
  | { type: "topology.roster_recorded"; rigId: RigId; intendedNodeIds: NodeId[]; source: "materialized_topology" }
  // OPR.0.7.0.5 — in-place restart (same conversation, same pane). Started is persisted before any signal, so
  // a request that waited behind it, or a restart that never recorded a result, is refused rather than repeated.
  | { type: "seat.restart_in_place_started"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; sessionName: string; pane: string; paneShape: "shell_backed" | "direct_native" | "script_backed"; oldPid: number; oldStartedAt: string | null; codexHome: string; reason: string; operator: string | null }
  | { type: "seat.restart_in_place_finished"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; sessionName: string; outcome: "restarted_account_unverified" | "not_started" | "incomplete" | "native_unknown"; newPid: number | null; newStartedAt: string | null; codexHome: string; paneHeld: boolean; accountLinesAtRestart: Record<string, number> | null; finishedAt: string }
  | { type: "seat.fresh_launched"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; sessionName: string; sessionId: string; supersededSessionIds: string[]; retiringGeneration: string | null; newGeneration: string; nativeSessionId: string | null; nativeSessionIdReason?: string; model: string | null; effort?: string | null; startupPolicyHash: string; startupSource?: "spec" | "stored" | "snapshot"; specSource?: string; snapshotId?: string; reason: string; operator: string | null; /** workspaces-o9o.8: held relaunch checks the operator launched anyway. */ despite?: Array<"lease" | "children">; status: "ready" | "attention_required" }
  /** workspaces-o9o.30: a fresh launch compared a seat's recorded skill selection with its spec's. A replay of saved
   *  startup files (which never reconciles skills) records every drift it finds, with the `fix`; a launch that finds the
   *  skills in line (a spec launch reconciled them, or a replay found no drift) records empty lists, only while a drift
   *  is shown, which clears it. `rig seat status` reports the newest. */
  | { type: "seat.skills_drift_observed"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; sessionName: string; specSource: string; startupSource: "spec" | "stored" | "snapshot"; snapshotId?: string; extra: string[]; missing: string[]; fix?: string }
  | { type: "seat.fresh_launch_failed"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; sessionName: string; sessionId: string; supersededSessionIds: string[]; retiringGeneration: string | null; newGeneration: string | null; model: string | null; effort?: string | null; startupPolicyHash: string; reason: string; operator: string | null; errors: string[] }
  | { type: "snapshot.created"; rigId: RigId; snapshotId: string; kind: string }
  | { type: "restore.started"; rigId: RigId; snapshotId: string; snapshotSelection?: RestoreSnapshotSelection; intendedRoster?: Array<{ nodeId: NodeId; logicalId: LogicalId }>; excludedNodes?: RestoreExcludedNode[] }
  | { type: "restore.completed"; rigId: RigId; snapshotId: string; result: RestoreResult }
  | { type: "restore.subset_completed"; rigId: RigId; snapshotId: string; result: RestoreResult }
  | { type: "node.held"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; reason: string }
  // L3: appended (never replaces) when reconcileNodeRuntimeTruth upgrades a
  // failed/attention_required restoreOutcome to operator_recovered after
  // visible-runtime-evidence preconditions hold. The original failure event
  // is preserved in the log; this event records the audit trail of the upgrade.
  | { type: "restore.outcome_reconciled"; rigId: RigId; nodeId: NodeId; attemptId: number; from: "failed" | "attention_required"; to: "operator_recovered"; evidence: { tmux: boolean; fgProcess: Vendor | string; resumeTokenUsed: boolean; paneState: "usable" } | { source: string; reason?: string; kind?: string; state?: string; runtimeCwdVerified?: boolean } }
  | { type: "agent.activity"; rigId: RigId; nodeId: NodeId; sessionName: string; runtime: string | null; activity: AgentActivity }
  // OPR.0.4.1.10 — audit record for a --dangerously-interact send that drove a target's interactive
  // prompt / permission block. overrideReason = caller's --reason; detectedReason/evidenceSource =
  // what the classifier saw (kept distinct so permission_prompt vs selection_prompt vs unknown stays visible).
  | { type: "transport.prompt_override"; rigId: RigId; nodeId: NodeId; sessionName: string; actorSession: string | null; detectedState: string; detectedReason: string; evidenceSource: string; overrideReason: string | null }
  // OPR.0.4.6.PI1 FR-5 — "rpc" provenance is ADDITIVE: Pi session identity comes
  // from the pi-runner's RPC get_state / typed events, never pane scraping.
  | { type: "agent.session_identity"; rigId: RigId; nodeId: NodeId; sessionName: string; runtime: string; sessionId: string; provenance: "hook" | "scrape" | "rpc" }
  // OPR.0.4.0.22 — append-only audit of a managed resume-token write. Emitted
  // on an operator set (`operator_set`) and on reconcile capture-on-adopt
  // (`reconcile_capture`). NEVER carries the raw token (credential-class);
  // `redacted: true` marks that the token value is intentionally omitted.
  /** pda L2a: an operator asked a pda seat's runner to retry its held message (ids and codes only, never content). */
  | { type: "seat.question_auto_answered"; rigId: RigId; nodeId: NodeId; sessionName: string; questionId: string; askedAt: string; takenAt: string; waitedMs: number; waitConfiguredMs: number; questions: Array<{ question: string; chosen: string }> }
  | { type: "seat.question_held"; rigId: RigId; nodeId: NodeId; sessionName: string; questionId: string; askedAt: string; reason: string }
  | { type: "seat.pda_release_requested"; rigId: RigId; nodeId: NodeId; sessionName: string; heldRequestId: string; heldCode: string; reason: string; actor: string | null }
  | { type: "session.resume_token_set"; rigId: RigId; nodeId: NodeId; sessionName: string; sessionId: string; resumeType: string; previousProvenance: "hook" | "scrape" | "operator" | null; newProvenance: "operator" | "scrape"; source: "operator_set" | "reconcile_capture"; reason?: string; operator?: string;
      /** workspaces-dnec: the operator overrode the refusal of a token other seats held; `heldBy` names them (never the token). */
      heldByOtherSeatOverride?: true; heldBy?: string[]; redacted: true }
  // OPR.0.4.3.20 FR-3 — append-only observability of an adoption-boundary
  // resume-token capture (reconcile / adopt / bind). `captured` records a
  // successful persist (provenance "adoption"); `preserved` records that a valid
  // token WAS derived but the provenance guard refused the write because a
  // higher-rank token (hook/operator) already exists — the ledger is correctly
  // kept and the event must NOT falsely claim a captured adoption write;
  // `skipped` records an honest failure (the seat SHOULD have resumed but the
  // token was not derivable) with a stated reason — the "surfaced loudly, no
  // silent gap" AC. Terminal/unknown runtimes are exempt and emit NO event.
  // Carries resumeType/provenance, never the raw token (`redacted: true` = the
  // token value is intentionally omitted; this is observability, NOT a
  // secret-boundary control — resume tokens are not treated as secret per the
  // 2026-07-02 founder ruling).
  | { type: "session.resume_token_captured"; rigId: RigId; nodeId: NodeId; sessionName: string; sessionId: string; runtime: string; outcome: "captured" | "preserved" | "skipped"; resumeType?: string; provenance?: "adoption"; reason?: "missing_sidecar" | "parse_error" | "probe_timeout" | "invalid_token" | "stale_sidecar" | "higher_rank_present" | "process_table_unavailable" | "held_by_other_seat" | "holders_unreadable" | "no_session_row"; redacted: true }
  | { type: "seat.attention_cleared"; rigId: RigId; nodeId: NodeId; sessionName: string; from: string; to: "ready"; clearedBy: "evidence" | "operator_attestation"; evidence?: { kind: string; state?: string; reason?: string }; reason?: string; previousError: string | null }
  | { type: "rig.imported"; rigId: RigId; specName: string; specVersion: string }
  // Package events (cross-rig, no rigId)
  | { type: "package.validated"; packageName: string; valid: boolean }
  | { type: "package.planned"; packageName: string; actionable: number; deferred: number; conflicts: number }
  | { type: "package.installed"; packageName: string; packageVersion: string; installId: string; applied: number; deferred: number }
  | { type: "package.rolledback"; installId: string; restored: number }
  | { type: "package.install_failed"; packageName: string; code: string; message: string }
  // Bootstrap events (cross-rig, no rigId)
  | { type: "bootstrap.planned"; runId: string; sourceRef: string; stages: number }
  | { type: "bootstrap.started"; runId: string; sourceRef: string }
  | { type: "bootstrap.completed"; runId: string; rigId: RigId; sourceRef: string }
  | { type: "bootstrap.partial"; runId: string; sourceRef: string; rigId?: RigId; completed: number; failed: number }
  | { type: "bootstrap.failed"; runId: string; sourceRef: string; error: string }
  // Discovery events (cross-rig, no rigId)
  | { type: "session.discovered"; discoveredId: string; tmuxSession: SessionName; tmuxPane: string; runtimeHint: string; confidence: string }
  | { type: "session.vanished"; tmuxSession: SessionName; tmuxPane: string }
  | { type: "node.claimed"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; discoveredId: string }
  // OPR.0.3.4.3 — a live (hand-resumed) canonical session adopted back into its
  // persisted node WITHOUT launch/relaunch/input. Distinct from node.claimed so
  // the operator is never misled about which op happened.
  | { type: "node.reconciled"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; sessionName: string }
  | { type: "seat.handover_completed"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; previousOccupant: string; currentOccupant: string; source: string; reason: string; operator: string | null;
      /** OPR.0.5.5.5 (fix B2) — the executed source outcome, persisted so the DURABLE
       *  record (not just the command response) carries what primed the successor:
       *  fork provenance, or rebuild's exact primed set / gaps / empty-chain reason. */
      sourceOutcome?:
        | { mode: "fork"; forkedFrom: string; forkId?: "captured" | "pending"; limit?: string }
        | { mode: "rebuild"; primedArtifacts: Array<{ address: string; label: string }>; gaps: string[]; emptyChainReason?: string } }
  // Bundle events (cross-rig)
  | { type: "bundle.created"; bundleName: string; bundleVersion: string; archiveHash: string }
  // Teardown events
  | { type: "rig.stopped"; rigId: RigId }
  // OPR.0.3.3.19 - rig archive affordance (soft, reversible; NOT a delete)
  | { type: "rig.archived"; rigId: RigId }
  | { type: "rig.unarchived"; rigId: RigId }
  // AgentSpec reboot events — pods + startup + continuity
  | { type: "pod.created"; rigId: RigId; podId: string; namespace: string; label: string }
  | { type: "pod.deleted"; rigId: RigId; podId: string }
  | { type: "node.startup_pending"; rigId: RigId; nodeId: NodeId; startupProof?: StartupProofSelection }
  | { type: "node.startup_ready"; rigId: RigId; nodeId: NodeId; submission?: { status: "unverified" | "staged"; reasons: string[]; warning?: string; diagnostics?: StartupSubmissionDiagnostic[] } }
  | { type: "node.startup_failed"; rigId: RigId; nodeId: NodeId; error: string; sessionId?: string; freshContextPending?: boolean; submissionDiagnostics?: StartupSubmissionDiagnostic[] }
  // OPR.0.4.3.06 — startup proof (challenge-verified orientation). Append-only.
  // `node.startup_challenged` freezes this launch's challenge ground truth
  // (challengeId + contractHash; the expected answer is recomputed, never
  // stored). `node.startup_proof_verified`/`_rejected` are the verified/rejected
  // evidence; `node.startup_proof_skipped` retires a previous challenge on a
  // lean launch. None route through transitionStartup; `ready` never means oriented.
  | { type: "node.startup_challenged"; rigId: RigId; nodeId: NodeId; challengeId: string; contractHash: string }
  | { type: "node.startup_proof_skipped"; rigId: RigId; nodeId: NodeId; reason: "not_selected" | "terminal" | "startup_content_withheld" }
  | { type: "node.startup_proof_verified"; rigId: RigId; nodeId: NodeId; sessionId: string; challengeId: string; contractHash: string }
  | { type: "node.startup_proof_rejected"; rigId: RigId; nodeId: NodeId; challengeId: string | null; reason: "identity_unbound" | "identity_mismatch" | "challenge_stale" | "contract_mismatch" | "bare_ack" }
  | { type: "continuity.sync"; rigId: RigId; podId: string; nodeId: NodeId }
  | { type: "continuity.degraded"; rigId: RigId; podId: string; nodeId: NodeId; reason: string }
  // V0.3.1 slice 05 kernel-rig-as-default — forward-fix #3 architectural.
  // Emitted exactly once by KernelBootTracker when the kernel rig fails to
  // reach ready / partial_ready within the configurable degraded-timer
  // window (default 90s). Observability signal that healthz bound cleanly
  // but the kernel itself is stuck — operator triage with `rig ps --rig kernel`.
  | { type: "kernel.agent.degraded"; agents: Array<{ sessionName: SessionName; runtime: string; startupStatus: string }>; firstUnreadySince: string | null; detail: string | null }
  // Chat events
  | { type: "chat.message"; rigId: RigId; messageId: string; sender: string; kind: string; body: string; topic?: string }
  // Expansion events
  | { type: "rig.expanded"; rigId: RigId; podId: string; podNamespace: string; nodes: Array<{ logicalId: LogicalId; status: string }>; status: string }
  // Coordination primitive (PL-004 Phase A) — stream / queue / inbox.
  // Host-scoped; rigId is left null because items reference seats by string
  // (`<member>@<rig>`) and can cross rigs.
  | { type: "stream.emitted"; streamItemId: string; sourceSession: string; hintDestination: string | null; hintType: string | null; hintUrgency: string | null; interrupt: boolean }
  // OPR.0.4.4.19 FR-1: every queue.* payload carries the qitem's summary
  // (null for legacy/omitted — always present, never absent, so consumers
  // can title feed cards without a second fetch).
  | { type: "queue.created"; qitemId: QitemId; sourceSession: string; destinationSession: string; priority: string; tier: string | null; summary: string | null }
  | { type: "queue.handed_off"; qitemId: QitemId; fromSession: string; toSession: string; closureReason: "handed_off_to"; summary: string | null }
  | { type: "queue.claimed"; qitemId: QitemId; destinationSession: string; claimedAt: string; closureRequiredAt: string | null; summary: string | null }
  | { type: "queue.unclaimed"; qitemId: QitemId; destinationSession: string; reason: string; summary: string | null }
  | { type: "qitem.fallback_routed"; qitemId: QitemId; originalDestination: string; rerouteDestination: string; reason: string }
  | { type: "qitem.closure_overdue"; qitemId: QitemId; destinationSession: string; closureRequiredAt: string; overdueSince: string }
  | { type: "inbox.absorbed"; inboxId: string; destinationSession: string; senderSession: string; promotedQitemId: QitemId }
  | { type: "inbox.denied"; inboxId: string; destinationSession: string; senderSession: string; reason: string }
  // PL-004 Phase B R2: queue.updated emitted from QueueRepository.update()
  // for general state mutations (pending → blocked, in-progress → done,
  // closure transitions, etc.). Lets the view-event-bridge wake SSE
  // consumers on /api/views/:name/sse when ANY queue state mutation
  // changes a view result-set, not just create/handoff/claim/unclaim.
  | { type: "queue.updated"; qitemId: QitemId; fromState: string; toState: string; closureReason: string | null; closureTarget: string | null; actorSession: string; summary: string | null }
  // Coordination primitive (PL-004 Phase B) — project (classifier) / view.
  // project.classified: emitted when a stream item is successfully projected.
  // classifier.lease_*: lifecycle of the daemon-enforced single-writer lease.
  // classifier.dead: heartbeat absence past TTL detected (deadness inference).
  // classifier.reclaimed: operator-verb reclaim took the lease.
  // view.changed: a view's projection result-set changed (SSE consumers see deltas).
  | { type: "project.classified"; projectId: string; streamItemId: string; classifierSession: string; classificationType: string | null; classificationDestination: string | null }
  | { type: "classifier.lease_acquired"; leaseId: string; classifierSession: string; acquiredAt: string; expiresAt: string }
  | { type: "classifier.lease_expired"; leaseId: string; classifierSession: string; expiredAt: string }
  | { type: "classifier.dead"; leaseId: string; classifierSession: string; lastHeartbeat: string; detectedAt: string }
  | { type: "classifier.reclaimed"; leaseId: string; previousClassifierSession: string; reclaimedBySession: string; reason: string; reclaimedAt: string }
  | { type: "view.changed"; viewName: string; cause: string }
  // PL-004 Phase C: daemon-native Watchdog supervision tree events.
  // Three policies in scope (periodic-reminder, artifact-pool-ready,
  // edge-artifact-required); workflow-keepalive deferred to Phase D.
  // Pure `not_due` polls are NOT recorded in history and NOT emitted
  // as events; only meaningful evaluations + lifecycle transitions are.
  | { type: "watchdog.evaluation_fired"; jobId: string; policy: string; targetSession: string; deliveryStatus: string }
  | { type: "watchdog.evaluation_skipped"; jobId: string; policy: string; skipReason: string }
  | { type: "watchdog.evaluation_terminal"; jobId: string; policy: string; terminalReason: string }
  | { type: "watchdog.job_registered"; jobId: string; policy: string; targetSession: string; registeredBy: string }
  | { type: "watchdog.job_stopped"; jobId: string; reason: string }
  // PL-004 Phase D: daemon-native Workflow Runtime events. Step closure
  // and next-qitem projection are emitted within the SAME daemon
  // transaction (transactional-scribe contract). Subscribers see the
  // pair atomically.
  | { type: "workflow.revised"; instanceId: string; workflowName: string; operationKey: string; compiledInputDigest: string; revisedBy: string }
  | { type: "workflow.instantiated"; instanceId: string; workflowName: string; workflowVersion: string; createdBy: string }
  | { type: "workflow.step_closed"; instanceId: string; stepId: string; closureReason: string; actorSession: string; priorQitemId: QitemId }
  | { type: "workflow.next_qitem_projected"; instanceId: string; nextQitemId: QitemId; nextOwner: string; nextStepId: string }
  | { type: "workflow.completed"; instanceId: string; workflowName: string }
  | { type: "workflow.failed"; instanceId: string; workflowName: string; reason: string }
  | { type: "workflow.resumed"; instanceId: string; workflowName: string; stepId: string; occurrenceId?: string; resumedBy: string; decision: string | null; resumeCount: number }
  // OPR.0.4.6.WF3 FR-4 (arch R1): extended ADDITIVELY for the route
  // verb — the shipped {rigName, cause} consumers are untouched; route
  // emissions carry the re-route detail in the optional fields.
  | { type: "workflow.routing_table_changed"; rigName: string; cause: string; instanceId?: string; stepId?: string | null; from?: string; to?: string }
  // Slice 11 (release-0.3.1 workflow-spec-folder-discovery): folder-scan
  // deletion path. Emitted once per workflow_specs cache row removed
  // because its source file disappeared from the scanned workflows folder.
  // Provides a traceable audit-log entry for OQ-4 ("Remove cache row when
  // file disappears + audit-log entry. Clean Library + traceable.").
  | { type: "workflow_spec.removed"; sourcePath: string; specId: string | null; specName: string | null; specVersion: string | null; reason: "file_disappeared" }
  // PL-005 Phase A: Mission Control / Queue Observability events.
  // Action audit + cross-CLI-version drift detection.
  | { type: "mission_control.action_executed"; actionId: string; actionVerb: string; qitemId: QitemId | null; actorSession: string }
  | { type: "mission_control.cli_drift_detected"; rigName: string; missingField: string; observedAt: string }
  // PL-005 Phase B: notification dispatch events. Best-effort delivery;
  // failure does NOT interrupt the underlying action being notified about.
  | { type: "mission_control.notification_sent"; mechanism: string; target: string; qitemId: QitemId | null; sentAt: string }
  | { type: "mission_control.notification_failed"; mechanism: string; target: string; qitemId: QitemId | null; error: string; failedAt: string };

export type PersistedEvent = RigEvent & {
  seq: number;
  createdAt: string;
};

// -- Composite types --

export interface NodeWithBinding extends Node {
  binding: Binding | null;
}

export interface RigWithRelations {
  rig: Rig;
  nodes: NodeWithBinding[];
  edges: Edge[];
}

export interface PersistedProjectionEntry {
  category: string;
  effectiveId: string;
  sourceSpec: string;
  sourcePath: string;
  resourcePath: string;
  absolutePath: string;
  resourceType?: string;
  mergeStrategy?: string;
  target?: string;
}

export interface NodeStartupSnapshot {
  projectionEntries: PersistedProjectionEntry[];
  resolvedStartupFiles: import("./runtime-adapter.js").ResolvedStartupFile[];
  startupActions: StartupAction[];
  runtime: string;
}

export interface SnapshotData {
  rig: Rig;
  nodes: NodeWithBinding[];
  edges: Edge[];
  sessions: Session[];
  /** OPR.0.5.7.1 D1 — the ACTIVE-OCCUPANT relation, captured explicitly at
   *  snapshot time: nodeId -> the session row id that was the node's live
   *  occupant, or null when no single occupant existed at capture (zero or
   *  several running rows). Restore consumes this directly; it never infers
   *  the occupant from row ordering. Absent on legacy snapshots — restore
   *  then falls back to the uniquely-running invariant, and ambiguity makes
   *  the seat unrecoverable-until-resolved, never newest-row-wins. */
  activeSessionIdByNode?: Record<string, string | null>;
  /** OPR.0.5.9.14 — explicit occupant truth. Unlike the legacy relation map,
   *  this never overloads null: zero candidates is absent, one live candidate
   *  is resolved, and multiple candidates retain their exact ids. */
  activeOccupantsByNode?: Record<string, SnapshotOccupantState>;
  /** The immutable intended membership for this snapshot's restore attempt.
   *  Historical node records remain in `nodes` but are not in this roster. */
  topologyRoster?: SnapshotTopologyRoster;
  checkpoints: Record<string, Checkpoint | null>;
  pods?: Pod[];
  continuityStates?: ContinuityState[];
  nodeStartupContext?: Record<string, NodeStartupSnapshot | null>;
  envReceipt?: EnvReceipt | null;
}

export type SnapshotOccupantState =
  | { kind: "resolved"; sessionId: string }
  | { kind: "absent" }
  | { kind: "ambiguous"; candidateIds: string[] };

export interface SnapshotTopologyRoster {
  version: 1;
  source: "materialized_topology" | "operator_explicit" | "legacy_current_nodes";
  intendedNodeIds: NodeId[];
}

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

export interface Snapshot {
  id: string;
  rigId: RigId;
  kind: string;
  status: string;
  data: SnapshotData;
  createdAt: string;
}

export interface Checkpoint {
  id: string;
  nodeId: NodeId;
  summary: string;
  currentTask: string | null;
  nextStep: string | null;
  blockedOn: string | null;
  keyArtifacts: string[];
  /** OF-51 (review N1): the saved `key_artifacts` column could not be read. `keyArtifacts` is then empty BECAUSE of that,
   *  not because none were recorded; a snapshot keeps the flag instead of persisting a quiet empty list. Absent: readable. */
  keyArtifactsUnreadable?: true;
  confidence: string | null;
  podId: string | null;
  continuitySource: string | null;
  continuityArtifactsJson: string | null;
  createdAt: string;
}

export interface RestoreResult {
  snapshotId: string;
  preRestoreSnapshotId: string | null;
  rigResult: RestoreRigResult;
  nodes: RestoreNodeResult[];
  warnings: string[];
  blockers?: RestoreValidationBlocker[];
  snapshotSelection?: RestoreSnapshotSelection;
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

export type RestoreOutcome =
  | { ok: true; result: RestoreResult }
  | { ok: false; code: "snapshot_not_found"; message: string }
  | { ok: false; code: "snapshot_wrong_rig"; message: string }
  | { ok: false; code: "snapshot_unusable"; message: string }
  | { ok: false; code: "no_usable_snapshot"; message: string }
  | { ok: false; code: "rig_not_found"; message: string }
  | { ok: false; code: "rig_not_stopped"; message: string }
  | { ok: false; code: "restore_error"; message: string }
  /** OF-117: a seat's saved row is damaged, so the pre-restore snapshot cannot be taken. Refused before any change. */
  | { ok: false; code: "saved_row_damaged"; message: string }
  | { ok: false; code: "restore_in_progress"; message: string }
  | { ok: false; code: "service_boot_failed"; message: string }
  | { ok: false; code: "pre_restore_validation_failed"; message: string; result: RestoreResult };

// -- Node inventory projection (NS-T02) --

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
export type OccupantLifecycle = "active" | "retiring" | "retired" | "context_walled" | "compacted" | "crashed" | "unknown";
export type ContinuityOutcome = "resumed" | "rebuilt" | "forked" | "fresh" | "failed";
export type HandoverResult = "complete" | "unchanged" | "partial" | "failed" | null;
export type AgentActivityState = "running" | "needs_input" | "idle" | "unknown";
export type AgentActivityEvidenceSource =
  | "runtime_hook"
  | "pane_heuristic"
  /** ACTIVITY D1+D2 — tmux `#{window_activity}` motion (SeatActivityService). A fact about BYTES on
   *  the pane, so it is runtime-AGNOSTIC: it sees a generating Codex seat and a generating Claude
   *  seat identically, where a TUI-string matcher has to be re-taught on every provider reskin. The
   *  UI has called this source `terminal_activity` since slice 15 (activity-visuals.ts); the daemon
   *  reports under the SAME name rather than minting a second word for one signal. */
  | "terminal_activity"
  | "tmux_session"
  | "external_cli"
  | "session_registry"
  /** pda L0 (design 9l Rev 2 D7/A3): a pane-hosted runner's own sidecar answered `rig send`'s readiness
   *  question (RuntimeAdapter.sendReadiness), believed only while the pane's foreground is not a shell. Never
   *  pane scraping. A `needs_input` from this source refuses `--dangerously-interact`. */
  | "runner_sidecar";

export interface AgentActivity {
  state: AgentActivityState;
  reason: string;
  evidenceSource: AgentActivityEvidenceSource;
  sampledAt: string;
  evidence: string | null;
  eventAt?: string | null;
  rawEvent?: string | null;
  rawSubtype?: string | null;
  /** workspaces-o9o.4: the tool call a PreToolUse/PostToolUse/PostToolUseFailure belongs to (Claude's tool_use_id, a runner's toolCallId), so
   *  the calls still open can be told apart when several run at once. Null when the producer carries none (an older relay or runner). */
  toolCallId?: string | null;
  runtime?: string | null;
  fallback?: boolean;
  stale?: boolean;
  /** W2a-1 — the occupant-tenure generation_uuid in force when this claim was recorded — the per-tenure
   *  occupant identity that CHANGES for a new occupant (a handover/swap to a different occupant mints a
   *  new generation) and persists only WITHIN a single tenure (a same-native-session relaunch is a
   *  continuation, same generation); null = UNKNOWN at record time. node_id, NOT this, is what is stable
   *  across handover — that is exactly why comparing generation detects a dead tenure. */
  generation?: string | null;
  /** W2a-1 — the read-side provenance verdict for the occupant generation (present only when the
   *  read resolved through an injected generation resolver): `resolved` = both the recorded and the
   *  live generation were known (equal here; a KNOWN mismatch returns state:"unknown" instead);
   *  `unresolved` = null on either side, so the claim is DELIVERED carrying this honest label rather
   *  than dropped or bare-attributed (pm ruling 2026-08-08, the P21 claimed-era pattern). Absent when
   *  no resolver is wired (legacy clock-only path). */
  generationProvenance?: "resolved" | "unresolved";
  /** OF-278: this wait is a question put to the human (Claude's AskUserQuestion dialog), whatever the hook that reported it was called. Survives
   *  the stale and generation transforms, which replace `reason`: a question open for hours must still read as one. */
  dialog?: "question";
  /** OF-278 / workspaces-o9o.56: on the end of an AskUserQuestion call, which question it ended (a digest of its questions, never their
   *  text), so the seat's question record settles that question only; workspaces-o9o.59: on its PermissionRequest, which question it asks.
   *  Absent when the producer names none (a relay copy from before). */
  questionKey?: string;
  /** workspaces-o9o.59: "question_hold" when the OF-278 question-wait hold, not the relay, recorded this question's PermissionRequest; it tells the
   *  two records of one question apart when the turn's questions are counted. */
  recordedBy?: "question_hold";
  /** workspaces-o9o.37: on a Notification/permission_prompt, the tool its PermissionRequest named (every tool's PermissionRequest is relayed and
   *  names it; the Notification names none). The prompt is then cleared by that tool's own end, with no time window. Absent on a seat whose
   *  relay predates it (PermissionRequest for AskUserQuestion only): such a prompt keeps the window rule. */
  promptTool?: string;
}

export interface NodeRecoveryGuidance {
  summary: string;
  commands: string[];
  notes: string[];
}

// Per-node lifecycle projection derived from session/restore state plus snapshot resume metadata.
// L2 cold-start truth model: distinguishes a recoverable detached node from a node that would
// fresh-launch, and surfaces "attention required" for the post-L3 Claude resume-prompt proxy.
export type NodeLifecycleState = "running" | "detached" | "recoverable" | "attention_required";

/**
 * OPR.0.4.3.19 — the liveness identity verdict for a managed seat.
 *
 * A THIRD axis, orthogonal to slice-15's `terminalActive` (tmux output
 * recency) and `hasAssignedWork` (queue-derived). It answers: does the process
 * currently in the seat's registered tmux pane match the seat we are reporting?
 * Computed by the periodic SeatIdentityReconciler from the pane PID/command vs
 * the registered `bindings.tmux_pane`, NEVER from queue/classifier/hook
 * heartbeats. Only `mismatch` and `pane_missing` down-rank a `running`
 * projection; `verified`, `binding_absent`, `tmux_unavailable` and
 * `process_table_unavailable` (the OS process table could not be read, so the
 * native proof is unknown; workspaces-o9o.67) and an absent verdict leave it
 * unchanged.
 */
export type SeatIdentityVerdictKind = "verified" | "mismatch" | "pane_missing" | "binding_absent" | "tmux_unavailable" | "process_table_unavailable";

export interface SeatIdentityVerdict {
  nodeId: NodeId;
  verdict: SeatIdentityVerdictKind;
  /** Which observation axis produced the verdict. Null for `verified`. */
  evidenceSource: "pane_process" | "tmux_session" | null;
  /** The specific reason for a non-verified verdict. Null for `verified`. */
  reason:
    | "process_identity_mismatch"
    | "process_identity_ambiguous"
    | "pane_ambiguous"
    | "pane_pid_gone"
    | "binding_pane_missing"
    | "session_missing"
    | "tmux_unavailable"
    | "process_table_unavailable"
    | null;
  evidence: {
    registeredPane: string | null;
    observedPid: number | null;
    observedCommand: string | null;
    matchedLayer: number | null;
  };
  sessionName: string | null;
  observedAt: string;
}

/** Only a confirmed missing session proves the seat is no longer running.
 * Callers must first gate the verdict to the current session and binding. */
export function identityVerdictConfirmsSessionMissing(verdict: SeatIdentityVerdict | null | undefined): boolean {
  return verdict?.reason === "session_missing";
}

/**
 * OPR.0.4.3.19 — the two verdict kinds that down-rank a `running`/`active`
 * projection to a non-green state. `verified`, `tmux_unavailable`, and an
 * ABSENT verdict all leave the projection unchanged (fail-open on unknown).
 */
export function identityVerdictDownranksRunning(
  verdict: SeatIdentityVerdictKind | null | undefined,
): boolean {
  return verdict === "mismatch" || verdict === "pane_missing";
}

// Per-rig lifecycle aggregate folded from per-node states.
//   running           — every node is running.
//   recoverable       — every node is non-running and at least one node has a usable snapshot token.
//   stopped           — every node is non-running and no node has a usable snapshot token.
//   degraded          — mixed running + non-running on the same rig.
//   attention_required — any node is attention_required (priority over above).
export type RigLifecycleState = "running" | "recoverable" | "stopped" | "degraded" | "attention_required";

export interface NodeInventoryEntry {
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
  agentActivity?: AgentActivity;
  /** OF-267 — what the seat's newest runtime hook supports saying about busy or idle (never busy from a stale hook). */
  seatPosture?: import("./seat-posture.js").SeatPosture;
  /** OF-278: messages waiting for this seat, when there is a wait worth saying (domain/seat-messaging/held-messages.ts). */
  heldMessages?: import("./seat-messaging/held-messages.js").HeldMessages;
  /** OF-286: present while a Pi or OMP seat is flagged as looping on model errors (3 failed requests in 15 min). It marks the seat in `rig ps`
   *  (ATTN and the reason); the seat's activity, readiness and send gating are unchanged. */
  modelErrorLoop?: import("./seat-model-error-loop.js").SeatModelErrorLoop;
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
  terminalActive?: boolean | null;
  /** S19 — the arbitrated three-axis taxonomy state served from the ONE oracle
   *  (SeatActivityService ladder). `display` is computed server-side via the single
   *  deriveDisplayActivity bridge so no consumer re-derives vocabulary. Absent = old
   *  enrichment path; null = oracle has no state for this seat (honest). */
  activityState?: {
    activity: string;
    display: string;
    needsInput: { count: number; reason: string | null };
    decidedBy: string | null;
    seq: number;
    lastSwap: { generation: string; at: string } | null;
  } | null;
  /**
   * ARCH RULING 3a947fb1 (FR-7 additive) — the seat's RAW `lastActivityAt`
   * fact (SeatActivity.lastActivityAt), projected per-seat alongside
   * `terminalActive`. ISO string when an observation exists; `null` when
   * the seat has no observation (never polled / non-tmux); `undefined`
   * when no SeatActivityService is wired — exactly the honest-absence
   * ladder `terminalActive` uses. NO `ageSeconds` sibling: age is a VIEW
   * derived at the renderer from this fact + a reader clock (C3).
   */
  lastActivityAt?: string | null;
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

/**
 * Slice 15 — `terminal-active` observation for a single seat's pane.
 *
 * Sourced from tmux's `#{window_activity}` format (Unix-epoch-seconds
 * timestamp of the last output on the window). The producing service
 * polls the timestamp at a configurable cadence and compares it
 * against the silence window threshold; `isActiveWithinWindow` is true
 * when the most recent activity is within that window. The
 * The daemon no longer configures tmux's `monitor-silence` option at
 * launch (removed OPR.0.4.0.18); `window_activity` is the sole source.
 */
export interface SeatActivity {
  /** tmux pane id OR canonical session name — whatever the daemon binds. */
  paneId: string;
  /** True ⟺ pane has produced output within `silenceWindowSeconds`. */
  isActiveWithinWindow: boolean;
  /** Configured threshold at observation time. */
  silenceWindowSeconds: number;
  /** ISO timestamp of the most recent observation. */
  lastObservedAt: string;
  /**
   * ARCH RULING 3a947fb1 (FR-7 additive) — the RAW `window_activity`
   * timestamp (last output on the pane), as ISO. This is the input the
   * service already reads to derive active/idle; surfaced verbatim so
   * consumers can compute a fresh idle-age = f(fact, reader-clock).
   *
   * RAW FACT, never clamped: clock skew can put this slightly AHEAD of
   * `lastObservedAt` (the service reads negative age as active); the
   * value is stored as observed and renderers clamp for display only.
   * Distinct from `lastObservedAt` (when WE looked) — this is when the
   * pane last produced output. A record only exists when tmux returned a
   * signal, so this is always present on a record (absence = no record).
   */
  lastActivityAt: string;
}

export interface NodeWorkspaceInfo {
  workspaceRoot: string;
  activeRepo: string | null;
  kind: WorkspaceKind | null;
}

export interface NodeDetailPeer {
  logicalId: LogicalId;
  canonicalSessionName: SessionName | null;
  attachmentType?: BindingAttachmentType | null;
  runtime: string | null;
}

export interface NodeDetailEdge {
  kind: string;
  to?: { logicalId: LogicalId; sessionName: SessionName | null };
  from?: { logicalId: LogicalId; sessionName: SessionName | null };
}

export interface NodeDetailTranscript {
  enabled: boolean;
  path: string | null;
  tailCommand: string | null;
}

export interface NodeDetailCompactSpec {
  name: string | null;
  version: string | null;
  profile: string | null;
  skillCount: number;
  guidanceCount: number;
}

export interface NodeDetailEntry extends NodeInventoryEntry {
  /** W3 opt-in single-seat diagnostic; never populated on inventory lists. */
  permissionDrift?: import("./permission-drift.js").PermissionDriftDiagnostic | null;
  binding: Binding | null;
  startupFiles: Array<{ path: string; deliveryHint: string; required: boolean }>;
  startupActions: Array<{ type: string; value: string }>;
  /** OF-45: the node row's own damaged columns (see Node.packageRefsUnreadable); null when readable. */
  packageRefsUnreadable: string | null;
  sessionSourceUnreadable: string | null;
  /** OF-45: why the seat's saved startup row cannot be read (not JSON, or not a valid startup setup); null when it can.
   *  When set, startupFiles, startupActions and the projection-based installedResources are empty, not guessed. */
  startupUnreadable: string | null;
  installedResources: Array<{ id: string; category: string; targetPath: string }>;
  recentEvents: Array<{ type: string; createdAt: string; payload: Record<string, unknown> }>;
  infrastructureStartupCommand: string | null;
  peers: NodeDetailPeer[];
  edges: { outgoing: NodeDetailEdge[]; incoming: NodeDetailEdge[] };
  transcript: NodeDetailTranscript;
  compactSpec: NodeDetailCompactSpec;
}

// -- AgentSpec types (AgentSpec reboot) --

export interface ImportSpec {
  ref: string;
  version?: string;
}

export interface StartupFile {
  /** Explicit per-seat role orientation; never inferred from the filename. */
  orientation?: "role";
  /** Startup artifacts are files; context packs are composed separately. */
  kind?: "file";
  path: string;
  deliveryHint: "auto" | "guidance_merge" | "skill_install" | "send_text";
  required: boolean;
  appliesOn: ("fresh_start" | "restore")[];
}

export interface StartupProofSelection {
  mode: "authenticated" | "none";
  source: "authored" | "default";
  /** Index in the composed startup action sequence. */
  actionIndex?: number;
}

export interface StartupAction {
  type: "slash_command" | "send_text" | "startup_proof";
  value: string;
  phase: "after_files" | "after_ready";
  appliesOn: ("fresh_start" | "restore")[];
  idempotent: boolean;
  builtin?: "session_identity";
}

export interface StartupBlock {
  files: StartupFile[];
  actions: StartupAction[];
}

export interface LifecycleDefaults {
  executionMode: "interactive_resident";
  // OPR.0.5.6.20 B-3/B-4: optional so a lifecycle block that omits a field preserves
  // ABSENCE through normalization — a level that does not specify does not
  // participate in precedence. The defaults level materializes the defaults
  // (default-compaction per F-6; resume_if_possible for restore).
  compactionStrategy?: "default-compaction" | "managed-compaction" | "handover" | "apprentice-handover";
  /** Canonical seat@rig address that executes an apprentice cutover. No default: absence
   *  is a materialization-time refusal for apprentice-handover. */
  mechanic?: string;
  restorePolicy?: "resume_if_possible" | "relaunch_fresh" | "checkpoint_only";
}

export interface SkillResource { id: string; path: string; }
export interface GuidanceResource { id: string; path: string; target: string; merge: "managed_block" | "append"; }
export interface SubagentResource { id: string; path: string; }
export interface RuntimeResource { id: string; path: string; runtime: string; type: string; }

export type PluginSource =
  | { kind: "local"; path: string };

export interface PluginResource {
  id: string;
  source: PluginSource;
  pluginType?: PluginType;
}

export interface AgentResources {
  skills: SkillResource[];
  guidance: GuidanceResource[];
  subagents: SubagentResource[];
  plugins: PluginResource[];
  runtimeResources: RuntimeResource[];
}

export interface ProfileSpec {
  summary?: string;
  preferences?: { runtime?: string; model?: string; effort?: string };
  startup?: StartupBlock;
  lifecycle?: LifecycleDefaults;
  uses: {
    skills: string[];
    guidance: string[];
    subagents: string[];
    plugins: string[];
    runtimeResources: string[];
    /** `uses.plugin_skills`: for a plugin named here (by the ref written in `plugins`), only these of its skills are
     *  projected into the seat's skill folder. A plugin not named here projects all its skills, as before. The plugin
     *  folder itself (hooks and the files they read) is projected whole either way. */
    pluginSkills?: Record<string, string[]>;
  };
  /**
   * Per-seat activity-detection tuning. `silenceWindowSeconds` is the
   * threshold below which terminal output reads as "terminal-active".
   * Currently inert: the live SeatActivityService poller uses the global
   * 3s default and does not read per-seat windows. Retained for a future
   * per-seat-poller decision. Invalid values are dropped at normalize time.
   */
  activity?: {
    silenceWindowSeconds?: number;
  };
}

export interface AgentSpec {
  version: string;
  name: string;
  summary?: string;
  imports: ImportSpec[];
  defaults?: {
    runtime?: string;
    model?: string;
    effort?: string;
    lifecycle?: LifecycleDefaults;
  };
  startup: StartupBlock;
  resources: AgentResources;
  profiles: Record<string, ProfileSpec>;
}

// -- Legacy RigSpec types (Phase 3, pre-reboot flat contract) --
// TODO: Remove when AS-T08b/AS-T12 migrate all consumers to pod-aware RigSpec

export interface LegacyRigSpec {
  schemaVersion: number;
  name: string;
  version: string;
  nodes: LegacyRigSpecNode[];
  edges: LegacyRigSpecEdge[];
}

export interface LegacyRigSpecNode {
  id: string;
  runtime: string;
  role?: string;
  model?: string;
  effort?: string;
  cwd?: string;
  surfaceHint?: string;
  workspace?: string;
  restorePolicy?: string;
  packageRefs?: string[];
}

export interface LegacyRigSpecEdge {
  from: string;
  to: string;
  kind: string;
}

// -- RigSpec types (pod-aware, AgentSpec reboot) --

export interface ContinuityPolicySpec {
  enabled: boolean;
  syncTriggers?: string[];
  artifacts?: { sessionLog?: boolean; restoreBrief?: boolean; quiz?: boolean };
  restoreProtocol?: { peerDriven?: boolean; verifyViaQuiz?: boolean };
}

/**
 * Member-level launch input for declaring how a new managed seat should
 * derive its starting context. Discriminated union over `mode`:
 *
 * - `fork` — start from a prior native runtime conversation source
 *   (Claude `--fork-session` / Codex `fork`); persists a NEW post-fork
 *   token; identity-honest (parent token is NEVER persisted onto the
 *   new seat). v1 supports `ref.kind: "native_id"` only.
 *
 * - `rebuild` — fresh-launch a new seat seeded with operator-declared
 *   artifacts (CULTURE, role doc, handover packet, queue files, session
 *   logs). NO native-runtime resume or fork; NO `resumeToken` on the
 *   resulting seat; `continuityOutcome` is `"rebuilt"` (NEVER `"fresh"`,
 *   `"resumed"`, or `"forked"`). v1 supports `ref.kind: "artifact_set"`
 *   only, with `ref.value` as a non-empty array of file paths in
 *   operator-declared trust-precedence order.
 */
export type SessionSourceSpec =
  | SessionSourceForkSpec
  | SessionSourceRebuildSpec
  | SessionSourceAgentImageSpec;

export interface SessionSourceForkSpec {
  mode: "fork";
  ref: {
    kind: "native_id" | "artifact_path" | "name" | "last";
    value?: string;
  };
}

export interface SessionSourceRebuildSpec {
  mode: "rebuild";
  ref: {
    kind: "artifact_set";
    value: string[];
  };
}

/**
 * PL-016 Item 4 — agent_image session source.
 * The instantiator looks up the named image in the
 * AgentImageLibraryService, captures the runtime resume token from the
 * manifest, and dispatches the launch through the existing fork code
 * path (forkSource: { kind: "native_id", value: <resumeToken> }) so
 * `nativeResumeProbe` semantics are preserved.
 *
 * v0 supports `ref.kind: "image_name"` only; `image_id` and
 * `image_hash` are NAMED v1+ triggers per PRD § v0 Out.
 */
export interface SessionSourceAgentImageSpec {
  mode: "agent_image";
  ref: {
    kind: "image_name";
    value: string;
    /** Optional version selector; defaults to "1" at consumption
     *  time (matches the manifest convention). */
    version?: string;
  };
}

/**
 * Reference to a named agent-starter registry entry. Artifact-seeded
 * fresh-launch context: the starter's curated artifacts are added to the
 * member's startup-file chain at launch time. Composes additively with
 * `sessionSource` (independent semantics: starter_ref seeds context;
 * session_source declares the runtime-source mode). v0 schema constraint:
 * `starter_ref` MAY combine with `session_source.mode: "rebuild"` (both
 * apply on `fresh_start`) but MAY NOT combine with `session_source.mode:
 * "fork"` (the v1+ "Real native-fork-from-registered-thread-id starter
 * proof" trigger covers that composition).
 */
export interface StarterRefSpec {
  /** Registry key. Matches an entry at `<registryRoot>/<name>.yaml`. */
  name: string;
}

export interface RigSpecPodMember {
  id: string;
  label?: string;
  agentRef: string;
  profile: string;
  runtime: string;
  codexConfigProfile?: string;
  /** Codex MCP servers this member DECLARES (codex only). Off for every seat instance until one is
   *  switched on with `rig seat set-mcp`; see codex-mcp-servers.ts for the accepted shape. */
  mcpServers?: import("./codex-mcp-servers.js").CodexMcpServers;
  model?: string;
  effort?: string;
  /**
   * Start Claude Code Remote Control for this seat: every claude launch (fresh, resume, restore, fork)
   * carries `--remote-control <session name>`. claude-code only (validated); absent/false = no flag.
   * Settings cannot do this: claude ignores `remoteControlAtStartup` from project/local scope.
   */
  remoteControl?: boolean;
  /**
   * `ask_in_modal`: every claude launch of this seat (fresh, resume, restore, fork, handover successor) carries a Stop hook
   * (ask-in-modal-guard.cjs) that sends the turn back when it ends with a question to the human in prose. claude-code only,
   * refused in the kernel rig (validated); absent/false = no hook.
   */
  askInModal?: boolean;
  /**
   * `code_mode` (workspaces-o9o.123): every claude launch of this seat (fresh, resume, restore, fork, handover successor, the
   * resumability probe) sets CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1, and the launch pre-answers Code Mode's one-time picker.
   * claude-code only, refused together with remote_control (Code Mode turns itself off under Remote Control); absent/false = no change.
   */
  codeMode?: boolean;
  /** `claude_config_dir`: this seat's own Claude Code config home (claude-code only), as written in the spec;
   *  stored on the node in canonical form (claude-config-dir.ts). Absent = the daemon's own selection. */
  claudeConfigDir?: string;
  /** The pda agent this seat drives (runtime pda only, required there). Parsed by L0's parsePdaSpecBlock. */
  pda?: import("./runner-vocabulary.js").PdaBinding;
  /** A Pi seat's extra environment names (`env_passthrough`): its child keeps these, taken by name from the
   *  seat pane's environment. Names only. */
  envPassthrough?: string[];
  /** A Pi seat's model overrides (`model_overrides`, OF-270): { <provider>: { <model>: { contextWindow } } }, merged by the
   *  runner into the seat's models.json at every launch. Pi only. */
  modelOverrides?: Record<string, Record<string, { contextWindow: number }>>;
  /** A Pi seat's `pi: { link_operator_models: true }` (OF-279): the runner links the seat's models.json to the operator's at
   *  every launch. Only `true` is ever held (false and absent are the same). Pi only; never beside `modelOverrides`. */
  piLinkOperatorModels?: boolean;
  /**
   * OPR.0.4.6.FAC1: optional seat-side role declaration (writes the
   * existing `nodes.role` column via createMemberNode → addNode). The
   * workflow binding layer resolves workflow roles to seats by this
   * dimension. Opt-in: a role-less member is never role-resolved and
   * stays reachable only via explicit preferred_targets.
   */
  role?: string;
  /** OPR.0.4.8.3 Seam B: optional per-seat permission_policy REF (builtin:<name> or a spec-relative
   *  custom path). Absent = the floor. Overrides the rig-level ref. */
  permissionPolicy?: string;
  cwd: string;
  restorePolicy?: string;
  /** OPR.0.5.6.20 — per-member continuity override (most-specific-wins; canonical or
   *  deprecated-alias spelling, normalized at resolution). Absent = inherit. */
  compactionStrategy?: string;
  /** Per-member continuity mechanic override; resolves beside compactionStrategy. */
  mechanic?: string;
  startup?: StartupBlock;
  /**
   * Optional fork source declaration. v1 MVP: mode="fork" with
   * ref.kind="native_id". Validated by `rigspec-schema.ts` and translated
   * to the runtime adapter's `forkSource` opt at launch time.
   */
  sessionSource?: SessionSourceSpec;
  /**
   * Optional reference to a named starter registry entry.
   * See {@link StarterRefSpec}. Resolved by `AgentStarterResolver` at
   * launch time; resolved artifacts seed the STARTER layer of the
   * member's startup-file chain. Mutually exclusive with
   * `sessionSource.mode: "fork"` per v0 schema (validateStarterRef).
   */
  starterRef?: StarterRefSpec;
}

export interface RigSpecPodEdge {
  kind: string;
  from: string;
  to: string;
}

export interface RigSpecCrossPodEdge {
  kind: string;
  from: string;
  to: string;
}

export interface RigSpecPod {
  id: string;
  label: string;
  summary?: string;
  continuityPolicy?: ContinuityPolicySpec;
  startup?: StartupBlock;
  members: RigSpecPodMember[];
  edges: RigSpecPodEdge[];
}

export interface RigSpecDoc {
  path: string;
}

/**
 * PL-007 Workspace Primitive — typed workspace kinds enum. Reserved set
 * at v0; adding a sixth kind is a v1+ amendment per the PL-007 product
 * spec. Each kind has folder shape + frontmatter contract + ownership
 * rules (see `frontmatter-validator.ts` for the per-kind required-field
 * map).
 */
export const WORKSPACE_KINDS = ["user", "project", "knowledge", "lab", "delivery"] as const;
export type WorkspaceKind = (typeof WORKSPACE_KINDS)[number];

/** PL-007 — RigSpec.workspace.repos[] entry (typed). */
export interface WorkspaceRepoSpec {
  name: string;
  /** Absolute path after normalization. Authors may declare a path relative to
   *  `workspaceRoot` in YAML; the codec resolves to absolute at parse time. */
  path: string;
  kind: WorkspaceKind;
}

/** PL-007 — Optional RigSpec.workspace block. Rigs without it stay valid;
 *  whoami / node-inventory return a null workspace block in that case. */
export interface WorkspaceSpec {
  workspaceRoot: string;
  repos: WorkspaceRepoSpec[];
  defaultRepo?: string;
  /** Optional knowledge-canon root (e.g., a shared docs repo path).
   *  Treated as kind=knowledge when surfaced through whoami / UI. */
  knowledgeRoot?: string;
}

export interface RigSpec {
  /** Authored launch-warning choice; an explicit launch option takes precedence. */
  nonInterruptive?: boolean;
  /** OF-278: `question_policy.auto_answer_after` (minutes, 0 = off). Absent: the default wait. */
  questionPolicy?: { autoAnswerAfter?: number };
  version: string;
  name: string;
  summary?: string;
  cultureFile?: string;
  /** OPR.0.4.8.3 Seam B: optional rig-level permission_policy REF (builtin:<name> or a
   *  spec-relative custom path). Absent = the floor. A per-member ref overrides this. */
  permissionPolicy?: string;
  /** #25: per-runtime managed-block destination. Absent = CLAUDE.md. */
  managedBlocks?: { "claude-code"?: import("./managed-blocks.js").ClaudeManagedBlockFile };
  docs?: RigSpecDoc[];
  startup?: StartupBlock;
  services?: RigServicesSpec;
  /** PL-007 Workspace Primitive — optional typed workspace declaration. */
  workspace?: WorkspaceSpec;
  pods: RigSpecPod[];
  edges: RigSpecCrossPodEdge[];
}

export interface RigServicesWaitTarget {
  service?: string;
  condition?: "healthy";
  url?: string;
  tcp?: string;
}

export interface RigServicesSurfaceUrl {
  name: string;
  url: string;
}

export interface RigServicesSurfaceCommand {
  name: string;
  command: string;
}

export interface RigServicesSurface {
  urls?: RigServicesSurfaceUrl[];
  commands?: RigServicesSurfaceCommand[];
}

export interface RigServicesCheckpointHook {
  id: string;
  exportCommand: string;
  importCommand?: string;
}

export interface RigServicesSpec {
  kind: "compose";
  composeFile: string;
  projectName?: string;
  profiles?: string[];
  downPolicy?: "leave_running" | "down" | "down_and_volumes";
  waitFor?: RigServicesWaitTarget[];
  surfaces?: RigServicesSurface;
  checkpoints?: RigServicesCheckpointHook[];
}

export interface EnvReceipt {
  kind: "compose";
  composeFile: string;
  projectName: string;
  services: Array<{ name: string; status: string; health?: string | null }>;
  waitFor: Array<{ target: RigServicesWaitTarget; status: "healthy" | "unhealthy" | "pending"; detail?: string | null }>;
  capturedAt: string;
}

export interface EnvCheckpoint {
  kind: "compose";
  capturedAt: string;
  artifactsJson: string;
}

export interface RigServicesRecordInput {
  kind: "compose";
  specJson: string;
  rigRoot: string;
  composeFile: string;
  projectName?: string;
  latestReceiptJson?: string | null;
}

export interface RigServicesRecord {
  rigId: RigId;
  kind: "compose";
  specJson: string;
  rigRoot: string;
  composeFile: string;
  projectName: string;
  latestReceiptJson: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
  /** OPR.0.5.3.3 — non-blocking advisories (e.g. alias-form model pins). Fail-open: advisories
   *  never affect `valid`. Absent/empty when there is nothing to advise. */
  advisories?: string[];
}

export interface PreflightResult {
  ready: boolean;
  warnings: string[];
  errors: string[];
}

export type InstantiateOutcome =
  | { ok: true; result: InstantiateResult }
  | { ok: false; code: "validation_failed"; errors: string[] }
  | { ok: false; code: "preflight_failed"; errors: string[]; warnings: string[] }
  // workspaces-o9o.3: `paneTails` holds the failed seats' pane tails, TRANSIENT: bootstrap persists `message`
  // (bootstrap.failed), so the tails never go into it; they reach the caller in the import_rig stage detail.
  | { ok: false; code: "instantiate_error"; message: string; paneTails?: { logicalId: LogicalId; paneTail: string }[] }
  | { ok: false; code: "cycle_error"; message: string }
  | { ok: false; code: "service_boot_failed"; message: string }
  | { ok: false; code: "compose_project_conflict"; message: string }
  // S5b (OPR.0.5.4.11) — the running-name guard refusal: a same-name rig is
  // RUNNING, so instantiation refuses before any create/launch. The message
  // teaches the running rig's identity and the supported alternatives.
  // (Additive variant per orch-lead territory ruling on row r054-s5b-build.)
  | { ok: false; code: "rig_name_running"; message: string; runningRig: { id: RigId; name: string; runningSessionCount: number } }
  // #141: an unarchived same-name rig exists but could not be confirmed stopped, so the YAML import
  // neither archives it nor creates another same-name generation beside it.
  | { ok: false; code: "generation_unconfirmed"; message: string }
  // OPR.0.3.2.CT (conveyor-trust-minimal-fix):
  // When every launched node reaches a recoverable attention_required
  // state (e.g., workspace-trust prompt), do NOT tear the rig down.
  // The rig + sessions are preserved, listable, and approvable; the
  // operator's path is "approve trust → resume". `attentionNodes`
  // carries the actionable per-node detail for the route's 3-part
  // error response.
  | {
      ok: false;
      code: "attention_required";
      message: string;
      rigId: RigId;
      attentionNodes: AttentionNode[];
      /** #141: notices that must reach the user even though the import stopped for attention. */
      warnings?: string[];
      /** workspaces-o9o.89: the seats' launch pane tails (redacted), TRANSIENT as in instantiate_error: callers show them
       *  and never store them; never inside `message` or `attentionNodes`. */
      paneTails?: { logicalId: LogicalId; paneTail: string }[];
    };

export interface AttentionNode {
  logicalId: LogicalId;
  sessionName: string; // "" for a member that never got a session: a sentinel, not a name
  evidence?: string;
  reason: string;
}

export interface InstantiateResult {
  rigId: RigId;
  specName: string;
  specVersion: string;
  // Per-node startup status — `launched` and `failed` are the legacy
  // terminal states; `attention_required` (OPR.0.3.2.CT) marks a
  // recoverable parked node awaiting operator action (e.g., trust
  // approval). The session row's startup_status carries the same
  // signal so `rig ps` surfaces it.
  //
  // `sessionName` + `evidence` carry runtime detail needed by
  // BootstrapOrchestrator to construct AttentionNode[] for the mixed
  // launched+attention_required path (the route's 3-part error
  // response needs sessionName for the tmux-attach hint). Optional
  // because legacy callers don't supply them on terminal-only paths.
  nodes: {
    logicalId: LogicalId;
    status: "launched" | "failed" | "attention_required";
    error?: string;
    sessionName?: SessionName;
    evidence?: string;
    /** workspaces-o9o.3: a failed startup's pane tail (redacted), TRANSIENT: responses only, never `error`. */
    paneTail?: string;
  }[];
  warnings?: string[];
}

// -- Expansion types --

export interface ExpansionPodFragment {
  id: string;
  label: string;
  summary?: string;
  members: Array<{
    id: string;
    runtime: string;
    agentRef?: unknown;
    profile?: string;
    cwd?: string;
    model?: string;
    effort?: string;
    codexConfigProfile?: unknown;
    /** `mcp_servers`: carried RAW so presence is never erased; expansion refuses it (see rig-expansion-service). */
    mcpServers?: unknown;
    /** OPR.0.4.8.3 Seam B: per-seat permission_policy REF — threaded through the
     *  expansion ingress exactly like role (never silently dropped). Typed UNKNOWN
     *  (R2 at 4ac243c3): the ingress preserves RAW presence — including null and other
     *  invalid shapes — so the ONE canonical RigSpec validator rejects present-invalid
     *  values; the normalizer must never erase presence into absence/floor. */
    permissionPolicy?: unknown;
    /** `remote_control` (Claude Code Remote Control). Typed UNKNOWN for the same reason as
     *  permissionPolicy: the ingress preserves RAW presence so the canonical validator rejects a
     *  non-boolean or a non-claude `true`, rather than the ingress erasing it into absence. */
    remoteControl?: unknown;
    /** `ask_in_modal`. Typed UNKNOWN like remoteControl: RAW presence preserved so the canonical validator rejects a bad value. */
    askInModal?: unknown;
    /** `code_mode`. Typed UNKNOWN like remoteControl: RAW presence preserved so the canonical validator rejects a bad value. */
    codeMode?: unknown;
    /** `claude_config_dir`. Typed UNKNOWN: RAW presence preserved so the canonical validator rejects a bad value. */
    claudeConfigDir?: unknown;
    /** `pda` block. Typed UNKNOWN: RAW presence is preserved so the canonical validator owns the shape. */
    pda?: unknown;
    restorePolicy?: unknown;
    label?: string;
    /** Member `compaction_strategy`. Typed UNKNOWN (RAW presence preserved; the canonical validator owns the vocabulary). */
    compactionStrategy?: unknown;
    /** Member `mechanic` (seat@rig address). Typed UNKNOWN: the canonical validator rejects non-canonical values. */
    mechanic?: unknown;
    /** Member `startup` block. Typed UNKNOWN: the canonical validateStartupBlock owns the shape. */
    startup?: unknown;
    /**
     * OPR.0.4.6.FAC1: optional seat-side role; threaded through
     * buildExpansionSpecObject → the pod-member schema → nodes.role
     * (a provided role is never silently dropped — the sibling-layer
     * rule). Typed UNKNOWN like permissionPolicy: the ingress preserves RAW presence so the
     * canonical validator rejects a present-invalid role as `rig up` does.
     */
    role?: unknown;
    /** Optional session source declaration; threaded through to launch. */
    sessionSource?: SessionSourceSpec;
    /**
     * Optional reference to a named starter registry entry; threaded
     * through expansion → buildSyntheticSpec → daemon instantiation,
     * matching the pass-through shape of `sessionSource`. Typed UNKNOWN: raw presence is
     * preserved so the canonical validator rejects malformed shapes as `rig up` does.
     */
    starterRef?: unknown;
  }>;
  edges: Array<{ from: string; to: string; kind: string }>;
}

export interface ExpansionRequest {
  rigId: RigId;
  pod: ExpansionPodFragment;
  crossPodEdges?: Array<{ from: string; to: string; kind: string }>;
  rigRoot?: string;
}

export interface ExpansionNodeOutcome {
  logicalId: LogicalId;
  nodeId: string; // "" for a member that never got a node: a sentinel, not an id
  // OPR.0.3.2.CT — `attention_required` is a recoverable parked state
  // (e.g., workspace-trust prompt awaiting operator action). The
  // session row's startup_status carries the same signal so `rig ps`
  // surfaces it. Distinct from `failed` (terminal).
  status: "launched" | "failed" | "attention_required";
  error?: string;
  sessionName?: SessionName;
}

export type ExpansionResult =
  | { ok: true; status: "ok" | "partial" | "failed"; podId: string; podNamespace: string; nodes: ExpansionNodeOutcome[]; warnings: string[]; retryTargets: string[] }
  | { ok: false; code: string; error: string };

// -- Context usage types --

export type ContextAvailability = "known" | "unknown";

export type ContextUnknownReason =
  | "unsupported_runtime"
  | "not_managed"
  | "missing_sidecar"
  | "parse_error"
  | "stale"
  | "session_mismatch"
  | "stale_generation"
  | "no_data";

export interface ContextUsage {
  availability: ContextAvailability;
  reason: ContextUnknownReason | null;
  source: "claude_statusline_json" | "codex_token_count_jsonl" | null;
  usedPercentage: number | null;
  remainingPercentage: number | null;
  contextWindowSize: number | null;
  totalInputTokens: number | null;
  totalOutputTokens: number | null;
  currentUsage: string | null;
  transcriptPath: string | null;
  sessionId: string | null;
  sessionName: string | null;
  sampledAt: string | null;
  fresh: boolean;
  /** Claude only: the statusline's cumulative client-side cost estimate for `sessionId` (USD); null when not reported. */
  clientCostEstimateUsd?: number | null;
}
