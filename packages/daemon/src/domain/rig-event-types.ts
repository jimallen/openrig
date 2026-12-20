import type { StartupSubmissionDiagnostic } from "./startup-submission-evidence.js";
import type { StartupProofSelection } from "./startup-block.js";
import type { QitemId } from "./qitem-id.js";
import type { LogicalId } from "./logical-id.js";
import type { RigId } from "./rig-id.js";
import type { NodeId } from "./node-id.js";
import type { TimeText } from "./time-values.js";
import type { SessionName } from "./session-name.js";
import type { AgentActivity } from "./agent-activity.js";
import type { RestoreExcludedNode, RestoreResult, RestoreSnapshotSelection } from "./restore-result.js";

export type RigEvent =
  | { type: "proof.judged" | "proof.sources_changed"; scope: string; revision: string }
  | { type: "event.delivery_poisoned"; poisonedSeq: number; error: string; payloadSha: string }
  | { type: "rig.created"; rigId: RigId }
  /** OF-102: an operator recorded or replaced the rig's spec source (rigs.spec_source_path); from is null when none was recorded. */
  | { type: "rig.spec_source_changed"; rigId: RigId; from: string | null; to: string; operator: string;
      /** Whether the operator name is proven by the transport session header or only claimed in the request body. */
      operatorIdentity: "transport:v1" | "claimed:v1";
      /** What admitted the write: the trusted spec root. "operator_bearer" is only ever read from a record written before workspaces-06u5. */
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
      channels: { channel: string; target: string | null; status: string; detail?: string }[];
    }
  | { type: "rig.deleted"; rigId: RigId }
  | { type: "node.added"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId }
  /** workspaces-2kk9 U1: `cwd` is the removed seat's working directory, read before its row is deleted, so the worktree sweep still reaches its repo. */
  | { type: "node.removed"; rigId: RigId; nodeId: NodeId; cwd?: string }
  | { type: "seat.credential_revoked"; rigId: RigId; nodeId: NodeId; actor: string; count: number }
  | { type: "seat.rung_health"; seatNodeId: string; rung: string; sourceId: string; from: string; to: string; reason: string; at: string }
  | { type: "seat.activity_changed"; seatNodeId: string; sessionName: string; seq: number; at: string }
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
  // Cross-harness Code Mode declaration switched on or off for a seat's next fresh launch (rig seat set-code-mode, workspaces-q0ygw.5).
  | { type: "node.code_mode_changed"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; runtime: string; driver: "native_claude" | "native_codex" | "mcp_code_exec" | "pi_code_exec"; from: boolean; to: boolean; reason: string; operator: string | null }
  // A Pi seat's own env_passthrough names set or cleared (rig seat set-env-passthrough, workspaces-qfjq.3); variable NAMES only, never values.
  | { type: "node.env_passthrough_changed"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; from: string[]; to: string[]; added: string[]; removed: string[]; reason: string; actor: string }
  // Per-seat Codex MCP servers (rig seat set-mcp): one server switched on or off for one seat instance.
  | { type: "node.mcp_server_changed"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; server: string; from: "on" | "off"; to: "on" | "off"; reason: string; actor: string; declaredIn: string | null; declarationSha256: string | null; commandSha256: string | null; warning: string | null; specSource: "recorded" | "operator" | null; specSha256: string | null }
  // OF-283 (rig seat apply-spec): a seat's retained spec fields rewritten from the spec, on an explicit apply (a Pi seat's three, a
  // Claude Code seat's remote_control, ask_in_modal and code_mode). Names only: never an environment value. `fields` are the ones that changed;
  // envAdded and envRemoved are empty for a Claude Code seat.
  | { type: "node.spec_fields_applied"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; fields: ("env_passthrough" | "model_overrides" | "pi.link_operator_models" | "pi.skills" | "remote_control" | "ask_in_modal" | "code_mode" | "chrome")[]; envAdded: string[]; envRemoved: string[]; actor: string; reason: string | null; declaredIn: string; specSource: "recorded" | "operator"; specSha256: string;
      // agent_ref / profile realigned to the spec member, old -> new (present only when one changed). A ref is a path, never a secret.
      identity?: { field: "agent_ref" | "profile"; from: string | null; to: string | null }[];
      // A surge seat (<member><N>): the spec member it was read from. Its own per-seat fields are not rewritten.
      surgeOf?: string }
  | { type: "node.permissions_changed"; rigId: RigId; nodeId: NodeId; from: unknown; to: unknown; actor: string; reason: string; source: "seat_selection"; effect: "future_launches_only" }
  | { type: "session.stopped"; rigId: RigId; nodeId: NodeId; sessionName: string; reason: string; operator: string | null }
  | { type: "session.cleaned"; rigId: RigId; nodeId: NodeId; sessionName: string | null; reason: string; operator: string | null; actions: { sessionsExited: string[]; bindingCleared: boolean } }
  | { type: "node.launched"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; sessionName: string }
  | { type: "topology.roster_recorded"; rigId: RigId; intendedNodeIds: NodeId[]; source: "materialized_topology" }
  // OPR.0.7.0.5 — in-place restart (same conversation, same pane). Started is persisted before any signal, so
  // a request that waited behind it, or a restart that never recorded a result, is refused rather than repeated.
  | { type: "seat.restart_in_place_started"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; sessionName: string; pane: string; paneShape: "shell_backed" | "direct_native" | "script_backed" | "socket_backed"; oldPid: number; oldStartedAt: string | null; codexHome: string; reason: string; operator: string | null }
  | { type: "seat.handover_started"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; sessionName: string }
  // workspaces-21u5: a handover that failed after the retiree's process was replaced. Written by the daemon, because the caller may be gone with
  // that process (a seat handing itself over). `terminalAddress` is the live terminal the seat's binding now names (hc), null when it did not move.
  | { type: "seat.handover_failed"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; sessionName: string; code: string; message: string; reason: string; operator: string | null; terminalAddress: string | null }
  | { type: "seat.restart_in_place_finished"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; sessionName: string; outcome: "restarted_account_unverified" | "not_started" | "incomplete" | "native_unknown"; newPid: number | null; newStartedAt: string | null; codexHome: string; paneHeld: boolean; accountLinesAtRestart: Record<string, number> | null; finishedAt: string;
      /** kox5 F1 re-review: why the restart failed, when its socket wrapper recorded it; null otherwise. */
      cause: "cwd_failed" | "app_server_failed" | "unknown" | null; causeDetail: string | null }
  | { type: "seat.fresh_launched"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; sessionName: string; sessionId: string; supersededSessionIds: string[]; retiringGeneration: string | null; newGeneration: string; nativeSessionId: string | null; nativeSessionIdReason?: string; model: string | null; effort?: string | null; startupPolicyHash: string; startupSource?: "spec" | "stored" | "snapshot"; specSource?: string; snapshotId?: string; reason: string; operator: string | null; /** workspaces-o9o.8: held relaunch checks the operator launched anyway. */ despite?: ("lease" | "children")[]; status: "ready" | "attention_required" }
  /** workspaces-o9o.30: a fresh launch compared a seat's recorded skill selection with its spec's. A replay of saved
   *  startup files (which never reconciles skills) records every drift it finds, with the `fix`; a launch that finds the
   *  skills in line (a spec launch reconciled them, or a replay found no drift) records empty lists, only while a drift
   *  is shown, which clears it. `rig seat status` reports the newest. */
  | { type: "seat.skills_drift_observed"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; sessionName: string; specSource: string; startupSource: "spec" | "stored" | "snapshot"; snapshotId?: string; extra: string[]; missing: string[]; fix?: string; unchecked?: string }
  | { type: "seat.fresh_launch_failed"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; sessionName: string; sessionId: string; supersededSessionIds: string[]; retiringGeneration: string | null; newGeneration: string | null; model: string | null; effort?: string | null; startupPolicyHash: string; reason: string; operator: string | null; errors: string[] }
  | { type: "snapshot.created"; rigId: RigId; snapshotId: string; kind: string }
  | { type: "restore.started"; rigId: RigId; snapshotId: string; snapshotSelection?: RestoreSnapshotSelection | undefined; intendedRoster?: { nodeId: NodeId; logicalId: LogicalId }[]; excludedNodes?: RestoreExcludedNode[] }
  | { type: "restore.completed"; rigId: RigId; snapshotId: string; result: RestoreResult }
  | { type: "restore.subset_completed"; rigId: RigId; snapshotId: string; result: RestoreResult }
  | { type: "node.held"; rigId: RigId; nodeId: NodeId; logicalId: LogicalId; reason: string }
  // L3: appended (never replaces) when reconcileNodeRuntimeTruth upgrades a
  // failed/attention_required restoreOutcome to operator_recovered after
  // visible-runtime-evidence preconditions hold. The original failure event
  // is preserved in the log; this event records the audit trail of the upgrade.
  | { type: "restore.outcome_reconciled"; rigId: RigId; nodeId: NodeId; attemptId: number; from: "failed" | "attention_required"; to: "operator_recovered"; evidence: { tmux: boolean; fgProcess: string; resumeTokenUsed: boolean; paneState: "usable" } | { source: string; reason?: string; kind?: string; state?: string | undefined; runtimeCwdVerified?: boolean } }
  | { type: "agent.activity"; rigId: RigId; nodeId: NodeId; sessionName: string; runtime: string | null; activity: AgentActivity }
  // OPR.0.4.1.10 — audit record for a --dangerously-interact send that drove a target's interactive
  // prompt / permission block. overrideReason = caller's --reason; detectedReason/evidenceSource =
  // what the classifier saw (kept distinct so permission_prompt vs selection_prompt vs unknown stays visible).
  | { type: "transport.prompt_override"; rigId: RigId; nodeId: NodeId; sessionName: string; actorSession: string | null; detectedState: string; detectedReason: string; evidenceSource: string; overrideReason: string | null }
  // OPR.0.4.6.PI1 FR-5 — "rpc" provenance is ADDITIVE: Pi session identity comes
  // from the pi-runner's RPC get_state / typed events, never pane scraping.
  | { type: "agent.session_identity"; rigId: RigId; nodeId: NodeId; sessionName: string; /** The seat's stored runtime; null when it stores none (workspaces-43k2.10). */ runtime: string | null; sessionId: string; provenance: "hook" | "scrape" | "rpc" }
  // OPR.0.4.0.22 — append-only audit of a managed resume-token write. Emitted
  // on an operator set (`operator_set`) and on reconcile capture-on-adopt
  // (`reconcile_capture`). NEVER carries the raw token (credential-class);
  // `redacted: true` marks that the token value is intentionally omitted.
  /** pda L2a: an operator asked a pda seat's runner to retry its held message (ids and codes only, never content). */
  | { type: "seat.question_auto_answered"; rigId: RigId; nodeId: NodeId; sessionName: string; questionId: string; askedAt: string; takenAt: string; waitedMs: number; waitConfiguredMs: number; questions: { question: string; chosen: string }[] }
  | { type: "seat.question_held"; rigId: RigId; nodeId: NodeId; sessionName: string; questionId: string; askedAt: string; reason: string }
  | { type: "seat.pda_release_requested"; rigId: RigId; nodeId: NodeId; sessionName: string; heldRequestId: string; heldCode: string; reason: string; actor: string | null }
  | { type: "session.resume_token_set"; rigId: RigId; nodeId: NodeId; sessionName: string; sessionId: string; resumeType: string; previousProvenance: "hook" | "scrape" | "operator" | "adoption" | null; newProvenance: "operator" | "scrape"; source: "operator_set" | "reconcile_capture"; reason?: string; operator?: string;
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
  | { type: "bootstrap.partial"; runId: string; sourceRef: string; rigId?: RigId | undefined; completed: number; failed: number }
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
        | { mode: "rebuild"; primedArtifacts: { address: string; label: string }[]; gaps: string[]; emptyChainReason?: string } }
  // Bundle events (cross-rig)
  | { type: "bundle.created"; bundleName: string; bundleVersion: string; archiveHash: string }
  // Teardown events
  | { type: "rig.stopped"; rigId: RigId }
  /** workspaces-ac3z: a stop (not delete) that could not kill `killFailures` of the rig's sessions. The rig is still running;
   *  rig.stopped is recorded only when every session was ended. */
  | { type: "rig.stop_partial"; rigId: RigId; killFailures: number }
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
  | { type: "kernel.agent.degraded"; agents: { sessionName: SessionName; runtime: string; startupStatus: string }[]; firstUnreadySince: string | null; detail: string | null }
  // Chat events
  | { type: "chat.message"; rigId: RigId; messageId: string; sender: string; kind: string; body: string; topic?: string | undefined }
  // Expansion events
  | { type: "rig.expanded"; rigId: RigId; podId: string; podNamespace: string; nodes: { logicalId: LogicalId; status: string }[]; status: string }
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
  | { type: "classifier.dead"; leaseId: string; classifierSession: string; lastHeartbeat: TimeText; detectedAt: string }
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
