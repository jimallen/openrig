import { seatWriteAllowsEvent } from "./seat/ports.js";
import { applyCodeModeToLaunch, resolveCodeModeLaunchPin, resolveEffectiveCodeMode, supportsCodeMode } from "./provider/ports.js";
import { deliverStartupWithRoleEvidence, partitionStartupFiles } from "./startup-role-delivery.js";
import { nonInterruptiveNotice } from "./non-interruptive.js";
import { readGuardedStartupFileWith } from "./culture-file-guard.js";
import type { GuardedReadOps } from "./credential-file.js";
import { inertStartupText } from "./packet-text.js";
import { randomUUID } from "node:crypto";
import type { RigEventLog } from "./rig-event-log.js";
import type { SessionRecords } from "./session-records.js";
import { markSessionResumeUnproven } from "./resume-identity.js";
import type { SeatWriter } from "./seat/ports.js";
import type { StartupFailureRecorder } from "./startup-failure-recorder.js";
import { seatId, type SeatId } from "./seat/ports.js";
import { describeResumeTokenRefusal, resumeTokenNotRecorded } from "./session-registry.js";
import type { EventBus } from "./event-bus.js";
import type { SessionLifecycle } from "./seat-terminal.js";
import type { HostEnvironment } from "./host-environment.js";
import type { SessionTransportTerminal } from "./session-transport.js";
import { isClaudeResumeType } from "./provider/ports.js";
import type { StartupAction, StartupProofSelection } from "./startup-block.js";
import type {
  RuntimeAdapter, NodeBinding, ResolvedStartupFile,
  ProjectionResult, ForkSource, RuntimePaneComposerParsers,
} from "./runtime-adapter.js";
import { adapterStartupContent, isAttentionRequiredReadinessCode } from "./runtime-adapter.js";
import type { ProjectionPlan } from "./projection-planner.js";
import { issueStartupChallenge, STARTUP_PROOF_INSTRUCTION_LINE } from "./startup-proof.js";
import { resolveStartupProof } from "./startup-resolver.js";
import type { AppliedLaunchObservationWriter } from "./applied-launch-observation-store.js";
import type { SeatActivityReadPort } from "./agent-activity-store.js";
import type { NativePermissionStore } from "./native-permission-store.js";
import type { RigRepository } from "./rig-repository.js";
import { rigAdviceHandle } from "./rig-ref.js";
import { freshSeatLaunchCommand } from "./active-occupant.js";
import { inspectStartupStagedText, type SendOpts, type SessionTransport } from "./session-transport.js";
import { startupOwnCollapsedPaste, startupSubmissionEvidence, type StartupSubmissionDiagnostic } from "./startup-submission-evidence.js";
import type { AppliedLaunchObservation } from "./permission-drift.js";
import { resolveReadinessTimeoutMs, type ReadinessWarningSink } from "./readiness-timeout.js";
import { DEFAULT_SETTINGS, type SettingsReader } from "./user-settings/ports.js";
import { shellQuote } from "./shell-quote.js";
import type { SleepPort } from "./timer-edge.js";
import { observedResumeTokenToWrite } from "./resume-token-validation.js";
import { observeClaudeResumeLaunch, type ClaudeLaunchedProcess, type NativeProcessLister, type NativeRuntime } from "./native-process-lineage.js";
import { claudeBackgroundSessionIn, claudeBackgroundSessionMessage } from "./claude-background-session.js";
import { assessNativeResumeProbe } from "./native-resume-probe.js";
import { isResumeGoneCode, paneForegroundState, RESUME_SETTLE_MS, type PaneForegroundState, type PresentMemo } from "./resume-settle.js";
import { readStoredJsonObject } from "./stored-json.js";
import { registeredPaneOf } from "./binding-pane.js";
import { runnerTerminalEnded } from "./runner-terminal-ended.js";
import { boundedReadinessCode, boundedReadinessDetail, LAUNCH_LINE_PENDING, PANE_TAIL_NOT_STORED, paneTailQuote, redactPaneText } from "./launch-failure-report.js";
import { classifyLaunchFailurePane, formatLaunchFailureDiagnosis } from "./launch-failure-classification.js";
import type { LaunchLineObservation } from "./launch-line-observation.js";
import { startupTextId, messageId, type MessageId } from "./seat-messaging/ports.js";
import type { RigId } from "./rig-id.js";
import type { NodeId } from "./node-id.js";
import type { SessionName } from "./session-name.js";
import { captureLaunchOutput } from "./terminal/ports.js";

// Expanded startup text can put the current input marker above 50 scrollback lines.
const STARTUP_SUBMIT_CAPTURE_LINES = 200;
// Claude Code 2.1.289 has taken Enter on a large startup paste after the first look, while the composer
// still showed that paste collapsed. Only that transient is looked at again, 200 ms apart, up to this many
// times: about 5 s of waiting per send, plus capture time. Nothing is typed meanwhile.
const STARTUP_SUBMIT_SETTLE_LOOKS = 25;

/**
 * How long one piece of startup text may take to reach the seat's gate. Each waits for the last, and a gate records a text only when the agent takes
 * it, so this covers the first turn the text before it started. A guess until M7 is measured on real agents.
 */
export const STARTUP_TEXT_WAIT_MS: number = 5 * 60_000;
/** Inside that wait, how often the row is read, a pass is made under this startup's lease, and a staged paste is looked for. */
const STARTUP_TEXT_LOOK_MS = 500;
const STARTUP_TEXT_SENDER = "startup@system";

/** Pending context belongs to this occupant and is consumed before delivery starts. */
export type FreshStartupPending = "pending" | "not_pending" | "unreadable";

/** Tri-state (OF-51, review B3). `unreadable`: the newest startup event of the seat is damaged, so it cannot be said
 *  whether the saved context was delivered. Callers that PROMOTE a seat (context-monitor marks it ready) must not on
 *  `unreadable`; callers that CONTINUE a fresh delivery (canContinueFresh) must not either. */
export function readFreshStartupPending(events: RigEventLog, nodeId: NodeId, sessionId: string): FreshStartupPending {
  const row = events.nodeEventsNewestFirst(nodeId, ["node.startup_pending", "node.startup_ready", "node.startup_failed"], 1)[0];
  if (!row) return "not_pending";
  const event = readStoredJsonObject(row.payload);
  if (!event) return "unreadable";
  return event["type"] === "node.startup_failed" && event["sessionId"] === sessionId && event["freshContextPending"] === true ? "pending" : "not_pending";
}

/** Whether a fresh delivery is pending. An unreadable newest startup event is NOT pending (never replay an uncertain
 *  delivery); use `readFreshStartupPending` where the difference matters. */
export function hasPendingFreshStartup(events: RigEventLog, nodeId: NodeId, sessionId: string): boolean {
  return readFreshStartupPending(events, nodeId, sessionId) === "pending";
}

// -- Types --

export interface StartupInput {
  rigId: RigId;
  nodeId: NodeId;
  sessionId: string;
  binding: NodeBinding;
  adapter: RuntimeAdapter;
  plan: ProjectionPlan;
  resolvedStartupFiles: ResolvedStartupFile[];
  startupActions: StartupAction[];
  isRestore: boolean;
  /** Session name for harness launch (used as --name flag). */
  sessionName?: SessionName;
  /** Resume token for restore path. Mutually exclusive with forkSource. */
  resumeToken?: string | undefined;
  /** Runtime-native type for resumeToken (for example claude_id or codex_id). */
  resumeType?: string | undefined;
  /**
   * Fork-source for new-seat-from-prior-conversation path. Mutually
   * exclusive with resumeToken. v1: kind="native_id" only. The captured
   * post-fork token (returned by the adapter) is what gets persisted on
   * the new seat — the parent token is NEVER persisted.
   */
  forkSource?: ForkSource;
  /**
   * Rebuild-mode artifact set (operator-declared via
   * `session_source.mode: rebuild`). When set, the orchestrator merges
   * these artifacts into the post-launch delivery path, fresh-launches
   * the harness with NO `resumeToken` and NO `forkSource`, and records
   * `continuityOutcome: "rebuilt"` on the seat. NEVER paired with
   * `resumeToken` or `forkSource` — rebuild is a distinct creation path.
   */
  rebuildArtifacts?: ResolvedStartupFile[];
  /** Skip harness launch (legacy nodes that already resumed via old helpers). */
  skipHarnessLaunch?: boolean;
  /** Allow runtime adapter retry_fresh fallback when native resume data is stale. */
  allowFreshFallback?: boolean;
  /** Exact resume preserves saved context; its empty Claude plan must not disable activity hooks. */
  preserveStartupContext?: boolean;
  /** Continue the same fresh occupant after a prerequisite, without another harness launch. */
  continueFreshStartup?: boolean;
  /** Deliberate fresh replacement retains the seat’s durable destination obligations. */
  includeDurableObligations?: boolean;
  /** Readiness timeout in ms (defaults to runtime.readiness_timeout_seconds). */
  readinessTimeoutMs?: number;
  /**
   * OF-32: the caller saves the startup context itself, once its launch has produced an occupant (see
   * writeStartupContext). A fresh launch uses this so a launch that fails leaves the saved context, which
   * `--startup-from stored` and restore replay, exactly as it was.
   */
  deferStartupContextWrite?: boolean;
}

export interface StartupContextWriteInput {
  nodeId: NodeId;
  entries: ProjectionPlan["entries"];
  resolvedStartupFiles: ResolvedStartupFile[];
  startupActions: StartupAction[];
  runtime: string;
  provenance?: { name: string; version: string; hash: string };
}

export interface StartupContextWriter {
  record(input: StartupContextWriteInput): void;
}

/**
 * The four persisted columns of a node's startup context, exactly as the writer stores them. A caller that
 * hashes a context it is about to persist uses this, so its hash equals the one read back later.
 */
export function serializeStartupContext(
  entries: ProjectionPlan["entries"],
  resolvedStartupFiles: ResolvedStartupFile[],
  startupActions: StartupAction[],
): { projectionEntriesJson: string; resolvedFilesJson: string; startupActionsJson: string } {
  return {
    projectionEntriesJson: JSON.stringify(entries.map((e) => ({ category: e.category, effectiveId: e.effectiveId, sourceSpec: e.sourceSpec, sourcePath: e.sourcePath, resourcePath: e.resourcePath, absolutePath: e.absolutePath, resourceType: e.resourceType, mergeStrategy: e.mergeStrategy, target: e.target }))),
    resolvedFilesJson: JSON.stringify(resolvedStartupFiles),
    startupActionsJson: JSON.stringify(startupActions),
  };
}

interface StartupSendFailure { error: string }

/** The runtimes whose resume is held by the settle read and the pre-type guard (OF-161 Claude, OF-167 Codex). */
/** Does the pane say the resumed runtime's own "the requested session does not exist" (Claude's "No conversation found", Codex's "No saved session found")? */
function resumeMessageSaysMissing(runtime: NativeRuntime, paneContent: string): boolean {
  const probe = assessNativeResumeProbe({ runtime, paneCommand: null, paneContent });
  return probe.code === (runtime === "codex" ? "no_saved_session" : "no_conversation_found");
}

function nativeResumeRuntime(runtime: string): NativeRuntime | null {
  return runtime === "claude-code" || runtime === "codex" ? runtime : null;
}

type StartupDeliveryInput = StartupInput & {
  submissionWarnings: string[]; stagedSubmissionWarning?: string;
  warnings: string[];
  startupAttemptId: string; sendOrder: number; submissionDiagnostics: StartupSubmissionDiagnostic[];
  /** OF-161: set for a resumed Claude launch; every send first re-checks that the pane's foreground is not a shell. */
  guardShellForeground?: boolean;
  /** R5: the remembered "runtime is under the pane" answer, shared by this startup's guarded sends. */
  foregroundMemo?: PresentMemo;
  /** Which native runtime the guard watches (set with guardShellForeground). */
  guardRuntime?: NativeRuntime;
  /** Consecutive pre-type foreground reads that could not be made; two in a row stop the typing. */
  unreadableForegroundReads?: number;
  /** Claude only: whether the latest interactive send was observed submitted (a clear composer). */
  lastSubmissionConfirmed?: boolean;
  /** The occupant this startup is for. Null: no tenure, so no row can be bound to it, and the text keeps the paste. */
  occupantGeneration?: string | null;
  /** Why the text before this one never reached the gate. Each waits for the last, so what follows does not go, and does not spend the wait again. */
  pumpStopped?: string;
};

export type StartupResult = { warnings?: string[] } & (
  | { ok: true; startupStatus: "ready"; continuityOutcome: "resumed" | "fresh" | "forked" | "rebuilt"; submission?: { status: "unverified" | "staged"; reasons: string[]; warning?: string; diagnostics?: StartupSubmissionDiagnostic[] } }
  // `evidence` carries the last-N pane lines for `attention_required`
  // outcomes so restore-orchestrator's per-node mapping can populate
  // `attentionEvidence` on the RestoreNodeResult. Internal type only;
  // not persisted on the failure event.
  | { ok: false; startupStatus: "attention_required" | "failed"; errors: string[]; evidence?: string | undefined; recovery?: string; missingConversation?: true;
      /** workspaces-l6g3: the Claude background session the conversation is running in, when that is why the resume was refused. */
      backgroundSession?: string;
      /** workspaces-o9o.3: the pane's last lines (redacted), TRANSIENT: callers show it and never store it. `errors` (which
       *  node.startup_failed persists) carries fixed text and bounded classifications, never a pane quote. */
      paneTail?: string });

/** What starting a seat's agent asks of the terminal: what the transport asks, and whether the session lives. */
export type StartupTerminal = SessionTransportTerminal & Pick<SessionLifecycle, "hasSession">;

interface StartupOrchestratorDeps {
  clock: import("./time-values.js").Clock;
  monotonicClock: import("./monotonic-clock.js").MonotonicClock;
  personaLaunchWriter?: import("./persona-release-drift.js").PersonaLaunchWriter | undefined;
  personaDeliveryEvidence?: import("./persona-release-drift.js").PersonaDeliveryEvidence | undefined;
  startupContext: StartupContextWriter;
  /** Generation-scoped launch evidence, on this orchestrator's connection. */
  launchObservations: AppliedLaunchObservationWriter;
  /** The seat's native permission decisions (workspaces-pocg.15.4): handed in, never built from a database handle in the domain. */
  nativePermissions: NativePermissionStore;
  /** The rig repository (workspaces-yn3o.2): handed in on the same connection, never built from a database handle in the domain. */
  rigRepo: RigRepository;
  /** Composed transport handed in from the edge (workspaces-985z slice G2), never constructed inside the domain. */
  sessionTransport: SessionTransport;
  sessionRecords: SessionRecords;
  seatWriter: SeatWriter;
  startupFailureRecorder: StartupFailureRecorder;
  eventBus: EventBus;
  tmuxAdapter: StartupTerminal;
  /** Which terminal host the daemon runs on (the HostEnvironment startup.ts builds). */
  host: Pick<HostEnvironment, "hostKind">;
  /** Read file content for concrete-hint resolution. */
  readFile?: ((path: string) => string) | undefined;
  /** workspaces-c2w: the shared guarded file reader a startup file flagged `guardedRead` (the rig culture overlay) is read through.
   *  Required: production passes adapters/node-guarded-file-reader.ts nodeGuardedReadOps. */
  guardedRead: GuardedReadOps;
  /** Sleep between paste and submit for tmux-driven TUIs. */
  /** Injectable sleep seam (workspaces-h0tmy, F219): every delay including waitForReady routes through this port. */
  sleep: SleepPort;
  readinessSettings?: SettingsReader | undefined;
  readinessWarning?: ReadinessWarningSink | undefined;
  /** Process observation for a Claude resume launch's own record of its process (#1077). */
  listProcesses?: NativeProcessLister | undefined;
  /** workspaces-sgoa: whether a seat's launch line is still pending in its shell (the host implements it). Absent: never told. */
  launchLines?: LaunchLineObservation | undefined;
  /** How long one text may take to reach the seat's gate (tests shorten it). */
  startupTextWaitMs?: number;
  /** workspaces-siv6.5: read-only activity-hook port used to catch resumed seats with generation_mismatch before marking ready. */
  activityStore?: SeatActivityReadPort | undefined;
}

/**
 * Drives one node from projected resources to startup_status: ready.
 *
 * Sequence (NS-T05):
 * 1. Mark pending, emit node.startup_pending
 * 2. Project resources (filesystem)
 * 3. Deliver pre-launch files (guidance_merge, skill_install → filesystem)
 * 4. Launch harness via adapter.launchHarness()
 * 5. Wait for harness ready (retry with exponential backoff, configurable timeout)
 * 6. For fresh sessions, inject the built-in identity anchor as the first prompt
 *    and deliver remaining post-launch files (send_text → TUI)
 * 7. Execute after_files actions
 * 8. Execute after_ready actions
 * 9. Persist startup context + resume token
 * 10. Mark ready, emit node.startup_ready
 *
 * Failure leaves startup_status: failed, node visible.
 * The caller creates session + binding first via NodeLauncher,
 * then calls startNode() with the full startup payload.
 */
export class StartupOrchestrator {
  private readonly monotonicClock: import("./monotonic-clock.js").MonotonicClock;
  private readonly clock: import("./time-values.js").Clock;
  private readonly personaLaunchWriter: StartupOrchestratorDeps["personaLaunchWriter"];
  private readonly personaDeliveryEvidence: StartupOrchestratorDeps["personaDeliveryEvidence"];
  private readonly startupContext: StartupContextWriter;
  private readonly nativePermissions: NativePermissionStore;
  private sessionRecords: SessionRecords;
  private readonly seatWriter: SeatWriter;
  private readonly startupFailureRecorder: StartupFailureRecorder;
  private eventBus: EventBus;
  private tmuxAdapter: StartupTerminal;
  private sleep: SleepPort;
  private appliedLaunchStore: AppliedLaunchObservationWriter;
  private readonly rigRepo: RigRepository;
  /** Sessions whose startup must end as attention_required because typing was stopped on an unreadable pane. */
  private guardAttention: Map<string, string> = new Map();
  private sessionTransport: SessionTransport;
  private readinessSettings: SettingsReader;
  private readinessWarning: ReadinessWarningSink | undefined;
  private listProcesses: NativeProcessLister | undefined;
  private readonly launchLines: LaunchLineObservation | undefined;
  private startupTextWaitMs: number;
  private readonly activityStore: SeatActivityReadPort | undefined;

  constructor(deps: StartupOrchestratorDeps) {
    this.clock = deps.clock;
    this.monotonicClock = deps.monotonicClock;
    this.personaLaunchWriter = deps.personaLaunchWriter;
    this.personaDeliveryEvidence = deps.personaDeliveryEvidence;
    this.startupContext = deps.startupContext;
    this.nativePermissions = deps.nativePermissions;
    this.rigRepo = deps.rigRepo;
    this.sessionRecords = deps.sessionRecords;
    this.seatWriter = deps.seatWriter;
    this.startupFailureRecorder = deps.startupFailureRecorder;
    this.eventBus = deps.eventBus;
    this.tmuxAdapter = deps.tmuxAdapter;
    this.readFile = deps.readFile ?? (() => "");
    this.guardedRead = deps.guardedRead;
    this.sleep = deps.sleep;
    this.readinessSettings = deps.readinessSettings ?? DEFAULT_SETTINGS;
    this.readinessWarning = deps.readinessWarning;
    this.listProcesses = deps.listProcesses;
    this.launchLines = deps.launchLines;
    this.startupTextWaitMs = deps.startupTextWaitMs ?? STARTUP_TEXT_WAIT_MS;
    this.appliedLaunchStore = deps.launchObservations;
    this.sessionTransport = deps.sessionTransport;
    this.activityStore = deps.activityStore;
  }

  /** Attach runtime-dispatched pane composer parsers to the orchestrator's internal transport after adapter assembly. */
  attachPaneComposerParsers(parsers: RuntimePaneComposerParsers): void {
    this.sessionTransport.attachPaneComposerParsers(parsers);
  }

  private readFile: (path: string) => string;
  private readonly guardedRead: GuardedReadOps;

  /** The process this Claude resume launch started, as the launch itself observes it (#1077): the one
   *  the adapter's readiness check pinned first, else one observed now. A rotation its hook later
   *  reports counts only for this process; unobserved, none counts. */
  private async recordClaudeResumeLaunch(sessionId: string, target: string | null | undefined, token: string,
    pinned: ClaudeLaunchedProcess | undefined): Promise<void> {
    try {
      if (pinned) {
        this.sessionRecords.recordResumeLaunchProcess(sessionId, token, pinned);
        return;
      }
      if (!target) return;
      const launched = await observeClaudeResumeLaunch({ target, tmux: this.tmuxAdapter, listProcesses: this.listProcesses, token });
      if (launched) this.sessionRecords.recordResumeLaunchProcess(sessionId, token, launched);
    } catch { /* best-effort: without it a rotation stays unproved, as before */ }
  }

  async startNode(input: StartupInput): Promise<StartupResult> {
    const warnings: string[] = [];
    // Nothing queued lands between two pieces of startup text, or ahead of the first. Taken before the lease, and on every path: a restore already holds its lease.
    const seat = input.binding.tmuxSession;
    const release = seat ? this.tmuxAdapter.messageHandOff?.holdContentLane(seat) : undefined;
    try {
      const result = await this.startNodeWithWarnings(input, warnings);
      return { ...result, ...(warnings.length ? { warnings: [...new Set(warnings)] } : {}) };
    } finally {
      release?.();
    }
  }

  private async startNodeWithWarnings(input: StartupInput, warnings: string[]): Promise<StartupResult> {
    const guard = this.tmuxAdapter.deliveryGuard;
    if (guard && !guard.ownsLifecycle(input.nodeId)) {
      return guard.lifecycle([input.nodeId], () => this.startNodeWithWarnings(input, warnings));
    }
    try {
      input = { ...input, binding: this.nativePermissions.apply(input.binding, input.adapter.runtime) };
    } catch (error) {
      return this.fail(input, "failed", [`Permission selection: ${(error as Error).message}`]);
    }
    // #25: launch, restore replay, relaunch, continue and added members deliver
    // guidance through here, so the rig's managed-block destination is bound once
    // for the adapter (seat-handover-service.ts binds the same destinations for
    // handover successor projection — workspaces-950p).
    const rigRepo = this.rigRepo;
    input = { ...input, binding: { ...input.binding, nonInterruptive: rigRepo.getRigNonInterruptive(input.rigId) } };
    const claudeManagedBlockFile = rigRepo.getRigClaudeManagedBlockFile(input.rigId);
    const codexManagedBlockDestination = rigRepo.getRigManagedBlockDestination(input.rigId, "codex");
    const piManagedBlockDestination = rigRepo.getRigManagedBlockDestination(input.rigId, "pi");
    if (claudeManagedBlockFile || codexManagedBlockDestination || piManagedBlockDestination) {
      input = {
        ...input,
        binding: {
          ...input.binding,
          ...(claudeManagedBlockFile ? { claudeManagedBlockFile } : {}),
          ...(codexManagedBlockDestination ? { codexManagedBlockDestination } : {}),
          ...(piManagedBlockDestination ? { piManagedBlockDestination } : {}),
        },
      };
    }
    this.guardAttention.delete(input.sessionId);
    const deliveryInput: StartupDeliveryInput = { ...input, warnings, submissionWarnings: [], startupAttemptId: randomUUID(), sendOrder: 0, submissionDiagnostics: [] };
    const errors: string[] = [];
    // A runtime that withholds startup content gets no session-identity prompt, no restore preload, no proof challenge
    // and no startup action, on a first launch, a restore replay or a continued fresh start alike. Files go to the
    // adapter, which delivers nothing and says so. What was withheld is said once, never silently dropped.
    const withholdStartup = adapterStartupContent(input.adapter) === "withhold";
    if (withholdStartup) {
      const actions = input.startupActions.filter((action) => action.type !== "startup_proof").length;
      if (actions > 0) warnings.push(`${input.sessionName ?? input.nodeId}: ${String(actions)} startup action${actions === 1 ? " was" : "s were"} withheld; OpenRig delivers no startup content to a ${input.adapter.runtime} agent`);
    }
    let continuityOutcome: "resumed" | "fresh" | "forked" | "rebuilt" = input.resumeToken
      ? "resumed"
      : input.forkSource
        ? "forked"
        : input.rebuildArtifacts && input.rebuildArtifacts.length > 0
          ? "rebuilt"
          : "fresh";
    let appliedLaunch: AppliedLaunchObservation | undefined;
    const launchGeneration = this.sessionRecords.currentTenureOf(input.nodeId)?.generationUuid;
    deliveryInput.occupantGeneration = launchGeneration ?? null;
    const deliveredPersonas: { absolutePath: string; realPath: string; digest: string }[] = [];
    const deliveredRoles: string[] = [];
    let roleEvidenceComplete = true;
    let personaNonce: string | null = null;
    try { personaNonce = this.personaLaunchWriter?.nonceForSession(input.nodeId, input.sessionId) ?? null; }
    catch (error) { console.error(`[openrig] persona launch identity unavailable: ${error instanceof Error ? error.message : String(error)}`); }

    // 1. Mark pending
    const seat = this.seatIdFor(input);
    const pendingWritten = seatWriteAllowsEvent(this.seatWriter.markStartup(seat, "pending"), "attempt");
    const context = input.isRestore ? "restore" : "fresh_start";
    let startupProof: StartupProofSelection;
    try {
      startupProof = resolveStartupProof(input.startupActions, context);
    } catch (err) {
      return this.fail(input, "failed", [`Startup proof selection: ${(err as Error).message}`]);
    }
    if (pendingWritten) this.eventBus.emit({ type: "node.startup_pending", rigId: input.rigId, nodeId: input.nodeId, startupProof });

    // 2. Project resources. A contained Claude resume has an intentionally empty
    // replay plan, not a newly selected profile with activity hooks removed.
    // RestoreOrchestrator already reconciled the saved activity selection before
    // native resume. Fresh launches still project empty plans to support removal.
    let projectionResult: ProjectionResult;
    if (!(input.preserveStartupContext && input.adapter.runtime === "claude-code" && input.plan.entries.length === 0)) try {
      projectionResult = await input.adapter.project(input.plan, input.binding);
      warnings.push(...(projectionResult.warnings ?? []));
      if (projectionResult.failed.length > 0) {
        for (const f of projectionResult.failed) {
          errors.push(`Projection failed for ${f.effectiveId}: ${f.error}`);
        }
        return this.fail(input, "failed", errors);
      }
    } catch (err) {
      errors.push(`Projection error: ${(err as Error).message}`);
      return this.fail(input, "failed", errors);
    }

    // 3. Partition startup files by concrete hint: pre-launch (filesystem) vs post-launch (TUI)
    // Note: new file-building paths (NS-T05+) emit only concrete hints. The auto fallback
    // is compatibility-only for pre-NS-T05 persisted startup contexts in node_startup_context.
    //
    // Rebuild-mode artifacts (when set) are merged in front of resolvedStartupFiles
    // so the operator's trust-precedence ordering is preserved when the post-launch
    // delivery loop walks the array. Rebuild artifacts are tagged
    // appliesOn: ["fresh_start"] by the resolver, which matches the rebuild context.
    const sourceFiles = input.rebuildArtifacts && input.rebuildArtifacts.length > 0
      ? [...input.rebuildArtifacts, ...input.resolvedStartupFiles]
      : input.resolvedStartupFiles;
    const applicableFiles = sourceFiles.filter((f) => f.appliesOn.includes(context));
    const partition = partitionStartupFiles(applicableFiles, (file) => this.safeReadStartupFile(file));
    const preLaunchFiles = partition.preLaunch;
    let postLaunchFiles = partition.postLaunch;

    // 4. Deliver pre-launch files (filesystem: guidance_merge, skill_install)
    // Always call even with empty list so adapters can provision runtime-specific config (e.g. context collectors)
    try {
      const { result: deliveryResult } = await deliverStartupWithRoleEvidence(input.adapter, preLaunchFiles, input.binding);
      deliveredPersonas.push(...(deliveryResult.deliveredFiles ?? []));
      deliveredRoles.push(...(deliveryResult.deliveredRoleFiles ?? []));
      roleEvidenceComplete &&= deliveryResult.deliveredRoleFiles !== undefined;
      warnings.push(...(deliveryResult.warnings ?? []));
      if (deliveryResult.failed.length > 0) {
        for (const f of deliveryResult.failed) {
          errors.push(`Pre-launch file delivery failed: ${f.path}: ${f.error}`);
        }
        return this.fail(input, "failed", errors);
      }
    } catch (err) {
      errors.push(`Pre-launch delivery error: ${(err as Error).message}`);
      return this.fail(input, "failed", errors);
    }

    // 7. Persist startup context for restore replay
    if (!input.preserveStartupContext && !input.deferStartupContextWrite) try {
      this.startupContext.record({
        nodeId: input.nodeId, entries: input.plan.entries, resolvedStartupFiles: input.resolvedStartupFiles,
        startupActions: input.startupActions, runtime: input.adapter.runtime,
      });
    } catch (error) {
      return this.fail(input, "failed", [`Startup context persistence failed: ${String(error)}`]);
    }

    // workspaces-mo3k: every harness launch replaces the node's occupant, so it writes the node's continuity before the harness
    // starts (the occupant's first hook can land before launchHarness returns). A fork records 'forked' then, which sl1's fork-only
    // rule reads, so its hook never takes its parent's id; a fork whose marker cannot be written is not launched, and a fork that
    // fails keeps it, since its process may still run (verify-qa2 F1: a first fork through RigSpecInstantiator had none). Any
    // other launch clears the previous occupant's value (a fork's 'forked' above all) and records its own once ready, below.
    const forkLaunch = continuityOutcome === "forked";
    const rewritesContinuity = !input.skipHarnessLaunch && !forkLaunch;
    if (!input.skipHarnessLaunch && forkLaunch) {
      try {
        rigRepo.recordNodeContinuityOutcome(input.nodeId, "forked");
      } catch (error) {
        return this.fail(input, "failed", [`Fork launch refused: the node could not be marked forked, so its hook could take its parent's id: ${String(error)}`]);
      }
    }
    if (rewritesContinuity) {
      try {
        rigRepo.recordNodeContinuityOutcome(input.nodeId, null);
      } catch (error) {
        warnings.push(`${input.sessionName ?? input.nodeId}: the previous occupant's continuity outcome was not cleared: ${String(error)}`);
      }
    }

    // 5. Launch harness (unless skipped for legacy nodes)
    if (!input.skipHarnessLaunch) {
      try {
        let launchResumeToken = input.resumeToken;
        let attemptedFreshFallback = false;

        for (;;) {
          if (input.adapter.runtime === "claude-code") {
            // Before the launch: Claude's SessionStart hook can land before launchHarness returns.
            try {
              this.sessionRecords.recordResumeLaunch(input.sessionId, launchResumeToken ?? null);
            } catch { /* best-effort: without it a rotation stays unproved, as before */ }
          }
          // workspaces-o9o.123 / workspaces-q0ygw.5: a launch that continues a conversation (resume or fork of a native id) runs in
          // that conversation's recorded Code Mode; a fresh one (including the fallback below) in the seat's declaration.
          const forkingId = input.forkSource && !launchResumeToken && input.forkSource.kind === "native_id" ? input.forkSource.value : undefined;
          const continuedConversation = launchResumeToken ?? forkingId;
          const runtimeSupportsCodeMode = supportsCodeMode(input.adapter.runtime);
          const codeMode = !runtimeSupportsCodeMode
            ? false
            : continuedConversation
              ? this.sessionRecords.conversationCodeModeOf(continuedConversation, input.sessionId)
              : resolveEffectiveCodeMode({
                  runtime: input.adapter.runtime,
                  declared: input.binding.codeMode ?? rigRepo.getNodeCodeModeDeclaration(input.nodeId) ?? undefined,
                  remoteControl: input.binding.remoteControl ?? rigRepo.getNodeClaudeRetainedFields(input.nodeId).remoteControl,
                  claudeConfigDir: rigRepo.getNodeClaudeConfigDir(input.nodeId),
                  rigName: rigRepo.getRig(input.rigId)?.rig.name,
                });
          // workspaces-2cmxa: an explicit opt-out is pinned off, never left to a runtime's default-on code mode.
          const codeModePin = runtimeSupportsCodeMode
            ? resolveCodeModeLaunchPin({ runs: codeMode, declared: rigRepo.getNodeCodeModeDeclaration(input.nodeId) })
            : undefined;
          const launchResult = await input.adapter.launchHarness(applyCodeModeToLaunch(input.binding, codeModePin), {
            name: input.sessionName ?? input.binding.tmuxSession ?? "",
            resumeToken: launchResumeToken,
            ...(launchResumeToken && input.adapter.runtime === "claude-code" ? { readinessTimeoutMs: resolveReadinessTimeoutMs(input.readinessTimeoutMs, this.readinessSettings, this.readinessWarning) } : {}),
            ...(input.forkSource && !launchResumeToken ? { forkSource: input.forkSource } : {}),
          });
          if (launchResult.ok) {
            if (runtimeSupportsCodeMode) this.sessionRecords.recordCodeMode(input.sessionId, codeMode);
            appliedLaunch = launchResult.appliedLaunch;
            if (input.adapter.runtime === "claude-code" && launchResumeToken?.trim()) {
              await this.recordClaudeResumeLaunch(input.sessionId, registeredPaneOf(input.binding) ?? input.binding.tmuxSession, launchResumeToken.trim(), launchResult.launchedProcess);
            }
            const notice = nonInterruptiveNotice(input.adapter.runtime, input.binding);
            if (notice) warnings.push(`${input.sessionName ?? input.nodeId}: ${notice}`);
            // workspaces-o9o.123: what the launch did not do but the operator should see (a Code Mode answer not written).
            for (const warning of launchResult.warnings ?? []) warnings.push(`${input.sessionName ?? input.nodeId}: ${warning}`);
            // OF-75: a token the adapter reports is checked against the runtime's format before it is stored.
            const normalizedResumeToken = launchResult.resumeToken
              ? observedResumeTokenToWrite(input.adapter.runtime, launchResult.resumeToken)
              : null;
            if (normalizedResumeToken) {
              // workspaces-dnec (verify-qa2 F2): the seat still starts, but a token the registry did not record is said in the
              // result's warnings (seats named, never the token): a later restore cannot resume this conversation until it is.
              const seat = input.sessionName ?? input.nodeId;
              try {
                const write = this.sessionRecords.writeResumeToken(input.sessionId, launchResult.resumeType ?? "", normalizedResumeToken, "scrape");
                if (resumeTokenNotRecorded(write)) warnings.push(`${seat}: the resume token was not recorded: ${describeResumeTokenRefusal(write)}.`);
              } catch (err) {
                warnings.push(`${seat}: the resume token was not recorded: ${err instanceof Error ? err.message : String(err)}.`);
              }
            }
            break;
          }

          const shouldRetryFresh =
            !!launchResumeToken
            && input.allowFreshFallback !== false
            && launchResult.recovery === "retry_fresh"
            && !attemptedFreshFallback;

          if (shouldRetryFresh) {
            launchResumeToken = undefined;
            continuityOutcome = "fresh";
            attemptedFreshFallback = true;
            continue;
          }

          // Pod-aware Codex auth-refusal (probe → verifyResumeLaunch →
          // recovery: "attention_required"). Surface as attention_required
          // startup_status with evidence so restore-orchestrator's per-node
          // mapping at lines 867-877 can return RestoreNodeResult with
          // status: "attention_required" + attentionEvidence (mirroring the
          // legacy mapping at :725-735).
          if (launchResult.recovery === "attention_required") {
            // workspaces-vf4pb.1 (F003): record the launched conversation's actual Code Mode even when
            // paused on a native gate so reconciliation and drift never misread a standard resume as Code Mode.
            if (runtimeSupportsCodeMode) this.sessionRecords.recordCodeMode(input.sessionId, codeMode);
            // Preserve the attempted lineage for later no-input reconciliation,
            // but do not certify it: attention also covers runner exits/timeouts.
            // retry_fresh already cleared launchResumeToken; ordinary failures
            // skip this branch.
            const normalizedResumeToken = launchResumeToken?.trim();
            const normalizedResumeType = input.resumeType?.trim();
            if (normalizedResumeToken && normalizedResumeType) {
              try {
                this.sessionRecords.recordResumeAttempt(
                  input.sessionId,
                  normalizedResumeType,
                  normalizedResumeToken,
                );
              } catch { /* best-effort */ }
            }
            // The launch is retained for reconciliation; record its process as it does when ready.
            if (input.adapter.runtime === "claude-code" && normalizedResumeToken) {
              await this.recordClaudeResumeLaunch(input.sessionId, registeredPaneOf(input.binding) ?? input.binding.tmuxSession, normalizedResumeToken, launchResult.launchedProcess);
            }
            // workspaces-sgoa (verify-qa F1): a runner's own readiness timeout (Pi's) lands here, not in the readiness wait below.
            const pending = await this.launchLinePending(input.binding.tmuxSession);
            errors.push(`Harness launch requires attention: ${launchResult.error}${pending ? `; ${LAUNCH_LINE_PENDING}` : ""}`);
            // isRestore selects context, not native continuity: pod-aware exact
            // resume also uses false. Only an actual fresh launch may re-prime.
            return this.fail(input, "attention_required", errors, launchResult.evidence, continuityOutcome === "fresh", undefined, false, launchResult.paneTail,
              continuityOutcome === "fresh" && await this.terminalGone(input.binding));
          }

          errors.push(`Harness launch failed: ${launchResult.error}`);
          return this.fail(input, "failed", errors, undefined, false, launchResult.recovery, launchResult.missingConversation === true, launchResult.paneTail);
        }
      } catch (err) {
        errors.push(`Harness launch error: ${(err as Error).message}`);
        return this.fail(input, "failed", errors);
      }
    }

    // A successful new lean launch replaces the occupant's proof boundary even
    // if readiness later fails. Failed launches and resume/adopt retain history.
    const isFreshLaunch = continuityOutcome === "fresh" && (!input.skipHarnessLaunch || input.continueFreshStartup === true);
    const shouldChallenge = isFreshLaunch && !withholdStartup
      && input.adapter.runtime !== "terminal" && startupProof.mode === "authenticated";
    if (isFreshLaunch && !shouldChallenge) {
      this.eventBus.emit({
        type: "node.startup_proof_skipped", rigId: input.rigId, nodeId: input.nodeId,
        reason: withholdStartup ? "startup_content_withheld" : input.adapter.runtime === "terminal" ? "terminal" : "not_selected",
      });
    }

    // 6. Wait for harness readiness within the configured launch window.
    try {
      const readinessTimeoutMs = resolveReadinessTimeoutMs(input.readinessTimeoutMs, this.readinessSettings, this.readinessWarning);
      const readiness = await this.waitForReady(input.adapter, input.binding, readinessTimeoutMs);
      if (!readiness.ready) {
        if (isAttentionRequiredReadinessCode(readiness.code)) {
          errors.push(`Startup requires attention: ${readiness.reason ?? "unknown"}`);
          return this.fail(input, "attention_required", errors, undefined, isFreshLaunch, undefined, false, undefined, isFreshLaunch && await this.terminalGone(input.binding));
        }
        if (readiness.code === "runner_exited") {
          const content = await this.paneContent(input.binding.tmuxSession);
          const diagnosis = classifyLaunchFailurePane(input.adapter.runtime, content);
          errors.push(`Runtime exited at start and its terminal ended${boundedReadinessDetail(readiness.code, readiness.reason)}${PANE_TAIL_NOT_STORED} [check=runner_exited code=runner_exited]${formatLaunchFailureDiagnosis(diagnosis)}`);
          return this.fail(input, "failed", errors, undefined, false, undefined, false, paneTailQuote(content) || undefined);
        }
        // The persisted error contains only fixed text, a bounded readiness code, and any fixed classified cause; the pane tail is response-only.
        const content = await this.paneContent(input.binding.tmuxSession);
        const diagnosis = classifyLaunchFailurePane(input.adapter.runtime, content);
        // workspaces-sgoa: the launch's staged script still there means its shell had not run the typed line yet.
        const pending = await this.launchLinePending(input.binding.tmuxSession);
        errors.push(`Readiness timeout after ${String(readinessTimeoutMs / 1000)}s — harness did not become interactive${boundedReadinessDetail(readiness.code, readiness.reason)}${pending ? `; ${LAUNCH_LINE_PENDING}` : ""}${PANE_TAIL_NOT_STORED} [check=readiness_timeout code=${boundedReadinessCode(readiness.code)}]${formatLaunchFailureDiagnosis(diagnosis)}`);
        return this.fail(input, "failed", errors, undefined, false, undefined, false, paneTailQuote(content) || undefined);
      }
    } catch (err) {
      errors.push(`Readiness check error: ${(err as Error).message}`);
      return this.fail(input, "failed", errors);
    }

    // OF-161 / OF-167: a resume is held only if the runtime is still in the foreground after it has had time to exit.
    // Nothing is typed into the pane before this, so a pane that fell back to its shell never receives startup content.
    const resumedRuntime = nativeResumeRuntime(input.adapter.runtime);
    if (!input.skipHarnessLaunch && resumedRuntime && continuityOutcome === "resumed" && input.resumeToken) {
      try {
        await this.sleep(RESUME_SETTLE_MS);
        const held = await input.adapter.checkReady(input.binding);
        if (!held.ready) {
          if (await runnerTerminalEnded(this.tmuxAdapter, input.binding.tmuxSession ?? "")) {
            // OF-200: on hc the resumed runtime took its terminal with it when it exited inside the settle window: positive evidence, as the surviving
            // shell with no runtime under it was before. Nothing is typed into a seat that has no terminal.
            const native = await this.paneTail(input.binding.tmuxSession);
            const who = resumedRuntime === "codex" ? "Codex" : "Claude";
            // OF-205 (c): when what the finished terminal left says the runtime's own "not found" (the finished record stays readable), the conversation is
            // missing and restore rolls the seat back to zero session, as the legacy settle (settleResume) reports it; any other end stays a plain failure.
            const endedContent = await this.paneContent(input.binding.tmuxSession);
            const missing = resumeMessageSaysMissing(resumedRuntime, endedContent);
            // workspaces-l6g3: a conversation that runs in a Claude background session is refused by name; it exists, so it is not "missing".
            const background = resumedRuntime === "claude-code" ? claudeBackgroundSessionIn(endedContent) : null;
            if (background) {
              errors.push(claudeBackgroundSessionMessage(background, this.relaunchFor(input)));
              return this.fail(input, "failed", errors, native || undefined, false, undefined, false, undefined, false, background);
            }
            errors.push(`${who} resume failed: the resumed ${who} exited right after it launched and its terminal ended with it${native ? ` — ${native}` : ""}`);
            return this.fail(input, "failed", errors, native || undefined, false, "retry_fresh", missing);
          }
          if (held.code !== undefined && isResumeGoneCode(resumedRuntime, held.code)) {
            // The phrase also appears in a healthy resumed pane whose repainted history mentions it, so it counts only
            // when the foreground is a shell with no process of the runtime under the pane. An unreadable pane proves
            // nothing: say so, and count it as the first strike toward the two-in-a-row limit on typing (R3).
            const state = await this.foregroundState(input.binding, resumedRuntime);
            if (state === "unreadable") {
              deliveryInput.unreadableForegroundReads = 1;
              warnings.push(`${input.sessionName ?? input.nodeId}: the resumed ${resumedRuntime === "codex" ? "Codex" : "Claude"}'s pane foreground could not be read at the settle check (${held.code}); the resume was not failed`);
            } else if (state === "gone") {
              const native = await this.paneTail(input.binding.tmuxSession);
              const missing = held.code !== "returned_to_shell";
              const who = resumedRuntime === "codex" ? "Codex" : "Claude";
              errors.push(`${who} resume failed: ${missing ? `no ${resumedRuntime === "codex" ? "saved session" : "conversation"} found for the requested session` : `the pane returned to its shell instead of staying in ${who}`}${native ? ` (pane output: ${native})` : ""}`);
              return this.fail(input, "failed", errors, native || undefined, false, "retry_fresh", missing);
            }
          } else if (isAttentionRequiredReadinessCode(held.code)) {
            errors.push(`Startup requires attention: ${held.reason ?? "unknown"}`);
            return this.fail(input, "attention_required", errors, undefined, false);
          }
        }
      } catch (err) {
        // An unreadable pane is not a positive failure; the resume stays as launch verified it. It is the first
        // strike toward the typing limit all the same.
        deliveryInput.unreadableForegroundReads = 1;
        warnings.push(`${input.sessionName ?? input.nodeId}: the resumed ${resumedRuntime === "codex" ? "Codex" : "Claude"} could not be re-checked after launch: ${(err as Error).message}`);
      }
    }

    deliveryInput.guardShellForeground = !input.skipHarnessLaunch && resumedRuntime !== null && continuityOutcome === "resumed";
    if (deliveryInput.guardShellForeground && resumedRuntime) { deliveryInput.guardRuntime = resumedRuntime; deliveryInput.foregroundMemo = {}; }

    // The adapter returned the exact enforcing value it inserted, and readiness
    // proved this managed launch became live. Persistence is deliberately
    // best-effort: observation failure yields UNKNOWN, never a failed launch.
    if (appliedLaunch && launchGeneration) {
      this.appliedLaunchStore.recordGeneration(launchGeneration, appliedLaunch);
    }

    // Issue selected proof only once the runtime can receive its prompt.
    // Persist ground truth BEFORE delivering any proof prompt.
    const identityAction = withholdStartup ? null : this.extractSessionIdentityAction(input.startupActions, context);
    const challenge = shouldChallenge
      ? issueStartupChallenge(this.eventBus, {
          rigId: input.rigId,
          nodeId: input.nodeId,
          contractSource: JSON.stringify(input.resolvedStartupFiles),
        })
      : null;

    // A selected proof still works without a session_identity action: deliver
    // its standalone prompt after the post-launch contract files below.
    const consumedActions: Set<StartupAction> = new Set();
    let challengeOnlyPrompt: string | null = null;
    if (continuityOutcome === "fresh" && identityAction) {
      const initialPrompt = await this.deliverInitialSessionPrompt(deliveryInput, identityAction, postLaunchFiles, challenge?.promptBlock ?? null, input.includeDurableObligations);
      if (!initialPrompt.ok) {
        errors.push(initialPrompt.error);
        // workspaces-keq00: a dialog holding the pane refuses the identity prompt; quote the pane (response only, as o9o.3) so the dialog is named.
        return this.fail(input, "failed", errors, undefined, false, undefined, false, (await this.paneTail(input.binding.tmuxSession)) || undefined);
      }
      // A role bundled into the identity prompt bypasses adapter byte evidence.
      // Its successful delivery therefore cannot establish a unique known persona.
      if (postLaunchFiles.some((file) => file.orientation === "role" && !initialPrompt.remainingFiles.includes(file))) roleEvidenceComplete = false;
      postLaunchFiles = initialPrompt.remainingFiles;
      if (challenge) await this.sendProofInstruction(deliveryInput);
    } else if (challenge) {
      challengeOnlyPrompt = challenge.promptBlock;
    }

    // OPR.0.4.7.17 restore-order-correction (qitem-e99624f7). On a resumed
    // restore the work-triggering guidance/role.md is delivered as a post-launch
    // send_text file (step 7 below) and starts the seat's first turn at once. An
    // after_ready send_text "BEFORE you do anything else, load skills" preload
    // delivered later (step 9) therefore lands AFTER work has begun — the locked
    // action-before-work contract fails. Fix CAUSALLY, not by widening the send
    // delay: on restore, bundle the applicable after_ready send_text preload
    // action(s) IN FRONT of the first send_text post-launch file and deliver them
    // as the single leading turn — the restore analogue of the fresh
    // deliverInitialSessionPrompt identity+role.md bundle. Sequencing (not
    // timing) guarantees the preload precedes the role-triggered work turn; the
    // bundled actions are marked consumed so step 9 does not re-send them.
    if (continuityOutcome !== "fresh" && !withholdStartup) {
      const preloadActions = input.startupActions.filter(
        (a) =>
          !isSessionIdentityAction(a) &&
          a.type === "send_text" &&
          a.phase === "after_ready" &&
          a.appliesOn.includes(context) &&
          !(input.isRestore && !a.idempotent),
      );
      if (preloadActions.length > 0) {
        const preload = await this.deliverRestorePreloadPrompt(deliveryInput, preloadActions, postLaunchFiles);
        if (!preload.ok) {
          errors.push(preload.error);
          return this.fail(input, "failed", errors);
        }
        postLaunchFiles = preload.remainingFiles;
        for (const a of preloadActions) consumedActions.add(a);
      }
    }

    // 7. Deliver post-launch files (send_text → TUI, now that harness is ready)
    if (postLaunchFiles.length > 0) {
      try {
        // Keep reads/provisioning and required/optional errors in the adapter. Every runtime's
        // already-partitioned interactive files use the same send as startup actions.
        const checkedSend = async (content: string) => {
          const failure = await this.sendInteractiveText(deliveryInput, content, "post_launch_file");
          if (failure) throw new Error(failure.error);
        };
        const { result: deliveryResult } = await deliverStartupWithRoleEvidence(input.adapter, postLaunchFiles, input.binding, checkedSend);
        deliveredPersonas.push(...(deliveryResult.deliveredFiles ?? []));
        deliveredRoles.push(...(deliveryResult.deliveredRoleFiles ?? []));
        roleEvidenceComplete &&= deliveryResult.deliveredRoleFiles !== undefined;
        warnings.push(...(deliveryResult.warnings ?? []));
        // R4: the adapter turns an optional file's failed send into a warning. A stop that send recorded was swallowed
        // with it, so it must not convert a later, unrelated failure of this run into attention_required.
        if (deliveryResult.failed.length === 0) this.guardAttention.delete(input.sessionId);
        if (deliveryResult.failed.length > 0) {
          for (const f of deliveryResult.failed) {
            errors.push(`Post-launch file delivery failed: ${f.path}: ${f.error}`);
          }
          return this.fail(deliveryInput, "failed", errors);
        }
      } catch (err) {
        errors.push(`Post-launch delivery error: ${(err as Error).message}`);
        return this.fail(deliveryInput, "failed", errors);
      }
    }

    // Challenge-only delivery remains best-effort. Staging is reported without
    // turning a recoverable composer into a startup failure/occupant rollback.
    if (challengeOnlyPrompt && input.binding.tmuxSession) {
      const challengeFailure = await this.sendInteractiveText(deliveryInput, challengeOnlyPrompt, "challenge");
      if (!challengeFailure) await this.sendProofInstruction(deliveryInput);
    }

    // 8. Execute after_files actions (none for a runtime that withholds startup content)
    const afterFilesResult = withholdStartup ? { ok: true as const } : await this.executeActions(deliveryInput, "after_files");
    if (!afterFilesResult.ok) {
      return this.fail(deliveryInput, "failed", afterFilesResult.errors);
    }

    // 9. Execute after_ready actions (skipping any preload actions already
    // delivered ahead of role.md by the restore-order bundling above).
    const afterReadyResult = withholdStartup ? { ok: true as const } : await this.executeActions(deliveryInput, "after_ready", consumedActions);
    if (!afterReadyResult.ok) {
      return this.fail(deliveryInput, "failed", afterReadyResult.errors);
    }

    // Delivering the first native prompt can reveal a provider refusal or
    // interactive gate. Bundled identity/preload prompts consume their files,
    // so the remaining file list alone does not tell us whether context was sent.
    if (postLaunchFiles.length > 0 || deliveryInput.sendOrder > 0) {
      try {
        const readiness = await input.adapter.checkReady(input.binding);
        if (!readiness.ready && isAttentionRequiredReadinessCode(readiness.code)) {
          return this.fail(deliveryInput, "attention_required", [readiness.reason ?? "The native provider prerequisite failed after context delivery."]);
        }
        if (!readiness.ready && input.binding.tmuxSession
          && await runnerTerminalEnded(this.tmuxAdapter, input.binding.tmuxSession)) {
          return this.fail(deliveryInput, "failed", [readiness.reason ?? "Runtime exited after context delivery and its terminal ended."]);
        }
      } catch (error) {
        // An unavailable observation is not a positive provider prerequisite.
        const reason = `Post-delivery runtime state is unverified: ${(error as Error).message}`;
        const sessionName = input.binding.tmuxSession;
        this.recordSubmissionWarning(deliveryInput, reason,
          `Post-delivery runtime state is unverified${typeof sessionName === "string" ? ` in ${sessionName}` : "; session name unavailable"}: ${(error as Error).message}`);
      }
    }

    // Managed Claude resume needs agreement on the launched row, not a successful
    // scrape write: an equal hook/operator token may reject that lower-rank write.
    // Check after readiness/actions so a concurrent protected update is included.
    // Omitted type is inferred; claude_name may normalize to a proved claude_id.
    // An explicit type for another runtime is not that supported normalization.
    if (!input.skipHarnessLaunch && input.adapter.runtime === "claude-code"
      && continuityOutcome === "resumed" && input.resumeToken
      && ((input.resumeType !== undefined && !isClaudeResumeType(input.resumeType))
        || !(this.sessionRecords.resumeTokenMatches(input.sessionId, "claude_id", input.resumeToken.trim())
          // Claude continued this resume under a new id; its current-generation hook said so.
          || this.sessionRecords.claudeResumeRotatedFrom(input.sessionId, input.resumeToken)))) {
      return this.fail(deliveryInput, "attention_required", [
        "Native resume was observed but its requested type or current session metadata conflicts or could not be retained; session preserved.",
      ]);
    }

    // workspaces-siv6.5: never mark ready if the hc terminal already exited at start or if a resumed
    // conversation has posted no activity hook for its current occupant generation (generation_mismatch).
    if (!input.skipHarnessLaunch && input.binding.tmuxSession && await runnerTerminalEnded(this.tmuxAdapter, input.binding.tmuxSession)) {
      const tail = await this.paneTail(input.binding.tmuxSession);
      return this.fail(deliveryInput, "failed", [
        `Runtime exited at start and its terminal ended before startup could be marked ready${tail ? ` — ${tail}` : ""}`,
      ], tail || undefined);
    }
    if (!input.skipHarnessLaunch && continuityOutcome === "resumed" && input.resumeToken && this.activityStore) {
      const latestActivity = this.activityStore.getLatestForNode({
        nodeId: input.nodeId,
        sessionName: input.sessionName ?? input.binding.tmuxSession,
      });
      if (latestActivity?.reason === "generation_mismatch") {
        return this.fail(deliveryInput, "attention_required", [
          "Resumed conversation posted no activity hook for the current occupant generation (generation_mismatch); readiness is unverified.",
        ]);
      }
    }

    // 8. Mark ready
    const readyWritten = seatWriteAllowsEvent(this.seatWriter.markStartup(seat, "ready", { completedAt: this.clock.now() }), "change");
    const submission = deliveryInput.submissionWarnings.length
      ? { status: deliveryInput.stagedSubmissionWarning ? "staged" as const : "unverified" as const,
          reasons: deliveryInput.submissionWarnings,
          ...(deliveryInput.submissionDiagnostics.length ? { diagnostics: deliveryInput.submissionDiagnostics } : {}),
          ...(deliveryInput.stagedSubmissionWarning ? { warning: deliveryInput.stagedSubmissionWarning } : {}) }
      : undefined;
    // OF-162: a fresh Claude launch whose first message was not seen submitted has no transcript on disk, so the id it
    // stored (launch scrape or SessionStart hook) must not be offered as a resume target until a prompt proves it.
    if (submission && continuityOutcome === "fresh" && input.adapter.runtime === "claude-code") {
      try { markSessionResumeUnproven(this.sessionRecords, input.sessionId); } catch { /* best-effort: the submission warning still stands */ }
    }
    if (rewritesContinuity) {
      try {
        rigRepo.recordNodeContinuityOutcome(input.nodeId, continuityOutcome);
      } catch (error) {
        warnings.push(`${input.sessionName ?? input.nodeId}: the launch's continuity outcome was not recorded: ${String(error)}`);
      }
    }
    if (readyWritten) this.eventBus.emit({ type: "node.startup_ready", rigId: input.rigId, nodeId: input.nodeId, ...(submission ? { submission } : {}) });

    const deliveredPersona = deliveredPersonas.length === 1 ? deliveredPersonas[0] : undefined;
    if (!input.skipHarnessLaunch && !input.resumeToken && !input.forkSource && !withholdStartup && personaNonce && launchGeneration
      && roleEvidenceComplete && deliveredRoles.length === 1 && deliveredPersona && deliveredRoles[0] === deliveredPersona.absolutePath) {
      try {
        const evidence = this.personaDeliveryEvidence?.fromDelivered(deliveredPersona);
        if (evidence) this.personaLaunchWriter?.recordDelivered(input.nodeId, personaNonce, { ...evidence, occupantGeneration: launchGeneration });
      } catch (error) { console.error(`[openrig] persona provenance unavailable: ${error instanceof Error ? error.message : String(error)}`); }
    }
    return { ok: true, startupStatus: "ready", continuityOutcome, ...(submission ? { submission } : {}) };
  }

  /** A failed attempt can continue only when it stopped before sending context.
   * Any newer pending/ready/failure event consumes that permission, including a
   * daemon loss during delivery: uncertain delivery is never blindly replayed.
   */
  canContinueFresh(nodeId: NodeId, sessionId: string): boolean {
    return hasPendingFreshStartup(this.eventBus.eventLog, nodeId, sessionId);
  }

  /**
   * Wait for harness readiness with exponential backoff.
   * Backoff: 1s → 2s → 4s → 8s → 16s (capped); the caller supplies the deadline.
   */
  private async waitForReady(
    adapter: RuntimeAdapter,
    binding: NodeBinding,
    timeoutMs: number = 30_000,
  ): Promise<import("./runtime-adapter.js").ReadinessResult> {
    const startTime = this.monotonicClock.nowMs();
    let sleptMs = 0;
    let delay = 1000; // Start at 1s
    const maxDelay = 16_000;

    for (;;) {
      const result = await adapter.checkReady(binding);
      if (result.ready) return result;
      if (isAttentionRequiredReadinessCode(result.code)) {
        return result;
      }
      // workspaces-siv6.5: only fail fast when the hc terminal itself has positively ended;
      // a live hc terminal can momentarily report a shell foreground right after `exec /bin/sh <script>`
      // before its foreground poll catches up to the exec'd runner process.
      if (binding.tmuxSession && await runnerTerminalEnded(this.tmuxAdapter, binding.tmuxSession)) {
        return {
          ready: false,
          code: "runner_exited",
          reason: result.reason && result.reason !== "tmux session not responsive"
            ? result.reason
            : "Runtime exited at start and its terminal ended.",
        };
      }

      const elapsed = Math.max(this.monotonicClock.nowMs() - startTime, sleptMs);
      const remaining = timeoutMs - elapsed;
      if (remaining <= 0) {
        return { ready: false, reason: result.reason ?? "readiness timeout", ...(result.code === undefined ? {} : { code: result.code }) };
      }

      const waitMs = Math.min(delay, remaining);
      await this.sleep(waitMs);
      sleptMs += waitMs;
      delay = Math.min(delay * 2, maxDelay);
    }
  }

  /** The rig culture overlay (guardedRead) is read through the shared guarded reader, never a plain read. */
  private readStartupFile(file: ResolvedStartupFile): string {
    return file.guardedRead ? readGuardedStartupFileWith(this.guardedRead, file) : this.readFile(file.absolutePath);
  }

  private safeReadStartupFile(file: ResolvedStartupFile): string {
    try { return this.readStartupFile(file); } catch { return ""; }
  }

  /** Is the resumed runtime still in this pane? See paneForegroundState. `memo` lives on one startup's deliveries (R5). */
  private foregroundState(binding: NodeBinding, runtime: NativeRuntime, memo?: PresentMemo): Promise<PaneForegroundState> {
    return paneForegroundState(runtime, { session: binding.tmuxSession, pane: registeredPaneOf(binding), tmux: this.tmuxAdapter,
      listProcesses: this.listProcesses, clock: this.monotonicClock, ...(memo ? { memo } : {}) });
  }

  /** The last non-empty lines of the pane, for a failure that should quote what the runtime itself said. Redacted: the
   *  quote goes into the persisted node.startup_failed event and the result's evidence (workspaces-o9o.3). */
  private async paneTail(session: string | null | undefined): Promise<string> {
    return paneTailQuote(await this.paneContent(session));
  }

  private async paneContent(session: string | null | undefined): Promise<string> {
    if (!session) return "";
    try {
      // Soft-wrapped lines joined (workspaces-o9o.3 review): a token wider than the pane must reach redaction whole.
      // workspaces-siv6.4: only what this launch wrote: an earlier launch's "No saved session found" above it would roll the seat back.
      return (await captureLaunchOutput(this.tmuxAdapter, session, 40, { joinWrappedLines: true })) ?? "";
    } catch { return ""; }
  }

  /** workspaces-sgoa: the launch typed into this session is still pending in its shell, through the domain's port. No port, no
   *  session, or a check that cannot answer: false. */
  private async launchLinePending(session: string | null | undefined): Promise<boolean> {
    if (!session || !this.launchLines) return false;
    try { return await this.launchLines.launchLinePending(session); } catch { return false; }
  }

  /** workspaces-dln: the seat's terminal has ended (observed). A check that cannot answer is not an answer: false. */
  private async terminalGone(binding: NodeBinding): Promise<boolean> {
    if (!binding.tmuxSession) return false;
    try { return !(await this.tmuxAdapter.hasSession(binding.tmuxSession)); } catch { return false; }
  }

  /** workspaces-l6g3: `rig launch <rig id> <logical id>`, the verb that relaunches one seat of a running rig on its own conversation; null when the seat cannot be named. */
  private relaunchFor(input: StartupInput): string | null {
    try {
      const rig = this.rigRepo.getRig(input.rigId);
      const node = rig?.nodes.find((candidate) => candidate.id === input.nodeId);
      return rig && node ? `rig launch ${shellQuote(rig.rig.id)} ${shellQuote(node.logicalId)}` : null;
    } catch { return null; }
  }

  private seatIdFor(input: Pick<StartupInput, "rigId" | "nodeId">): SeatId {
    const node = this.rigRepo.getRig(input.rigId)?.nodes.find((candidate) => candidate.id === input.nodeId);
    if (!node) {
      throw new Error(`StartupOrchestrator: cannot resolve SeatId for node ${input.nodeId} in rig ${input.rigId}`);
    }
    return seatId(input.rigId, node.logicalId);
  }

  /** workspaces-dln: the fresh-start command for this seat (freshSeatLaunchCommand), or null when the seat cannot be named. */
  private freshLaunchFor(input: StartupInput): string | null {
    try {
      const rig = this.rigRepo.getRig(input.rigId);
      const node = rig?.nodes.find((candidate) => candidate.id === input.nodeId);
      return rig && node ? freshSeatLaunchCommand(node.logicalId, rigAdviceHandle(this.rigRepo, input.rigId, rig.rig.name)) : null;
    } catch { return null; }
  }

  private fail(
    input: StartupInput & { submissionDiagnostics?: StartupSubmissionDiagnostic[] },
    status: "attention_required" | "failed",
    errors: string[],
    evidence?: string,
    freshContextPending = false,
    recovery?: string,
    missingConversation = false,
    paneTail?: string,
    terminalGone = false,
    backgroundSession?: string,
  ): StartupResult {
    const stopped = this.guardAttention.get(input.sessionId);
    if (stopped) {
      this.guardAttention.delete(input.sessionId);
      status = "attention_required";
      if (!errors.includes(stopped)) errors.push(stopped);
    }
    if (status === "attention_required" && freshContextPending && input.binding.tmuxSession) {
      // workspaces-dln: continue delivers the context into the seat's terminal, so it works only while that terminal is there. A runner
      // that exited took the terminal with it (continue then refuses binding_changed): name the one fresh-start command for the seat.
      const relaunch = terminalGone ? this.freshLaunchFor(input) : null;
      errors.push(relaunch
        ? `The seat's terminal has ended, so it cannot be continued; to start this seat fresh, run: ${relaunch}`
        : `After resolving it in ${input.binding.tmuxSession}, run: rig seat continue ${shellQuote(input.binding.tmuxSession)}`);
    }
    this.startupFailureRecorder.record(this.seatIdFor(input), status, {
      type: "node.startup_failed",
      rigId: input.rigId,
      nodeId: input.nodeId,
      error: errors.join("; "),
      sessionId: input.sessionId,
      ...(freshContextPending ? { freshContextPending: true } : {}),
      ...(input.submissionDiagnostics?.length ? { submissionDiagnostics: input.submissionDiagnostics } : {}),
    });
    // workspaces-o9o.3: every StartupResult failure passes here. Its evidence is pane text the adapters captured raw, and restore
    // persists it (attentionEvidence in restore.completed), so it is redacted once, here.
    return { ok: false, startupStatus: status, errors, evidence: evidence === undefined ? undefined : redactPaneText(evidence), ...(recovery ? { recovery } : {}),
      ...(paneTail ? { paneTail } : {}),
      ...(missingConversation ? { missingConversation: true as const } : {}),
      ...(backgroundSession ? { backgroundSession } : {}) };
  }

  private async executeActions(
    input: StartupDeliveryInput,
    phase: "after_files" | "after_ready",
    skip?: Set<StartupAction>,
  ): Promise<{ ok: true } | { ok: false; errors: string[] }> {
    const errors: string[] = [];
    const context = input.isRestore ? "restore" : "fresh_start";

    for (const [actionIndex, action] of input.startupActions.entries()) {
      if (action.type === "startup_proof") continue; // declaration, never terminal input
      if (isSessionIdentityAction(action)) continue;
      if (skip?.has(action)) continue;

      // Phase filter
      if (action.phase !== phase) continue;

      // appliesOn filter
      if (!action.appliesOn.includes(context)) continue;

      // Non-idempotent actions skipped on restore (retry-as-restore safety)
      if (input.isRestore && !action.idempotent) continue;

      // Execute via tmux
      try {
        if (!input.binding.tmuxSession) {
          errors.push(`No tmux session for action: ${action.value}`);
          continue;
        }

        const sendError = await this.sendInteractiveText(input, action.value, phase, actionIndex);
        if (sendError) {
          errors.push(`Action failed (${action.type}): ${sendError.error}`);
        }
      } catch (err) {
        errors.push(`Action error (${action.type}): ${(err as Error).message}`);
      }
    }

    return errors.length > 0 ? { ok: false, errors } : { ok: true };
  }

  private extractSessionIdentityAction(
    actions: StartupAction[],
    context: "fresh_start" | "restore",
  ): StartupAction | null {
    return actions.find((action) => isSessionIdentityAction(action) && action.appliesOn.includes(context)) ?? null;
  }

  private async deliverInitialSessionPrompt(
    input: StartupDeliveryInput,
    identityAction: StartupAction,
    postLaunchFiles: ResolvedStartupFile[],
    challengeBlock: string | null,
    includeDurableObligations = false,
  ): Promise<{ ok: true; remainingFiles: ResolvedStartupFile[] } | { ok: false; error: string }> {
    const { binding } = input;
    if (!binding.tmuxSession) {
      return { ok: false, error: "No tmux session for the initial session identity prompt" };
    }

    const firstSendTextIndex = postLaunchFiles.findIndex((file) => file.deliveryHint === "send_text");
    const firstSendText = firstSendTextIndex !== -1 ? postLaunchFiles[firstSendTextIndex] : undefined;
    let prompt = identityAction.value;
    let remainingFiles = postLaunchFiles;

    if (firstSendText) {
      try {
        const content = this.readStartupFile(firstSendText);
        if (content.length > 0) {
          prompt = `${identityAction.value}\n\n${content}`;
          remainingFiles = postLaunchFiles.filter((_, index) => index !== firstSendTextIndex);
        }
      } catch {
        // Fall back to a standalone identity prompt and let the adapter handle
        // the original startup file using its normal failure semantics.
      }
    }

    if (includeDurableObligations) prompt += `\n\nThis is a fresh conversation. Before choosing work, derive your identity with rig whoami --json and read durable obligations with rig queue list --destination ${binding.tmuxSession} --state pending,in-progress,blocked --limit 10000 --full --json. Report truncation at the limit; a destination row is not permission to claim unrelated work.`;

    // OPR.0.4.3.06 — the per-launch orientation challenge rides along with the
    // identity prompt (after the contract) so no extra send is added.
    if (challengeBlock) {
      prompt = `${prompt}\n\n${challengeBlock}`;
    }

    const sendError = await this.sendInteractiveText(input, prompt, "initial_identity");
    if (sendError) {
      return { ok: false, error: `Initial session identity prompt failed: ${sendError.error}` };
    }

    return { ok: true, remainingFiles };
  }

  /**
   * OPR.0.4.7.17 restore-order-correction. Deliver the after_ready send_text
   * preload action(s) as the single leading turn on a resumed restore, bundling
   * the first work-triggering send_text post-launch file (guidance/role.md)
   * behind them so "load skills BEFORE anything else" causally precedes the role
   * content in one submission. Returns the post-launch files still to deliver
   * normally (role.md removed once bundled).
   */
  private async deliverRestorePreloadPrompt(
    input: StartupDeliveryInput,
    preloadActions: StartupAction[],
    postLaunchFiles: ResolvedStartupFile[],
  ): Promise<{ ok: true; remainingFiles: ResolvedStartupFile[] } | { ok: false; error: string }> {
    const { binding } = input;
    if (!binding.tmuxSession) {
      return { ok: false, error: "No tmux session for the restore preload prompt" };
    }

    const parts = preloadActions.map((a) => a.value);
    let remainingFiles = postLaunchFiles;

    const firstSendTextIndex = postLaunchFiles.findIndex((file) => file.deliveryHint === "send_text");
    const firstSendText = firstSendTextIndex !== -1 ? postLaunchFiles[firstSendTextIndex] : undefined;
    if (firstSendText) {
      try {
        const content = this.readStartupFile(firstSendText);
        if (content.length > 0) {
          parts.push(content);
          remainingFiles = postLaunchFiles.filter((_, index) => index !== firstSendTextIndex);
        }
      } catch {
        // Leave role.md in postLaunchFiles for normal delivery; the preload
        // still leads as its own turn.
      }
    }

    const sendError = await this.sendInteractiveText(input, parts.join("\n\n"), "restore_preload");
    if (sendError) {
      return { ok: false, error: `Restore preload prompt failed: ${sendError.error}` };
    }

    return { ok: true, remainingFiles };
  }

  /**
   * Claude only: the challenge reached the seat inside a paste, which Claude won't act on alone.
   * One short line in the person's turn asks it to run the challenge's own command. Best-effort: a
   * failed send is a submission warning, never a startup failure. It is sent only after the startup
   * prompt was observed submitted: staged, unverified or unobservable input stays in the composer
   * for the operator, and nothing is typed on top of it.
   */
  private async sendProofInstruction(input: StartupDeliveryInput): Promise<void> {
    if (input.adapter.runtime !== "claude-code" || !input.binding.tmuxSession) return;
    if (!input.lastSubmissionConfirmed) {
      this.recordSubmissionWarning(input, "Startup proof instruction was not sent: the startup prompt was not confirmed submitted.");
      return;
    }
    const failure = await this.sendInteractiveText(input, STARTUP_PROOF_INSTRUCTION_LINE, "startup_proof_instruction");
    if (failure) this.recordSubmissionWarning(input, `Startup proof instruction was not delivered: ${failure.error}`);
  }

  private recordSubmissionWarning(input: StartupDeliveryInput, reason: string, displayWarning?: string): void {
    input.submissionWarnings.push(reason);
    // Keep every observation in the ordinary result, including if a later file fails.
    input.warnings.push(displayWarning ?? (reason === input.stagedSubmissionWarning ? reason
      : startupSubmissionWarning(input.binding.tmuxSession, reason)));
  }

  private async sendInteractiveText(input: StartupDeliveryInput, text: string, source: StartupSubmissionDiagnostic["source"], actionIndex?: number): Promise<StartupSendFailure | null> {
    // OF-160 (z5): every body typed here is operator- or system-authored prose (startup files,
    // identity/challenge/preload prompts, action values) delivered INSIDE a bracketed paste. A
    // paste-end marker in it would close the paste early and type the tail as keys. Strip it —
    // never refuse: a refusal would strand startup on a warning, and the marker is never
    // meaningful in prose. OF-169 widened this to every control except TAB/LF/CR (inertStartupText).
    // The evidence checks below compare the STRIPPED text, matching the pane.
    text = inertStartupText(text);
    const tmuxSession = input.binding.tmuxSession;
    if (!tmuxSession) return { error: "No tmux session for startup text delivery" };
    // OF-161: a resumed Claude that exited after the settle read must not have startup text typed into its shell.
    if (input.guardShellForeground && input.guardRuntime) {
      const state = await this.foregroundState(input.binding, input.guardRuntime, input.foregroundMemo);
      if (state === "gone") {
        return { error: `${input.guardRuntime === "codex" ? "Codex" : "Claude"} is no longer in the foreground of ${tmuxSession} (its pane is back at a shell); nothing was typed` };
      }
      if (state === "unreadable") {
        input.unreadableForegroundReads = (input.unreadableForegroundReads ?? 0) + 1;
        input.warnings.push(`${tmuxSession}: the resumed ${input.guardRuntime === "codex" ? "Codex" : "Claude"}'s pane foreground could not be read before typing startup text`);
        if (input.unreadableForegroundReads >= 2) {
          const tail = await this.paneTail(tmuxSession);
          const message = `The pane foreground of ${tmuxSession} could not be read twice in a row, so startup text was not typed${tail ? ` (pane output: ${tail})` : ""}`;
          this.guardAttention.set(input.sessionId, message);
          return { error: message };
        }
      } else {
        input.unreadableForegroundReads = 0;
      }
    }
    const sendOrder = ++input.sendOrder;
    input.lastSubmissionConfirmed = false;
    if (input.pumpStopped) return { error: input.pumpStopped };
    if (input.occupantGeneration && this.tmuxAdapter.messageHandOff?.takes(tmuxSession)) return this.sendThroughPump(input, tmuxSession, text, input.occupantGeneration, sendOrder);
    const textResult = await this.tmuxAdapter.sendMessage(tmuxSession, text);
    if (!textResult.ok) {
      return { error: (textResult as { message?: string }).message ?? "unknown" };
    }

    await this.sleep(200);
    const submitResult = await this.tmuxAdapter.submitInput(tmuxSession);
    if (!submitResult.ok) {
      return { error: (submitResult as { message?: string }).message ?? "unknown" };
    }

    if (input.adapter.runtime !== "claude-code") return null;

    const diagnostic: StartupSubmissionDiagnostic = { startupAttemptId: input.startupAttemptId,
      sendOrder, source, ...(actionIndex === undefined ? {} : { actionIndex }), observations: [], retry: "not_run" };
    let phase: "initial" | "guarded_retry" | "after_retry" = "initial";
    const record = (pane: string | null, look?: number) => {
      const evidence = startupSubmissionEvidence(pane, text, STARTUP_SUBMIT_CAPTURE_LINES, input.adapter.runtime);
      if (evidence) diagnostic.observations.push({ ...evidence, phase, ...(look === undefined ? {} : { look }) });
      return evidence;
    };
    const unverified = (reason: string): null => {
      this.recordSubmissionWarning(input, reason);
      return null; // An unavailable observation is not a failed delivery.
    };
    // tmux accepting Enter does not prove the TUI submitted a large bracketed paste.
    // Reuse submitOnly's content check and guarded retry; never repaste or resend.
    try {
      await this.sleep(200);
      const first = await this.tmuxAdapter.capturePaneContent(tmuxSession, STARTUP_SUBMIT_CAPTURE_LINES);
      if (!first?.trim()) { record(first); return unverified("Startup submission capture is unavailable after Enter."); }
      const { pane, state: before, looks } = await this.settleOwnPaste(tmuxSession, first, text, input.adapter.runtime);
      if (before === "clear") { input.lastSubmissionConfirmed = true; return null; }
      if (before === "unverified") {
        if (looks) record(first, 0);
        const evidence = record(pane, looks || undefined);
        return unverified(evidence?.reason === "unrecognized_composer_boundary"
          ? "Startup submission is unverified: the current composer boundary was not recognized."
          : "Startup submission is unverified: the current composer does not positively match the complete prompt.");
      }
      phase = "guarded_retry";
      diagnostic.retry = "threw"; // Replaced when the transport returns normally.
      const retry = await this.guardedEnter(tmuxSession, text, (evidence) => { diagnostic.observations.push({ ...evidence, phase: "guarded_retry" }); });
      diagnostic.retry = retry.ok ? "ok" : "refused_or_failed";
      phase = "after_retry";
      await this.sleep(200);
      const after = await this.tmuxAdapter.capturePaneContent(tmuxSession, STARTUP_SUBMIT_CAPTURE_LINES);
      if (!after?.trim()) { record(after); return unverified("Startup submission capture is unavailable after the guarded retry."); }
      const observed = inspectStartupStagedText(after, text, input.adapter.runtime);
      if (observed === "staged") {
        const warning = `Startup prompt still staged in ${tmuxSession}; press Enter in that pane.`;
        input.stagedSubmissionWarning = warning;
        this.recordSubmissionWarning(input, warning);
        if (!retry.ok) this.recordSubmissionWarning(input, `Guarded retry did not submit${startupFailureDetail(retry.error ?? retry.reason)}`);
        return null;
      }
      if (observed === "unverified") {
        const evidence = record(after);
        return unverified(evidence?.reason === "unrecognized_composer_boundary"
          ? "Startup submission is unverified after the guarded retry: the current composer boundary was not recognized."
          : "Startup submission is unverified after the guarded retry: the current composer is ambiguous.");
      }
      if (!retry.ok) return unverified(`Guarded startup retry did not submit${startupFailureDetail(retry.error ?? retry.reason)}; matching staged text is no longer visible.`);
      input.lastSubmissionConfirmed = true;
      return null;
    } catch (error) {
      if (!diagnostic.observations.some(observation => observation.phase === phase)) record(null);
      return unverified(`Startup submission observation is unavailable: ${(error as Error).message}`);
    } finally {
      if (diagnostic.observations.length) input.submissionDiagnostics.push(diagnostic);
    }
  }

  /**
   * The next text goes only once the seat's gate has recorded this one, and anything else fails the startup, so `ok` never means Enter was accepted.
   * The row is the occupant's: the pump ends it if the seat has a new one by the time it is attempted, and a row this wait gave up on ends here, so
   * nothing more is attempted after the failure. That cannot recall a copy already typed: on a busy seat it can queue behind the running turn and
   * reach the agent after the failure, and its record then finds the row closed and changes nothing (QA F9, accepted). The id names the attempt too: a startup run again on the same occupant is new text for a new process.
   * A daemon that dies during the wait leaves the row open, and the pump delivers it to that occupant, or ends it.
   */
  private async sendThroughPump(
    input: StartupDeliveryInput,
    seat: SessionName,
    text: string,
    occupantGeneration: string,
    sendOrder: number,
  ): Promise<StartupSendFailure | null> {
    const handOff = this.tmuxAdapter.messageHandOff;
    if (!handOff) throw new Error("sendThroughPump called without tmuxAdapter.messageHandOff");
    const id = messageId(startupTextId(occupantGeneration, input.startupAttemptId, sendOrder));
    const accepted = handOff.accept({ id, seat, sender: STARTUP_TEXT_SENDER, body: text, messageClass: "lifecycle", occupantGeneration, identityProvenance: "transport:v1" });
    if (accepted.kind === "conflict") return { error: `message ${id} already names other text` };
    if (accepted.kind === "ambiguous") return { error: accepted.reason };
    if (accepted.kind === "ended") return accepted.received ? null : { error: accepted.unverifiable ? `message ${id} delivery is unverifiable` : `message ${id} ended without arriving` };
    let outcome = await this.awaitStartupText(input, handOff, seat, id, text);
    // A record can land between the wait's last read and this cancel; a cancel that finds the row closed asks again.
    if (outcome === "open" && !handOff.cancel(id, "the startup stopped waiting for this text")) outcome = await handOff.awaitReceived(id, 0);
    if (outcome === "received") { input.lastSubmissionConfirmed = true; return null; }
    input.pumpStopped = outcome === "open" ? `the seat's gate did not record startup text within ${String(this.startupTextWaitMs)} ms`
      : outcome === "unverifiable" ? `message ${id} delivery is unverifiable` : `message ${id} ended without arriving`;
    return { error: input.pumpStopped };
  }

  private async awaitStartupText(
    input: StartupDeliveryInput,
    handOff: NonNullable<StartupTerminal["messageHandOff"]>,
    seat: SessionName,
    id: MessageId,
    text: string,
  ): ReturnType<NonNullable<StartupTerminal["messageHandOff"]>["awaitReceived"]> {
    const claude = input.adapter.runtime === "claude-code";
    let entered = false;
    for (let left = this.startupTextWaitMs; ;) {
      const look = Math.min(STARTUP_TEXT_LOOK_MS, left);
      const outcome = await handOff.awaitReceived(id, look);
      left -= look;
      if (outcome !== "open" || left <= 0) return outcome;
      // Claude collapses a paste, so the hop cannot tell ours from a person's and leaves it. Here the exact text is known. Startup text always
      // pastes whole (decision 35), so the body is in the prompt however long it is.
      const staged = claude && !entered ? handOff.stagedPaste(id, text) : null;
      if (staged !== null) entered = await this.submitStagedPaste(input, seat, staged);
      handOff.drive(seat);
    }
  }

  /** True when the guarded Enter went: one Enter, as on an ungated seat, and only onto exactly this text, which the transport checks. */
  private async submitStagedPaste(input: StartupDeliveryInput, seat: SessionName, marked: string): Promise<boolean> {
    const sent = await this.guardedEnter(seat, marked).catch((error: unknown) => {
      input.warnings.push(`${seat}: the guarded Enter on staged startup text failed: ${(error as Error).message}`);
      return null;
    });
    return sent?.ok === true;
  }

  /** One Enter, only onto exactly this text. */
  private guardedEnter(seat: string, expectedStagedText: string, onStartupMismatch?: NonNullable<SendOpts["onStartupMismatch"]>) {
    return this.sessionTransport.send(seat, "", {
      submitOnly: true, expectedStagedText, submitOnlyCaptureLines: STARTUP_SUBMIT_CAPTURE_LINES, requireFullStagedText: true, ...(onStartupMismatch ? { onStartupMismatch } : {}),
    });
  }

  /**
   * Claude can take the startup Enter after the first look while the composer still shows our paste collapsed.
   * Only that transient is looked at again, until the composer reads clear or staged, shows anything else, or
   * the looks run out. A draft, ghost text or any other mismatch keeps its first-look verdict. Observation only.
   * Remaining ambiguity: a person who clears a collapsed paste with the same line count inside the window reads
   * as submitted.
   */
  private async settleOwnPaste(tmuxSession: SessionName, pane: string, text: string, runtime: string | null): Promise<{ pane: string; state: ReturnType<typeof inspectStartupStagedText>; looks: number }> {
    let state = inspectStartupStagedText(pane, text, runtime);
    let looks = 0;
    while (state === "unverified" && looks < STARTUP_SUBMIT_SETTLE_LOOKS && startupOwnCollapsedPaste(pane, text, runtime)) {
      await this.sleep(200);
      // A failed re-look adds nothing; the last usable observation stands.
      const next = await this.tmuxAdapter.capturePaneContent(tmuxSession, STARTUP_SUBMIT_CAPTURE_LINES).catch(() => null);
      if (!next?.trim()) break;
      pane = next;
      state = inspectStartupStagedText(pane, text, runtime);
      looks++;
    }
    return { pane, state, looks };
  }
}

function startupSubmissionWarning(session: string | null, reason: string): string {
  return `Startup submission unverified${typeof session === "string" ? ` in ${session}` : "; session name unavailable"}: ${reason}`;
}

function startupFailureDetail(detail: unknown): string {
  return typeof detail === "string" ? `: ${detail}` : "; failure details unavailable";
}

function isSessionIdentityAction(action: StartupAction): boolean {
  if (action.builtin === "session_identity") return true;
  return action.type === "send_text" && action.value.startsWith("OpenRig session identity:");
}
