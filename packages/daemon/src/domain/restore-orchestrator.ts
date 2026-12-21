import type { SeatEffortReads } from "./seat/ports.js";
import type { Clock } from "./time-values.js";
import { isRetiredRuntime } from "./runtime.js";
import { launchStatusIsRunning } from "./launch-status.js";
import type { StartupReadPorts } from "./seat-startup-records.js";
import type { SeatStartupRecords } from "./seat-startup-records.js";
import type { StartupRigNames } from "./rig-ref.js";
import { decideSeatLaunchOutcome, decideSeatPreLaunchGate, liveSeatGateInputs, noFreshStartRemedy, snapshotSeatResumes } from "./restore/ports.js";
import type { ContinuityStates } from "./continuity-states.js";
import { RUNTIMES_WITHOUT_FRESH_START } from "./runtime-adapter.js";
import { classifyRunningSessions, type RunningSessionClassification } from "./restore/ports.js";
import { nonInterruptiveNotice, nonInterruptiveSummary } from "./non-interruptive.js";
import { effortPrecedence } from "./seat-effort.js";
import { resolveCodeModeLaunchPin, resolveEffectiveCodeMode, type SeatMcpSelection } from "./provider/ports.js";
import type { GuardedReadOps } from "./credential-file.js";
import { join } from "node:path";
import type { SeatPaneIdentity, SeatStartupContextWriter } from "./seat-lifecycle-ports.js";
import type { StartupInput, StartupResult } from "./startup-orchestrator.js";
import type { NativePermissionStore } from "./native-permission-store.js";
import type { RigRepository } from "./rig-repository.js";
import { resolvePermissionPolicyAttachment } from "./permission-policy/ports.js";
import type { SessionRecords } from "./session-records.js";
import { claudeResumeRotation } from "./session-registry.js";
import type { EventBus } from "./event-bus.js";
import { isRestoreUsableSnapshot, summarizeSnapshot, UnreadableSnapshotError, type RestoreUsableSnapshot, type SnapshotRepository } from "./snapshot-repository.js";
import { captureSkippingUnreadable, type SnapshotCapture } from "./snapshot-capture.js";
import { selectRehydrateSource, type RehydrateSource, type RehydrateSourceFacts } from "./restore/ports.js";
import { captureSeatFromCurrentState, matchesSnapshotOccupants } from "./rehydrate-eligibility.js";
import type { RigWithRelations } from "./types.js";
import type { CheckpointStore } from "./checkpoint-store.js";
import type { NodeLauncher } from "./node-launcher.js";
import type { SeatTerminalSurface } from "./seat-terminal.js";
import type { HostEnvironment } from "./host-environment.js";
import type { AgySeatResume, ClaudeSeatResume, CodexSeatResume, PiSeatResume } from "./seat-resume-ports.js";
import type { TranscriptStore } from "./transcript-store.js";
import { assessNativeResumeProbe } from "./native-resume-probe.js";
import { observeClaudeDelivery, observeClaudeResumeLaunch, verifyClaudePaneProcess, watchProcessTable, type ClaudeLaunchedProcess, type NativeProcessLister } from "./native-process-lineage.js";
import { reanchorBuiltinStartupFile, reanchorShippedProjectionEntry } from "./builtin-startup-files.js";
import type { GeneratedFileHygieneFiles } from "./generated-file-hygiene.js";
import { seatGuidance, restoreMissingGuidance, missingGuidanceBlocks } from "./restore-guidance.js";
import { createSeatHomeManagedBlockFsOps, type SeatHomeAgentsFsOps } from "./seat-home-agents.js";
import type { NodeWithBinding, Checkpoint } from "./types.js";
import type { RestoreRigResult, RestoreResult, RestoreNodeResult, RestoreSnapshotSelection, RestoreStartupSource } from "./restore-result.js";
import type { Snapshot, SnapshotData, NodeStartupSnapshot } from "./snapshot-repository.js";
import { readSeatSkillDrift, skillsDriftEventAfterLaunch } from "./seat-skill-drift.js";
import { projectRereadSkills, readSnapshotStartupCopy, skillsAfterLaunch, specSourceUntrusted, startupFromSnapshotId, type FreshStartupContext, type SeatStartupSpecReader, type StartupFrom } from "./seat-startup-source.js";
import { asReplayContext, decideListedFreshSeat, startupToValidateForSeat } from "./fresh-seat-restore-decision.js";
import type { AppliedLaunchObservationWriter } from "./applied-launch-observation-store.js";
import { classifyPaneRuntimeMatch } from "./seat-identity-reconciler.js";
import { isShellForeground } from "./shell-classifier.js";
import { seatId, type SeatBindingExact } from "./seat/ports.js";

/** A stored binding as the exact, non-merging snapshot SeatWriter.replaceBinding takes (null when there was none). */
function exactSeatBindingOf(binding: import("./types.js").Binding | null): SeatBindingExact | null {
  return binding
    ? {
        attachmentKind: binding.attachmentType ?? "tmux",
        tmuxSession: binding.tmuxSession,
        tmuxWindow: binding.tmuxWindow,
        tmuxPane: binding.tmuxPane,
        terminalAddress: binding.terminalAddress ?? null,
        externalSessionName: binding.externalSessionName ?? null,
      }
    : null;
}
import type { SeatWriter } from "./seat/ports.js";
import { validatePreRestore, type FreshSeatStartupOverride } from "./restore/ports.js";
import { newestUsableSnapshotCopy, noUsableCopyMessage, noUsableCopyRemedy, seatStartupForRestore, unreadableSnapshotsNote, type SeatStartupForRestore } from "./own-startup-replay.js";
import { resolveSnapshotRestoreTopology } from "./restore/ports.js";
import { launchPrecedence } from "./rig-edge-service.js";
import { savedRowDamage, savedRowDamageMessage } from "./node-row-damage.js";
import { classifySessionLiveness, isEmptyAgentShell, probePresence, type SeatLivenessContext, type SessionLiveness, type SessionPresence } from "./session-liveness.js";
import { observedResumeTokenToWrite } from "./resume-token-validation.js";
import { piLiveIdentityMatchesResume, type PiSeatIdentityReader } from "./provider/ports.js";

// L3: result shape for runtime-truth reconciliation. A reconciliation that
// does NOT meet all four evidence preconditions is a no-op with a missing
// reason, NOT an error. Decision 3: terminal post-reconciliation outcome is
// `operator_recovered`; `ready` is forbidden.
export type ReconcileNodeResult =
  | {
      ok: true;
      attemptId: number;
      from: "failed" | "attention_required";
      to: "operator_recovered";
      evidence: { tmux: boolean; fgProcess: string; resumeTokenUsed: boolean; paneState: "usable" };
    }
  | {
      ok: false;
      code:
        | "node_not_found"
        | "no_attempt"
        | "outcome_not_upgradable"
        | "tmux_session_missing"
        | "binding_mismatch"
        | "process_lineage_mismatch"
        /** workspaces-o9o.72: the process table could not be read, so identity and pane state are unknown. */
        | "process_table_unavailable"
        | "fg_process_not_runtime"
        | "resume_token_not_used"
        | "pane_not_usable"
        /** OF-136: an unreadable prior reconciliation event for this attempt and node; whether the node is already reconciled is unknown. */
        | "prior_reconciliation_unreadable";
      detail: string;
    };

// OPR.0.5.7.1 consumer alignment: the four-way active-occupant ladder lives
// in the pure leaf module active-occupant.ts, shared with preview, snapshot
// usability, and lifecycle projection. Imported and re-exported here so the
// existing export surface and the execution call sites below are unchanged.
import { resolveActiveSnapshotSession, activeOccupantAmbiguityError, freshSeatLaunchCommand, resumeTokenDescription } from "./active-occupant.js";
import { rigAdviceHandle } from "./rig-ref.js";
import { registeredPaneOf } from "./binding-pane.js";
import { redactPaneText } from "./launch-failure-report.js";
import { freshSeatLeaseRefusal, type RelaunchCheckPort } from "./relaunch-checks.js";
import type { LogicalId } from "./logical-id.js";
import type { RigId } from "./rig-id.js";
import { archivedRigRefusal } from "./archived-rig.js";
import type { NodeId } from "./node-id.js";
import type { SessionName } from "./session-name.js";
import { isNativeRuntime, vendorOf } from "./runtime.js";
import { isClosedSessionStatus } from "./session-status.js";
import { UNAVAILABLE_WORKSPACE_REPOSITORY, type WorkspaceRepository } from "./workspace-repository.js";
import type { MonotonicClock } from "./monotonic-clock.js";
import { captureLaunchOutput, launchOutputObserved } from "./terminal/ports.js";
export { resolveActiveSnapshotSession } from "./active-occupant.js";
export type { ActiveSnapshotSessionResolution } from "./active-occupant.js";

/** Outbound filesystem port for restore guidance repair, custom policy re-derivation, and checkpoint materialization. */
export interface RestoreFiles {
  exists(path: string): boolean;
  readFile(path: string): string;
  writeFile(path: string, content: string): void;
  mkdirp(path: string): void;
  guardedRead: GuardedReadOps;
  hygieneFiles: GeneratedFileHygieneFiles;
}

/** A seat the operator named in `--fresh` that came up fresh-primed did what was asked; mark it so the roll-up counts it clean. */

function freshRequestedMark(result: RestoreNodeResult, freshLogicalIds: LogicalId[] | undefined): RestoreNodeResult {
  return result.status === "fresh-primed" && freshLogicalIds?.includes(result.logicalId) ? { ...result, requestedFresh: true } : result;
}

export function rollupRestoreRigResult(nodes: RestoreNodeResult[]): RestoreRigResult {
  if (nodes.length === 0) return "failed";
  // L3: `attention_required` is non-terminal failure (alive but blocked on
  // operator action). It rolls up as `partially_restored`. `operator_recovered`
  // is a clean post-reconciliation outcome and rolls up like `resumed`.
  const allFailed = nodes.every((node) => node.status === "failed");
  if (allFailed) return "failed";
  // A seat running without part of its guidance keeps its own status; the rig isn't fully restored.
  if (nodes.some((node) => (node.guidanceGaps?.length ?? 0) > 0)) return "partially_restored";
  if (nodes.some((node) => node.status === "fresh" || (node.status === "fresh-primed" && !node.requestedFresh) || node.status === "awaiting-decision" || node.status === "failed" || node.status === "attention_required")) {
    return "partially_restored";
  }
  return "fully_restored";
}

/** What `rig launch` does for this node from this snapshot without --fresh, read as the restore path reads it: the
 *  occupant, then the pre-launch stop-and-ask check, then the resume decision (restoreNodeWithCompensation and the
 *  resume step after it). An exited agent's message offers stop-then-launch as a resume only when this says so. */
function snapshotLaunchOutcome(data: SnapshotData, node: { id: NodeId; logicalId: LogicalId }, live: { runtime: string | null }, continuityStatus: string | null, rigName: string):
  { kind: "resume" } | { kind: "fresh" | "decision" | "unrecoverable" | "skipped"; why: string } {
  // The decision itself is restore's (restore-seat-gates.ts); this only words it for the advice.
  const outcome = decideSeatLaunchOutcome({ data, snapshotNodeId: node.id, logicalId: node.logicalId, live, freshRequested: false, rigName, continuityStatus });
  if (outcome.kind === "resume") return { kind: "resume" };
  if (outcome.kind === "fresh") return outcome;
  if (outcome.kind === "skip_restoring") return { kind: "skipped", why: "does not apply: the seat's continuity state is 'restoring', which restore skips" };
  const { stop } = outcome;
  switch (stop.gate) {
    case "occupant_ambiguous": return { kind: "unrecoverable", why: "can't tell which saved session is this seat's" };
    case "absent_history": return { kind: "decision", why: `had no running occupant for this seat when it was taken, but an earlier occupant left ${resumeTokenDescription(stop.priorResumeType)}` };
    case "no_token": return { kind: "decision", why: "has no resume token for this seat" };
    case "runtime_mismatch": return { kind: "decision", why: stop.error };
    case "node_removed": return { kind: "unrecoverable", why: "is for a seat that has been removed from this rig" };
  }
}

export interface NarrowLaunchResult {
  ok: boolean;
  planOnly?: boolean;
  code?: string;
  message?: string;
  launched?: RestoreNodeResult[];
  held?: { nodeId: NodeId; logicalId: LogicalId; reason: string }[];
  alreadyRunning?: { nodeId: NodeId; logicalId: LogicalId }[];
  failedTargets?: { nodeId: NodeId; logicalId: LogicalId; reason: string }[];
  targetNodes?: { nodeId: NodeId; logicalId: LogicalId }[];
  unmatchedIds?: string[] | undefined;
  warnings?: string[] | undefined;
  snapshotSelection?: RestoreSnapshotSelection;
  nonTargetEffects?: {
    mode: "unchanged" | "detach_and_hold";
    reason: string | null;
    affected: { nodeId: NodeId; logicalId: LogicalId; reason: string }[];
    condition?: string;
  };
}

export interface RestoreOrchestratorDeps {
  clock: Clock;
  startupLaunch: { start(input: StartupInput): Promise<StartupResult> };
  startupContext: SeatStartupContextWriter;
  paneIdentity: SeatPaneIdentity;
  seatMcpSelection: { selection(node: NodeId): SeatMcpSelection };
  restoreSeatFacts: Pick<import("./seat/ports.js").SeatInventoryFacts, "restoreSpecVersion" | "restoreRig" | "restoreSeatIdentity">;
  restoreStartupContext: Pick<SeatStartupRecords, "hasContext">;
  restoreFiles: RestoreFiles;
  /** Monotonic clock for generated-file Git hygiene deadlines during guidance repair (wired at composition root). */
  monotonicClock: MonotonicClock;
  seatEffortReads: SeatEffortReads;
  /** workspaces-l6g3: told once when a finished restore left a seat failed, awaiting a decision or parked, so the rig's Chief of Staff and the operator hear of it
   *  beyond the caller's output. Never throws into the restore: a failure here is logged by the adapter and the restore result stands. */
  notifyHeldSeats?: ((rigId: RigId, snapshotId: string, attemptId: number, result: RestoreResult) => void | Promise<void>) | undefined;
  /** The workspace repository the restored guidance's generated-file hygiene asks git through (startup.ts hands the node adapter); none handed: unavailable, never "not a repository". */
  workspaceRepository?: WorkspaceRepository | undefined;
  /** Generation-scoped launch evidence for resumed seats. */
  launchObservations: AppliedLaunchObservationWriter;
  /** The seat's native permission decisions for a resume. */
  nativePermissions: NativePermissionStore;
  continuityStates: ContinuityStates;
  /** Both startup readers must use this instance's store; compose them with sqliteStartupReadPorts. */
  startupStore: StartupReadPorts;
  rigRepo: RigRepository;
  sessionRecords: SessionRecords;
  /** Where the pane identity check records what it observed (workspaces-pocg.10.5.6); the rebind-and-verify callers pass it on, and the identity writes of this class move onto it (workspaces-pocg.10.5.5). */
  seatWriter: SeatWriter;
  eventBus: EventBus;
  snapshotRepo: SnapshotRepository;
  snapshotCapture: SnapshotCapture;
  checkpointStore: CheckpointStore;
  nodeLauncher: NodeLauncher;
  tmuxAdapter: SeatTerminalSurface;
  /** Which terminal host the daemon runs on (the HostEnvironment startup.ts builds). */
  host: Pick<HostEnvironment, "hostKind">;
  claudeResume: ClaudeSeatResume;
  codexResume: CodexSeatResume;
  /** OPR.0.4.6.PI1 FR-6 — optional so older wiring/tests keep working; a Pi
   *  resume without the adapter falls through to the honest no-adapter error. */
  piResume?: PiSeatResume | undefined;
  /** Antigravity CLI (`agy`) resume adapter; optional for older wiring/tests. */
  agyResume?: AgySeatResume | undefined;
  /** Roadmap #41: live Pi runner sidecar reader port for full-restore reconciliation. */
  piIdentityReader?: PiSeatIdentityReader | undefined;
  /** #64: resolves a Codex or Pi seat's isolated `<seat_home>/AGENTS.md` path for restore guidance repair/check. */
  seatHomeAgentsPath?: ((runtime: string, sessionName: SessionName) => string | null) | undefined;
  /** #64 / U6 F3: symlink-safe atomic file operations port for seat_home guidance repair (wired at startup.ts). */
  seatHomeFs?: SeatHomeAgentsFsOps | undefined;
  /** workspaces-o9o.71: the seats' leases (rig seat lease). A seat this restore would start fresh is not launched while one is held.
   *  Absent: no lease is judged (as before). */
  seatLeases?: Pick<RelaunchCheckPort, "leases"> | undefined;
  transcriptStore?: TranscriptStore | undefined;
  serviceOrchestrator?: import("./service-orchestrator.js").ServiceOrchestrator | undefined;
  listProcesses?: NativeProcessLister | undefined;
  /** OF-32: re-reads a fresh seat's startup policy from its rig's recorded spec (PodRigInstantiator), the reader
   *  `rig seat launch --fresh` uses. Without it a rig that records a source cannot start a seat fresh
   *  (launch_unavailable), exactly as on `rig seat launch --fresh`. */
  seatStartupSource?: SeatStartupSpecReader | undefined;
}

/** Per-seat restore inputs threaded from restore / launch into each seat's launch. */
interface RestoreSeatOpts {
  adapters?: Record<string, import("./runtime-adapter.js").RuntimeAdapter> | undefined;
  fsOps?: { exists(path: string): boolean } | undefined;
  freshLogicalIds?: LogicalId[] | undefined;
  /** OF-32: where a seat this restore starts fresh takes its startup policy from (default: the rig's spec now). */
  startupFrom?: StartupFrom;
  /** Review F4: the snapshot copy pre-restore validation chose (and checked) for a seat, by logical id. The seat's
   *  launch replays exactly that copy, or is refused if its snapshot is gone; it never chooses again. */
  preValidatedCopies?: Map<string, { snapshotId: string; context: NodeStartupSnapshot; warning?: string }>;
}

export class RestoreOrchestrator {
  private readonly startupLaunch: RestoreOrchestratorDeps["startupLaunch"];
  private readonly startupContext: SeatStartupContextWriter;
  private readonly paneIdentity: SeatPaneIdentity;
  private readonly seatMcpSelection: RestoreOrchestratorDeps["seatMcpSelection"];
  private readonly restoreSeatFacts: RestoreOrchestratorDeps["restoreSeatFacts"];
  private readonly restoreStartupContext: RestoreOrchestratorDeps["restoreStartupContext"];
  private readonly restoreFiles: RestoreFiles;
  private readonly monotonicClock: MonotonicClock;
  private readonly nativePermissions: NativePermissionStore;
  private readonly continuityStates: ContinuityStates;
  readonly startupStore: StartupReadPorts;
  readonly startupRecords: SeatStartupRecords;
  readonly rigNames: StartupRigNames;
  private activeRestores: Set<string> = new Set();
  private rigRepo: RigRepository;
  private sessionRecords: SessionRecords;
  private readonly seatWriter: SeatWriter;
  private eventBus: EventBus;
  private snapshotRepo: SnapshotRepository;
  private snapshotCapture: SnapshotCapture;
  private nodeLauncher: NodeLauncher;
  private tmuxAdapter: SeatTerminalSurface;
  private host: Pick<HostEnvironment, "hostKind">;
  private claudeResume: ClaudeSeatResume;
  private codexResume: CodexSeatResume;
  private piResume: PiSeatResume | null;
  private agyResume: AgySeatResume | null;
  private readonly piIdentityReader: PiSeatIdentityReader | undefined;
  private readonly seatHomeAgentsPath: ((runtime: string, sessionName: SessionName) => string | null) | undefined;
  private readonly seatHomeFs: SeatHomeAgentsFsOps | undefined;
  private seatLeases: Pick<RelaunchCheckPort, "leases"> | null;
  private transcriptStore: TranscriptStore | null;
  private serviceOrchestrator: import("./service-orchestrator.js").ServiceOrchestrator | null;
  private listProcesses: NativeProcessLister | undefined;
  private seatStartupSource: SeatStartupSpecReader | null;
  private appliedLaunchStore: AppliedLaunchObservationWriter;

  private readonly workspaceRepository: WorkspaceRepository;
  private readonly clock: Clock;

  private readonly notifyHeldSeats: RestoreOrchestratorDeps["notifyHeldSeats"];
  private readonly seatEffortReads: SeatEffortReads;

  constructor(deps: RestoreOrchestratorDeps) {
    this.clock = deps.clock;
    this.startupLaunch = deps.startupLaunch;
    this.startupContext = deps.startupContext;
    this.paneIdentity = deps.paneIdentity;
    this.seatMcpSelection = deps.seatMcpSelection;
    this.restoreSeatFacts = deps.restoreSeatFacts;
    this.restoreStartupContext = deps.restoreStartupContext;
    this.restoreFiles = deps.restoreFiles;
    this.monotonicClock = deps.monotonicClock;
    this.seatEffortReads = deps.seatEffortReads;
    this.continuityStates = deps.continuityStates;
    this.startupStore = deps.startupStore;
    this.startupRecords = deps.startupStore.startupRecords;
    this.rigNames = deps.startupStore.rigNames;
    this.workspaceRepository = deps.workspaceRepository ?? UNAVAILABLE_WORKSPACE_REPOSITORY;
    this.nativePermissions = deps.nativePermissions;
    this.rigRepo = deps.rigRepo;
    this.sessionRecords = deps.sessionRecords;
    this.seatWriter = deps.seatWriter;
    this.eventBus = deps.eventBus;
    this.snapshotRepo = deps.snapshotRepo;
    this.snapshotCapture = deps.snapshotCapture;
    this.nodeLauncher = deps.nodeLauncher;
    this.tmuxAdapter = deps.tmuxAdapter;
    this.host = deps.host;
    this.claudeResume = deps.claudeResume;
    this.codexResume = deps.codexResume;
    this.piResume = deps.piResume ?? null;
    this.agyResume = deps.agyResume ?? null;
    this.piIdentityReader = deps.piIdentityReader;
    this.seatHomeAgentsPath = deps.seatHomeAgentsPath;
    this.seatHomeFs = deps.seatHomeFs;
    this.seatLeases = deps.seatLeases ?? null;
    this.transcriptStore = deps.transcriptStore ?? null;
    this.serviceOrchestrator = deps.serviceOrchestrator ?? null;
    this.listProcesses = deps.listProcesses;
    this.notifyHeldSeats = deps.notifyHeldSeats;
    this.seatStartupSource = deps.seatStartupSource ?? null;
    this.appliedLaunchStore = deps.launchObservations;
  }

  async restore(snapshotId: string, opts?: {
    adapters?: Record<string, import("./runtime-adapter.js").RuntimeAdapter> | undefined;
    fsOps?: { exists(path: string): boolean };
    /**
     * OPR.0.3.4.2 — operation B opt-in: logical ids the operator explicitly
     * asked to fresh-prime (`rig up --existing <rig> --fresh <seat...>`).
     * Listed seats skip the resume attempt and launch a deliberate
     * blank-slate session, reported as `fresh-primed`. Unlisted unresumable
     * resume-policy seats STOP as `awaiting-decision` instead.
     */
    freshLogicalIds?: LogicalId[] | undefined;
    /** OF-32: where the seats this restore starts fresh take their startup policy from: the rig's spec as it is now
     *  (`spec`, the default) or the context saved by each seat's last successful launch (`stored`). An exact resume
     *  never reads either: it keeps the stored context. */
    startupFrom?: StartupFrom;
    /** Explicit rig launch choice; persisted only after restore preconditions pass. */
    nonInterruptive?: boolean | undefined;
    /** Selection evidence from an automatic caller. Direct restore defaults
     * to explicit because its public door names the snapshot id. */
    snapshotSelection?: RestoreSnapshotSelection | undefined;
    /**
     * L3: fired with the persisted `restore.started` event seq as soon as the
     * orchestrator commits to running per-node restore. Routes use this to
     * return `attemptId` to the client immediately while per-node work
     * continues in the background.
     */
    onAttemptStarted?: (attemptId: number) => void;
  }): Promise<RestoreOutcome> {
    // 1. Load snapshot
    let loadedSnapshot: Snapshot | null;
    try {
      loadedSnapshot = this.snapshotRepo.getSnapshot(snapshotId);
    } catch (err) {
      // OF-51: a damaged saved snapshot is one that cannot be restored, the same answer as a structurally unusable one.
      if (err instanceof UnreadableSnapshotError) return { ok: false, code: "snapshot_unusable", message: err.message };
      throw err;
    }
    if (!loadedSnapshot) {
      return { ok: false, code: "snapshot_not_found", message: `Snapshot ${snapshotId} not found` };
    }

    const rigId = loadedSnapshot.rigId;
    const rig = this.rigRepo.getRig(rigId);
    if (!rig) {
      return { ok: false, code: "rig_not_found", message: `Rig ${rigId} not found` };
    }
    const archived = this.archivedRefusal(rigId);
    if (archived) return archived;
    const guard = this.tmuxAdapter.deliveryGuard;
    const guardedIds = rig.nodes.map(node => node.id);
    if (guard && guardedIds.some(id => !guard.ownsLifecycle(id))) {
      return guard.lifecycle(guardedIds, () => this.restore(snapshotId, opts));
    }
    let snapshot: RestoreUsableSnapshot;
    let snapshotSelection: RestoreSnapshotSelection | undefined;
    if (opts?.snapshotSelection) {
      if (!isRestoreUsableSnapshot(loadedSnapshot)) {
        return { ok: false, code: "snapshot_unusable", message: `Snapshot ${snapshotId} is not structurally restore-usable` };
      }
      snapshot = loadedSnapshot;
      snapshotSelection = opts.snapshotSelection;
    } else {
      const selectionOutcome = this.snapshotRepo.selectRestoreUsable(rigId, snapshotId);
      if (!selectionOutcome.ok) return selectionOutcome;
      snapshot = selectionOutcome.snapshot;
      snapshotSelection = selectionOutcome.selection;
    }

    // Classify DB-running sessions against tmux reality WITHOUT mutating DB.
    // This determines whether the rig is safe to restore before any state
    // changes occur — critical for pre_restore snapshot ordering (snapshot
    // must capture original DB state, not post-reconciliation state).
    const emptyShellNames: Set<string> = new Set();
    const classification = await this.classifyRunningSessions(rigId, emptyShellNames);
    if (classification.live.length > 0) {
      return { ok: false, code: "rig_not_stopped", message: `Rig ${rigId} has live sessions. Stop the rig with 'rig down' before restoring, or use the latest auto-pre-down snapshot.` };
    }
    if (classification.unknown.length > 0) {
      // Not "live": tmux gave no usable answer (deadline or probe error). Fail closed, but do not tell the
      // operator to stop a rig nobody has shown to be running; the refusal is retryable.
      return { ok: false, code: "rig_not_stopped", message: `Rig ${rigId} was not restored: tmux did not answer a session-liveness probe within the deadline (or the probe errored), so liveness is unknown and some seats may still be live. Nothing was changed. Retry, or check tmux first (for example 'tmux ls'); if tmux shows seats still running, stop the rig with 'rig down' before restoring.` };
    }

    // OF-117: a damaged saved seat row is refused here, BEFORE any mutation and before the pre-restore capture, which
    // would refuse on the same predicate (snapshot-capture.ts). A named 409 (`saved_row_damaged`), where the capture's
    // plain Error used to surface as `restore_error` (HTTP 500). The words match restore-check and `rig up --plan`.
    const damagedSeats = rig.nodes.flatMap((node) => {
      const damage = savedRowDamage(node);
      return damage.length > 0 ? [savedRowDamageMessage(node.logicalId, damage)] : [];
    });
    if (damagedSeats.length > 0) {
      return {
        ok: false,
        code: "saved_row_damaged",
        message: `Rig ${rigId} was not restored: its pre-restore snapshot cannot be taken because ${damagedSeats.join("; ")}. Nothing was changed. Repair the damaged saved row, then restore again.`,
      };
    }

    // Per-rig concurrency lock
    if (this.activeRestores.has(rigId)) {
      return { ok: false, code: "restore_in_progress", message: `Restore already in progress for rig ${rigId}` };
    }
    this.activeRestores.add(rigId);

    try {
      const preValidatedCopies: Map<string, { snapshotId: string; context: NodeStartupSnapshot; warning?: string }> = new Map();
      const validation = validatePreRestore(snapshot.data, {
        fsOps: opts?.fsOps,
        servicesRecord: this.rigRepo.getServicesRecord(rigId),
        freshLogicalIds: opts?.freshLogicalIds,
        // OF-57: the live facts the seat gates read, found where restoreNodeUnisolated finds them (by logical id), so a
        // seat restore will stop or skip is not checked for startup files restore will never read.
        seatGateInputs: liveSeatGateInputs({ continuityStates: this.continuityStates, rigNames: this.rigNames, rigRepo: this.rigRepo }, { rigId, fallbackRigName: snapshot.data.rig.name }),
        // OF-32: a seat started fresh replays the snapshot's copy of its startup files only when nothing newer exists;
        // otherwise its source is decided and checked per seat before its launch (restoreNodeUnisolated), and the
        // snapshot's copy (which may name a release since deleted) cannot block the restore.
        freshSeatStartup: (node) => {
          const decided = this.freshSeatStartupToValidate(rigId, node.logicalId, opts, snapshot.data.nodeStartupContext?.[node.id] ?? null);
          if (decided && typeof decided === "object" && "replay" in decided && decided.fromSnapshotId) {
            preValidatedCopies.set(node.logicalId, { snapshotId: decided.fromSnapshotId, context: decided.replay, ...(decided.warning ? { warning: decided.warning } : {}) });
          }
          return decided;
        },
      });
      const topology = resolveSnapshotRestoreTopology(snapshot.data);
      // The attempt's roster names its seats by the ids the attempt's results use: the LIVE node ids (a seat removed and
      // grown back has a new one), found by logical id. The restore receipt and the node inventory join the roster with
      // `result.nodes[].nodeId` and with later reconciliations (both live ids); a snapshot-id roster made a resumed
      // regrown seat read as "No restore outcome was recorded". A seat with no live node keeps its snapshot id, which is
      // the id its `failed` result carries.
      const liveIdByLogicalId = new Map((this.rigRepo.getRig(rigId)?.nodes ?? []).map((live) => [live.logicalId, live.id]));
      const intendedRoster = topology.intendedRoster.map((seat) => ({ ...seat, nodeId: liveIdByLogicalId.get(seat.logicalId) ?? seat.nodeId }));
      if (validation.blockers.length > 0) {
        const result: RestoreResult = {
          snapshotId,
          preRestoreSnapshotId: null,
          rigResult: "not_attempted",
          nodes: [],
          warnings: validation.warnings,
          blockers: validation.blockers,
          snapshotSelection,
          intendedRoster,
          excludedNodes: topology.excludedNodes,
        };
        return {
          ok: false,
          code: "pre_restore_validation_failed",
          message: "Restore pre-validation failed; no restore mutation was attempted.",
          result,
        };
      }

      // 2. Capture pre-restore snapshot BEFORE any DB mutations —
      // DB still reflects original session state (running for stale sessions)
      // N-C3: a seat whose saved startup context is not JSON is restorable (pre-restore validation found what it replays
      // instead), so this capture records no copy for it rather than ending the restore.
      const captureWarnings: string[] = [];
      const preRestoreSnapshot = this.snapshotCapture.captureSnapshot(rigId, "pre_restore", {
        onUnreadableStartupContext: (nodeId, message) => {
          const logicalId = rig.nodes.find((n) => n.id === nodeId)?.logicalId ?? nodeId;
          captureWarnings.push(`Restore: ${logicalId}: the pre-restore snapshot holds no copy of its saved startup context, which is not JSON (${message}).`);
        },
        // OF-117: the newest checkpoint's damaged key-artifact list is kept as a flag in the pre-restore snapshot and said so here.
        onUnreadableCheckpoint: (nodeId, message) => {
          const logicalId = rig.nodes.find((n) => n.id === nodeId)?.logicalId ?? nodeId;
          captureWarnings.push(`Restore: ${logicalId}: the pre-restore snapshot keeps the flag, not an empty list, for its newest checkpoint's key artifacts: ${message}.`);
        },
      });

      if (opts?.nonInterruptive !== undefined) this.rigRepo.setRigNonInterruptive(rigId, opts.nonInterruptive);

      // 2b. NOW mark stale sessions as detached (safe: we've captured the
      // pre-restore snapshot and confirmed no live/unknown sessions remain)
      const staleSessions = this.sessionRecords.sessionsOfRig(rigId);
      const logicalByNodeId = new Map(rig.nodes.map((n) => [n.id, n.logicalId]));
      for (const sessionId of classification.stale) {
        const staleNodeId = staleSessions.find((s) => s.id === sessionId)?.nodeId;
        const staleLogicalId = staleNodeId ? logicalByNodeId.get(staleNodeId) : undefined;
        if (staleLogicalId) {
          this.seatWriter.recordDetached(seatId(rigId, staleLogicalId));
        }
      }
      await this.endEmptySeatShells(rigId, classification.stale, emptyShellNames, captureWarnings);

      // 3. Emit restore.started — the persisted event seq IS the attempt id
      //    (Decision 1: no separate restore_attempts table).
      const restoreStartedEvent = this.eventBus.emit({
        type: "restore.started",
        rigId,
        snapshotId,
        snapshotSelection,
        intendedRoster,
        excludedNodes: topology.excludedNodes,
      });
      const attemptId = restoreStartedEvent.seq;
      try {
        opts?.onAttemptStarted?.(attemptId);
      } catch {
        // onAttemptStarted is fire-and-forget; never let a route's response
        // logic crash the restore pipeline.
      }

      // 3b. Service gate: boot services before agent restore if this rig has services
      if (this.serviceOrchestrator) {
        const svcRecord = this.rigRepo.getServicesRecord(rigId);
        if (svcRecord) {
          const bootResult = await this.serviceOrchestrator.boot(rigId);
          if (!bootResult.ok) {
            this.eventBus.emit({
              type: "restore.completed",
              rigId,
              snapshotId,
              result: {
                snapshotId,
                preRestoreSnapshotId: preRestoreSnapshot.id,
                rigResult: "failed",
                nodes: [],
                warnings: [`Service boot failed: ${bootResult.error}`],
                snapshotSelection,
                intendedRoster,
                excludedNodes: topology.excludedNodes,
              },
            });
            return { ok: false, code: "service_boot_failed", message: `Service boot failed before agent restore: ${bootResult.error}` };
          }
        }
      }

      // 4. Compute restore plan
      const plan = this.computeRestorePlan(snapshot.data);

      // 5. Execute restore with compensating pattern per node
      const nodeResults: RestoreNodeResult[] = [];
      const restoreWarnings: string[] = [...validation.warnings, ...captureWarnings];
      if (this.rigRepo.getRigNonInterruptive(rigId)) restoreWarnings.push(nonInterruptiveSummary(true));
      else if (opts?.nonInterruptive === false) restoreWarnings.push(nonInterruptiveSummary(false));
      for (const entry of plan) {
        const result = await this.restoreNodeWithCompensation(entry, rigId, snapshotId, snapshot.data, { ...opts, preValidatedCopies }, restoreWarnings);
        nodeResults.push(freshRequestedMark(result, opts?.freshLogicalIds));
      }

      const restoreResult: RestoreResult = {
        snapshotId,
        preRestoreSnapshotId: preRestoreSnapshot.id,
        rigResult: rollupRestoreRigResult(nodeResults),
        nodes: nodeResults,
        warnings: restoreWarnings,
        snapshotSelection,
        intendedRoster,
        excludedNodes: topology.excludedNodes,
      };

      // 7. Emit restore.completed
      // workspaces-o9o.3: the response carries each failed startup's pane tail; the stored event never does.
      this.eventBus.emit({ type: "restore.completed", rigId, snapshotId, result: withoutPaneTails(restoreResult) });
      try { await this.notifyHeldSeats?.(rigId, snapshotId, attemptId, withoutPaneTails(restoreResult)); } catch { /* a notice that cannot be filed never fails the restore */ }

      return { ok: true, result: restoreResult };
    } catch (err) {
      return {
        ok: false,
        code: "restore_error",
        message: err instanceof Error ? err.message : String(err),
      };
    } finally {
      this.activeRestores.delete(rigId);
    }
  }

  /**
   * workspaces-43k2.5. Restore's doors keep the invariant "an archived rig runs nothing" (archived-rig.ts): every door that brings a rig or
   * one of its seats up (restore, launchSingleNode, launchNodeSubset and its plan) refuses one, so no route can skip it.
   * Routes ask this before their own writes (an auto-rehydrate capture, a plan preview) and render the guidance; null means not archived
   * (or no such rig, which each door reports as rig_not_found).
   */
  archivedRefusal(rigId: RigId): { ok: false; code: "rig_archived"; message: string } | null {
    const refusal = archivedRigRefusal(this.rigRepo, rigId);
    return refusal ? { ok: false, ...refusal } : null;
  }

  /** Select the source without capturing: restore plans must remain read-only. */
  selectRehydrateSource(rig: RigWithRelations): RehydrateSource {
    return RestoreOrchestrator.selectRehydrateSourceWith(this.snapshotRepo, {
      rig, stored: this.startupStore.rehydrateSnapshotFacts, events: this.eventBus.eventLog, occupants: this.sessionRecords,
    });
  }

  /** Read-only selection also serves a route whose restore executor is unavailable. */
  static selectRehydrateSourceWith(snapshotRepo: SnapshotRepository, facts: RehydrateSourceFacts): RehydrateSource {
    return selectRehydrateSource(snapshotRepo.selectRestoreUsable(facts.rig.rig.id), facts);
  }

  /** Preserve the existing capture-before-unavailable response when no executor is wired. */
  static captureForUnavailableRestore(source: RehydrateSource, capture: SnapshotCapture, rigId: RigId): void {
    if (source.kind === "current") captureSkippingUnreadable(capture, rigId, "auto-rehydrate");
  }

  /** Materialize a selected source only when executing a restore, then run restore. */
  async restoreRehydrating(
    rig: RigWithRelations,
    opts?: Parameters<RestoreOrchestrator["restore"]>[1],
  ): Promise<{ kind: "restored"; snapshot: RestoreUsableSnapshot; snapshotSelection: RestoreSnapshotSelection; capturedCurrentState: boolean; staleSnapshot: boolean; captureWarnings: string[]; result: Awaited<ReturnType<RestoreOrchestrator["restore"]>> } | Extract<RehydrateSource, { kind: "wrong_rig" | "unavailable" }> | { kind: "refused"; code: "rig_archived"; message: string }> {
    const rigId = rig.rig.id;
    const archived = this.archivedRefusal(rigId);
    if (archived) return { kind: "refused", code: archived.code, message: archived.message };
    const source = this.selectRehydrateSource(rig);
    if (source.kind === "wrong_rig" || source.kind === "unavailable") return source;
    const captured = source.kind === "current" ? captureSkippingUnreadable(this.snapshotCapture, rigId, "auto-rehydrate") : { snapshot: source.snapshot, warnings: [] };
    const snapshot = captured.snapshot;
    const snapshotSelection = source.kind === "snapshot" ? source.selection : {
      ...summarizeSnapshot(snapshot, Date.parse(this.clock.now())),
      mode: "automatic" as const,
      rationale: "automatic rehydrate captured current eligible state because no current-occupant snapshot was usable",
      newerUsableAlternative: null,
    };
    return {
      kind: "restored",
      snapshot, snapshotSelection, capturedCurrentState: source.kind === "current", staleSnapshot: source.stale,
      captureWarnings: captured.warnings,
      result: await this.restore(snapshot.id, { ...opts, snapshotSelection }),
    };
  }

  /** Capture the current state for one seat under the same eligibility rule as startup. */
  captureSeatRehydrate(rig: RigWithRelations, node: RigWithRelations["nodes"][number]): ReturnType<typeof captureSeatFromCurrentState> | { ok: false; code: "rig_archived"; message: string } {
    const archived = this.archivedRefusal(rig.rig.id);
    if (archived) return archived;
    return captureSeatFromCurrentState(this.startupStore.rehydrateSnapshotFacts, this.eventBus.eventLog, this.sessionRecords, this.snapshotCapture, rig, node, this.sessionRecords);
  }

  /** Select a seat's current-occupant snapshot or capture eligible current state. */
  prepareSeatRehydrate(rig: RigWithRelations, node: RigWithRelations["nodes"][number]): ReturnType<RestoreOrchestrator["captureSeatRehydrate"]> {
    const archived = this.archivedRefusal(rig.rig.id);
    if (archived) return archived;
    const snapshot = this.snapshotRepo.findLatestRestoreUsable(rig.rig.id);
    if (snapshot && matchesSnapshotOccupants(this.startupStore.rehydrateSnapshotFacts, this.eventBus.eventLog, { ...rig, nodes: [node] }, snapshot, this.sessionRecords)) {
      return { ok: true, snapshot, warnings: [] };
    }
    return this.captureSeatRehydrate(rig, node);
  }

  /** Launch a seat, capturing its current state only when automatic selection finds no usable snapshot. */
  async launchSingleNodeRehydrating(
    rig: RigWithRelations,
    node: RigWithRelations["nodes"][number],
    snapshotId: string | undefined,
    launchOptions: () => Promise<NonNullable<Parameters<RestoreOrchestrator["launchSingleNode"]>[2]>>,
    captureAvailable: boolean,
    onCaptureWarnings: (warnings: string[]) => void,
  ): Promise<{ kind: "result"; result: NarrowLaunchResult } | { kind: "capture_unavailable" } | { kind: "capture_refused"; code: string; message: string }> {
    let result = await this.launchSingleNode(rig.rig.id, node.logicalId, { snapshotId, ...await launchOptions() });
    if (!result.ok && result.code === "no_usable_snapshot" && !snapshotId) {
      if (!captureAvailable) return { kind: "capture_unavailable" };
      const captured = this.captureSeatRehydrate(rig, node);
      if (!captured.ok) return { kind: "capture_refused", code: captured.code, message: captured.message };
      onCaptureWarnings(captured.warnings);
      result = await this.launchSingleNode(rig.rig.id, node.logicalId, { snapshotId: captured.snapshot.id, ...await launchOptions() });
      return { kind: "result", result };
    }
    return { kind: "result", result };
  }

  async launchNodeSubset(rigId: RigId, logicalIds: LogicalId[], opts?: {
    adapters?: Record<string, import("./runtime-adapter.js").RuntimeAdapter>;
    fsOps?: { exists(path: string): boolean };
    holdReason?: string | undefined;
    snapshotId?: string | undefined;
  }): Promise<NarrowLaunchResult> {
    return this.launchNodeTargets(rigId, logicalIds, { ...opts, nonTargetMode: "detach_and_hold" });
  }

  planNodeSubset(rigId: RigId, logicalIds: LogicalId[], opts?: {
    holdReason?: string | undefined;
    snapshotId?: string | undefined;
    nonTargetMode?: "unchanged" | "detach_and_hold" | undefined;
  }): NarrowLaunchResult {
    const rig = this.rigRepo.getRig(rigId);
    if (!rig) return { ok: false, code: "rig_not_found", message: `Rig ${rigId} not found` };
    const archived = this.archivedRefusal(rigId);
    if (archived) return archived;
    const selected = this.snapshotRepo.selectRestoreUsable(rigId, opts?.snapshotId);
    if (!selected.ok) return selected;
    const intendedNodes = resolveSnapshotRestoreTopology(selected.snapshot.data).intendedNodes;
    const { targetNodes, unmatchedIds } = subsetTargetsOf(intendedNodes, logicalIds);
    const targetIds = new Set(targetNodes.map((node) => node.logicalId));
    const targetNodeIds: ReadonlySet<string> = new Set(targetNodes.map((node) => node.id));
    if (targetIds.size === 0) {
      return { ok: false, code: "no_matching_nodes", message: `No nodes match logical ids: ${logicalIds.join(", ")}` };
    }
    const nonTargetMode = opts?.nonTargetMode ?? "detach_and_hold";
    const holdReason = opts?.holdReason ?? "excluded_from_subset";
    const nonTargetEffects: NarrowLaunchResult["nonTargetEffects"] = nonTargetMode === "unchanged"
      ? { mode: "unchanged", reason: null, affected: [] }
      : {
        mode: "detach_and_hold",
        reason: holdReason,
        affected: rig.nodes
          .filter((node) => !targetIds.has(node.logicalId) && !targetNodeIds.has(node.id))
          .map((node) => ({ nodeId: node.id, logicalId: node.logicalId, reason: holdReason })),
        condition: "applies only to non-target seats proven not live at execution time",
      };
    return {
      ok: true,
      planOnly: true,
      snapshotSelection: selected.selection,
      targetNodes: intendedNodes
        .filter((node) => targetIds.has(node.logicalId))
        // The live seat's id, as execution reports it (a seat grown back has a new one); a removed seat keeps the snapshot's.
        .map((node) => ({ nodeId: rig.nodes.find((live) => live.logicalId === node.logicalId)?.id ?? node.id, logicalId: node.logicalId })),
      unmatchedIds,
      nonTargetEffects,
    };
  }

  async launchSingleNode(rigId: RigId, logicalId: LogicalId, opts?: {
    adapters?: Record<string, import("./runtime-adapter.js").RuntimeAdapter>;
    fsOps?: { exists(path: string): boolean };
    snapshotId?: string | undefined;
  }): Promise<NarrowLaunchResult> {
    return this.launchNodeTargets(rigId, [logicalId], { ...opts, nonTargetMode: "unchanged" });
  }

  private async launchNodeTargets(rigId: RigId, logicalIds: LogicalId[], opts: {
    adapters?: Record<string, import("./runtime-adapter.js").RuntimeAdapter>;
    fsOps?: { exists(path: string): boolean };
    holdReason?: string | undefined;
    snapshotId?: string | undefined;
    nonTargetMode: "unchanged" | "detach_and_hold";
  }): Promise<NarrowLaunchResult> {
    const rig = this.rigRepo.getRig(rigId);
    if (!rig) return { ok: false, code: "rig_not_found", message: `Rig ${rigId} not found` };
    const archived = this.archivedRefusal(rigId);
    if (archived) return archived;

    const selected = this.snapshotRepo.selectRestoreUsable(rigId, opts.snapshotId);
    if (!selected.ok) return selected;
    const { snapshot, selection: snapshotSelection } = selected;

    const allNodes = rig.nodes;
    const { targetNodes, unmatchedIds } = subsetTargetsOf(resolveSnapshotRestoreTopology(snapshot.data).intendedNodes, logicalIds);
    if (targetNodes.length === 0) return { ok: false, code: "no_matching_nodes", message: `No nodes match logical ids: ${logicalIds.join(", ")}` };

    // The targets come from the SNAPSHOT; every liveness check and lifecycle claim is about the LIVE seat, found by
    // logical id. A seat removed and grown back keeps its logical id but has a new node id, so the snapshot's id names
    // nothing live: matched on it, the regrown target is mistaken for a non-target (and held) and its live session is
    // not seen. A target with no live node (removed, not grown back) has no sessions; restore reports it failed.
    const liveNodeOf = (node: { logicalId: LogicalId }) => allNodes.find((current) => current.logicalId === node.logicalId);
    const nonTargetNodes = opts.nonTargetMode === "detach_and_hold"
      ? allNodes.filter((node) => !targetNodes.some((target) => target.logicalId === node.logicalId))
      : [];

    const guard = this.tmuxAdapter.deliveryGuard;
    const guardedIds = [
      ...targetNodes.flatMap((node) => liveNodeOf(node)?.id ?? []),
      ...nonTargetNodes.map(node => node.id),
    ];
    if (guard && guardedIds.some(id => !guard.ownsLifecycle(id))) {
      return guard.lifecycle(guardedIds, () => this.launchNodeTargets(rigId, logicalIds, opts));
    }

    // Per-target tmux-liveness classification (runtime truth, fail-closed)
    const launched: RestoreNodeResult[] = [];
    const alreadyRunning: { nodeId: NodeId; logicalId: LogicalId }[] = [];
    const failedTargets: { nodeId: NodeId; logicalId: LogicalId; reason: string }[] = [];
    // Subset-level aggregate of per-node warnings (incl. FR-5 derived-name
    // fallback observability). Previously created per-node inside the loop and
    // discarded, so restore.subset_completed carried warnings: [].
    const subsetWarnings: string[] = [];

    for (const node of targetNodes) {
      const liveTarget = liveNodeOf(node);
      const liveId = liveTarget?.id ?? null;
      const sessions = liveId === null ? [] : this.sessionRecords.sessionsOfRig(rigId)
        .filter((s) => s.nodeId === liveId && s.status === "running");

      let isLive = false;
      let isUnknown = false;
      let idleSession: string | undefined;

      for (const session of sessions) {
        try {
          // The classified probe: a host that does not answer is `unknown` (held back), never a session that is gone (OF-177).
          const presence = await probePresence(this.tmuxAdapter, this.host, session.sessionName);
          if (presence === "unknown") { isUnknown = true; continue; }
          if (presence === "present") {
            // A preserved shell is not a running agent. Reuse the process-lineage
            // check's positive idle-shell evidence; opaque wrappers stay untouched.
            isLive = true;
            const binding = liveId !== null ? this.sessionRecords.bindingOf(liveId) : null;
            const pane = binding?.tmuxSession === session.sessionName ? registeredPaneOf(binding) : null;
            const runtime = liveTarget?.runtime ?? node.runtime;
            // Launch needs consistent positive evidence: both samples idle with the same fingerprint, and the
            // bound pane still in this session (a recycled pane id could name another session's shell).
            if (pane && ["claude-code", "codex", "pi", "agy"].includes(runtime ?? "")
              && isShellForeground(await this.tmuxAdapter.getPaneCommand(pane) ?? "")
              && (await this.tmuxAdapter.listPanes(session.sessionName)).some(candidate => candidate.id === pane)
              && (await observeClaudeDelivery({ target: pane, tmux: this.tmuxAdapter, listProcesses: this.listProcesses }, { unknownKeepsIdle: false })).state === "idle_shell"
              && isShellForeground(await this.tmuxAdapter.getPaneCommand(pane) ?? "")) {
              idleSession = session.sessionName;
              isLive = false;
              continue;
            }
            break;
          }
        } catch {
          isUnknown = true;
        }
      }

      if (isLive) {
        alreadyRunning.push({ nodeId: liveId ?? node.id, logicalId: node.logicalId });
        continue;
      }
      if (idleSession) {
        // Keep the pane/history and the existing per-target failure contract.
        // Choosing a fresh versus resumed conversation belongs to the person. Stopping closes the pane, so
        // stop-then-launch is offered as a resume only when this snapshot can resume the seat; otherwise the
        // message says what that launch would do instead. The command pins the snapshot that was checked.
        const outcome = snapshotLaunchOutcome(snapshot.data, node, { runtime: liveTarget ? liveTarget.runtime : node.runtime },
          liveTarget?.podId ? this.continuityStates.statusOf(liveTarget.podId, liveTarget.id) ?? null : null, rig.rig.name);
        const launchCommand = `rig launch ${rigId} ${node.logicalId} --snapshot-id ${snapshot.id}`;
        const relaunch = outcome.kind === "resume"
          ? `To resume its conversation: rig seat stop ${idleSession} --reason "<why>", then ${launchCommand} (this closes the pane, and launch resumes from that snapshot's resume token). `
          : `Stopping it and launching from snapshot ${snapshot.id} won't resume this conversation: that snapshot ${outcome.why}, so launch would `
            + `${outcome.kind === "fresh" ? "start a fresh conversation" : outcome.kind === "decision" ? "start nothing and ask for a decision" : outcome.kind === "skipped" ? "start nothing" : "fail"}. `;
        launched.push({
          nodeId: liveId ?? node.id, logicalId: node.logicalId, status: "attention_required",
          error: `Session alive, agent not running for '${node.logicalId}': tmux session '${idleSession}' holds an idle shell, and its pane and history are preserved. `
            + `The person chooses how to bring the agent back. ${relaunch}`
            + `To start a blank occupant: rig seat launch ${idleSession} --fresh --stop --reason "<why>". `
            + `To keep the pane: attach to tmux session '${idleSession}' and restart the agent there by hand.`,
        });
        continue;
      }
      if (isUnknown) {
        // OPR.0.4.3.28 correction — INVERT the fail-closed-on-unknown launch default. A failed tmux
        // liveness probe is NOT positive evidence of a live seat (only isLive, above, is). Deny-by-
        // default here hard-503'd all restore/launch on a transient tmux blip. Instead PROCEED to
        // launch this node (same path as stale/no-session below) and surface the uncertainty as a
        // NON-blocking warning so an operator/agent can verify no live seat was squatted. isLive stays
        // the no-squat guard.
        subsetWarnings.push(
          `liveness_probe_unknown: launched '${node.logicalId}' despite a failed tmux liveness probe — verify no live seat was squatted`,
        );
      }

      // Stale or no session (or probe-unknown, per the inversion above) — launchable. Accumulate this
      // node's warnings into
      // the subset-level array so they survive to restore.subset_completed + the
      // API result (FR-5 fallback observability must not be discarded here).
      const planEntry = { node };
      const result = await this.restoreNodeWithCompensation(
        planEntry, rigId, snapshot.id, snapshot.data, { adapters: opts.adapters, fsOps: opts.fsOps }, subsetWarnings,
      );
      launched.push(result);
    }

    // Emit restore.subset_completed for launched targets only
    if (launched.length > 0) {
      const subsetResult: RestoreResult = {
        snapshotId: snapshot.id,
        preRestoreSnapshotId: null,
        rigResult: rollupRestoreRigResult(launched),
        nodes: launched,
        warnings: subsetWarnings,
        snapshotSelection,
      };
      this.eventBus.emit({ type: "restore.subset_completed", rigId, snapshotId: snapshot.id, result: withoutPaneTails(subsetResult) });
    }

    // Emit node.held for non-running held non-targets (tri-state: running/unknown/held)
    const held: { nodeId: NodeId; logicalId: LogicalId; reason: string }[] = [];
    const holdReasonText = opts.holdReason ?? "excluded_from_subset";
    for (const node of nonTargetNodes) {
      const sessions = this.sessionRecords.sessionsOfRig(rigId)
        .filter((s) => s.nodeId === node.id && s.status === "running");

      let running = false;
      let unknown = false;
      for (const session of sessions) {
        try {
          const presence = await probePresence(this.tmuxAdapter, this.host, session.sessionName);
          if (presence === "present") { running = true; break; }
          if (presence === "unknown") unknown = true;  // the host did not answer: not proven dead, so the row is left as it is (OF-177)
        } catch {
          unknown = true;
        }
      }

      if (running || unknown) continue;

      // Clear stale DB-running rows for non-targets proven tmux-dead so
      // inventory projects heldReason honestly (not masked by stale running status).
      for (let remaining = sessions.length; remaining > 0; remaining--) {
        this.seatWriter.recordDetached(seatId(rigId, node.logicalId));
      }

      this.eventBus.emit({
        type: "node.held",
        rigId,
        nodeId: node.id,
        logicalId: node.logicalId,
        reason: holdReasonText,
      });
      held.push({ nodeId: node.id, logicalId: node.logicalId, reason: holdReasonText });
    }

    return {
      ok: launched.every((node) => launchStatusIsRunning(node.status)),
      launched,
      held,
      alreadyRunning,
      failedTargets,
      unmatchedIds: unmatchedIds.length > 0 ? unmatchedIds : undefined,
      warnings: subsetWarnings.length > 0 ? subsetWarnings : undefined,
      snapshotSelection,
      nonTargetEffects: {
        mode: opts.nonTargetMode,
        reason: opts.nonTargetMode === "detach_and_hold" ? holdReasonText : null,
        affected: held,
      },
    };
  }

  private captureNodeState(nodeId: NodeId, rigId: RigId): { binding: import("./types.js").Binding | null; sessions: { id: string; status: string }[] } {
    const binding = this.sessionRecords.bindingOf(nodeId);
    const sessions = this.sessionRecords.sessionsOfRig(rigId)
      .filter((s) => s.nodeId === nodeId && !isClosedSessionStatus(s.status))
      .map((s) => ({ id: s.id, status: s.status }));
    return { binding, sessions };
  }

  /**
   * Classify ALL DB-running sessions against tmux reality without mutating DB (restore-running-sessions.ts, shared with
   * restore-check): live sessions block restore, stale sessions get marked detached AFTER the pre_restore snapshot is
   * captured, unknown sessions fail closed.
   */
  private classifyRunningSessions(rigId: RigId, emptyShellNames: Set<string>): Promise<RunningSessionClassification> {
    // The probe is shared with restore-check's advice (classifySessionLiveness) so the two cannot drift.
    return classifyRunningSessions(this.sessionRecords.sessionsOfRig(rigId), (sessionName) => this.seatLiveness(sessionName, this.seatLivenessContext(emptyShellNames)));
  }

  /**
   * The rig's seats that survived, by the same classification restore refuses on: each DB-running session whose terminal
   * reads `live`. An empty agent shell the host restored after a reboot reads `dead` (OF-259), and a terminal that cannot be
   * read is not a survivor (fail-closed: crash-cart never adopts what it cannot see). Unlike restore's gate, it reads every row.
   */
  async survivingSeatSessions(rigId: RigId): Promise<{ sessionName: SessionName; nodeId: NodeId }[]> {
    const context = this.seatLivenessContext();
    const survivors: { sessionName: SessionName; nodeId: NodeId }[] = [];
    for (const session of this.sessionRecords.sessionsOfRig(rigId)) {
      if (session.status !== "running") continue;
      if (await this.seatLiveness(session.sessionName, context) === "live") {
        survivors.push({ sessionName: session.sessionName, nodeId: session.nodeId });
      }
    }
    return survivors;
  }

  /** The one liveness reading restore and crash-cart's survivor list share: the terminal, judged with the seat's context. */
  private seatLiveness(sessionName: string, context: SeatLivenessContext): Promise<SessionLiveness> {
    return classifySessionLiveness(this.tmuxAdapter, this.host, sessionName, undefined, context);
  }

  /** OF-259: what makes a present terminal "the seat running" here is the agent under it, so an empty agent shell reads dead. */
  private seatLivenessContext(emptyShellNames?: Set<string>): { runtimeOfSession: (sessionName: string) => string | null; listProcesses?: NativeProcessLister; onEmptyShell?: (sessionName: string) => void } {
    return { runtimeOfSession: (sessionName: string) => this.sessionRecords.runtimeOfSessionName(sessionName), ...(this.listProcesses ? { listProcesses: this.listProcesses } : {}), ...(emptyShellNames ? { onEmptyShell: (name: string) => { emptyShellNames.add(name); } } : {}) };
  }

  /** OF-259: a stale row whose terminal the classification read as an empty shell is the shell the host restored under the seat's
   *  name. It would hold the name against the launch (`duplicate_session`), so it is ended, but only on positive evidence read again
   *  now: the terminal answers with a shell foreground, runs no program, and belongs to an agent runtime. `rig down` does the same
   *  by hand today. A stale row the host said was gone is not asked about again. */
  private async endEmptySeatShells(rigId: RigId, staleSessionIds: string[], emptyShellNames: ReadonlySet<string>, warnings: string[]): Promise<void> {
    const context = this.seatLivenessContext();
    const sessions = this.sessionRecords.sessionsOfRig(rigId);
    for (const sessionId of staleSessionIds) {
      const session = sessions.find((s) => s.id === sessionId);
      if (!session || !emptyShellNames.has(session.sessionName)) continue;
      try {
        if (!(await isEmptyAgentShell(this.tmuxAdapter, session.sessionName, context.runtimeOfSession(session.sessionName), context.listProcesses))) continue;
        const ended = await this.tmuxAdapter.killSession(session.sessionName);
        if (!ended.ok) warnings.push(`Restore: ${session.sessionName}: the empty shell the terminal host restored under the seat's name could not be ended (${ended.code}: ${ended.message}); the launch may be refused as a duplicate session.`);
      } catch (err) {
        warnings.push(`Restore: ${session.sessionName}: the empty shell the terminal host restored under the seat's name could not be ended (${err instanceof Error ? err.message : String(err)}); the launch may be refused as a duplicate session.`);
      }
    }
  }

  private clearStaleState(_nodeId: NodeId, rigId: RigId, logicalId: LogicalId): void {
    const outcome = this.seatWriter.supersedeForFreshLaunch(seatId(rigId, logicalId), { clearBinding: true });
    if (outcome.kind === "refused") {
      throw new Error(`clearStaleState refused for ${logicalId}: ${outcome.reason}`);
    }
  }

  private restoreNodeState(
    _nodeId: NodeId,
    priorState: { binding: import("./types.js").Binding | null; sessions: { id: string; status: string }[] },
    rigId: RigId,
    logicalId: LogicalId,
  ): void {
    const id = seatId(rigId, logicalId);
    // Restore prior session statuses first so SeatWriter.replaceBinding (SEAT-INV-2) sees the prior
    // non-closed occupant restored rather than superseded. Each status write runs in its own try so
    // one failed write does not strand the sessions after it; the faults are reported together.
    const failures: string[] = [];
    for (const sess of priorState.sessions) {
      try {
        const restored = this.seatWriter.restoreSessionRow(id, sess.id, sess.status); // SEAT-INV-1 + SEAT-INV-4 compensation (workspaces-3lrr, kf3p5)
        if (restored.kind === "refused") {
          failures.push(`session ${sess.id}: ${restored.reason}`);
        }
      } catch (err) {
        failures.push(`session ${sess.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // Restore prior binding EXACTLY (non-merging) through SeatWriter.replaceBinding, or clear when
    // no prior binding existed (launch-failure compensation; rollbackToZeroSession uses rollbackLaunchAttempt).
    const replaced = this.seatWriter.replaceBinding(id, exactSeatBindingOf(priorState.binding));
    if (replaced.kind === "refused") {
      this.seatWriter.clearBinding(id);
      if (failures.length === 0) {
        throw new Error(`could not restore prior binding for ${logicalId}: ${replaced.reason}`);
      }
    }
    if (failures.length > 0) throw new Error(`could not restore prior session status (${failures.join("; ")})`);
  }

  private computeRestorePlan(data: SnapshotData): PlanEntry[] {
    const nodes = resolveSnapshotRestoreTopology(data).intendedNodes;
    const edges = data.edges;

    // Build adjacency for launch-dependency edges only
    // For delegates_to: source must launch before target
    // For spawned_by: target must launch before source
    const nodeIds = nodes.map((n) => n.id);
    const inDegree: Record<string, number> = {};
    const adjacency: Record<string, NodeId[]> = {};

    for (const id of nodeIds) {
      inDegree[id] = 0;
      adjacency[id] = [];
    }

    for (const edge of edges) {
      const precedence = launchPrecedence(edge.kind, edge.sourceId, edge.targetId);
      if (!precedence) continue;
      const from = precedence.first;
      const to = precedence.then;

      if (adjacency[from] && inDegree[to] !== undefined) {
        adjacency[from].push(to);
        inDegree[to] = (inDegree[to] ?? 0) + 1;
      }
    }

    // Topological sort with alphabetical tiebreaker by logical_id
    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    const queue = nodeIds
      .filter((id) => (inDegree[id] ?? 0) === 0)
      .sort((a, b) => {
        const na = nodeById.get(a)?.logicalId ?? "";
        const nb = nodeById.get(b)?.logicalId ?? "";
        return na.localeCompare(nb);
      });

    const order: NodeId[] = [];
    while (queue.length > 0) {
      const current = queue.shift();
      if (current === undefined) break;
      order.push(current);

      const neighbors = (adjacency[current] ?? []).slice().sort((a, b) => {
        const na = nodeById.get(a)?.logicalId ?? "";
        const nb = nodeById.get(b)?.logicalId ?? "";
        return na.localeCompare(nb);
      });

      for (const neighbor of neighbors) {
        inDegree[neighbor] = (inDegree[neighbor] ?? 1) - 1;
        if ((inDegree[neighbor] ?? 0) === 0) {
          // Insert in sorted position
          const neighborNode = nodeById.get(neighbor);
          if (!neighborNode) continue;
          const logicalId = neighborNode.logicalId;
          let inserted = false;
          for (let i = 0; i < queue.length; i++) {
            const qId = queue[i];
            const qNode = qId !== undefined ? nodeById.get(qId) : undefined;
            if (qNode && qNode.logicalId.localeCompare(logicalId) > 0) {
              queue.splice(i, 0, neighbor);
              inserted = true;
              break;
            }
          }
          if (!inserted) queue.push(neighbor);
        }
      }
    }

    return order.flatMap((id) => {
      const node = nodeById.get(id);
      return node ? [{ node }] : [];
    });
  }

  /**
   * Restore one planned seat, checking continuity before launching its occupant.
   * Preserve prior state so a failed launch or resume can be compensated.
   */
  private async restoreNodeWithCompensation(
    entry: PlanEntry,
    rigId: RigId,
    snapshotId: string,
    data: SnapshotData,
    opts?: RestoreSeatOpts,
    warnings?: string[],
  ): Promise<RestoreNodeResult> {
    // One seat's THROWN error (a launcher, adapter, filesystem or database fault, as opposed to a failed launch RESULT)
    // is that seat's failure, not the attempt's: it must not skip the seats after it or the restore.completed /
    // restore.subset_completed event that closes the attempt.
    const progress: SeatRestoreProgress = { launchReturned: false };
    try {
      return await this.restoreNodeUnisolated(entry, rigId, snapshotId, data, opts, warnings, progress);
    } catch (err) {
      const errors = [err instanceof Error ? err.message : String(err)];
      console.error(`[restore] ${entry.node.logicalId}: restore threw and was isolated to this seat:`, err instanceof Error ? (err.stack ?? err.message) : err);
      // Whether a launch HAPPENED is decided from evidence, not from whether launchNode returned: it commits the session
      // and binding and then makes more calls before it returns, so a throw in that tail has launched a seat whose
      // return value never arrived. A session row for this node that did not exist before clearStaleState is the proof.
      //
      // Unreadable evidence (OF-27 N8): if launchNode HAS returned the answer is already known and the read is not
      // needed. If it has not returned and the evidence cannot be read, the seat is compensated. The throw is then
      // almost certainly before the launcher committed (the commit-to-return tail is short), where skipping the
      // rollback would strand a seat with its binding cleared and its sessions superseded; the opposite fault, a
      // post-commit tail throw AND a failed read, would put the stale binding back over the live one. Only the first
      // is likely, so compensation is the less destructive fallback.
      //
      // Known residual (OF-27, concurrent writer): the check counts ANY new session row for this node, so a row some
      // other actor registers for the same node during the launcher's window (reconciler, claim, discovery) is read as
      // "launched" and skips the rollback of a pre-commit throw. The seat is then left cleared with the error saying a
      // session was left in place; no live state is overwritten, and a re-restore recovers it. A guard that also
      // required the node's binding to name the new row's session would tighten this, but a false negative there
      // compensates over a real launch, the destructive direction, so the cheap guard was declined.
      let launchedSessionLeft = progress.launchReturned && !progress.launchResultFailed;
      if (!progress.launchReturned && progress.nodeId && progress.knownSessionIds) {
        try {
          const nodeId = progress.nodeId;
          const knownSessionIds = progress.knownSessionIds;
          launchedSessionLeft = this.sessionRecords.sessionsOfRig(rigId)
            .some((session) => session.nodeId === nodeId && !knownSessionIds.has(session.id));
        } catch {
          // Cannot tell: fall back to the launch-did-not-return reading and compensate.
        }
      }
      if (progress.launchResultFailed) {
        // The launcher returned a failed result, so nothing was launched, and the body already tried to put the prior
        // state back; that attempt is what threw. Do not try again and do not claim a session was left.
        errors.push("the launch had failed, so no session was launched, and rolling back the failed launch threw: the seat's prior state may not be fully restored");
      } else       if (launchedSessionLeft) {
        // The launched session is the current state; as for any post-launch failure it is not rolled back.
        errors.push("the launched session was left in place (not rolled back)");
      } else if (progress.priorState && progress.nodeId) {
        // Nothing was launched: the seat's binding was cleared and its sessions superseded. Compensate exactly as a
        // failed launch result does.
        try {
          this.restoreNodeState(progress.nodeId, progress.priorState, rigId, entry.node.logicalId);
        } catch (compensationErr) {
          errors.push(`compensation also failed: ${compensationErr instanceof Error ? compensationErr.message : String(compensationErr)}`);
        }
      }
      return {
        nodeId: progress.nodeId ?? entry.node.id,
        logicalId: entry.node.logicalId,
        status: "failed",
        error: errors.join("; "),
      };
    }
  }

  /** OF-32: what pre-restore validation checks for a seat this restore starts fresh, read as restoreNodeUnisolated
   *  will act (see validatePreRestore's `freshSeatStartup`). */
  private freshSeatStartupToValidate(rigId: RigId, logicalId: LogicalId, opts: RestoreSeatOpts | undefined, selectedCopy: NodeStartupSnapshot | null): FreshSeatStartupOverride {
    // Shared with restore-check (startupToValidateForSeat), so the check validates what restore validates.
    return startupToValidateForSeat({ startupRecords: this.startupRecords, rigNames: this.rigNames, rigRepo: this.rigRepo, specReader: this.seatStartupSource }, {
      rigId, logicalId, adapters: opts?.adapters, freshLogicalIds: opts?.freshLogicalIds, startupFrom: opts?.startupFrom, selectedCopy,
    });
  }

  /** The fresh-start advice a stop-for-decision message gives, by the seat's runtime. A seat
   *  whose runtime has no fresh start is never told to run a `--fresh` command that would then be refused; it gets
   *  the same remedy the shared seat gates give (record the binding's token, then resume). */
  private freshStartAdvice(rigId: RigId, data: SnapshotData, logicalId: LogicalId, startupFrom?: StartupFrom, lead = "To start only this seat fresh, run: "): string {
    // OF-135: advice names the rig by its name while that reaches it alone, else by its id.
    const rigName = rigAdviceHandle(this.rigRepo.rigRefs, rigId, this.rigRepo.getRig(rigId)?.rig.name ?? data.rig.name);
    const runtime = this.rigRepo.getRig(rigId)?.nodes.find((n) => n.logicalId === logicalId)?.runtime ?? null;
    if (runtime && RUNTIMES_WITHOUT_FRESH_START.has(runtime)) return noFreshStartRemedy(runtime, logicalId, rigName);
    return `${lead}${this.freshStartCommand(rigId, data, logicalId, startupFrom)}`;
  }

  /** The fresh-start command a stop-for-decision message names for this seat (see `freshSeatLaunchCommand`). */
  private freshStartCommand(rigId: RigId, data: SnapshotData, logicalId: LogicalId, startupFrom?: StartupFrom): string {
    return freshSeatLaunchCommand(logicalId, rigAdviceHandle(this.rigRepo.rigRefs, rigId, this.rigRepo.getRig(rigId)?.rig.name ?? data.rig.name), this.adviceStartupFrom(rigId, logicalId, startupFrom));
  }

  /** Re-check G1 (5ffd9b97): the restore's `--startup-from` as advice for THIS seat. `snapshot:<id>` was named for the
   *  listed seats; it is repeated for a seat only when that snapshot holds a copy this seat can use (the check its
   *  launch runs, readSnapshotStartupCopy); otherwise the advice names the default (the rig's spec as it is now). */
  private adviceStartupFrom(rigId: RigId, logicalId: LogicalId, startupFrom?: StartupFrom): StartupFrom | undefined {
    const snapshotId = startupFromSnapshotId(startupFrom);
    if (!snapshotId) return startupFrom;
    const live = this.rigRepo.getRig(rigId)?.nodes.find((node) => node.logicalId === logicalId);
    return readSnapshotStartupCopy(this.startupRecords, { rigId, logicalId, runtime: live?.runtime ?? null, cwd: live?.cwd ?? "." }, snapshotId, (p) => this.restoreFiles.exists(p)).ok ? startupFrom : undefined;
  }

  private async restoreNodeUnisolated(
    entry: PlanEntry,
    rigId: RigId,
    snapshotId: string,
    data: SnapshotData,
    opts: RestoreSeatOpts | undefined,
    warnings: string[] | undefined,
    progress: SeatRestoreProgress,
  ): Promise<RestoreNodeResult> {
    // Compare against the live logical target without changing saved post-launch inputs.
    //
    // Two ids name a seat here and they are not interchangeable. `node.id` is the SNAPSHOT's node id: it keys only the
    // snapshot's own records (its sessions, checkpoints and startup context). `nodeId` is the LIVE seat's id, found by
    // logical id in this rig, and it keys every write to the database: a seat that was removed and grown back keeps its
    // logical id but has a new node id, and a write keyed by the old one violates the foreign key to `nodes`.
    let node = entry.node;
    const liveNode = this.rigRepo.getRig(rigId)?.nodes.find(current => current.logicalId === node.logicalId);
    // A persisted runtime can outlive its adapter. Refuse before any seat state is changed.
    if (liveNode?.runtime != null && isRetiredRuntime(liveNode.runtime)) {
      return { nodeId: liveNode.id, logicalId: node.logicalId, status: "attention_required", error: `Unsupported runtime '${liveNode.runtime}' for ${node.logicalId}.` };
    }
    // OF-40: the gates before the seat's startup files (removed seat, ambiguous occupant, runtime mismatch, earlier
    // occupant's token, `restoring` continuity, resumable seat with no token) are decided by restore-seat-gates.ts,
    // the function restore-check asks, so the check cannot be greener than this.
    const continuityStatus = liveNode?.podId ? this.continuityStates.statusOf(liveNode.podId, liveNode.id) : undefined;
    const freshRequested = opts?.freshLogicalIds?.includes(node.logicalId) ?? false;
    const gate = decideSeatPreLaunchGate({
      data, snapshotNodeId: node.id, logicalId: node.logicalId, live: liveNode ?? null, freshRequested,
      rigName: rigAdviceHandle(this.rigRepo.rigRefs, rigId, this.rigRepo.getRig(rigId)?.rig.name ?? data.rig.name), startupFrom: this.adviceStartupFrom(rigId, node.logicalId, opts?.startupFrom),
      continuityStatus: continuityStatus ?? null,
    });
    if (continuityStatus === "degraded" && (gate.kind === "proceed" || (gate.kind === "stop" && gate.gate === "no_token"))) {
      warnings?.push(`Node ${node.logicalId}: continuity state is 'degraded', proceeding with caution`);
    }
    if (gate.kind === "stop") {
      return { nodeId: liveNode?.id ?? node.id, logicalId: node.logicalId, status: gate.status, error: gate.error };
    }
    if (gate.kind === "skip_restoring") {
      warnings?.push(`Node ${node.logicalId}: continuity state is 'restoring', skipping`);
      return { nodeId: liveNode?.id ?? node.id, logicalId: node.logicalId, status: "fresh" };
    }
    // A removed seat stopped above, so a live node is what proceeds.
    if (!liveNode) throw new Error(`restore gate let ${node.logicalId} through with no live node`);
    // OF-25 (Jim, 2026-10-26, "Live settings win"): the seat is launched with the settings it has NOW, not the
    // snapshot's copy. They differ for a seat removed and grown back (or edited) since the snapshot. Everything below,
    // and postLaunchRestore through `entry`, reads these.
    entry = { ...entry, snapshotCwd: entry.node.cwd, node: withLiveSeatSettings(entry.node, liveNode) };
    node = entry.node;
    const nodeId = liveNode.id;
    progress.nodeId = nodeId;

    // The pre-launch stop-and-ask classification (OPR.0.3.4.2, OPR.0.4.3.20 FR-7) ran above, before clearStaleState /
    // launchNode, so `awaiting-decision` means ZERO sessions started and prior state untouched. Only a resolved or
    // absent occupant reaches here (ambiguity stopped above).
    const occupantResolution = resolveActiveSnapshotSession(data, node.id);

    // Capture prior state for compensation
    const priorState = this.captureNodeState(nodeId, rigId);
    progress.priorState = priorState;
    // Every session row the seat has now, superseded and exited included: a row outside this set is one the launch made.
    progress.knownSessionIds = new Set(this.sessionRecords.sessionsOfRig(rigId).filter((s) => s.nodeId === nodeId).map((s) => s.id));

    // Clear stale state so NodeLauncher doesn't see already_bound
    this.clearStaleState(nodeId, rigId, node.logicalId);
    this.tmuxAdapter.deliveryGuard?.rebindLifecycle(nodeId);

    // Derive canonical session name for pod-aware nodes
    const rig = this.rigRepo.getRig(rigId);
    let launchOpts: { sessionName?: SessionName; cwd?: string } | undefined = node.cwd
      ? { cwd: node.cwd }
      : undefined;
    let expectedSessionName: SessionName | undefined;

    // OPR.0.4.3.20 FR-5 — pin the resume target to the DURABLY-BOUND session.
    // priorState.binding was captured (above) BEFORE clearStaleState deleted the
    // binding row, so it is the ONLY surviving copy of the name the seat was
    // ACTUALLY bound to. Pinning it means a rename/reshape between the binding
    // and the crash does not silently retarget resume to a re-derived
    // (wrong/nonexistent) pane — the Class-1 fragility. Setting
    // launchOpts.sessionName (not just expectedSessionName) is required:
    // otherwise the launcher re-derives (node-launcher.ts) and writes the
    // derived name back to the binding, defeating the pin. Selection-only — no
    // identity re-key, no schema/derive-helper change. Fallback to the existing
    // derive (below) is observable, never a silent divergence.
    const pinnedTarget = priorState.binding?.tmuxSession ?? null;
    let pinnedTargetUsed = false;
    if (pinnedTarget) {
      const { validateSessionName } = await import("./session-name.js");
      if (validateSessionName(pinnedTarget)) {
        expectedSessionName = pinnedTarget;
        launchOpts = { ...launchOpts, sessionName: expectedSessionName };
        pinnedTargetUsed = true;
      } else {
        // Binding present but the bound name is malformed → observable fallback.
        warnings?.push(`FR-5: durably-bound session name "${pinnedTarget}" for ${node.logicalId} is invalid; falling back to a derived name.`);
      }
    } else if (this.sessionRecords.latestSessionWasIntentionallyStopped(nodeId)) {
      // OF-138: `rig down` and `rig seat stop` end the seat's newest session with a stop intent and clear its binding
      // (rig-teardown.ts atomicNodeCleanup), so a seat restored after a supported stop never has a binding to pin to.
      // The derived name is the normal outcome there, not the old-data fallback this warning is for.
    } else {
      // No durably-bound session name (old data / null binding or empty
      // tmux_session) → observable derived-name fallback (PRD back-compat AC).
      warnings?.push(`FR-5: no durably-bound session name for ${node.logicalId}; falling back to a derived session name.`);
    }

    // Derived-name FALLBACK — only when no usable pin. The existing derive,
    // unchanged (pod-aware then legacy); preserves back-compat for partial-data rigs.
    if (!pinnedTargetUsed) {
      if (node.podId && rig) {
        // Pod-aware: derive {pod}-{member}@{rigName} from node identity
        const [podPart, ...memberParts] = node.logicalId.split(".");
        if (podPart !== undefined && memberParts.length >= 1) {
          const memberPart = memberParts.join(".");
          const { deriveCanonicalSessionName } = await import("./session-name.js");
          expectedSessionName = deriveCanonicalSessionName(podPart, memberPart, rig.rig.name);
          launchOpts = { ...launchOpts, sessionName: expectedSessionName };
        }
      }
      if (!expectedSessionName && rig) {
        const { deriveSessionName } = await import("./session-name.js");
        expectedSessionName = deriveSessionName(rig.rig.name, node.logicalId);
      }
    }

    // OF-32: a seat this restore starts fresh (anything but an exact resume) takes its startup policy from the same
    // decision `rig seat launch --fresh` makes: the rig's spec as it is now, or with `--startup-from stored` the
    // context saved by the seat's last successful launch. It never replays the snapshot's copy while the seat has a
    // saved context of its own, because the snapshot can be older than that context. Decided before the launch, so a
    // refusal starts nothing. Without an adapter for the seat's runtime nothing is replayed or saved either way, and
    // the post-launch checks say so; the decision is skipped.
    let freshStartup: FreshStartupContext | null = null;
    // A seat started fresh without being listed with --fresh: its own saved context, replayed as a snapshot copy was.
    let savedSetup: NodeStartupSnapshot | null = null;
    // What the restore result (and so restore.completed and `rig up`) says this seat was given, once it is launched.
    let startupReport: RestoreStartupSource | null = null;
    const seatRuntime = liveNode.runtime ?? null;
    const startsFresh = !snapshotSeatResumes(occupantResolution.kind === "resolved" ? occupantResolution.session : null, freshRequested)
      && !!seatRuntime && !!opts?.adapters?.[seatRuntime];
    if (startsFresh && !freshRequested) {
      // OF-32, Jim's scope (2026-10-20): only a seat the operator lists with --fresh re-reads the spec. Every other seat
      // this restore starts fresh (by restore policy, with no history, a checkpoint rebuild) comes back on its saved
      // setup exactly as before stage 3: no re-read, no per-seat refusal, the same lenient replay and the same
      // pre-restore validation. The one difference is the snapshot-hazard fix: the saved setup is the seat's own saved
      // context, not an older snapshot's copy of it. When it has none, the snapshot's copy is replayed. OF-36: when it
      // cannot be used (not JSON, the wrong shape, another runtime), or it has none and this snapshot's copy cannot be
      // used, the newest usable snapshot copy is replayed; when no snapshot holds one, nothing is started for the seat.
      // The same decision as pre-restore validation (startupToValidateForSeat), which refuses a whole restore() first;
      // a `rig launch` target has no pre-restore validation, so this is where it is refused.
      // Review F4: a copy pre-restore validation chose is replayed exactly; if its snapshot is gone the seat is refused.
      const carried = opts.preValidatedCopies?.get(node.logicalId);
      if (carried && !this.snapshotRepo.hasSnapshot(carried.snapshotId)) {
        this.restoreNodeState(nodeId, priorState, rigId, node.logicalId);
        // Re-check G3: the pre-validation warning said this seat replays that copy; it does not.
        if (carried.warning && warnings) {
          const said = warnings.indexOf(carried.warning);
          if (said >= 0) warnings.splice(said, 1);
        }
        const rigName = rigAdviceHandle(this.rigRepo.rigRefs, rigId, rig?.rig.name ?? data.rig.name);
        const now = newestUsableSnapshotCopy(this.startupRecords, rigId, node.logicalId, seatRuntime);
        const quote = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`;
        const next = now
          ? `To start it from the newest snapshot copy that can be used now (snapshot ${now.snapshotId}, ${now.kind}, taken ${now.createdAt}): rig seat launch ${quote(`${node.logicalId}@${rigName}`)} --fresh --startup-from snapshot:${now.snapshotId} --reason "<why>".${unreadableSnapshotsNote(now)}`
          : noUsableCopyRemedy({ scope: "seat", rigName, logicalId: node.logicalId, specRecorded: !!this.rigRepo.getRigSpecSource(rigId), ownRow: this.restoreStartupContext.hasContext(nodeId), ...(specSourceUntrusted(this.seatStartupSource, rigId) ? { specUntrusted: { rigId } } : {}) });
        return { nodeId, logicalId: node.logicalId, status: "failed", error: `Fresh start refused: ${node.logicalId}: snapshot ${carried.snapshotId}, whose copy of its startup files this restore checked before it started, was removed before the seat's launch, so restore does not choose another copy unchecked. ${next} No session was started.` };
      }
      const pick: SeatStartupForRestore = carried
        ? { kind: "fallback", context: carried.context, from: { snapshotId: carried.snapshotId, kind: "", createdAt: "", context: carried.context }, why: "", warning: "" }
        : seatStartupForRestore(this.startupRecords, { rigId, nodeId, logicalId: node.logicalId, runtime: seatRuntime }, data.nodeStartupContext?.[node.id] ?? null);
      if (pick.kind === "none_usable") {
        this.restoreNodeState(nodeId, priorState, rigId, node.logicalId);
        const remedy = noUsableCopyRemedy({ scope: "seat", rigName: rigAdviceHandle(this.rigRepo.rigRefs, rigId, rig?.rig.name ?? data.rig.name), logicalId: node.logicalId, specRecorded: !!this.rigRepo.getRigSpecSource(rigId), ownRow: pick.ownRow, ...(specSourceUntrusted(this.seatStartupSource, rigId) ? { specUntrusted: { rigId } } : {}) });
        return { nodeId, logicalId: node.logicalId, status: "failed", error: `Fresh start refused: ${noUsableCopyMessage(node.logicalId, pick.why)} ${remedy} No session was started.` };
      }
      savedSetup = pick.context;
      if (pick.kind === "own") {
        startupReport = { kind: "stored", reason: "not_fresh_listed" };
      } else if (pick.kind === "fallback") {
        startupReport = { kind: "snapshot", reason: "saved_context_unreadable", ...(pick.from.snapshotId !== snapshotId ? { snapshotId: pick.from.snapshotId } : {}) };
        // Pre-restore validation may already have reported it (always, for a carried copy).
        if (pick.warning && !warnings?.includes(pick.warning)) warnings?.push(pick.warning);
      } else if (pick.context) {
        startupReport = { kind: "snapshot", reason: "no_saved_context" };
      }
    }
    if (startsFresh && freshRequested && opts.adapters) {
      const rigName = rig?.rig.name ?? data.rig.name;
      // The decision itself (source, snapshot-copy fallback, refusal text) is shared with restore-check and the plan,
      // which ask the same function what this restore would refuse (fresh-seat-restore-decision.ts).
      const fsOps = opts.fsOps;
      const { decided, chosen, refusal: decidedRefusal, warnings: findingWarnings, copyFromSnapshotId } = await decideListedFreshSeat(
        { startupRecords: this.startupRecords, rigNames: this.rigNames, rigRepo: this.rigRepo, specReader: this.seatStartupSource, runtimeAdapters: opts.adapters },
        {
          rigId, nodeId, logicalId: node.logicalId, rigName, runtime: seatRuntime, cwd: node.cwd ?? ".",
          sessionName: expectedSessionName ?? node.logicalId, startupFrom: opts.startupFrom ?? "spec",
          snapshotCopy: data.nodeStartupContext?.[node.id] ?? null, exists: fsOps ? (p: string) => fsOps.exists(p) : () => true,
        },
      );
      // Pre-restore validation may already have reported the same warning for the snapshot's copy.
      for (const warning of findingWarnings) if (!warnings?.includes(warning)) warnings?.push(warning);
      let refusal = decidedRefusal;
      // OF-32 N6: a seat that re-read its spec gets that release's skills as first launch does, just before its launch.
      const skills = decided.ok && !refusal ? projectRereadSkills(this.seatStartupSource, decided.context) : { ok: true as const };
      if (!skills.ok) refusal = skills.message;
      if (refusal) {
        this.restoreNodeState(nodeId, priorState, rigId, node.logicalId);
        return { nodeId, logicalId: node.logicalId, status: "failed", error: `Fresh start refused: ${refusal} No session was started.` };
      }
      if (decided.ok) {
        freshStartup = decided.context;
        for (const warning of decided.context.sourceWarnings) warnings?.push(`Restore: ${node.logicalId}: ${warning}`);
        const source = decided.context.source;
        if (source.kind === "spec") {
          startupReport = {
            kind: "spec", specSource: source.specSource, specPath: source.specPath,
            previousSpecVersion: this.restoreSeatFacts.restoreSpecVersion(nodeId), specVersion: decided.context.resolvedSpec?.version ?? "",
          };
        } else if (source.kind === "snapshot") {
          startupReport = { kind: "snapshot", reason: "requested", snapshotId: source.snapshotId };
        } else {
          startupReport = { kind: "stored", reason: source.reason };
        }
      } else if (chosen) {
        // A snapshot's copy, chosen before the launch (OF-36: not necessarily this snapshot's), is what is replayed.
        savedSetup = chosen;
        // The decision's warnings (pushed above) name the snapshot whose copy is replayed when it is not this one.
        startupReport = {
          kind: "snapshot", reason: decided.code === "startup_context_malformed" ? "saved_context_unreadable" : "no_saved_context",
          ...(copyFromSnapshotId && copyFromSnapshotId !== snapshotId ? { snapshotId: copyFromSnapshotId } : {}),
        };
      }
    }

    // workspaces-o9o.71: a seat this restore starts fresh (it does not resume the saved conversation) is judged for a held lease, as
    // `rig seat launch --fresh` judges it: while the seat's own work holds one, this seat is not launched and gets its own refusal. The
    // rest of the restore goes on. Nothing has been launched for this seat yet; its state is put back as a failed launch's is.
    if (this.seatLeases && rig
      && !snapshotSeatResumes(occupantResolution.kind === "resolved" ? occupantResolution.session : null, freshRequested)) {
      const seatLeases = this.seatLeases;
      const judged = await freshSeatLeaseRefusal((seat) => seatLeases.leases(seat), rig.rig.name, node.logicalId);
      if (judged && "refusal" in judged) {
        this.restoreNodeState(nodeId, priorState, rigId, node.logicalId);
        return { nodeId, logicalId: node.logicalId, status: "failed", errorCode: "relaunch_check_held", error: judged.refusal };
      }
      if (judged) warnings?.push(judged.warning);
    }

    // Write transcript boundary marker BEFORE launch (before pipe-pane attaches)
    // so the marker appears before any post-restore terminal output.
    // Uses "restore attempt" language — honest even if launch subsequently fails.
    if (this.transcriptStore?.enabled && rig && expectedSessionName) {
      const markerOk = this.transcriptStore.writeBoundaryMarker(
        rig.rig.name,
        expectedSessionName,
        `restore attempt from snapshot ${snapshotId}`,
      );
      if (!markerOk) {
        warnings?.push(`Transcript boundary marker failed for ${expectedSessionName}`);
      }
    }

    // Attempt launch — compensate ONLY if launch itself fails
    // A restore that resumes the saved conversation launches the same agent again: the generation is new, the conversation is not, and a message
    // waiting for the seat is for that agent (it is labelled only when the conversation changes: a fresh start, a handover). The one predicate for
    // "resumes" (snapshotSeatResumes) is the pre-launch decision's and the post-launch resume's; a resume that then fails rolls the seat back to no session.
    const resumes = snapshotSeatResumes(occupantResolution.kind === "resolved" ? occupantResolution.session : null, freshRequested);
    const launchResult = await this.nodeLauncher.launchNode(rigId, node.logicalId, freshRequested || resumes
      ? { ...launchOpts, ...(freshRequested ? { freshStart: true } : {}), ...(resumes ? { continuesConversation: true } : {}) }
      : launchOpts);
    progress.launchReturned = true;
    if (!launchResult.ok) {
      progress.launchResultFailed = true;
      // Launch failed — restore prior state (compensating action)
      this.restoreNodeState(nodeId, priorState, rigId, node.logicalId);
      return {
        nodeId,
        logicalId: node.logicalId,
        status: "failed",
        // OF-116 R1: a tmux session of the seat's own name is still running that this restore did not start (it is not
        // OpenRig's to kill). The raw tmux word says none of that.
        error: launchResult.code === "duplicate_session"
          ? `${node.logicalId} was not started: a tmux session named '${launchOpts?.sessionName ?? expectedSessionName ?? "(derived)"}' is already running and OpenRig does not kill a session it did not start (${launchResult.message}). That session keeps the seat's name until it ends or is renamed: end it yourself, or rename it with tmux rename-session if you want to keep it, then run rig up --existing again. (rig seat launch --fresh would meet the same session and refuse.)`
          : launchResult.message,
        ...(launchResult.code === "seat_cwd_unusable" || launchResult.code === "duplicate_session" ? { errorCode: launchResult.code } : {}),
      };
    }

    // Launch succeeded — do NOT compensate on post-launch failures
    // (the new session/binding are now the current state)

    // Propagate launch warnings (includes transcript attach failures)
    if (launchResult.warnings?.length) {
      warnings?.push(...launchResult.warnings);
    }

    // workspaces-o9o.30: a fresh seat is now running: record its skills against its spec (a drift, or an in-line launch
    // that clears a drift `rig seat status` shows).
    if (freshStartup) {
      const driftEvent = skillsDriftEventAfterLaunch(
        { rigId, nodeId, logicalId: node.logicalId, sessionName: launchResult.sessionName },
        skillsAfterLaunch(freshStartup), readSeatSkillDrift(this.eventBus.eventLog, nodeId) !== null);
      if (driftEvent) this.eventBus.emit(driftEvent);
    }

    const given = freshStartup ? asReplayContext(freshStartup) : savedSetup;
    const restored = await this.postLaunchRestore(entry, nodeId, rigId, data, launchResult.sessionName, launchResult, opts, warnings, priorState,
      given ? { replay: given, ...(freshStartup?.resolvedSpec ? { provenance: freshStartup.resolvedSpec } : {}) } : null);
    // OF-32: name the source on the seat's result, as `rig seat launch --fresh` does on its own.
    const announced = startupReport ? { ...restored, startupSource: startupReport } : restored;
    return this.checkRestoredGuidance(announced, entry.node, rigId, data, warnings, given ?? undefined, launchResult.sessionName);
  }

  private seatHomeAgentsPathFor(rigId: RigId, runtime: string | null | undefined, sessionName: SessionName | null | undefined): string | null {
    if (!this.seatHomeAgentsPath || !sessionName) return null;
    if (runtime !== "codex" && runtime !== "pi") return null;
    if (this.rigRepo.getRigManagedBlockDestination(rigId, runtime) !== "seat_home") return null;
    return this.seatHomeAgentsPath(runtime, sessionName);
  }

  /** A seat that came back running should also have its role, culture and SOP guidance. If its
   *  guidance file still lacks a managed block it should hold, the seat keeps its true status (a
   *  live resumed session is still running) and the gap is disclosed on the node and in the
   *  warnings, so the rig is reported partially_restored, not fully_restored. */
  private checkRestoredGuidance(
    result: RestoreNodeResult,
    node: SnapshotData["nodes"][number],
    rigId: RigId,
    data: SnapshotData,
    warnings?: string[],
    /** OF-32: the startup policy a fresh seat was actually given, when it was not the snapshot's copy. */
    startupGiven?: NodeStartupSnapshot,
    sessionName?: SessionName,
  ): RestoreNodeResult {
    // Every status with a live session; attention_required keeps its status and gains the disclosure.
    if (!["resumed", "fresh-primed", "fresh", "rebuilt", "attention_required"].includes(result.status)) return result;
    const effectiveStartup = startupGiven ?? data.nodeStartupContext?.[node.id] ?? null;
    let guidance: ReturnType<typeof seatGuidance>;
    try {
      guidance = seatGuidance(effectiveStartup, node.cwd,
        this.rigRepo.getRigClaudeManagedBlockFile(rigId), (p) => this.restoreFiles.exists(p), (p) => this.restoreFiles.readFile(p), this.restoreFiles.guardedRead,
        this.seatHomeAgentsPathFor(rigId, effectiveStartup?.runtime, sessionName));
    } catch (err) {
      warnings?.push(`Restore: ${node.logicalId}: could not check its guidance: ${(err as Error).message}`);
      return { ...result, guidanceGaps: ["(guidance check failed)"] };
    }
    if (!guidance || guidance.items.length === 0) return result;
    let missing: string[];
    try {
      missing = missingGuidanceBlocks(guidance, { exists: (p) => this.restoreFiles.exists(p), readFile: (p) => this.restoreFiles.readFile(p) });
    } catch (err) {
      missing = [`(could not read ${guidance.targetPath}: ${(err as Error).message})`];
    }
    if (missing.length === 0) return result;
    const gap = `${node.logicalId} is running without part of its guidance: ${guidance.targetPath} lacks the OpenRig blocks ${missing.join(", ")}.`;
    warnings?.push(`Restore: ${gap}`);
    return { ...result, guidanceGaps: missing };
  }

  /** OPR.0.3.4.2 (B) — roll a just-launched session back to ZERO sessions for
   *  the awaiting-decision outcome: kill the live blank session, mark its row
   *  superseded, and restore the prior binding/session state (the existing
   *  launch-failure compensating action). The caller fires this ONLY on a
   *  POSITIVE determination the session is fresh/blank — never for
   *  unknown-but-possibly-valid continuity. */
  private async rollbackToZeroSession(
    nodeId: NodeId,
    rigId: RigId,
    logicalId: LogicalId,
    sessionName: SessionName,
    launchedSessionId: string | undefined,
    priorState: { binding: import("./types.js").Binding | null; sessions: { id: string; status: string }[] } | undefined,
  ): Promise<void> {
    try {
      await this.tmuxAdapter.killSession(sessionName);
    } catch { /* best-effort — the row + projection rollback below is the source of truth */ }
    // workspaces-bfhvm: supersede the launched session, put the prior rows and binding back, all in ONE seat write, so a fault between
    // them can never leave the seat bound to the superseded launch (SEAT-INV-2). The launched row is exempt from the binding check (the
    // regrown seat's prior binding shares its session name), as replaceBinding documents; a prior binding still refused is cleared
    // in the same write and the rollback fails loudly (below), as before.
    const outcome = this.seatWriter.rollbackLaunchAttempt(seatId(rigId, logicalId), {
      supersedeCurrent: launchedSessionId !== undefined,
      priorSessions: priorState ? priorState.sessions.map((s) => ({ sessionId: s.id, status: s.status })) : [],
      ...(priorState ? { priorBinding: exactSeatBindingOf(priorState.binding) } : {}),
      ...(launchedSessionId !== undefined ? { rolledBackSessionId: launchedSessionId } : {}),
    });
    // workspaces-kf3p5 (F261): fail loudly if superseding the launched session is refused (nothing was written), rather than restoring a
    // second live row.
    if (outcome.kind === "refused") {
      throw new Error("rollbackToZeroSession could not supersede launched session " + String(launchedSessionId) + " for " + logicalId + ": " + outcome.reason);
    }
    // workspaces-mo3k: the launch recorded its continuity outcome; no session runs now, so none is left describing one.
    try { this.rigRepo.recordNodeContinuityOutcome(nodeId, null); } catch { /* best-effort */ }
    if (outcome.kind === "done" && outcome.sessionRefusals.length > 0) {
      throw new Error("could not restore prior session status (" + outcome.sessionRefusals.join("; ") + ")");
    }
    // As before: a prior binding SEAT-INV-2 refuses was cleared in the same write, and the rollback fails loudly naming it.
    if (outcome.kind === "done" && outcome.bindingRefusal !== null) {
      throw new Error("could not restore prior binding for " + logicalId + ": " + outcome.bindingRefusal);
    }
  }

  private async postLaunchRestore(
    entry: PlanEntry,
    liveNodeId: NodeId,
    rigId: RigId,
    data: SnapshotData,
    sessionName: SessionName,
    launchResult?: { ok: true; sessionName: SessionName; session: import("./types.js").Session; binding: import("./types.js").Binding },
    opts?: RestoreSeatOpts,
    warnings?: string[],
    priorState?: { binding: import("./types.js").Binding | null; sessions: { id: string; status: string }[] },
    /** OF-32: the startup policy chosen before launch for a seat started fresh (null: replay the snapshot's copy). */
    fresh: { replay: NodeStartupSnapshot; provenance?: { name: string; version: string; hash: string } } | null = null,
  ): Promise<RestoreNodeResult> {
    // `node` carries the LIVE seat's id: every database write below is keyed by `node.id`. The snapshot's own records
    // (sessions, checkpoints, startup context) are keyed by `snapshotNodeId`. They differ when the seat was removed and
    // grown back, and a write keyed by the vanished snapshot id fails the foreign key to `nodes`.
    const snapshotNodeId = entry.node.id;
    const node = { ...entry.node, id: liveNodeId };
    // OPR.0.7.0.7: what this restore launches with when the seat has a saved effort choice is decided by the one
    // precedence seam (latest wins), which also says so when the snapshot held another value.
    let restoreEffort: { effort: string | null } | undefined;
    const effortForRestore = (): string | null => {
      if (!restoreEffort) {
        // The live seat (found by its logical id in this rig by the caller): a seat removed and grown back has a new
        // node id, and its latest saved choice still wins over the older snapshot.
        const decided = effortPrecedence.restoreLaunchEffort({ snapshot: entry.node, live: this.seatEffortReads.savedEffortOf(node.id) });
        if (decided.warning) warnings?.push(`Restore: ${node.logicalId}: ${decided.warning}`);
        restoreEffort = decided;
      }
      return restoreEffort.effort;
    };
    // OPR.0.5.7.1 D1 — the active occupant is RESOLVED, never inferred from
    // row ordering (cite site 2 of 2; "latest = max id" was the incident's
    // defect: a superseded row with a newer ULID defeated the real occupant).
    const sessionResolution = resolveActiveSnapshotSession(data, snapshotNodeId);
    if (sessionResolution.kind === "ambiguous") {
      return {
        nodeId: node.id,
        logicalId: node.logicalId,
        status: "failed",
        error: activeOccupantAmbiguityError(sessionResolution.candidateIds, sessionResolution.detail),
      };
    }
    const session = sessionResolution.kind === "resolved" ? sessionResolution.session : null;
    const checkpoint = data.checkpoints[snapshotNodeId] ?? null;

    // Check restore policy. OPR.0.3.4.2: a --fresh-listed seat (operation B)
    // deliberately skips the resume attempt; its launch reports `fresh-primed`.
    const resumeType = session?.resumeType ?? null;
    const resumeToken = session?.resumeToken ?? null;
    const freshRequested = opts?.freshLogicalIds?.includes(node.logicalId) ?? false;
    // `&& !!resumeType` is implied by the predicate; it is spelled out so the type checker narrows resumeType below.
    const resumeRequested = snapshotSeatResumes(session, freshRequested) && !!resumeType;

    // OPR.0.3.4.2 — non-resume launches are DELIBERATE blank-slate launches
    // (policy- or --fresh-driven): named `fresh-primed`, the old conflated
    // `fresh` no longer flows from this pipeline.
    let baseStatus: RestoreNodeResult["status"] = "fresh-primed";
    // workspaces-o9o.3: a failed startup's pane tail for the response (stripped before any restore event is stored).
    let startupPaneTail: string | undefined;

    // Pod-aware nodes: resume via launchHarness (handled in startup orchestrator with skipHarnessLaunch: false)
    // Legacy nodes: resume via old claude-resume/codex-resume helpers
    const isPodAware = !!node.podId;

    const startupCtx = data.nodeStartupContext?.[snapshotNodeId] ?? null;
    // OF-36: `rig down` copies a seat's saved context verbatim, so this copy can be any JSON. What a fresh seat replays was
    // chosen before its launch (a usable copy, or a refusal), and a resume's contained replay reads only its runtime. The
    // resume steps below read the copy's projection list as they always did (leniently: only its activity-hook entry is
    // used); a list that is not a list, or a member that is not an object, is not dereferenced.
    const projection = startupCtx ? (startupCtx as { projectionEntries?: unknown }).projectionEntries : undefined;
    const projectionEntries: NodeStartupSnapshot["projectionEntries"] | null = Array.isArray(projection)
      ? projection.filter((entry): entry is NodeStartupSnapshot["projectionEntries"][number] => !!entry && typeof entry === "object" && !Array.isArray(entry))
      : null;
    const resumeCtx = startupCtx && projectionEntries
      ? { ...startupCtx, projectionEntries }
      : null;
    if (startupCtx && !resumeCtx && resumeRequested) {
      warnings?.push(`Restore: ${node.logicalId}: this snapshot's copy of its startup context has no list of projection entries, so this resume takes nothing from it (no saved activity hooks or missing guidance blocks are put back).`);
    }
    // Restore only the saved activity selection before either native resume path.
    // This also heals settings stripped by older restores. The entry is a marker:
    // the adapter uses its current relay/manifest, not the old install's path.
    // No current profile resolution, guidance, skills or startup replay belongs here.
    const activityAdapter = opts?.adapters?.["claude-code"];
    if (resumeRequested && resumeToken && launchResult && resumeCtx?.runtime === "claude-code" && activityAdapter) {
      const entries = resumeCtx.projectionEntries.filter((e) =>
        e.category === "runtime_resource" && e.resourceType === "claude_activity_hooks");
      if (entries.length > 0) try {
        const result = await activityAdapter.project({
          runtime: "claude-code", cwd: node.cwd ?? ".",
          entries: entries.map((e) => ({ ...e, category: "runtime_resource" as const, classification: "safe_projection" as const,
            mergeStrategy: e.mergeStrategy as import("./projection-planner.js").ProjectionEntry["mergeStrategy"] })),
          startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [],
        }, { ...launchResult.binding, cwd: node.cwd ?? "." });
        warnings?.push(...(result.warnings ?? []));
        for (const skipped of result.skipped) warnings?.push(`Restore activity hooks: skipped ${skipped}; saved hooks could not be reapplied.`);
        for (const failure of result.failed) warnings?.push(`Restore activity hooks: ${failure.error}`);
      } catch (error) {
        // Activity delivery remains best-effort, as on an ordinary fresh launch.
        warnings?.push(`Restore activity hooks: ${(error as Error).message}`);
      }
    }

    // A narrow exception to the replay containment below: before either native resume path
    // starts the harness, put back only the MISSING managed guidance blocks from the saved
    // startup selection. Ordinary `rig down` strips them; without this the resumed
    // seat came back with no role, culture or SOP. Existing blocks are never refreshed; nothing
    // reaches the conversation; no action, skill or plugin runs. Never blocks the resume.
    if (resumeRequested && resumeToken && launchResult) {
      const seatHomePath = this.seatHomeAgentsPathFor(rigId, resumeCtx?.runtime, sessionName);
      let guidance: ReturnType<typeof seatGuidance> = null;
      try {
        guidance = seatGuidance(
          resumeCtx,
          node.cwd,
          this.rigRepo.getRigClaudeManagedBlockFile(rigId),
          (p) => this.restoreFiles.exists(p),
          (p) => this.restoreFiles.readFile(p),
          this.restoreFiles.guardedRead,
          seatHomePath,
        );
      } catch (err) {
        // Guidance never blocks the exact resume; the post-launch check discloses the gap.
        warnings?.push(`Restore guidance: ${node.logicalId}: could not read its saved guidance selection: ${(err as Error).message}`);
      }
      if (guidance && guidance.items.length > 0) {
        const baseRepairFs = {
          exists: (p: string) => this.restoreFiles.exists(p),
          readFile: (p: string) => this.restoreFiles.readFile(p),
          writeFile: (p: string, content: string) => { this.restoreFiles.writeFile(p, content); },
          mkdirp: (p: string) => { this.restoreFiles.mkdirp(p); },
        };
        const isSeatHomeTarget = seatHomePath !== null && guidance.targetPath === seatHomePath;
        if (isSeatHomeTarget && !this.seatHomeFs) {
          warnings?.push(`Restore guidance: ${node.logicalId}: skipped seat_home AGENTS.md repair because no symlink-safe seatHomeFs port is wired`);
        } else {
          const repairFs = isSeatHomeTarget && this.seatHomeFs
            ? createSeatHomeManagedBlockFsOps(this.seatHomeFs, seatHomePath, baseRepairFs)
            : baseRepairFs;
          const repair = restoreMissingGuidance(guidance, repairFs, this.restoreFiles.guardedRead, this.workspaceRepository, this.restoreFiles.hygieneFiles, this.monotonicClock);
          // OF-138: a block put back here is the restore working as designed (`rig down` strips every managed block), and
          // the file then holds it. It is not a warning: eight seats of one `rig up --existing` each printed "put back
          // missing blocks" beside a file that carried all five. Only what is STILL missing after the repair is reported,
          // here as a gap and again by checkRestoredGuidance on the file as it stands once the seat is up.
          for (const gap of repair.gaps) warnings?.push(`Restore guidance: ${node.logicalId}: ${gap}`);
        }
      }
    }

    if (resumeRequested && !isPodAware) {
      // Legacy resume path
      if (!resumeToken) {
        // Defense in depth: the pre-launch classification catches this case
        // before any session exists. If it is somehow reached post-launch, the
        // just-created session is a confirmed blank (no resume was possible) —
        // roll back to zero sessions and present the decision honestly.
        await this.rollbackToZeroSession(node.id, rigId, node.logicalId, sessionName, launchResult?.session.id, priorState);
        return { nodeId: node.id, logicalId: node.logicalId, status: "awaiting-decision", error: `Original session unresumable: resume requested but no token available. No session is running. ${this.freshStartAdvice(rigId, data, node.logicalId, opts?.startupFrom)}; or restore the original session manually.` };
      } else {
        const launchedSessionId = launchResult?.session.id;
        if (launchedSessionId && this.claudeResume.canResume(resumeType, resumeToken)) {
          // Before the resume: Claude's SessionStart hook can land before attemptResume returns.
          try {
            this.sessionRecords.recordResumeLaunch(launchedSessionId, resumeToken);
          } catch { /* best-effort: without it a rotation stays unproved, as before */ }
        }
        // workspaces-o9o.123, finding 4: the resume continues the conversation, so it runs in the mode that conversation was launched in
        // (recorded on its session row), not the seat's current declaration, which applies to a fresh launch only.
        const resumedCodeMode = resumeToken ? this.sessionRecords.conversationCodeModeOf(resumeToken, launchedSessionId) : false;
        // workspaces-2cmxa / review-284 F1: a Codex conversation recorded off is pinned off, whatever the seat declares now.
        const resumedCodeModePin = resolveCodeModeLaunchPin({ runtime: node.runtime, runs: resumedCodeMode });
        const resumeOutcome = await this.attemptResume(node.id, sessionName, resumeType, resumeToken, node.cwd ?? "/", node.codexConfigProfile, node.model, this.resolveRestorePosture(node.id, rigId), effortForRestore(), warnings, node.remoteControl === true, node.askInModal === true, resumedCodeModePin, node.chrome === true);
        if (resumeOutcome.kind === "resumed") {
          baseStatus = "resumed";
          if (launchedSessionId && (this.claudeResume.canResume(resumeType, resumeToken) || this.codexResume.canResume(resumeType, resumeToken) || this.piResume?.canResume(resumeType, resumeToken) || this.agyResume?.canResume(resumeType, resumeToken))) {
            this.sessionRecords.recordCodeMode(launchedSessionId, resumedCodeMode);
          }
          if (launchedSessionId && this.claudeResume.canResume(resumeType, resumeToken)) {
            // The process this resume started, as the launch itself observes it (#1077): the one its
            // identity check proved, else one observed now.
            try {
              const launched = resumeOutcome.launchedProcess ?? await observeClaudeResumeLaunch({ target: sessionName, tmux: this.tmuxAdapter,
                ...(this.listProcesses ? { listProcesses: this.listProcesses } : {}), token: resumeToken });
              if (launched) this.sessionRecords.recordResumeLaunchProcess(launchedSessionId, resumeToken, launched);
            } catch { /* best-effort: without it a rotation stays unproved, as before */ }
          }
        } else if (resumeOutcome.kind === "attention_required") {
          // workspaces-vf4pb.1 (F003): record the attempted conversation's actual Code Mode on attention_required too
          // so a parked resume never inherits a default-on Code Mode bit.
          if (launchedSessionId && (this.claudeResume.canResume(resumeType, resumeToken) || this.codexResume.canResume(resumeType, resumeToken) || this.piResume?.canResume(resumeType, resumeToken) || this.agyResume?.canResume(resumeType, resumeToken))) {
            this.sessionRecords.recordCodeMode(launchedSessionId, resumedCodeMode);
          }
          // L3 Decision 2: Claude resume-selection prompt -> attention_required.
          // Do NOT auto-answer. Reconcile later via reconcileNodeRuntimeTruth
          // when the operator reaches a usable pane state. (Boundary: a LIVE
          // parked session is attention_required, NEVER awaiting-decision.)
          return {
            nodeId: node.id,
            logicalId: node.logicalId,
            status: "attention_required",
            error: resumeOutcome.message,
            // Attention evidence is durable. A runtime's bounded pane quote stays in the response only.
            attentionEvidence: resumeOutcome.evidence === undefined ? null : redactPaneText(resumeOutcome.evidence),
            ...(resumeOutcome.paneTail ? { paneTail: resumeOutcome.paneTail } : {}),
          };
        } else {
          // OPR.0.3.4.2 (B): resume CONCLUDED failed — the launched session is
          // a confirmed blank agent (precision guard trigger (i)). Roll back to
          // zero sessions; the stop-and-ask is realized as awaiting-decision.
          await this.rollbackToZeroSession(node.id, rigId, node.logicalId, sessionName, launchResult?.session.id, priorState);
          // F5: the saved conversation was made in the snapshot's directory; the seat now lives in another (OF-25), and a
          // conversation is kept per directory, so say so. (Not measured against a live claude: stated as a possible cause.)
          const movedNote = entry.snapshotCwd && entry.snapshotCwd !== node.cwd
            ? ` The seat's working directory is now '${node.cwd ?? "(none)"}'; the snapshot had '${entry.snapshotCwd}'. A saved conversation belongs to the directory it was made in, so it may not be found from here.`
            : "";
          return { nodeId: node.id, logicalId: node.logicalId, status: "awaiting-decision", error: `Original session unresumable: resume attempted but failed.${movedNote} The blank session was rolled back; no session is running. ${this.freshStartAdvice(rigId, data, node.logicalId, opts?.startupFrom)}; or check the harness state manually.` };
        }
      }
    } else if (resumeRequested && isPodAware) {
      // Pod-aware restore must preserve the same honesty contract as legacy restore:
      // if resume was requested but continuity state is unavailable, stop loudly
      // instead of silently downgrading to a fresh launch with amnesia.
      if (!resumeToken) {
        // Defense in depth (pre-launch classification catches this first).
        await this.rollbackToZeroSession(node.id, rigId, node.logicalId, sessionName, launchResult?.session.id, priorState);
        return {
          nodeId: node.id,
          logicalId: node.logicalId,
          status: "awaiting-decision",
          error: `Original session unresumable: resume requested but no token available. No session is running. ${this.freshStartAdvice(rigId, data, node.logicalId, opts?.startupFrom)}; or restore the original session manually.`,
        };
      }
      // OPR.0.4.3.20 FR-7 (Gap 2b) — a pod-aware resume needs the runtime adapter
      // to verify continuity + relaunch the harness (the startup replay below is
      // gated on opts.adapters). If the adapter for this seat's runtime is absent
      // (e.g. a node-subset launch that did not thread adapters), we CANNOT resume
      // and MUST NOT silently fresh-prime — fail closed to awaiting-decision.
      // Explicit --fresh and non-resume policies stay the only fresh-prime paths.
      const resumeAdapter = node.runtime ? opts?.adapters?.[node.runtime] : undefined;
      if (!resumeAdapter) {
        await this.rollbackToZeroSession(node.id, rigId, node.logicalId, sessionName, launchResult?.session.id, priorState);
        return {
          nodeId: node.id,
          logicalId: node.logicalId,
          status: "awaiting-decision",
          error: `Original session unresumable: resume requested but runtime continuity could not be verified (no ${node.runtime ?? "runtime"} adapter available). No session is running. ${this.freshStartAdvice(rigId, data, node.logicalId, opts?.startupFrom)}; or retry restore with runtime adapters.`,
        };
      }
    }

    // Checkpoint delivery (if not already resumed)
    if (baseStatus !== "resumed" && checkpoint) {
      if (!node.cwd) {
        return { nodeId: node.id, logicalId: node.logicalId, status: "failed", error: "Checkpoint available but node has no cwd" };
      }
      const written = this.writeCheckpointFile(node.cwd, checkpoint);
      if (written && checkpoint.keyArtifactsUnreadable) {
        warnings?.push(`Restore: ${node.logicalId}: its saved checkpoint's key-artifact list is damaged, so the resume prompt says it could not be read instead of listing key artifacts.`);
      }
      if (written) {
        baseStatus = "rebuilt";
      } else {
        return { nodeId: node.id, logicalId: node.logicalId, status: "failed", error: "Checkpoint file write failed" };
      }
    }

    // OPR.0.5.7.1 D6a — REPLAY CONTAINMENT, UNCONDITIONAL. An exact resume
    // returns to an EXISTING history: replaying startup/onboarding content
    // into it is the ghost-prompt source (the incident's live specimen:
    // managed CLAUDE.md blocks rewritten mid-"resume"). A resumed history
    // replays no startup content — the saved activity resource was reconciled
    // above before native resume. The launch leg survives untouched (the D2
    // discriminator proved an empty runtime-correct plan resumes fine).
    // There is deliberately NO replay opt-in surface here: D6b restores the
    // explicit+versioned+durable+idempotent contract in the D4 operation-id
    // phase, where its durability primitives live. Deliberate fresh-primed
    // launches are new histories and keep their replay.
    // One narrow exception: MISSING managed guidance blocks are put back before the harness
    // starts (see restoreMissingGuidance above); existing blocks are still never rewritten, and
    // nothing else is replayed.
    const replayContained = resumeRequested && !!resumeToken;
    // OF-32: what a seat started fresh is given. The snapshot's copy only when no other source was chosen before the
    // launch (no adapter, or the seat has no saved context of its own); an exact resume replays nothing from either.
    const replaySource = fresh?.replay ?? startupCtx;
    const startupRuntime = replaySource?.runtime ?? node.runtime ?? null;
    const startupAdapter = startupRuntime ? opts?.adapters?.[startupRuntime] : undefined;

    // A new pod-aware agent needs a startup context to run StartupOrchestrator.
    // Do not report a healthy fresh-primed result when that context or adapter
    // is missing; the pane would contain only a shell with no runtime process.
    if (
      isPodAware
      && launchResult
      && baseStatus !== "resumed"
      && startupRuntime !== null
      && startupRuntime !== "terminal"
      && (!replaySource || !startupAdapter)
    ) {
      const cause = replaySource ? `no ${startupRuntime} runtime adapter` : "no startup context";
      const error = `Harness not started: ${cause} for ${node.logicalId}.`;
      warnings?.push(`Restore: ${error}`);
      return { nodeId: node.id, logicalId: node.logicalId, status: "attention_required", error };
    }

    // Attempt restore-safe startup replay if context available
    if ((fresh || data.nodeStartupContext) && opts?.adapters && launchResult) {
      if (replaySource) {
        const adapter = opts.adapters[replaySource.runtime];
        if (adapter) {
          // Prefilter: check which files/entries still exist
          const fsOps = opts.fsOps;
          const existsFn = fsOps ? (p: string) => fsOps.exists(p) : () => true;
          const sourceEntries = replayContained ? [] : replaySource.projectionEntries.map((e) => reanchorShippedProjectionEntry(e, undefined, existsFn));
          // #261: recognized built-in startup files follow the running install.
          const sourceFiles = replayContained ? [] : replaySource.resolvedStartupFiles.map((f) => reanchorBuiltinStartupFile(f, undefined, undefined, existsFn));
          const sourceActions = replayContained ? [] : replaySource.startupActions;
          const filteredEntries = sourceEntries.filter((e) => {
            if (!existsFn(e.absolutePath)) {
              warnings?.push(`Restore: missing projection entry ${e.absolutePath} (skipped)`);
              return false;
            }
            return true;
          });
          const filteredFiles = sourceFiles.filter((f) => {
            if (!existsFn(f.absolutePath)) {
              if (f.required) {
                warnings?.push(`Restore: missing REQUIRED startup file ${f.absolutePath}`);
                return false; // will cause failure below
              }
              warnings?.push(`Restore: missing optional startup file ${f.absolutePath} (skipped)`);
              return false;
            }
            return true;
          });

          // Check if any required files were dropped
          const missingRequired = sourceFiles.filter((f) => f.required && !existsFn(f.absolutePath));
          if (missingRequired.length > 0) {
            return { nodeId: node.id, logicalId: node.logicalId, status: "failed", error: `Missing required startup files: ${missingRequired.map((f) => f.path).join(", ")}` };
          }

          // Build fresh projection plan (all safe_projection)
          const plan: import("./projection-planner.js").ProjectionPlan = {
            runtime: replaySource.runtime,
            cwd: node.cwd ?? ".",
            entries: filteredEntries.map((e) => ({
              ...e,
              classification: "safe_projection" as const,
              category: e.category as import("./projection-planner.js").ProjectionEntry["category"],
              mergeStrategy: e.mergeStrategy as import("./projection-planner.js").ProjectionEntry["mergeStrategy"],
            })),
            startup: { files: filteredFiles, actions: sourceActions },
            conflicts: [],
            noOps: [],
            diagnostics: [],
          };

          const binding = {
            ...launchResult.binding,
            cwd: node.cwd ?? ".",
            codexConfigProfile: node.codexConfigProfile ?? undefined,
            // OPR.0.4.8.3 Seam B: the pod-aware restore path binds the restored posture too
            // (both restore paths consume persisted provenance — preflight surface 3).
            launchPosture: this.resolveRestorePosture(node.id, rigId),
            // OPR.0.4.6.PI1 VM leg finding: the restore binding dropped the
            // node's model declaration, so a resumed Pi seat relaunched with
            // no --model — and the runner's provider-key allowlist (keyed off
            // the declared provider) passed nothing through ("No API key
            // found" on every resumed Pi seat). Claude/Codex silently lost
            // their -m/--model on restore the same way.
            model: node.model ?? undefined,
            effort: effortForRestore() ?? undefined,
            // The seat's persisted remote_control declaration: restore (`rig up --existing`, rig-here)
            // must start Claude Code Remote Control again, exactly as the first launch did.
            ...(node.remoteControl ? { remoteControl: true } : {}),
            ...(node.chrome ? { chrome: true } : {}),
            // The same for the seat's ask_in_modal declaration: the fresh relaunch carries the Stop hook again.
            ...(node.askInModal ? { askInModal: true } : {}),
            // And its effective code_mode (workspaces-o9o.123, workspaces-vf4pb.1): fresh relaunch uses default-on policy unless opted out.
            codeMode: resolveEffectiveCodeMode({
              runtime: node.runtime,
              declared: node.codeMode,
              remoteControl: node.remoteControl,
              claudeConfigDir: node.claudeConfigDir,
              rigName: data.rig.name,
            }),
          };

          let joinedResume: Promise<RestoreNodeResult> | undefined;
          try {
            const replayAsRestore = baseStatus !== "fresh-primed";
            const shouldLaunchHarness = isPodAware;
            const startupResult = await this.startupLaunch.start({
              rigId,
              nodeId: node.id,
              sessionId: launchResult.session.id,
              binding,
              adapter,
              plan,
              resolvedStartupFiles: filteredFiles,
              startupActions: sourceActions,
              isRestore: replayAsRestore,
              preserveStartupContext: replayContained,
              skipHarnessLaunch: !shouldLaunchHarness,
              resumeToken: (isPodAware && resumeRequested) ? resumeToken ?? undefined : undefined,
              resumeType: (isPodAware && resumeRequested) ? resumeType : undefined,
              sessionName: sessionName,
              allowFreshFallback: !(isPodAware && resumeRequested),
              // OF-32: a seat started fresh saves what it was given only once it has an occupant (below), as
              // `rig seat launch --fresh` does, so a failed restore launch leaves the seat's saved context as it was.
              deferStartupContextWrite: !replayContained,
            });
            warnings?.push(...(startupResult.warnings ?? []));
            if (!startupResult.ok && startupResult.paneTail) startupPaneTail = startupResult.paneTail;
            const tailField = startupPaneTail ? { paneTail: startupPaneTail } : {};
            if (!replayContained && (startupResult.ok || startupResult.startupStatus === "attention_required")) {
              try {
                this.startupContext.record({
                  nodeId: node.id, entries: plan.entries, resolvedStartupFiles: filteredFiles, startupActions: sourceActions,
                  runtime: adapter.runtime, ...(fresh?.provenance ? { provenance: fresh.provenance } : {}),
                });
              } catch (error) {
                return { nodeId: node.id, logicalId: node.logicalId, status: "failed", error: `Restore startup context persistence failed: ${String(error)}` };
              }
            }
            if (startupResult.ok) {
              const nativeContinuityProved = isPodAware
                && resumeRequested
                && this.launchedSessionMatchesSnapshotResume(launchResult.session.id, resumeType, resumeToken);
              if (isPodAware && resumeRequested && startupResult.continuityOutcome === "fresh" && !nativeContinuityProved) {
                // OPR.0.3.4.2 (B): the runtime POSITIVELY reported fresh
                // continuity and native continuity is unproven — a confirmed
                // blank agent (precision guard trigger (ii)). Roll back to
                // zero sessions and present the decision. NOTE: this fires
                // ONLY on the concluded-fresh determination; a genuinely
                // unknown-but-possibly-valid continuity never reaches here
                // (continuityOutcome would not be "fresh").
                await this.rollbackToZeroSession(node.id, rigId, node.logicalId, sessionName, launchResult.session.id, priorState);
                return {
                  nodeId: node.id,
                  logicalId: node.logicalId,
                  status: "awaiting-decision",
                  error: `Original session unresumable: resume attempted but the runtime reported fresh continuity. The blank session was rolled back; no session is running. ${this.freshStartAdvice(rigId, data, node.logicalId, opts.startupFrom, "If that degradation is acceptable, run: ")}.`,
                };
              }
              const finalStatus = (isPodAware && resumeRequested)
                ? ((startupResult.continuityOutcome === "resumed" || nativeContinuityProved) ? "resumed" : baseStatus)
                : baseStatus;
              if (finalStatus === "resumed") {
                joinedResume = this.finishJoinedResume(rigId, node, sessionName, resumeToken, launchResult.session.id,
                  isPodAware && node.runtime === "claude-code");
              } else {
                return { nodeId: node.id, logicalId: node.logicalId, status: finalStatus };
              }
            } else {
              // Pod-aware attention_required: hoisted above both the
              // resume-requested and non-resume-requested failed branches so
              // that pod-aware Codex auth-refusal (verifyResumeLaunch →
              // recovery: "attention_required") surfaces honestly regardless
              // of whether resume was requested. Mirrors the runtime-agnostic
              // legacy mapping at lines 725-735. This MUST come before the
              // line 859 / 867 failed branches; otherwise the production
              // pod-aware-resume path (most common) returns `status: "failed"`
              // and the slice's "attention_required end-to-end" claim breaks.
              if (isPodAware && startupResult.startupStatus === "attention_required") {
                return {
                  nodeId: node.id,
                  logicalId: node.logicalId,
                  status: "attention_required",
                  error: `Restore startup requires attention: ${startupResult.errors.join("; ")}`,
                  attentionEvidence: startupResult.evidence ?? null,
                  ...tailField,
                };
              }
              if (isPodAware && resumeRequested) {
                // Only the runtime's own report that the conversation doesn't exist rolls the seat back
                // as unresumable. A pane that went back to its shell for another reason stays failed,
                // with its pane and binding kept, so its output can still be read.
                if (startupResult.recovery === "retry_fresh" && startupResult.missingConversation) {
                  await this.rollbackToZeroSession(node.id, rigId, node.logicalId, sessionName, launchResult.session.id, priorState);
                  return {
                    nodeId: node.id,
                    logicalId: node.logicalId,
                    status: "awaiting-decision",
                    error: `Original session unresumable: ${startupResult.errors.join("; ")}. The blank session was rolled back; no session is running. ${this.freshStartAdvice(rigId, data, node.logicalId, opts.startupFrom)}; or restore the original session manually.`,
                    ...tailField,
                  };
                }
                return {
                  nodeId: node.id,
                  logicalId: node.logicalId,
                  status: "failed",
                  error: startupResult.errors.join("; "),
                  ...tailField,
                };
              }
              if (isPodAware) {
                const prefix = startupResult.startupStatus === "attention_required"
                  ? "Restore startup requires attention"
                  : "Restore startup failed";
                return {
                  nodeId: node.id,
                  logicalId: node.logicalId,
                  status: "failed",
                  error: `${prefix}: ${startupResult.errors.join("; ")}`,
                  ...tailField,
                };
              }
              warnings?.push(`Restore startup failed for ${node.logicalId}: ${startupResult.errors.join("; ")}`);
            }
          } catch (err) {
            if (isPodAware && resumeRequested) {
              return {
                nodeId: node.id,
                logicalId: node.logicalId,
                status: "failed",
                error: `Restore startup error: ${(err as Error).message}`,
              };
            }
            if (isPodAware) {
              return {
                nodeId: node.id,
                logicalId: node.logicalId,
                status: "failed",
                error: `Restore startup error: ${(err as Error).message}`,
              };
            }
            warnings?.push(`Restore startup error for ${node.logicalId}: ${(err as Error).message}`);
          }
          // Joined identity failures belong to the outer post-launch handler, not the startup catch.
          if (joinedResume) return joinedResume;
        }
      }
    }

    if (baseStatus === "resumed") {
      return this.finishJoinedResume(rigId, node, sessionName, resumeToken, launchResult?.session.id);
    }
    return { nodeId: node.id, logicalId: node.logicalId, status: baseStatus, ...(startupPaneTail ? { paneTail: startupPaneTail } : {}) };
  }

  /** A native resume is only a full success after the restored terminal is
   * rebound and its process identity agrees with the declared seat runtime. */
  private async finishJoinedResume(
    rigId: RigId,
    node: SnapshotData["nodes"][number],
    sessionName: SessionName,
    resumeToken: string | null,
    sessionId?: string,
    managedClaudeResume = false,
  ): Promise<RestoreNodeResult> {
    const identity = await this.paneIdentity.rebindAndVerify({
      sessionRecords: this.sessionRecords,
      seatWriter: this.seatWriter,
      tmux: this.tmuxAdapter,
      seat: seatId(rigId, node.logicalId),
      nodeId: node.id,
      sessionName,
      runtime: node.runtime ?? null,
      expectedResumeToken: resumeToken,
      requireExactResumeLineage: true,
      ...(this.listProcesses ? { listProcesses: this.listProcesses } : {}),
      ...(this.piIdentityReader ? { piIdentityReader: this.piIdentityReader } : {}),
    });
    const markManagedResumeAttention = () => {
      // workspaces-siv6.5: mark attention_required for ANY runtime (not only Claude) when joined
      // restore verification fails on the launched running session, so startup_status never stays "ready".
      if (!sessionId) return;
      // The join awaits native observations. Only the exact launched row, still
      // current and running, owns this readiness write after those awaits.
      const current = this.sessionRecords.latestRestoreIdentity(node.id);
      if (current?.id === sessionId && current.sessionName === sessionName && current.status === "running") {
        this.seatWriter.markStartup(seatId(rigId, node.logicalId), "attention_required");
      }
    };
    if (!identity.ok) {
      markManagedResumeAttention();
      return {
        nodeId: node.id,
        logicalId: node.logicalId,
        status: "attention_required",
        error: `Exact native session resumed, but joined restore proof is incomplete: ${identity.detail}. The resumed session was preserved; no replacement was started.`,
      };
    }
    // Legacy resume adapters do not write native metadata. Fill only the
    // launched row's empty token after proof; never overwrite a hook/operator.
    const provedClaudeWrapper = node.runtime === "claude-code"
      && classifyPaneRuntimeMatch(identity.command, node.runtime) === "mismatch"
      && isShellForeground(identity.command?.trim().toLowerCase() ?? "");
    if ((node.runtime === "codex" || provedClaudeWrapper || managedClaudeResume) && sessionId && resumeToken) {
      const current = this.sessionRecords.restoreSession(sessionId);
      const sameSession = current?.nodeId === node.id && current.sessionName === sessionName && current.status === "running";
      // Startup already retained the managed token. Recheck after the awaited
      // join; a hook/operator may have changed it meanwhile. Never backfill here.
      const fillable = observedResumeTokenToWrite(node.runtime, resumeToken);
      const retained = sameSession && (managedClaudeResume
        ? this.sessionRecords.resumeTokenMatches(sessionId, "claude_id", resumeToken)
          // Claude continued the resumed conversation under a new id (its hook said so).
          || this.sessionRecords.claudeResumeRotatedFrom(sessionId, resumeToken)
        : current.resumeToken === resumeToken
          || (node.runtime === "claude-code" && this.sessionRecords.claudeResumeRotatedFrom(sessionId, resumeToken))
          // OF-75: the token is checked against the runtime's format before it fills the empty slot.
          || (!current.resumeToken && fillable !== null && this.sessionRecords.writeResumeToken(sessionId, node.runtime === "codex" ? "codex_id" : "claude_id", fillable, "scrape").written));
      if (!retained) {
        markManagedResumeAttention();
        // Overwrites the stored observation's verdict and reason only; a seat with no observation gets none invented (the port's noop).
        this.seatWriter.recordIdentityMismatch(seatId(rigId, node.logicalId), "process_identity_mismatch");
        return { nodeId: node.id, logicalId: node.logicalId, status: "attention_required",
          error: "Native resume was observed but its current session metadata conflicts or could not be retained; session preserved." };
      }
    }
    return { nodeId: node.id, logicalId: node.logicalId, status: "resumed" };
  }

  private launchedSessionMatchesSnapshotResume(
    sessionId: string,
    resumeType: string | null,
    resumeToken: string | null,
  ): boolean {
    if (!resumeType || !resumeToken) return false;
    const row = this.sessionRecords.restoreResume(sessionId);
    if (!row?.resumeType || !row.resumeToken) return false;
    return row.resumeType === resumeType && row.resumeToken === resumeToken;
  }

  /**
   * OPR.0.4.8.3 Seam B — a restored seat's launch posture WITHOUT the in-memory RigSpec
   * (dev-guard restart-provenance ruling):
   *   1. Persisted node provenance (migration 057) is the primary source. For a CUSTOM
   *      attachment with readable provenance (declaringDir + the node's raw ref) the policy
   *      is REOPENED + re-derived (a custom surface:flag policy restores to full_bypass);
   *      an unreadable file degrades to the PERSISTED posture (still restart-stable).
   *   2. No provenance (e.g. organic claim/self-attach seats): the persisted RIG-level ref
   *      resolves — builtin refs resolve dirlessly; a custom rig ref without provenance
   *      degrades to the resolver's advisory floor (honest absence of a declaring dir).
   *   3. Nothing attached (or a resolution error) → EXPLICIT "floor" — the locked
   *      minimum-floor absence contract; never undefined/env-delegation for managed seats.
   */
  private resolveRestorePosture(nodeId: NodeId, rigId: RigId): "floor" | "full_bypass" | "auto" {
    try {
      const prov = this.rigRepo.getNodePolicyProvenance(nodeId);
      if (prov) {
        // Guard-F3: the resolver swallows read errors internally (advisory floor), so the
        // fallback must be decided BEFORE re-resolution: probe readability of the persisted
        // resolvedTarget first — readable → REOPEN + re-derive (the ruling); unreadable /
        // invalid → the PERSISTED posture carries (restart-stable), never a silent floor.
        if (prov.origin === "custom" && prov.declaringDir && prov.resolvedTarget) {
          const ref = prov.nodeRef ?? this.rigRepo.getRigPermissionPolicy(rigId);
          if (ref) {
            let content: string | null = null;
            try { content = this.restoreFiles.readFile(prov.resolvedTarget); } catch { content = null; }
            if (content !== null) {
              const body = content;
              const rederived = resolvePermissionPolicyAttachment(ref, prov.declaringDir, {
                readFile: () => body,
              });
              // Guard round-2: trust the re-derivation ONLY when content resolution
              // genuinely succeeded with usable semantics (parse OK + valid flag
              // contract) — readable-but-malformed/unusable carries the PERSISTED
              // posture, exactly like unreadable. Advisory only; no enforcement.
              if (rederived.contentResolved) return rederived.launchPosture;
            }
          }
        }
        return prov.launchPosture;
      }
      // Guard-F1: no node provenance (organic claim/self-attach seats) → the PERSISTED
      // rig-level attachment is authoritative — same readable-probe discipline; NEVER
      // resolve the raw relative rig ref against this process's cwd.
      const rigProv = this.rigRepo.getRigPolicyProvenance(rigId);
      if (rigProv) {
        if (rigProv.origin === "custom" && rigProv.declaringDir && rigProv.resolvedTarget && rigProv.rigRef) {
          let content: string | null = null;
          try { content = this.restoreFiles.readFile(rigProv.resolvedTarget); } catch { content = null; }
          if (content !== null) {
            const body = content;
            const rederived = resolvePermissionPolicyAttachment(rigProv.rigRef, rigProv.declaringDir, {
              readFile: () => body,
            });
            if (rederived.contentResolved) return rederived.launchPosture; // same rule as node-level
          }
        }
        return rigProv.launchPosture;
      }
    } catch { /* posture resolution must never block a restore */ }
    // R2 terminal (954d97a0): NO provenance anywhere (and the error path) = the locked
    // minimum floor, explicitly — never undefined (which would delegate to ambient YOLO).
    return "floor";
  }

  private async attemptResume(
    nodeId: NodeId,
    sessionName: SessionName,
    resumeType: string,
    resumeToken: string | null,
    cwd: string,
    codexConfigProfile?: string | null,
    model?: string | null,
    // OPR.0.4.8.3 Seam B: the seat's restored launch posture (persisted provenance,
    // custom policies re-validated when readable). Absent = env decision.
    resolvedPosture?: "floor" | "full_bypass" | "auto",
    effort?: string | null,
    warnings?: string[],
    remoteControl?: boolean,
    askInModal?: boolean,
    codeMode?: boolean,
    chrome?: boolean,
  ): Promise<
    | { kind: "resumed"; launchedProcess?: ClaudeLaunchedProcess }
    | { kind: "retry_fresh" }
    | { kind: "failed"; message: string }
    | { kind: "attention_required"; message: string; evidence?: string | undefined; paneTail?: string | undefined }
  > {
    const launchGeneration = this.sessionRecords.currentTenureOf(nodeId)?.generationUuid;
    const nodeRig = this.restoreSeatFacts.restoreRig(nodeId);
    const nonInterruptive = nodeRig !== null ? this.rigRepo.getRigNonInterruptive(nodeRig) : false;
    let kernelAuthority: boolean;
    let teamPermissionDefault: boolean;
    let permissionMode: string | undefined;
    try {
      const runtime = this.claudeResume.canResume(resumeType, resumeToken) ? "claude-code"
        : this.codexResume.canResume(resumeType, resumeToken) ? "codex"
        : "pi";
      const override = this.nativePermissions.launchOverride(nodeId, runtime);
      kernelAuthority = override.kernelAuthority === true;
      teamPermissionDefault = override.teamPermissionDefault === true;
      resolvedPosture = override.launchPosture ?? resolvedPosture;
      permissionMode = override.permissionMode ?? (resolvedPosture === "auto" && runtime === "claude-code" ? "auto" : undefined);
    } catch (error) { return { kind: "failed", message: `Permission selection: ${(error as Error).message}` }; }
    const launchTail: [effort?: string | null | undefined, nonInterruptive?: boolean, kernelAuthority?: boolean, teamPermissionDefault?: boolean] = teamPermissionDefault
      ? [effort, nonInterruptive, false, true] : kernelAuthority
      ? [effort, nonInterruptive, true] : nonInterruptive ? [effort, true] : effort !== undefined ? [effort] : [];
    if (this.claudeResume.canResume(resumeType, resumeToken)) {
      // The variable-length launchTail cannot take a trailing positional, so a declared remote_control
      // gets the full five-slot tail, a declared ask_in_modal the six-slot one and a declared code_mode the seven-slot one (o9o.123);
      // an undeclared seat keeps today's exact call shape.
      const claudeTail: [effort?: string | null | undefined, nonInterruptive?: boolean, kernelAuthority?: boolean, teamPermissionDefault?: boolean, remoteControl?: boolean, askInModal?: boolean, codeMode?: boolean, chrome?: boolean] = chrome
        ? [effort, nonInterruptive, kernelAuthority, teamPermissionDefault, remoteControl === true, askInModal === true, codeMode === true, true]
        : codeMode
        ? [effort, nonInterruptive, kernelAuthority, teamPermissionDefault, remoteControl === true, askInModal === true, true]
        : askInModal
        ? [effort, nonInterruptive, kernelAuthority, teamPermissionDefault, remoteControl === true, true]
        : remoteControl
        ? [effort, nonInterruptive, kernelAuthority, teamPermissionDefault, true] // launchOverride makes kernelAuthority and teamPermissionDefault mutually exclusive, so this equals launchTail's precedence
        : launchTail;
      const result = await this.claudeResume.resume(sessionName, resumeType, resumeToken, cwd, resolvedPosture, model, permissionMode, nodeId, ...claudeTail);
      if (result.ok) {
        const notice = nonInterruptiveNotice("claude-code", { nonInterruptive, launchPosture: resolvedPosture, permissionMode });
        if (notice) warnings?.push(`${sessionName}: ${notice}`);
        for (const warning of result.warnings ?? []) warnings?.push(warning);
        if (result.appliedLaunch && launchGeneration) this.appliedLaunchStore.recordGeneration(launchGeneration, result.appliedLaunch);
        return { kind: "resumed", ...(result.launchedProcess ? { launchedProcess: result.launchedProcess } : {}) };
      }
      if (result.code === "retry_fresh") return { kind: "retry_fresh" };
      // L3: surface attention_required from the Claude probe (resume-selection prompt).
      if (result.code === "attention_required") {
        return {
          kind: "attention_required",
          message: result.message,
          evidence: (result as { evidence?: string }).evidence,
        };
      }
      return { kind: "failed", message: result.message };
    }

    if (this.codexResume.canResume(resumeType, resumeToken)) {
      // A seat with a switched-on Codex MCP server gets the full tail plus its selection; every other seat keeps
      // the exact call shape. launchOverride keeps kernelAuthority and teamPermissionDefault exclusive, so the
      // full tail equals launchTail's precedence (the same reasoning as the Claude remote_control tail above).
      const mcp = this.seatMcpSelection.selection(nodeId);
      // workspaces-2cmxa: a pinned mode (on, or an explicit opt-out pinned off) takes the full tail; nothing pinned keeps the shape.
      const result = codeMode !== undefined
        ? await this.codexResume.resume(sessionName, resumeType, resumeToken, cwd, codexConfigProfile, resolvedPosture, model,
          effort, nonInterruptive, kernelAuthority && !teamPermissionDefault, teamPermissionDefault, mcp, codeMode)
        : mcp.ok && mcp.servers.length === 0
        ? await this.codexResume.resume(sessionName, resumeType, resumeToken, cwd, codexConfigProfile, resolvedPosture, model, ...launchTail)
        : await this.codexResume.resume(sessionName, resumeType, resumeToken, cwd, codexConfigProfile, resolvedPosture, model,
          effort, nonInterruptive, kernelAuthority && !teamPermissionDefault, teamPermissionDefault, mcp);
      if (result.ok) {
        const notice = nonInterruptiveNotice("codex", { nonInterruptive, launchPosture: resolvedPosture, permissionMode });
        if (notice) warnings?.push(`${sessionName}: ${notice}`);
        for (const warning of result.warnings ?? []) warnings?.push(warning);
        if (result.appliedLaunch && launchGeneration) this.appliedLaunchStore.recordGeneration(launchGeneration, result.appliedLaunch);
        return { kind: "resumed" };
      }
      if (result.code === "retry_fresh") return { kind: "retry_fresh" };
      // Codex auth-refusal: stored OAuth token can no longer be refreshed.
      // Recoverable — operator runs `codex login` and the seat continues.
      // Per-node mapping at lines 725-735 emits `status: "attention_required"`
      // with `attentionEvidence` for both runtimes; no further wiring needed.
      if (result.code === "attention_required") {
        return {
          kind: "attention_required",
          message: result.message,
          evidence: (result as { evidence?: string }).evidence,
        };
      }
      return { kind: "failed", message: result.message };
    }

    // OPR.0.4.6.PI1 FR-6 — honest session-file continuation. A missing
    // session file returns retry_fresh, which the caller maps to the
    // awaiting-decision stop-and-ask — never a silent fresh start (BR-6).
    if (this.piResume?.canResume(resumeType, resumeToken)) {
      const result = codeMode === true
        ? await this.piResume.resume(sessionName, resumeType, resumeToken, cwd, model, resolvedPosture, true)
        : await this.piResume.resume(sessionName, resumeType, resumeToken, cwd, model, resolvedPosture);
      if (result.ok) {
        if (result.appliedLaunch && launchGeneration) this.appliedLaunchStore.recordGeneration(launchGeneration, result.appliedLaunch);
        return { kind: "resumed" };
      }
      if (result.code === "retry_fresh") return { kind: "retry_fresh" };
      if (result.code === "attention_required") {
        return {
          kind: "attention_required",
          message: result.message,
          evidence: (result as { evidence?: string }).evidence,
        };
      }
      return { kind: "failed", message: result.message };
    }

    if (this.agyResume?.canResume(resumeType, resumeToken)) {
      const result = codeMode === true
        ? await this.agyResume.resume(sessionName, resumeType, resumeToken, cwd, model, resolvedPosture, effort, true)
        : await this.agyResume.resume(sessionName, resumeType, resumeToken, cwd, model, resolvedPosture, effort);
      if (result.ok) {
        if (result.appliedLaunch && launchGeneration) this.appliedLaunchStore.recordGeneration(launchGeneration, result.appliedLaunch);
        return { kind: "resumed" };
      }
      if (result.code === "retry_fresh") return { kind: "retry_fresh" };
      if (result.code === "attention_required") {
        const paneTail = "paneTail" in result ? result.paneTail : undefined;
        return {
          kind: "attention_required",
          message: result.message,
          evidence: (result as { evidence?: string }).evidence,
          ...(paneTail ? { paneTail } : {}),
        };
      }
      return { kind: "failed", message: result.message };
    }
    return { kind: "failed", message: "No resume adapter available for this runtime/token combination." };
  }

  /**
   * L3 Decision 3: runtime-truth reconciliation. Given a node whose original
   * `restoreOutcome` was `failed` or `attention_required`, examine current
   * runtime state. If ALL four visible-evidence preconditions hold, append
   * `restore.outcome_reconciled` so the node's effective post-reconciliation
   * outcome becomes `operator_recovered`. Never mutates or deletes the
   * original failure event; never produces `ready`.
   *
   * Returns `{ ok: true, attemptId, from, to, evidence }` on upgrade, or
   * `{ ok: false, code, detail }` describing exactly which precondition
   * failed (or "no_attempt" / "outcome_not_upgradable" when there is nothing
   * to reconcile).
   */
  async reconcileNodeRuntimeTruth(
    rigId: RigId,
    nodeId: NodeId,
  ): Promise<ReconcileNodeResult> {
    // Locate the latest restore attempt for this rig.
    const events = this.eventBus.eventLog;
    const startedRow = events.rigEventsNewestFirst(rigId, ["restore.started"], 1)[0];
    if (!startedRow) {
      return { ok: false, code: "no_attempt", detail: "No restore.started event recorded for this rig." };
    }
    const attemptId = startedRow.seq;

    // Find the node's most recent post-attempt outcome from the most-recent
    // restore.completed event for this rig. If the latest outcome is not
    // failed or attention_required, the reconciler has nothing to upgrade.
    const completedRow = events.latestRestoreCompletedAfter(rigId, attemptId);
    let nodeStatus: RestoreNodeResult["status"] | null = null;
    if (completedRow) {
      try {
        const parsed = JSON.parse(completedRow.payload) as { result?: Partial<RestoreResult> } | null;
        const found = parsed?.result?.nodes?.find((n) => n.nodeId === nodeId);
        if (found) {
          nodeStatus = found.status;
        }
      } catch {
        // payload corruption — treat as no node record found
      }
    }
    if (!nodeStatus) {
      return { ok: false, code: "node_not_found", detail: `Node ${nodeId} has no record in the latest restore.completed event for rig ${rigId}.` };
    }
    if (nodeStatus !== "failed" && nodeStatus !== "attention_required") {
      return { ok: false, code: "outcome_not_upgradable", detail: `Reconciliation only upgrades failed or attention_required; current outcome is ${nodeStatus}.` };
    }
    const fromStatus: "failed" | "attention_required" = nodeStatus;

    // OF-136: the prior-reconciliation event is the idempotency guard: `nodeStatus` (from restore.completed) never changes after
    // a reconcile, so only finding the first event stops a second append. A VALID prior returns its evidence. A DAMAGED prior
    // cannot be skipped: the live proof would pass again and append a duplicate on a guess. `attemptId` is the `seq` of the
    // latest restore.started and event `seq` only grows, so ANY damaged restore.outcome_reconciled row of this rig and node with
    // `seq > attemptId` was written during this attempt, whatever is left of its text (overwritten, cut after the digits).
    // It refuses by name and writes nothing. A damaged row from an older attempt (`seq < attemptId`) is not this attempt's and
    // is ignored.
    const priorReconciliation = events.latestNodeReconciliationOfAttempt(rigId, nodeId, attemptId);
    if (priorReconciliation) {
      try {
        const prior = JSON.parse(priorReconciliation.payload) as Extract<import("./rig-event-types.js").RigEvent, { type: "restore.outcome_reconciled" }>;
        if ("tmux" in prior.evidence) {
          return { ok: true, attemptId, from: prior.from, to: "operator_recovered", evidence: prior.evidence };
        }
      } catch {
        // A malformed prior row is not positive evidence; continue to the live proof.
      }
    } else {
      const damagedPriorSeq = events.latestDamagedNodeReconciliationSeqAfter(rigId, nodeId, attemptId);
      if (damagedPriorSeq !== undefined) {
        return { ok: false, code: "prior_reconciliation_unreadable", detail: `Saved events row ${String(damagedPriorSeq)} (restore.outcome_reconciled for attempt ${String(attemptId)}, node ${nodeId}) is not readable JSON, so whether this node is already reconciled is unknown; nothing was written. Repair the event row, or run a new restore.` };
      }
    }

    // Resolve canonical session name for this node so we can probe tmux/pane.
    const sessionName = this.sessionRecords.restoreBindingName(nodeId);
    if (!sessionName) {
      return { ok: false, code: "tmux_session_missing", detail: "No tmux session bound for this node." };
    }

    const sessRow = this.sessionRecords.latestRestoreSession(nodeId);
    if (sessRow?.sessionName !== sessionName) {
      return { ok: false, code: "binding_mismatch", detail: `Canonical binding ${sessionName} does not match the latest session row.` };
    }
    const expectedResumeToken = sessRow.resumeToken;
    // Preserve the recorded rotation proof fields used by the existing verifier.
    const rotation = sessRow.resumeType === "claude_id" ? claudeResumeRotation({
      resume_token: sessRow.resumeToken, resume_provenance: sessRow.resumeProvenance,
      resume_rotated_from: sessRow.resumeRotatedFrom, resume_rotated_process: sessRow.resumeRotatedProcess,
      resume_launch_process: sessRow.resumeLaunchProcess,
    }) : null;
    if (!expectedResumeToken) {
      return { ok: false, code: "resume_token_not_used", detail: "No resume token recorded on the latest session row." };
    }

    // Precondition #1: tmux session exists.
    let presence: SessionPresence;
    try {
      presence = await probePresence(this.tmuxAdapter, this.host, sessionName);
    } catch {
      // L1 fail-closed: ambiguous probe failure stays as not-alive for the
      // reconciler. Original failure event remains untouched.
      presence = "unknown";
    }
    if (presence !== "present") {
      // Nothing is reconciled either way; what differs is what the operator is told (OF-177: a host that did not answer is not a gone session).
      return { ok: false, code: "tmux_session_missing", detail: presence === "unknown"
        ? `Whether tmux session ${sessionName} is alive is not known: the seat host did not answer. Nothing was reconciled; retry once it is reachable.`
        : `Tmux session ${sessionName} is not currently alive.` };
    }

    // Resolve runtime and prove exact native-token process lineage. Executable
    // basename alone is never sufficient for no-input recovery.
    const nodeRow = this.restoreSeatFacts.restoreSeatIdentity(nodeId);
    const runtime = nodeRow?.runtime ?? null;
    if (!nodeRow) return { ok: false, code: "node_not_found", detail: `Node ${nodeId} no longer exists.` };
    // One exact-lineage check per process, accepting the stored token or the recorded rotation.
    const identity = await this.paneIdentity.rebindAndVerify({
      sessionRecords: this.sessionRecords,
      seatWriter: this.seatWriter,
      tmux: this.tmuxAdapter,
      seat: seatId(rigId, nodeRow.logicalId),
      nodeId,
      sessionName,
      runtime,
      expectedResumeToken,
      requireExactResumeLineage: true,
      resumeRotation: rotation,
      ...(this.listProcesses ? { listProcesses: this.listProcesses } : {}),
      ...(this.piIdentityReader ? { piIdentityReader: this.piIdentityReader } : {}),
    });
    if (!identity.ok) {
      return { ok: false, code: identity.processTableUnavailable ? "process_table_unavailable" : "process_lineage_mismatch", detail: identity.detail };
    }
    const paneCommand = await this.tmuxAdapter.getPaneCommand(identity.pane);
    // workspaces-siv6.4: only what the seat's last launch wrote (typed into its session), not an earlier launch's output above it.
    const paneContent = (await captureLaunchOutput(this.tmuxAdapter, identity.pane, 40, { launchedAs: sessionName })) ?? "";
    const table = watchProcessTable(this.listProcesses);
    const claudeResumeIdentityVerified = runtime === "claude-code" && !!await verifyClaudePaneProcess({
      target: identity.pane,
      tmux: this.tmuxAdapter,
      expectedToken: expectedResumeToken,
      rotation,
      requireResume: true,
      listProcesses: table.list,
    });
    const piResumeIdentityVerified = runtime === "pi"
      && piLiveIdentityMatchesResume(this.piIdentityReader?.(sessionName) ?? null, expectedResumeToken);
    const probe = assessNativeResumeProbe({
      runtime,
      paneCommand,
      paneContent,
      launchOutputObserved: launchOutputObserved(this.tmuxAdapter, identity.pane, paneContent, sessionName),
      // Headerless readiness requires the same stable foreground/argv proof
      // as the resume adapter; a token-bearing descendant alone is insufficient.
      ...(runtime === "claude-code" ? { claudeResumeIdentityVerified } : {}),
      ...(runtime === "pi" ? { piResumeIdentityVerified } : {}),
    });
    const fgProcess = isNativeRuntime(runtime)
      ? vendorOf(runtime)
      : runtime === "pi"
        ? "pi"
        : null;
    if (!fgProcess) {
      return { ok: false, code: "fg_process_not_runtime", detail: `Node runtime is ${runtime ?? "unknown"}, not claude/codex/pi.` };
    }

    // Precondition #4: pane is at a usable/idle state — explicitly NOT a
    // resume-selection prompt and not the "returned to shell" failure mode.
    if (probe.status !== "resumed" && table.unavailable()) {
      return { ok: false, code: "process_table_unavailable", detail: "The process table could not be read, so the pane's Claude identity is unknown; reconciliation needs it." };
    }
    if (probe.status !== "resumed") {
      return { ok: false, code: "pane_not_usable", detail: `Pane state is ${probe.status} (${probe.code}); reconciliation requires resumed.` };
    }

    // All four preconditions hold. Append (never mutate) the audit event.
    this.eventBus.emit({
      type: "restore.outcome_reconciled",
      rigId,
      nodeId,
      attemptId,
      from: fromStatus,
      to: "operator_recovered",
      evidence: { tmux: true, fgProcess, resumeTokenUsed: true, paneState: "usable" },
    });

    return {
      ok: true,
      attemptId,
      from: fromStatus,
      to: "operator_recovered",
      evidence: { tmux: true, fgProcess, resumeTokenUsed: true, paneState: "usable" },
    };
  }

  private writeCheckpointFile(cwd: string, checkpoint: Checkpoint): boolean {
    try {
      const filePath = join(cwd, ".rigged-checkpoint.md");
      const content = [
        "# OpenRig Checkpoint",
        "",
        `## Summary`,
        checkpoint.summary,
        "",
        checkpoint.currentTask ? `## Current Task\n${checkpoint.currentTask}\n` : "",
        checkpoint.nextStep ? `## Next Step\n${checkpoint.nextStep}\n` : "",
        checkpoint.blockedOn ? `## Blocked On\n${checkpoint.blockedOn}\n` : "",
        checkpoint.keyArtifacts.length > 0
          ? `## Key Artifacts\n${checkpoint.keyArtifacts.map((a) => `- ${a}`).join("\n")}\n`
          // OF-117: an unreadable saved list is not "none recorded"; the seat's prompt says it could not be read.
          : checkpoint.keyArtifactsUnreadable
          ? "## Key Artifacts\nUnreadable: the saved key-artifact list was damaged, so none can be listed here. Do not assume there were none.\n"
          : "",
      ]
        .filter(Boolean)
        .join("\n");

      this.restoreFiles.writeFile(filePath, content);
      return true;
    } catch {
      return false;
    }
  }
}

/** How far one seat's restore got, so a thrown error can be compensated by what had been done. */
interface SeatRestoreProgress {
  /** The LIVE node id, once found. */
  nodeId?: NodeId;
  /** The seat's binding and sessions as they were before clearStaleState; set just before it runs. */
  priorState?: { binding: import("./types.js").Binding | null; sessions: { id: string; status: string }[] };
  /** Ids of every session row the seat had before clearStaleState; set with priorState. */
  knownSessionIds?: Set<string>;
  /** True once nodeLauncher.launchNode has returned (ok or not). */
  launchReturned: boolean;
  /** True once launchNode returned a failed result: nothing was launched and the body is compensating. */
  launchResultFailed?: boolean;
}

interface PlanEntry {
  node: NodeWithBinding;
  /** F5: the cwd the snapshot's copy of the seat had, set once the seat's live settings replace it (OF-25). */
  snapshotCwd?: string | null;
}

/** OF-25: the snapshot's node with the launch settings Jim ruled the LIVE seat decides (cwd, pod, model, Codex config
 *  profile, remote control). The snapshot's id and everything else stay: `id` keys the snapshot's own records. */
function withLiveSeatSettings(snapshotNode: NodeWithBinding, live: NodeWithBinding): NodeWithBinding {
  const rest = { ...snapshotNode };
  Reflect.deleteProperty(rest, "remoteControl");
  Reflect.deleteProperty(rest, "askInModal");
  Reflect.deleteProperty(rest, "codeMode");
  Reflect.deleteProperty(rest, "chrome");
  return {
    ...rest,
    // OF-128 L7 (Jim, 2026-10-27): a seat with no live cwd falls back to the snapshot's, so it is not started in tmux's
    // default directory ($HOME) and a checkpoint still has a place to land. Every other setting is the live one, as is.
    cwd: live.cwd ?? snapshotNode.cwd,
    podId: live.podId,
    model: live.model,
    codexConfigProfile: live.codexConfigProfile,
    ...(live.remoteControl ? { remoteControl: true } : {}),
    ...(live.chrome ? { chrome: true } : {}),
    ...(live.askInModal ? { askInModal: true } : {}),
    ...(live.codeMode !== undefined ? { codeMode: live.codeMode } : {}),
  };
}

/** workspaces-o9o.3: a restore result as it may be stored: every node's transient paneTail removed. */
function withoutPaneTails(result: RestoreResult): RestoreResult {
  return {
    ...result,
    nodes: result.nodes.map((node) => {
      const clean = { ...node };
      Reflect.deleteProperty(clean, "paneTail");
      return clean;
    }),
  };
}

export type RestoreOutcome =
  | { ok: true; result: RestoreResult }
  | { ok: false; code: "snapshot_not_found"; message: string }
  | { ok: false; code: "snapshot_wrong_rig"; message: string }
  | { ok: false; code: "snapshot_unusable"; message: string }
  | { ok: false; code: "no_usable_snapshot"; message: string }
  | { ok: false; code: "rig_not_found"; message: string }
  /** workspaces-43k2.5: a restore never wakes an archived rig (archivedRefusal). */
  | { ok: false; code: "rig_archived"; message: string }
  | { ok: false; code: "rig_not_stopped"; message: string }
  | { ok: false; code: "restore_error"; message: string }
  /** OF-117: a seat's saved row is damaged, so the pre-restore snapshot cannot be taken. Refused before any change. */
  | { ok: false; code: "saved_row_damaged"; message: string }
  | { ok: false; code: "restore_in_progress"; message: string }
  | { ok: false; code: "service_boot_failed"; message: string }
  | { ok: false; code: "pre_restore_validation_failed"; message: string; result: RestoreResult };

/** workspaces-3u67m: the one reading of a subset's seat references, shared by the plan (planNodeSubset) and the launch (launchNodeTargets) so a
 *  reference the plan shows as a target is the seat the launch starts. A reference names a seat by its logical id or by its node id (#887):
 *  the list is read as plain text for the node-id comparison. A reference that names no intended seat is unmatched. */
function subsetTargetsOf<N extends { id: string; logicalId: LogicalId }>(intendedNodes: readonly N[], refs: readonly LogicalId[]): { targetNodes: N[]; unmatchedIds: LogicalId[] } {
  const text: readonly string[] = refs;
  const targetNodes = intendedNodes.filter((node) => refs.includes(node.logicalId) || text.includes(node.id));
  const unmatchedIds = refs.filter((ref) => !targetNodes.some((node) => node.logicalId === ref || node.id === ref));
  return { targetNodes, unmatchedIds };
}
