import { createHash } from "node:crypto";
import { projectRereadSkills, readStoredStartupContext, resolveFreshSeatStartup, type FreshStartupContext, type SeatStartupSpecReader } from "./seat-startup-source.js";
import type { LogicalId } from "./logical-id.js";
import type { StartupRigNames } from "./rig-ref.js";
import type { SeatStartupContextWriter } from "./seat-lifecycle-ports.js";
import { classifyDeliveredRoleEvidence, deliverStartupWithRoleEvidence, partitionStartupFiles, type DeliveredRoleEvidence } from "./startup-role-delivery.js";
import { adapterStartupContent, type ResolvedStartupFile, type StartupDeliveryResult } from "./runtime-adapter.js";
import type { SeatStartupRecords } from "./seat-startup-records.js";
import { observeSolePane, type ForegroundJobStop, type FreshSeatTerminalDefaults } from "./terminal/ports.js";
import { decideFailedHandoverBinding, decideHandoverCommit, handoverResultOf, type HandoverSeat, type HandoverSourceOutcome, type SeatHandoverFacts, type SeatHandoverTransitions, type SeatHandoverPersistenceFactory } from "./seat-handover-persistence.js";
import type { CredentialFileReader } from "./credential-file.js";
import type { LaunchGenerations } from "./launch-ledger.js";
import type { SeatInventory } from "./node-inventory.js";
import { claudeConfigDirLaunchRefusal, resolveCodeModeLaunchPin, resolveEffectiveCodeMode } from "./provider/ports.js";
import type { RigRepository } from "./rig-repository.js";
import { startableSeatRefusal } from "./archived-rig.js";
import type { NativePermissionStore } from "./native-permission-store.js";
import type { AppliedLaunchObservationReads } from "./applied-launch-observation-reads.js";
import { resumeTokenCaptureRefusal, type LatestNodeSession, type SessionRegistry } from "./session-registry.js";
import type { DiscoveryRepository } from "./discovery-repository.js";
import type { EventBus } from "./event-bus.js";
import type { PaneObservation, SeatDelivery, SessionLifecycle } from "./seat-terminal.js";
import type { HostEnvironment } from "./host-environment.js";
import type { SuccessorTerminal } from "./successor-session-launcher.js";
import type { SeatStatusService, SeatStatus, SeatStatusResult } from "./seat-status-service.js";
import { type SeatHandoverPlanner, parseHandoverSource, SEAT_HANDOVER_SOURCE_CAPABILITIES, type SeatHandoverPlan, type SeatHandoverSource, type SeatHandoverSourceMode } from "./seat-handover-planner.js";
import { resolveRebuildArtifacts } from "./session-source-rebuild-resolver.js";
import { SuccessorSessionLauncher } from "./successor-session-launcher.js";
import { deriveResumeToken, type ResumeTokenCaptureDeps } from "./resume-token-capture.js";
import { adapterFreshStart, type RuntimeAdapter } from "./runtime-adapter.js";
import type { OccupantInvalidator } from "./occupant-invalidator.js";
import type { JsonlExchange } from "./session-jsonl.js";
import type { PersistedEvent } from "./rig-event-types.js";
import type { AppliedLaunchObservation } from "./permission-drift.js";
import type { SessionOwner, SessionRecords } from "./session-records.js";
import { findSessionOwnerOtherThan } from "./session-ownership.js";
import { probePresence } from "./session-liveness.js";
import { handoverCwdRefusalMessage, HANDOVER_CWD_REFUSAL_GUIDANCE, type SeatCwdFault } from "./cwd-resolution.js";
import { inertPacketText } from "./packet-text.js";
import { handoverTextId, PUMP_PAUSE_RECHECK_MS, messageId } from "./seat-messaging/ports.js";
import { blockingChecks, describeHeld, RELAUNCH_CHECK_NAMES, type OccupantReplacementChecks, type RelaunchCheckName, type RelaunchChecks } from "./relaunch-checks.js";
import type { SettingsReader } from "./user-settings/ports.js";
import type { RigId } from "./rig-id.js";
import type { NodeId } from "./node-id.js";
import type { OccupantGeneration } from "./occupant-generation.js";
import type { SessionName } from "./session-name.js";
import type { HandoverCredentialUnwind, SeatCredentials } from "./seat-identity/ports.js";

/** workspaces-y6h49: what unwinding a handover that did not commit found: the successor stop (null when nothing was stopped) and what became
 *  of its credential (null when nothing was unwound). */
interface HandoverUnwound { stop: ForegroundJobStop | null; credential: HandoverCredentialUnwind | null }

/**
 * How long a handover waits for the gate to record its packet. Under the pump's pause recheck on purpose: a typed attempt from the pump's
 * timer waits for the handover's lifecycle lease, so one that started during the wait would hold the seat's pass until the lease ends, and
 * then type a packet the handover has already cancelled. So a gated seat gets the one attempt `accept` starts, under this lease.
 */
export const HANDOVER_PACKET_WAIT_MS: number = PUMP_PAUSE_RECHECK_MS - 3_000;

/** Stable per declaration across retries and ordering; JSON preserves lone surrogates that UTF-8 would collapse. */
// The kind a handover gives one declared startup file's text. Only the handover names its files this way (moved from seat-messaging,
// workspaces-43k2.37).
export function handoverStartupKind(path: string): `startup-${string}` {
  return `startup-${createHash("sha256").update(JSON.stringify(path)).digest("hex").slice(0, 32)}`;
}
const HANDOVER_PACKET_SENDER = "handover@system";

type PacketKind = "restore" | "rebuild" | `startup-${string}`;
/** `successor` names the message; `current` is what the pump may check it against. See `deliverThroughPump`. */
interface PacketOccupants { successor: string | null; current: string | null }

/** A bounded labeled-from-record recap of the predecessor's last exchanges + the record path,
 *  resolved from the predecessor's provider transcript (claude transcript_path / codex rollout_path).
 *  The permanent claude-runtime leg of scrollback preservation (alternate-screen seats keep no
 *  native scrollback); renders on codex seats too, where native scrollback is the money proof. */
export interface PredecessorRecap {
  recap: JsonlExchange[];
  recordPath: string;
}
/** B16 — every no-recap outcome is NAMED: the resolver returns either the recap or the reason it
 *  is unavailable, and the packet prints that reason (honest-degraded means labeled, not silent). */
export type PredecessorRecapResolution = PredecessorRecap | { unavailableReason: string };

/** Resolve the predecessor's bounded recap for the successor boot packet, or a named unavailable
 *  verdict (never a silent null — the packet renders the reason). */
export type PredecessorRecapResolver = (args: {
  nodeId: NodeId;
  runtime: string | null;
  sessionName: SessionName;
}) => PredecessorRecapResolution;

export interface SeatHandoverMutationResult {
  ok: true;
  dryRun: false;
  mutated: true;
  continuityTransferred: false;
  seat: SeatHandoverPlan["seat"];
  // The source reported to the operator is the ORIGINAL intent
  // (fresh/rebuild/fork/discovered). Non-discovered sources are internally
  // routed through a created discovery candidate, but provenance stays honest.
  source: SeatHandoverSource;
  reason: string;
  operator: string | null;
  previousOccupant: string;
  currentOccupant: string;
  previousSessionIdsSuperseded: string[];
  newSessionId: string;
  discovery: {
    id: string;
    status: "claimed";
    tmuxSession: SessionName;
    tmuxPane: string | null;
  };
  currentStatus: SeatHandoverPlan["currentStatus"];
  handoverAt: string;
  eventSeq: number;
  sideEffects: {
    departingSessionKilled: false;
    startupContextDelivered: boolean;
    provenanceRecordWritten: false;
  };
  /** OPR.0.5.5.5 — per-source execution outcome. fork: the resolved fork origin;
   *  rebuild: EXACTLY which durable artifacts primed the successor, which
   *  declared addresses were gaps, and (when the chain is empty) the named
   *  reason — recorded, never silently dropped. Absent for fresh/discovered. */
  sourceOutcome?: HandoverSourceOutcome;
  /** Non-fatal warnings from launching the successor (codex seat home, tmux defaults, a Claude home with no model).
   *  Absent when there are none, and for a discovered successor, which OpenRig did not launch. */
  warnings?: string[];
}

/** workspaces-o9o.93: the handover sources that launch the successor INTO the retiree's pane, force-replacing the live occupant. A discovered
 *  successor is one the operator already made; that handover stops nothing. */
const REPLACES_RETIREE: ReadonlySet<string> = new Set(["fresh", "fork", "rebuild"]);

export type SeatHandoverResult =
  | { ok: true; plan: SeatHandoverPlan; blockers?: { code: string; message: string; guidance?: string }[]; warnings?: string[] }
  | { ok: false; code: "invalid_despite"; message: string; guidance: string }
  | { ok: false; code: "relaunch_check_held"; message: string; guidance: string; relaunchChecks: RelaunchChecks }
  | { ok: true; result: SeatHandoverMutationResult }
  | { ok: false; code: "missing_reason" | "invalid_source" | "successor_creation_not_implemented" | "source_not_supported" | "resume_token_unavailable" | "fork_source_not_found" | "handover_unsupported_runtime"; message: string; guidance: string }
  | { ok: false; code: "current_occupant_required" | "adopted_occupant" | "discovered_not_active" | "successor_tmux_absent" | "successor_already_managed" | "successor_is_current" | "runtime_mismatch"; message: string; guidance: string }
  | { ok: false; code: "discovered_not_found"; message: string; guidance: string }
  | { ok: false; code: "rig_archived"; message: string; guidance: string }
  | { ok: false; code: "terminal_probe_failed" | "handover_commit_failed" | "successor_create_failed" | "context_delivery_failed" | "seat_cwd_unusable" | "claude_config_dir_missing" | "startup_source_unavailable" | "startup_source_changed" | "startup_source_untrusted"; message: string; guidance: string }
  | Extract<SeatStatusResult, { ok: false }>;

/** What a seat handover asks of the terminal: delivering the packet, reading the departing screen, probing the successor, and launching it. */
export type SeatHandoverTerminal = SeatDelivery & Pick<PaneObservation, "capturePaneScreen"> & Pick<SessionLifecycle, "probeSession"> & SuccessorTerminal;

interface SeatHandoverServiceDeps {
  clock: import("./time-values.js").Clock;
  statusService: Pick<SeatStatusService, "getStatus">;
  planner: Pick<SeatHandoverPlanner, "plan">;
  /** The seat inventory (U12d-3a): the seat status the planner and the service read. */
  inventory: SeatInventory;
  /** The seat's native permission decisions (workspaces-pocg.15.4), for the seat status the planner and the service read. */
  nativePermissions: NativePermissionStore;
  /** The last launch's applied arguments (workspaces-yn3o.1), for the seat status the planner and the service read. */
  launchObservations: AppliedLaunchObservationReads;
  /** The host: which terminal host the daemon runs on, and its home, which the successor launcher uses for a Codex seat's folders. */
  host: Pick<HostEnvironment, "hostKind" | "homeDir" | "openrigHome">;
  /** The daemon's settings, for the successor launcher this service builds (the readiness window); DEFAULT_SETTINGS when absent
   *  (workspaces-6ul). */
  settings?: SettingsReader;
  readinessWarning?: import("./readiness-timeout.js").ReadinessWarningSink | undefined;
  persistence: ReturnType<SeatHandoverPersistenceFactory>;
  rigRepo: RigRepository;
  sessionRegistry: SessionRegistry;
  /** U12c-4c: the in-flight launch ledger's service, shared with NodeLauncher and the hook route (one instance, built in the composition root). */
  launchGenerations: LaunchGenerations;
  /** workspaces-8en0: mints the successor's seat credential, bound to the successor's reserved generation. Absent: the successor carries none. */
  seatCredentials?: SeatCredentials;
  /** The Session aggregate's port (U12c): who else owns a tmux session name, the fork-mode read and the successor record. Required (pocg.9.7.4): a service cannot be built without it. */
  sessionRecords: SessionRecords;
  discoveryRepo: DiscoveryRepository;
  eventBus: EventBus;
  tmuxAdapter: SeatHandoverTerminal;
  successorLauncher?: SuccessorSessionLauncher;
  monotonicClock: import("./monotonic-clock.js").MonotonicClock;
  /** workspaces-o9o.93: judges replacing the live retiree (the seat's leases and the agent's children), as a fresh launch that stops it does.
   *  Absent: nothing is judged (as before). */
  replacementChecks?: OccupantReplacementChecks;
  /** Passed to the default successor launcher: what is wrong with the seat folder it would hand tmux (tests inject a fake). */
  seatCwdFault?: (cwd: string) => import("./cwd-resolution.js").SeatCwdFault | null;
  /** OpenRig identity/activity env stamped onto a created successor session,
   *  mirroring the launch identity env. Defaults to {} (the three core identity
   *  vars are always derived internally). */
  sessionEnv?: Record<string, string | undefined> | undefined;
  /** Extra env for one runtime only (OMP's provider keys), merged over sessionEnv. */
  runtimeSessionEnv?: Record<string, Record<string, string | undefined>> | undefined;
  /** Injectable id source for the successor session name (tests). */
  newSuccessorId?: () => string;
  /** Runtime adapters keyed by runtime — used to launch a fresh successor into
   *  a LIVE agent (B1) before commit. Absent → fresh handover cannot launch. */
  runtimeAdapters?: Record<string, RuntimeAdapter> | undefined;
  startupRecords?: SeatStartupRecords | undefined;
  /** workspaces-950p: rig-name lookups for resolveFreshSeatStartup when re-reading the rig's recorded spec source. */
  rigNames?: StartupRigNames | undefined;
  /** workspaces-950p: re-reads a handover successor's startup policy and projection plan from the rig's recorded spec source (PodRigInstantiator). */
  seatStartupSource?: SeatStartupSpecReader | undefined;
  /** workspaces-950p: persists the refreshed startup context once a spec-re-read successor launches. */
  startupContextWriter?: SeatStartupContextWriter | undefined;
  readStartupFile?: (file: ResolvedStartupFile) => string;
  personaDeliveryEvidence?: import("./persona-release-drift.js").PersonaDeliveryEvidence;
  /** Claude sidecar reader for discovered-mode resume-token capture (B2). */
  contextUsageStore?: ResumeTokenCaptureDeps["contextUsageStore"];
  /** #421 — start time of the pane's current Claude process; a sidecar sampled earlier is skipped. */
  claudeProcessStartedAt?: ResumeTokenCaptureDeps["claudeProcessStartedAt"];
  /** Codex thread-id capturer for discovered-mode resume-token capture (B2). */
  resumeTokenCapturer?: ResumeTokenCaptureDeps["resumeTokenCapturer"];
  /** OPR.0.4.6.PI1 FR-6 — pi-runner sidecar reader for Pi resume-token capture. */
  piRunnerStateStore?: ResumeTokenCaptureDeps["piRunnerStateStore"];
  /** Antigravity CLI status sidecar reader for agy resume-token capture. */
  agyStateStore?: ResumeTokenCaptureDeps["agyStateStore"];
  /** Readiness timeout for the successor launch (tests shorten it). */
  readinessTimeoutMs?: number;
  /** Injectable sleep for the successor readiness backoff (tests). */
  sleep?: (ms: number) => Promise<void>;
  /** How long a packet may take to reach the seat's gate (tests shorten it). */
  packetWaitMs?: number;
  /**
   * OPR.0.4.6.02 S1 — the SHARED tmux option-defaults applier, threaded into
   * the successor launcher so a FRESH handover successor gets the same
   * mouse/status/clipboard defaults as a NodeLauncher-launched seat.
   */
  tmuxOptionDefaults?: FreshSeatTerminalDefaults | undefined;
  /** OF-183: forwarded to the successor launcher. */
  codexConfigWritePolicy?: import("./provider/ports.js").CodexConfigWritePolicy | undefined;
  /** workspaces-o9o.10: forwarded to the successor launcher for the no-model warning. */
  claudeHomeRead?: import("./provider/ports.js").ClaudeHomeReader;
  /** workspaces-o9o.151: the successor launcher judges a codex seat's auth.json link with it (required: the route wires it). */
  credentialFiles: CredentialFileReader;
  codexSeatHomeFs?: import("./provider/ports.js").CodexSeatHomeFs;
  /** workspaces-o9o.50: the git worktree shim's file port, handed to the successor launcher this service builds. */
  shimFiles?: import("./git-worktree-shim.js").ShimFiles;
  /** workspaces-y6h49: the process table, for stopping a successor that started and will not be committed (SuccessorSessionLauncher). */
  listProcesses?: import("./native-process-lineage.js").NativeProcessLister;
  /** workspaces-y6h49: whether a pane runs on this machine (SuccessorSessionLauncher). */
  localPane?: (paneId: string) => boolean;
  /**
   * Ghost-stage (e) seam — the per-store retiring-occupant invalidator, authored by the ghost-stage
   * slice and CALLED once at commit() so the cutover successor never inherits a predecessor's seat-name-
   * keyed state. Optional: absent until the ghost-stage slice lands → the commit call is skipped (never
   * blocking the handover). See occupant-invalidator.ts.
   */
  occupantInvalidator?: OccupantInvalidator | undefined;
  /**
   * Resolves the predecessor's bounded from-record recap for the successor boot packet (claude
   * transcript_path / codex rollout_path → parseJsonlExchanges). Optional: absent → the recap
   * sections are omitted honestly. The recap is the permanent claude-runtime leg of scrollback
   * preservation (alternate-screen seats keep no native scrollback); on codex seats the preserved
   * native scrollback is the money proof. Wired in production to ContextUsageStore + parseJsonlExchanges.
   */
  predecessorRecapResolver?: PredecessorRecapResolver | undefined;
  /**
   * OPR.0.5.3.5 mini-req 7 — resolves the AUTHORED seat recap (RECAP.md beside LEARNED, written by
   * the outgoing occupant) for the successor packet's pointer leg. Optional: absent -> the authored
   * leg is omitted (the feature never ran); a resolver that finds nothing returns the labeled
   * absence. Wired in production to seat-recap-store + the topology.root seat layout.
   */
  authoredRecapResolver?: (seatRef: string) => { address: string; chainLength: number } | { absentReason: string };
  /**
   * S19 (territory ruling qitem-20260827001530, EXACT bounds): ONE narrow call into the
   * activity oracle at the completion/rebind commit point so seat-keyed activity state
   * treats the cutover as its own visible event and the successor's rung inventory
   * starts unpromoted (never inheriting the retiree's rung authority). Optional: absent
   * → skipped, never blocks a handover.
   */
  activityOracle?: { declareOccupantSwap: (seatNodeId: NodeId, generation: OccupantGeneration) => void } | undefined;
  /**
   * OPR.0.5.5.5 — resolves the seat's durable rebuild-priming chain (authored
   * recap chain, LEARNED, restore-packet record) in trust-precedence order for
   * `--source rebuild`. Optional: absent → rebuild executes with a named empty
   * chain. Wired in production to seat-recap-store (listRecapChain) + the
   * topology.root seat layout.
   */
  rebuildPrimingResolver?: (seatRef: string) => { artifacts: { address: string; label: string }[] } | { emptyReason: string };
  /** OPR.0.5.5.5 — filesystem existence check for declared rebuild artifacts
   *  (the session-source-rebuild-resolver seam). Injected by route/test; absent returns false. */
  rebuildArtifactExists?: (path: string) => boolean;
}

export class SeatHandoverService {
  private readonly facts: SeatHandoverFacts;
  private readonly transitions: SeatHandoverTransitions;
  private statusService: Pick<SeatStatusService, "getStatus">;
  private planner: Pick<SeatHandoverPlanner, "plan">;
  private seatCwdFault: (cwd: string) => SeatCwdFault | null;
  private rigRepo: RigRepository;
  private readonly sessionRecords: SessionRecords;
  private readonly launchGenerations: LaunchGenerations;
  private readonly seatCredentials: SeatCredentials | null;
  private discoveryRepo: DiscoveryRepository;
  private eventBus: EventBus;
  private tmuxAdapter: SeatHandoverTerminal;
  private host: Pick<HostEnvironment, "hostKind" | "homeDir" | "openrigHome">;
  private successorLauncher: SuccessorSessionLauncher;
  private replacementChecks: OccupantReplacementChecks | null;
  private captureDeps: ResumeTokenCaptureDeps;
  private predecessorRecapResolver: PredecessorRecapResolver | null;
  private authoredRecapResolver: SeatHandoverServiceDeps["authoredRecapResolver"] | null;
  private activityOracle: SeatHandoverServiceDeps["activityOracle"] | null;
  private rebuildPrimingResolver: SeatHandoverServiceDeps["rebuildPrimingResolver"] | null;
  private rebuildArtifactExists: (path: string) => boolean;
  /** Injectable sleep (tests): also carries the shared paste-then-submit settle in deliverRestorePacket. */
  private sleep: (ms: number) => Promise<void>;
  private packetWaitMs: number;
  private readonly clock: import("./time-values.js").Clock;
  private runtimeAdapters: Record<string, RuntimeAdapter | undefined>;
  private readonly startupRecords: SeatStartupRecords | undefined;
  private readonly rigNames: StartupRigNames | undefined;
  private readonly seatStartupSource: SeatStartupSpecReader | undefined;
  private readonly startupContextWriter: SeatStartupContextWriter | undefined;
  private readonly claudeHomeRead: import("./provider/ports.js").ClaudeHomeReader | undefined;
  private readonly readStartupFile: ((file: ResolvedStartupFile) => string) | undefined;

  constructor(deps: SeatHandoverServiceDeps) {
    this.clock = deps.clock;
    ({ facts: this.facts, transitions: this.transitions } = deps.persistence);
    this.rigRepo = deps.rigRepo;
    this.launchGenerations = deps.launchGenerations;
    this.seatCredentials = deps.seatCredentials ?? null;
    this.sessionRecords = deps.sessionRecords;
    this.discoveryRepo = deps.discoveryRepo;
    this.eventBus = deps.eventBus;
    this.tmuxAdapter = deps.tmuxAdapter;
    this.host = deps.host;
    this.activityOracle = deps.activityOracle ?? null;
    this.predecessorRecapResolver = deps.predecessorRecapResolver ?? null;
    this.authoredRecapResolver = deps.authoredRecapResolver ?? null;
    this.rebuildPrimingResolver = deps.rebuildPrimingResolver ?? null;
    this.rebuildArtifactExists = deps.rebuildArtifactExists ?? (() => false);
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.packetWaitMs = deps.packetWaitMs ?? HANDOVER_PACKET_WAIT_MS;
    this.runtimeAdapters = deps.runtimeAdapters ?? {};
    this.startupRecords = deps.startupRecords;
    this.rigNames = deps.rigNames;
    this.seatStartupSource = deps.seatStartupSource;
    this.startupContextWriter = deps.startupContextWriter;
    this.claudeHomeRead = deps.claudeHomeRead;
    this.readStartupFile = deps.readStartupFile;
    this.statusService = deps.statusService;
    this.planner = deps.planner;
    this.seatCwdFault = deps.seatCwdFault ?? (() => null);
    this.replacementChecks = deps.replacementChecks ?? null;
    this.successorLauncher = deps.successorLauncher ?? new SuccessorSessionLauncher(deps.tmuxAdapter, deps.discoveryRepo, {
      monotonicClock: deps.monotonicClock,
      host: deps.host,
      sessionEnv: deps.sessionEnv,
      runtimeSessionEnv: deps.runtimeSessionEnv,
      newId: deps.newSuccessorId,
      runtimeAdapters: deps.runtimeAdapters,
      readinessTimeoutMs: deps.readinessTimeoutMs,
      readinessSettings: deps.settings,
      readinessWarning: deps.readinessWarning,
      sleep: deps.sleep,
      tmuxOptionDefaults: deps.tmuxOptionDefaults,
      ...(deps.codexConfigWritePolicy ? { codexConfigWritePolicy: deps.codexConfigWritePolicy } : {}),
      ...(deps.seatCwdFault ? { seatCwdFault: deps.seatCwdFault } : {}),
      ...(deps.claudeHomeRead ? { claudeHomeRead: deps.claudeHomeRead } : {}),
      credentialFiles: deps.credentialFiles,
      ...(deps.codexSeatHomeFs ? { codexSeatHomeFs: deps.codexSeatHomeFs } : {}),
      clock: this.clock,
      ...(deps.shimFiles ? { shimFiles: deps.shimFiles } : {}),
      ...(deps.listProcesses ? { listProcesses: deps.listProcesses } : {}),
      ...(deps.localPane ? { localPane: deps.localPane } : {}),
    });
    this.captureDeps = {
      contextUsageStore: deps.contextUsageStore ?? null,
      claudeProcessStartedAt: deps.claudeProcessStartedAt ?? null,
      resumeTokenCapturer: deps.resumeTokenCapturer ?? null,
      piRunnerStateStore: deps.piRunnerStateStore ?? null,
      agyStateStore: deps.agyStateStore ?? null,
    };
  }

  async handover(input: {
    seatRef: string;
    reason?: string | null;
    source?: string | null | undefined;
    operator?: string | null;
    dryRun?: boolean;
    /** workspaces-o9o.93: the relaunch checks the operator overrides by name (lease, children). */
    despite?: readonly string[];
  }, beforeTermination?: () => Promise<boolean>): Promise<SeatHandoverResult> {
    // workspaces-43k2.19: an archived rig runs nothing, and every handover source starts a successor in the seat. Asked first, the
    // dry-run plan and a deferred handover's plan included, with the rule's one text.
    const archived = this.archivedSeatRefusal(input.seatRef);
    if (archived) return archived;
    // Every handover source puts a new conversation in the seat (fresh,
    // fork, rebuild, a discovered session). A runtime with no fresh start has none to give: refuse before anything,
    // the dry-run plan included, so the plan never promises what the handover refuses.
    const unsupported = this.refuseRuntimeWithoutSuccessor(input.seatRef);
    if (unsupported) return unsupported;
    const unknownDespite = (input.despite ?? []).filter((name) => !(RELAUNCH_CHECK_NAMES as readonly string[]).includes(name));
    if (unknownDespite.length > 0) {
      return { ok: false, code: "invalid_despite", message: `--despite takes ${RELAUNCH_CHECK_NAMES.join(" or ")} (got "${unknownDespite.join(", ")}").`,
        guidance: "Name the check to override: --despite lease, --despite children." };
    }
    const despite = (input.despite ?? []) as readonly RelaunchCheckName[];
    if (input.dryRun) {
      const planResult = this.planner.plan({ ...input, dryRun: true });
      if (planResult.ok) {
        // OF-142: nor one it refuses for the departing occupant or the fork source (checked first, as the real handover
        // does), and OF-131: nor one it refuses for the seat's folder.
        const occupant = this.departingOccupant(input.seatRef, planResult.plan.source);
        if (!occupant.ok) return occupant.refusal;
        const cwdRefusal = this.foreseeSeatCwdRefusal(input.seatRef, planResult.plan.source.mode);
        if (cwdRefusal) return cwdRefusal;
        // workspaces-o9o.93: the dry run shows what the handover would be refused for, as `rig seat launch --fresh --plan` does.
        const judged = REPLACES_RETIREE.has(planResult.plan.source.mode) ? await this.judgeReplacement(input.seatRef, despite) : null;
        // workspaces-950p N1: dry-run runs the same startup-source resolution as the real handover so dry-run
        // never promises ok when the real handover refuses (and surfaces runtime-cutover fallback warnings).
        const startupCheck = REPLACES_RETIREE.has(planResult.plan.source.mode)
          ? await this.resolveHandoverStartup({
              rigId: occupant.status.status.rig_id,
              logicalId: occupant.status.status.logical_id,
              node: occupant.node,
              sessionName: occupant.latestSession.sessionName,
            })
          : null;
        if (startupCheck && !startupCheck.ok) return startupCheck.refusal;
        const dryRunWarnings = [...(judged?.warnings ?? []), ...(startupCheck?.warnings ?? [])];
        return {
          ok: true, plan: planResult.plan,
          ...(judged?.refusal ? { blockers: [{ code: judged.refusal.code, message: judged.refusal.message, guidance: judged.refusal.guidance }] } : {}),
          ...(dryRunWarnings.length ? { warnings: dryRunWarnings } : {}),
        };
      }
      switch (planResult.code) {
        case "mutation_disabled":
          return {
            ok: false,
            code: "successor_creation_not_implemented",
            message: "Seat handover mutation is not available through dry-run planning.",
            guidance: "Re-run with --dry-run to inspect the two-phase handover plan without changing topology.",
          };
        case "missing_reason":
        case "invalid_source":
          return {
            ok: false,
            code: planResult.code,
            message: planResult.message,
            guidance: planResult.guidance,
          };
        case "seat_ref_required":
        case "seat_not_found":
        case "seat_ambiguous":
          return planResult;
      }
    }

    const reason = input.reason?.trim() ?? "";
    if (!reason) {
      return {
        ok: false,
        code: "missing_reason",
        message: "Missing required option: --reason <reason>",
        guidance: "Provide an explicit handover reason, for example: --reason context-wall",
      };
    }

    const parsed = parseHandoverSource(input.source);
    if (!parsed.ok) {
      return parsed;
    }
    if (beforeTermination && parsed.source.mode === "discovered") {
      return { ok: false, code: "invalid_source", message: "A deferred handover cannot use discovered: it has no guarded cutover.", guidance: "Use fresh, fork or rebuild when idle; plain handover --source discovered is unchanged." };
    }
    // OPR.0.5.5.5 — execution dispatches on the SAME capability table the
    // dry-run plan renders from, so the plan can never promise a source the
    // executor refuses. Every current mode executes; a future non-executing
    // mode must declare `executes: false` in its table row to be refused here.
    if (!SEAT_HANDOVER_SOURCE_CAPABILITIES[parsed.source.mode].executes) {
      return {
        ok: false,
        code: "source_not_supported",
        message: `${parsed.source.mode} handover does not execute on this daemon.`,
        guidance: "Use a source the dry-run plan marks executable.",
      };
    }

    const occupant = this.departingOccupant(input.seatRef, parsed.source);
    if (!occupant.ok) return occupant.refusal;
    const { status: statusResult, node, latestSession, forkSource } = occupant;
    const guard = this.tmuxAdapter.deliveryGuard;
    if (guard && !guard.ownsLifecycle(node.id)) {
      // Taken before the lease: nothing queued reaches the seat ahead of its packet, and no pump pass of a queued message sits waiting for this lease
      // with the seat's pass in flight, which would keep the packet from going at all.
      const carriesPacket = parsed.source.mode === "fresh" || parsed.source.mode === "rebuild";
      const release = carriesPacket ? this.tmuxAdapter.messageHandOff?.holdContentLane(latestSession.sessionName) : undefined;
      try {
        return await guard.lifecycle([node.id], () => this.handover(input, beforeTermination));
      } finally {
        release?.();
      }
    }

    const trimmedOperator = input.operator?.trim();
    const operator = trimmedOperator !== undefined && trimmedOperator.length > 0 ? trimmedOperator : null;

    // Already-created successor: route straight through the discovered->commit
    // path with nothing to unwind (byte-identical to the shipped behavior).
    if (parsed.source.mode === "discovered" && parsed.source.ref) {
      return this.finalizeWithDiscovered({
        seatRef: input.seatRef,
        status: statusResult.status,
        node,
        latestSession,
        discoveredRef: parsed.source.ref,
        reportedSource: parsed.source,
        reason,
        operator,
        contextDelivered: false,
        launchToken: null,
        occupantGeneration: null,
        appliedLaunch: null,
        cleanup: null,
      });
    }

    // Full-cycle composer for fresh, fork and rebuild (CUTOVER): capture -> respawn a live successor INTO the
    // departing pane in place -> deliver captured context -> verify continuity -> rebind. The registry BINDING is
    // untouched until the commit inside finalizeWithDiscovered (the SOLE, LAST rebind), but the retiree
    // PROCESS is force-replaced at the in-place respawn (it exits in place; its provider session file is
    // the durable wake target). Fork and rebuild come through here too and branch at the successor's launch
    // below; discovered was finalized above.

    // 1. Capture the departing seat's context BEFORE the respawn replaces it.
    // workspaces-o9o.93: the successor force-replaces the live retiree, so the seat's own unfinished work is judged first, before anything is
    // captured or touched: a held lease or a live child of the agent refuses, unless the operator names it (--despite).
    const judged = REPLACES_RETIREE.has(parsed.source.mode) ? await this.judgeReplacement(input.seatRef, despite) : null;
    if (judged?.refusal) return judged.refusal;
    const replacementWarnings = judged?.warnings ?? [];

    const capturedContext = await this.captureDepartingContext(latestSession.sessionName);
    const predecessorGeneration = this.sessionRecords.currentTenureOf(node.id)?.generationUuid;

    // 1b. B16 — resolve the predecessor's from-record recap NOW, before the successor exists: the
    // claude sidecar is keyed by SESSION NAME and the cutover reuses the canonical name, so once the
    // successor harness boots it overwrites the very sidecar the resolver reads (the live defect:
    // the resolver ran post-launch, read the successor's fresh sidecar, and honestly found nothing —
    // silently). Resolution is a pure read; nothing downstream of it depends on the launch.
    const rawRecapResolution = this.predecessorRecapResolver
      ? this.predecessorRecapResolver({ nodeId: node.id, runtime: node.runtime, sessionName: latestSession.sessionName })
      : undefined;
    // Defensive against the pre-B16 resolver contract (null = silent no-recap): an injected legacy
    // resolver must not crash the handover — its null becomes a named unavailable like every other.
    const predecessorRecapResolution: PredecessorRecapResolution =
      rawRecapResolution ?? { unavailableReason: this.predecessorRecapResolver ? "recap resolver returned no result" : "no recap resolver wired on this daemon" };

    // 2. Respawn the successor INTO the retiree's pane and launch it into a LIVE, READY agent (§2.1b
    //    seam, B1): resolve departing pane -> respawn-pane in place (preserved name) -> real runtime
    //    startup (launchHarness + readiness) -> upsertDiscoveredSession. The successor is a live agent,
    //    not a bare shell, before it can commit.
    // Seam B Guard-F1: an ORGANIC seat has no node provenance — the inherited rig
    // attachment still carries to the successor (continuity of the same seat).
    const successorPosture = this.rigRepo.getNodePolicyProvenance(node.id)?.launchPosture
      ?? this.rigRepo.getRigPolicyProvenance(statusResult.status.rig_id)?.launchPosture
      ?? "floor"; // R2 terminal: absence = the locked floor on the continuity edge too
    let permissionOverride: ReturnType<SeatHandoverFacts["launchOverride"]>;
    try {
      permissionOverride = this.facts.launchOverride(node.id, node.runtime ?? "");
    } catch (error) { return { ok: false, code: "successor_create_failed", message: `Permission selection: ${(error as Error).message}`,
      guidance: "No successor was created. Inspect the seat permission selection before a separately authorized retry." }; }
    const effectivePosture = permissionOverride.launchPosture ?? successorPosture;
    const effectivePermissionMode = permissionOverride.permissionMode ?? (effectivePosture === "auto" && node.runtime === "claude-code" ? "auto" : undefined);
    // The successor must carry its own generation from its first byte. This reservation writes no
    // ledger row; commit consumes it, while every failed pre-commit branch remains unregistered.
    // workspaces-sl1: the reservation is also the node's in-flight launch: a hook naming it is held for the commit, never written to
    // the retiree's row. Every exit below that does not commit drops it.
    const occupantGeneration = this.launchGenerations.reserve(node.id);
    // workspaces-8en0: the successor's seat credential. The predecessor's goes stale at the commit that registers this generation, the same
    // write (domain/seat-identity/seat-credentials.ts invariant 1). Given back on every exit that did not commit before the successor started,
    // revoked on every one after (invariant 4, workspaces-y6h49).
    const seatCredential = this.seatCredentials?.mint(node.id, occupantGeneration, "handover") ?? null;
    // workspaces-21u5: set once the retiree's process is gone. From then on the caller may be gone too (a seat handing itself over runs
    // `rig handover` as a child of that process), so every exit that does not commit is recorded on the seat, not only answered.
    const handoverProgress = { replacementStarted: false };
    // workspaces-y6h49: the pane the successor was launched into, once known, so an exit that does not commit can stop it there.
    const successor: { pane: string | null } = { pane: null };
    // workspaces-21u5 F2: the handover is committed once the seat's tenure carries this handover's generation (the commit's own write).
    // A committed handover stays committed: a step after the commit that fails is logged, never recorded as a failure of the handover.
    // A tenure that cannot be read records nothing either, because a failure written over a committed handover would undo it on the seat.
    const failureMayBeRecorded = (): boolean => {
      if (!handoverProgress.replacementStarted) return false;
      try {
        return this.sessionRecords.currentTenureOf(node.id)?.generationUuid !== occupantGeneration;
      } catch (error) {
        console.error(`[openrig] handover of ${statusResult.status.seat_ref}: whether it committed could not be read (${error instanceof Error ? error.message : String(error)}), so its failure is not recorded on the seat.`);
        return false;
      }
    };
    // workspaces-y6h49 (path 2: roll back): every exit that did not commit drops the reserved launch. Before the successor started, its
    // credential is given back (abandon): nothing runs with it. After, the successor is running on it, so dropping the row would leave a
    // running occupant on a credential the store no longer knows, while the predecessor credential keeps the seat reading ready (the
    // 2026-12-19 incident). Instead that one record is revoked (handover_unwound) whatever the stop finds, so the stop decides what is
    // recorded, never authority; then the successor is stopped in place (never killSession). The tenure stays the predecessor. A tenure
    // that cannot be read still revokes (fail closed) but stops nothing: a successor that may have committed is not stopped.
    // Answers what the stop found (null when nothing was stopped: committed, not started, or not knowable whether it committed) and what
    // became of the successor credential (null when nothing was unwound). review-258 F2: a revoke the store refused, even on its one retry, is
    // "unrevoked", and nothing after it reads as though the successor's authority were removed.
    const unwindLaunch = async (): Promise<HandoverUnwound> => {
      let committed: boolean | null;
      try {
        this.launchGenerations.abandon(node.id, occupantGeneration);
        committed = this.sessionRecords.currentTenureOf(node.id)?.generationUuid === occupantGeneration;
      } catch (error) {
        console.error(`[openrig] handover of ${statusResult.status.seat_ref}: whether it committed could not be read (${error instanceof Error ? error.message : String(error)}).`);
        committed = null;
      }
      if (committed === true) return { stop: null, credential: null };
      const successorStarted = handoverProgress.replacementStarted;
      let credential: HandoverCredentialUnwind | null;
      try { credential = this.seatCredentials?.unwindHandover(seatCredential, successorStarted) ?? null; }
      catch (error) {
        console.error(`[openrig] handover of ${statusResult.status.seat_ref}: the successor credential could not be ${successorStarted ? "revoked" : "given back"} (${error instanceof Error ? error.message : String(error)}).`);
        credential = successorStarted ? "unrevoked" : null;
      }
      if (credential === "unrevoked") {
        console.error(`[openrig] handover of ${statusResult.status.seat_ref}: the successor credential could not be revoked, even on a retry; the credential store still holds it live, so the successor may still act for the seat.`);
      }
      if (!successorStarted || committed === null) return { stop: null, credential };
      if (successor.pane === null) return { stop: "unknown", credential };
      try {
        return { stop: await this.successorLauncher.stopSuccessor(successor.pane), credential };
      } catch (error) {
        console.error(`[openrig] handover of ${statusResult.status.seat_ref}: stopping its successor failed (${error instanceof Error ? error.message : String(error)}).`);
        return { stop: "unknown", credential };
      }
    };
    // workspaces-y6h49: what a failure says when the successor credential could not be revoked, or the successor could not be shown stopped.
    const unwindNote = ({ stop, credential }: HandoverUnwound): string => {
      const unrevoked = credential === "unrevoked";
      const revokeNote = unrevoked
        ? ` successor_credential_unrevoked: the successor's seat credential could not be revoked, even on a retry, so the credential store still holds it live. To revoke it, run: rig seat revoke-credential ${statusResult.status.seat_ref}.`
        : "";
      if (stop === null || stop === "stopped") return revokeNote;
      return revokeNote + ` successor_stop_unconfirmed: the successor in the seat pane ${stop === "still_running" ? "was still running after TERM and KILL" : "could not be shown stopped"}; ${unrevoked ? "its seat credential is not revoked, so it may still act for the seat" : "its seat credential is revoked, so it acts for nobody"}. To end it and start a fresh occupant, run: rig seat launch ${statusResult.status.seat_ref} --fresh --stop --reason "<why>".`;
    };
    let outcome: SeatHandoverResult;
    try {
      outcome = await (async (): Promise<SeatHandoverResult> => {
        // workspaces-950p: every handover cutover (fresh, rebuild, fork) launches a new successor process
        // into the seat workspace, so resolve and project the seat's current startup plan (re-reading the
        // rig's recorded spec source when wired, matching `rig seat launch --fresh`) before launch.
        const resolvedStartup = await this.resolveHandoverStartup({
          rigId: statusResult.status.rig_id,
          logicalId: statusResult.status.logical_id,
          node,
          sessionName: latestSession.sessionName,
        });
        if (!resolvedStartup.ok) return resolvedStartup.refusal;
        replacementWarnings.push(...resolvedStartup.warnings);
        const { freshStartup, storedStartup } = resolvedStartup;
        const startupContext = freshStartup
          ?? (storedStartup?.ok && storedStartup.context.runtime === node.runtime ? storedStartup.context : null);
        const files = startupContext ? startupContext.resolvedStartupFiles.filter((file) => file.appliesOn.includes("fresh_start")) : [];
        const phases = partitionStartupFiles(files, (file) => {
          try { return this.readStartupFile?.(file) ?? ""; } catch { return ""; }
        });
        const deliverPostLaunchStartup = parsed.source.mode === "fresh";
        const declaredPaths = deliverPostLaunchStartup ? phases.postLaunch.map((file) => file.path) : [];
        if (files.filter((file) => file.orientation === "role").length > 1) {
          return { ok: false, code: "successor_create_failed", message: "Handover startup declares multiple roles; nothing was sent.", guidance: "Select one role and retry." };
        }
        if (new Set(declaredPaths).size !== declaredPaths.length) {
          return { ok: false, code: "successor_create_failed", message: "Handover startup has duplicate send_text paths; nothing was sent.", guidance: "Remove the duplicate startup declaration and retry." };
        }
        const claudeManagedBlockFile = this.rigRepo.getRigClaudeManagedBlockFile(statusResult.status.rig_id);
        const codexManagedBlockDestination = this.rigRepo.getRigManagedBlockDestination(statusResult.status.rig_id, "codex");
        const piManagedBlockDestination = this.rigRepo.getRigManagedBlockDestination(statusResult.status.rig_id, "pi");
        const withManagedBlocks = (binding: import("./runtime-adapter.js").NodeBinding): import("./runtime-adapter.js").NodeBinding => ({
          ...binding,
          ...(claudeManagedBlockFile ? { claudeManagedBlockFile } : {}),
          ...(codexManagedBlockDestination ? { codexManagedBlockDestination } : {}),
          ...(piManagedBlockDestination ? { piManagedBlockDestination } : {}),
        });
        const deliveries: StartupDeliveryResult[] = [];
        let roleEvidence: DeliveredRoleEvidence = { kind: "none" };
        const startupDelivery = startupContext ? {
          beforeLaunch: async (adapter: RuntimeAdapter, binding: import("./runtime-adapter.js").NodeBinding) => {
            // OF-32 N6 / workspaces-950p: reconcile S04 skills right before projection/launch, after cutover is committed
            // (resolveFreshSeatStartup already preflight-checked them read-only before touching the retiree).
            if (freshStartup && this.seatStartupSource) {
              const skills = projectRereadSkills(this.seatStartupSource, freshStartup);
              if (!skills.ok) throw new Error(`${skills.message} No successor was started.`);
              replacementWarnings.push(...freshStartup.sourceWarnings);
            }
            const projectedBinding = withManagedBlocks(binding);
            const projectionResult = await adapter.project(startupContext.plan, projectedBinding);
            replacementWarnings.push(...(projectionResult.warnings ?? []));
            if (projectionResult.failed.length > 0) {
              throw new Error(projectionResult.failed.map((f) => `Projection failed for ${f.effectiveId}: ${f.error}`).join("; "));
            }
            if (adapterStartupContent(adapter) === "withhold") return;
            const { result } = await deliverStartupWithRoleEvidence(adapter, phases.preLaunch, projectedBinding);
            deliveries.push(result); replacementWarnings.push(...(result.warnings ?? []));
            if (result.failed.length) throw new Error(result.failed.map((failure) => `${failure.path}: ${failure.error}`).join("; "));
          },
          afterReady: async (adapter: RuntimeAdapter, binding: import("./runtime-adapter.js").NodeBinding) => {
            if (adapterStartupContent(adapter) === "withhold") return;
            if (deliverPostLaunchStartup && phases.postLaunch.length) {
              const send = async (text: string, file: ResolvedStartupFile) => {
                if (!occupantGeneration || !binding.tmuxSession || !this.tmuxAdapter.messageHandOff?.takes(binding.tmuxSession)) throw new Error("successor startup receipt unavailable");
                const delivered = await this.deliverThroughPump(binding.tmuxSession, text, handoverStartupKind(file.path), occupantGeneration, predecessorGeneration ?? null);
                if (!delivered.ok) throw new Error(delivered.message);
              };
              const { result } = await deliverStartupWithRoleEvidence(adapter, phases.postLaunch, withManagedBlocks(binding), send);
              deliveries.push(result); replacementWarnings.push(...(result.warnings ?? []));
              if (result.failed.length) throw new Error(result.failed.map((failure) => `${failure.path}: ${failure.error}`).join("; "));
            }
            roleEvidence = classifyDeliveredRoleEvidence(deliveries);
            if (roleEvidence.kind === "ambiguous") throw new Error("successor role delivery is ambiguous");
          },
        } : undefined;
        // workspaces-o9o.123, finding 4 & workspaces-vf4pb.1: a fork continues the forked conversation, so the successor runs in the
        // mode that conversation was launched in (its session row); a fresh or rebuilt successor is a new conversation and takes the
        // seat's effective Code Mode (default-on policy unless explicitly opted out or Claude remote_control).
        const successorCodeMode = forkSource
          ? this.sessionRecords.conversationCodeModeOf(forkSource.value)
          : resolveEffectiveCodeMode({
              runtime: node.runtime,
              declared: node.codeMode,
              remoteControl: node.remoteControl,
              claudeConfigDir: node.claudeConfigDir,
              rigName: statusResult.status.rig_name,
            });
        // workspaces-2cmxa / review-284 F1: the successor pins what it runs; a Codex successor not running Code Mode is pinned off.
        const successorCodeModePin = resolveCodeModeLaunchPin({ runtime: node.runtime, runs: successorCodeMode });
        const launch = await this.successorLauncher.createSuccessor({
          // Seam B: the successor is the SAME seat continuing — persisted policy posture carries.
          // 0.5.2-07 model fidelity: carry the seat's SPEC-pinned model so the successor launch reads the
          // spec (else the running topology drifts from the founder-designed one at every handover).
          // A4-profile: likewise carry the codex config profile (adapter emits -p) — the restore path
          // already threads it; handover must too, or a profile-pinned codex seat reverts at handover.
          node: { id: node.id, runtime: node.runtime, cwd: node.cwd, kernelAuthority: permissionOverride.kernelAuthority, teamPermissionDefault: permissionOverride.teamPermissionDefault, nonInterruptive: this.rigRepo.getRigNonInterruptive(statusResult.status.rig_id), launchPosture: effectivePosture, ...(effectivePermissionMode ? { permissionMode: effectivePermissionMode } : {}), model: node.model, effort: this.facts.effort(node.id)?.effective ?? undefined, ...(node.remoteControl ? { remoteControl: true } : {}), ...(node.chrome ? { chrome: true } : {}), ...(node.askInModal ? { askInModal: true } : {}), ...(successorCodeModePin !== undefined ? { codeMode: successorCodeModePin } : {}), ...(node.claudeConfigDir ? { claudeConfigDir: node.claudeConfigDir } : {}), codexConfigProfile: node.codexConfigProfile ?? undefined },
          departingSessionName: latestSession.sessionName,
          ...(beforeTermination ? { beforeTermination } : {}),
          beforeReplacement: () => { this.eventBus.emit({ type: "seat.handover_started", rigId: statusResult.status.rig_id, nodeId: node.id, logicalId: statusResult.status.logical_id, sessionName: latestSession.sessionName }); },
          occupantGeneration,
          ...(startupDelivery ? { startupDelivery } : {}),
          ...(seatCredential ? { seatCredential: seatCredential.credential.reveal() } : {}),
          // OPR.0.5.5.5: a fork-sourced successor launches as a NATIVE FORK of the
          // resolved id — it carries the incumbent context from its first byte.
          ...(forkSource ? { forkSource } : {}),
          onSuccessorPane: (pane) => { successor.pane = pane; },
          onReplacementStarted: () => {
            handoverProgress.replacementStarted = true;
            if (predecessorGeneration) this.facts.invalidateLaunchObservation(predecessorGeneration);
          },
        });
        successor.pane = launch.tmuxPane ?? successor.pane;
        if (!launch.ok) {
          return {
            ok: false,
            // The folder is the person's to fix, so the launcher's refusal code reaches the caller (409), as for launch and restore.
            code: launch.code === "seat_cwd_unusable" ? "seat_cwd_unusable" : launch.code === "claude_config_dir_missing" ? "claude_config_dir_missing" : "successor_create_failed",
            message: `Handover failed at step "${launch.step}": ${launch.message}`,
            // The registry binding is unchanged (commit never ran). A resolve_pane failure leaves the live
            // retiree wholly untouched; a failure after the in-place respawn leaves the seat re-wakeable from
            // its provider session file (never destroyed). Inspect tmux/daemon logs and retry.
            guidance: launch.code === "seat_cwd_unusable"
              ? HANDOVER_CWD_REFUSAL_GUIDANCE
              : launch.code === "claude_config_dir_missing"
              ? "Create the seat's Claude home and log in to it, or clear the seat's choice with rig seat set-claude-home <seat> --clear; the retiree was not touched."
              : launch.step === "resolve_pane"
              // workspaces-o5hv N2: a refusal at resolve_pane comes before the retiree's pane is touched, so the generic "after the
              // in-place respawn" advice does not apply.
              ? "Nothing was touched: the retiree still runs and the seat's registry binding is unchanged. Fix the cause named above and retry."
              : "The seat's registry binding is unchanged. If the failure was after the in-place respawn, the seat is re-wakeable from its provider session file. Inspect tmux/daemon logs and retry.",
          };
        }
        // OF-32 / workspaces-950p: persist the refreshed startup context once the spec-re-read successor is live,
        // so later restores or stored replays match what this handover projected.
        if (freshStartup && (freshStartup.source.kind === "spec" || freshStartup.resolvedSpec) && this.startupContextWriter && node.runtime) {
          try {
            this.startupContextWriter.record({
              nodeId: node.id,
              entries: freshStartup.plan.entries,
              resolvedStartupFiles: freshStartup.resolvedStartupFiles,
              startupActions: freshStartup.startupActions,
              runtime: node.runtime,
              ...(freshStartup.resolvedSpec ? { provenance: freshStartup.resolvedSpec } : {}),
            });
          } catch (error) {
            replacementWarnings.push(`Refreshed startup context could not be saved: ${error instanceof Error ? error.message : String(error)}`);
          }
        }

        // 3. fresh: deliver the captured restore packet to the live successor BEFORE
        //    continuity verify (a blank occupant is a relaunch, not a handover).
        //    discovered is operator-prepared and needs no delivery.
        let contextDelivered = false;
        // OPR.0.5.3.5 mini-req 7 — the authored recap pointer leg, resolved through the injected
        // reader; every outcome labeled (present with chain depth / named absence / omitted when
        // the resolver itself is absent).
        let authoredRecapInfo: { authoredRecap?: { address: string; chainLength: number }; authoredRecapAbsentReason?: string } | null = null;
        if (this.authoredRecapResolver) {
          const authored = this.authoredRecapResolver(input.seatRef);
          authoredRecapInfo = "address" in authored
            ? { authoredRecap: authored }
            : { authoredRecapAbsentReason: authored.absentReason };
        }
        if (parsed.source.mode === "fresh") {
          // B16 — the recap was resolved at step 1b (pre-launch); an unavailable verdict rides the
          // packet as a NAMED line, never a silent omission.
          const resolved = "recap" in predecessorRecapResolution ? predecessorRecapResolution : null;
          const delivered = await this.deliverRestorePacket(launch.tmuxSession, { successor: occupantGeneration, current: predecessorGeneration ?? null }, {
            seatRef: input.seatRef,
            reason,
            departingSession: latestSession.sessionName,
            capturedContext,
            recap: resolved?.recap,
            recordPath: resolved?.recordPath,
            recapUnavailableReason: resolved ? undefined : (predecessorRecapResolution as { unavailableReason: string }).unavailableReason,
            ...(authoredRecapInfo ?? {}),
          });
          if (!delivered.ok) {
            // Partial: the successor is live in the preserved pane but the context packet never landed —
            // unwind the discovery candidate (cleanup marks it vanished; it NEVER kills the preserved seat)
            // and leave the binding unchanged (no false-green). The seat is re-wakeable from its session file.
            await this.successorLauncher.cleanup(launch.tmuxSession, launch.discoveredId);
            return {
              ok: false,
              code: "context_delivery_failed",
              message: `Handover failed at step "deliver-restore-packet": ${delivered.message}`,
              guidance: "The successor candidate was unwound and the seat's binding is unchanged; the seat is re-wakeable from its provider session file. Retry after tmux delivery is healthy.",
            };
          }
          contextDelivered = true;
        }

        // OPR.0.5.5.5 — per-source execution outcome, recorded on the result so the
        // operator sees exactly what carried context (fork origin / primed set).
        let sourceOutcome: SeatHandoverMutationResult["sourceOutcome"];
        // A fork's own id is never its parent's (the fork source) or the retiring occupant's; either answer
        // from the launch-time capture is treated as not captured.
        const trimmedLaunch = launch.resumeToken?.trim();
        const launchedId = trimmedLaunch !== undefined && trimmedLaunch.length > 0 ? trimmedLaunch : null;
        const trimmedRetiree = this.sessionRecords.resumeTokenOf(latestSession.id)?.trim();
        const retireeId = trimmedRetiree !== undefined && trimmedRetiree.length > 0 ? trimmedRetiree : null;
        const forkOwnId = forkSource && launchedId && launchedId !== forkSource.value && launchedId !== retireeId ? launchedId : null;
        const launchToken = forkSource
          ? (forkOwnId ? { token: forkOwnId, resumeType: launch.resumeType } : null)
          : (launchedId ? { token: launchedId, resumeType: launch.resumeType } : null);
        if (parsed.source.mode === "fork" && forkSource) {
          // A fork whose own conversation id wasn't captured at launch commits with no resume token and
          // says so: its exact resumability isn't established until the id is recorded.
          sourceOutcome = forkOwnId
            ? { mode: "fork", forkedFrom: parsed.source.ref, forkId: "captured" }
            : { mode: "fork", forkedFrom: parsed.source.ref, forkId: "pending",
                limit: "The fork's own conversation id wasn't captured at launch, so no resume token is recorded for this seat. It may stay unrecorded (for example when the process has logged more than one conversation); `rig ps --nodes --json` shows whether one has been. Until it is, exact resumption of this conversation isn't established, and a restore of the seat can't resume it; what restore does instead follows the seat's restore policy." };
        }
        if (parsed.source.mode === "rebuild") {
          // rebuild: the successor is a FRESH conversation primed from the seat's
          // durable chain — the live incumbent's context is deliberately not
          // trusted. The executed set, its gaps, and an empty chain are all named.
          const chain = this.rebuildPrimingResolver
            ? this.rebuildPrimingResolver(input.seatRef)
            : { emptyReason: "no rebuild priming resolver wired on this daemon" };
          let primedArtifacts: { address: string; label: string }[] = [];
          let gaps: string[] = [];
          let emptyChainReason: string | undefined;
          if ("artifacts" in chain && chain.artifacts.length > 0) {
            const resolved = resolveRebuildArtifacts(
              { mode: "rebuild", ref: { kind: "artifact_set", value: chain.artifacts.map((artifact) => artifact.address) } },
              { exists: this.rebuildArtifactExists },
            );
            gaps = resolved.gaps;
            if (resolved.ok) {
              const present = new Set(resolved.files.map((file) => file.absolutePath));
              primedArtifacts = chain.artifacts.filter((artifact) => present.has(artifact.address));
            } else {
              emptyChainReason = resolved.error;
            }
          } else {
            emptyChainReason = "artifacts" in chain ? "the durable chain resolved to zero artifacts" : chain.emptyReason;
          }
          sourceOutcome = { mode: "rebuild", primedArtifacts, gaps, ...(emptyChainReason ? { emptyChainReason } : {}) };
          const delivered = await this.deliverRebuildPrimingPacket(launch.tmuxSession, { successor: occupantGeneration, current: predecessorGeneration ?? null }, {
            seatRef: input.seatRef,
            reason,
            departingSession: latestSession.sessionName,
            primedArtifacts,
            gaps,
            emptyChainReason,
          });
          if (!delivered.ok) {
            // Same partial-state contract as the fresh packet: unwind the candidate,
            // binding unchanged, seat re-wakeable — never a false complete.
            await this.successorLauncher.cleanup(launch.tmuxSession, launch.discoveredId);
            return {
              ok: false,
              code: "context_delivery_failed",
              message: `Handover failed at step "deliver-rebuild-priming": ${delivered.message}`,
              guidance: "The successor candidate was unwound and the seat's binding is unchanged; the seat is re-wakeable from its provider session file. Retry after tmux delivery is healthy.",
            };
          }
          contextDelivered = true;
        }

        // 4. Verify continuity + rebind via the EXISTING discovered->commit path.
        //    On any failure, unwind the created successor (no binding to unwind).
        const finalized = await this.finalizeWithDiscovered({
          seatRef: input.seatRef,
          status: statusResult.status,
          node,
          latestSession,
          discoveredRef: launch.discoveredId,
          reportedSource: parsed.source,
          reason,
          operator,
          contextDelivered,
          // B2 (launched/fresh): the launch-scraped resume token captured by the
          // successor launcher is persisted atomically at commit (provenance scrape).
          launchToken,
          occupantGeneration,
          appliedLaunch: launch.appliedLaunch ?? null,
          roleEvidence,
          sourceOutcome,
          codeMode: successorCodeMode,
          cleanup: () => this.successorLauncher.cleanup(launch.tmuxSession, launch.discoveredId),
        });
        // The launch's warnings reach the operator through the result (they were dropped here before workspaces-o9o.10), and so do the relaunch
        // checks' (workspaces-o9o.93: a check that could not be read warns and never refuses).
        // workspaces-dnec: kept with the commit's own warning (a successor token not recorded), never in place of it.
        const warnings = [...replacementWarnings, ...(launch.warnings ?? [])];
        const credentialWarning = !seatCredential ? this.seatCredentials?.missingWarning() : null;
        if (credentialWarning) warnings.push(credentialWarning);
        return warnings.length && finalized.ok && "result" in finalized
          ? { ...finalized, result: { ...finalized.result, warnings: [...warnings, ...(finalized.result.warnings ?? [])] } }
          : finalized;
      })();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // workspaces-sl1 (verify-qa2, second review, F2): every exit that did not commit drops the launch, a throw included. After the
      // commit consumed it (applyHeldLaunchIdentity) this is a no-op: it drops only this exact generation while in flight.
      const unwound = await unwindLaunch();
      if (failureMayBeRecorded()) {
        await this.recordFailureAfterReplacement({ status: statusResult.status, node, sessionName: latestSession.sessionName, reason, operator },
          { code: "handover_failed", message: message + unwindNote(unwound) });
      } else if (handoverProgress.replacementStarted) {
        console.error(`[openrig] handover of ${statusResult.status.seat_ref}: a step after its commit failed (${message}); the handover stays committed.`);
      }
      throw error;
    }
    const note = unwindNote(await unwindLaunch());
    if (note && !outcome.ok) outcome = { ...outcome, message: outcome.message + note };
    if (!outcome.ok && "code" in outcome && failureMayBeRecorded()) {
      await this.recordFailureAfterReplacement({ status: statusResult.status, node, sessionName: latestSession.sessionName, reason, operator }, outcome);
    }
    return outcome;
  }

  /**
   * workspaces-21u5 + workspaces-y6h49: a handover that failed after the retiree's process was replaced is written on the seat (its result,
   * the event, a log line). `decideFailedHandoverBinding` rebinds on hc to a live seat-labelled terminal (so `rig seat launch --fresh --stop`
   * can end it), clears the binding when no live terminal exists (so a binding never names a finished/missing terminal), or keeps a live tmux
   * binding. Recording never replaces the handover's own failure: a recording that fails is logged and the original result still returns.
   */
  private async recordFailureAfterReplacement(
    seat: { status: SeatStatus; node: HandoverSeat; sessionName: SessionName; reason: string; operator: string | null },
    failure: { code: string; message: string },
  ): Promise<void> {
    const where = seat.status.seat_ref;
    try {
      const observed = await observeSolePane(this.tmuxAdapter, seat.sessionName);
      const binding = decideFailedHandoverBinding({ hostKind: this.host.hostKind(), sessionName: seat.sessionName, observed });
      const { event } = this.transitions.recordHandoverFailure({
        rigId: seat.status.rig_id, logicalId: seat.status.logical_id, nodeId: seat.node.id, sessionName: seat.sessionName,
        code: failure.code, message: failure.message, reason: seat.reason, operator: seat.operator, binding, failedAt: this.clock.now(),
      });
      this.eventBus.notifySubscribers(event);
      const bindingSummary = binding.kind === "rebind" && binding.target.attachmentType === "hc"
        ? `The seat's binding now names its live terminal ${binding.target.terminalAddress}.`
        : binding.kind === "clear"
        ? "The seat's binding was cleared (no live terminal)."
        : "The seat's binding is unchanged.";
      console.error(`[openrig] handover of ${where} failed after its process was replaced (${failure.code}): ${failure.message}. ${bindingSummary}`);
    } catch (error) {
      console.error(`[openrig] handover of ${where} failed after its process was replaced (${failure.code}: ${failure.message}), and that failure could not be recorded: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** workspaces-o9o.93: the relaunch checks for replacing the live retiree, and the refusal when one is held that the operator did not name. */
  private async judgeReplacement(seatRef: string, despite: readonly RelaunchCheckName[]): Promise<{
    refusal: Extract<SeatHandoverResult, { code: "relaunch_check_held" }> | null; warnings: string[];
  }> {
    const judged = this.replacementChecks ? await this.replacementChecks.judgeReplacement({ seatRef, despite }) : null;
    if (!judged) return { refusal: null, warnings: [] };
    const blocking = judged.checks ? blockingChecks(judged.checks) : [];
    if (!judged.checks || blocking.length === 0) return { refusal: null, warnings: judged.warnings };
    return {
      refusal: {
        ok: false, code: "relaunch_check_held", relaunchChecks: judged.checks,
        message: `Handover refused before anything was stopped: ${describeHeld(judged.checks, seatRef)}`,
        guidance: `Let the work finish, or hand over anyway with --despite ${blocking.join(" --despite ")} (the --reason is recorded).`,
      },
      warnings: judged.warnings,
    };
  }

  /**
   * The shared discovered->commit path (validation + presence-verify + rebind).
   * `cleanup` is invoked before returning ANY failure so a composer-created
   * successor is unwound; the discovered-source caller passes null (nothing to
   * unwind). The `hasSession` probe here is the continuity/presence verify that
   * runs BEFORE the commit releases the original binding.
   */
  private async finalizeWithDiscovered(input: {
    seatRef: string;
    status: SeatStatus;
    node: HandoverSeat;
    latestSession: LatestNodeSession;
    discoveredRef: string;
    reportedSource: SeatHandoverSource;
    reason: string;
    operator: string | null;
    contextDelivered: boolean;
    /** Launch-scraped resume token for a fresh successor (persisted at commit). */
    launchToken: { token: string; resumeType?: string | undefined } | null;
    /** Source-bound generation reserved before a fresh successor started; null for discovered seats. */
    occupantGeneration: string | null;
    /** Exact enforcing value returned by the launch adapter; absent for adopted/discovered successors. */
    appliedLaunch: AppliedLaunchObservation | null;
    roleEvidence?: DeliveredRoleEvidence;
    /** OPR.0.5.5.5 — per-source execution outcome, threaded onto the result. */
    sourceOutcome?: SeatHandoverMutationResult["sourceOutcome"];
    /** workspaces-o9o.123: the Code Mode the launched successor runs in, recorded on its session row; absent for a discovered one. */
    codeMode?: boolean;
    cleanup: (() => Promise<void>) | null;
  }): Promise<SeatHandoverResult> {
    const fail = async (result: SeatHandoverResult): Promise<SeatHandoverResult> => {
      if (input.cleanup) await input.cleanup();
      return result;
    };

    const discovered = this.discoveryRepo.getDiscoveredSession(input.discoveredRef);
    if (!discovered) {
      return fail({
        ok: false,
        code: "discovered_not_found",
        message: `Discovery record "${input.discoveredRef}" not found.`,
        guidance: "Run discovery and list active discovered sessions before retrying.",
      });
    }
    // #981: a composer-launched successor respawns into the seat's own pane, whose discovery row the
    // previous handover claimed for this same node, and a rescan keeps that claim (#237). That claim is
    // this seat's own, so commit re-claims it. A row claimed by any other node, or a discovered-source
    // successor, still needs an active, unclaimed record.
    const ownPaneClaim = input.reportedSource.mode !== "discovered"
      && discovered.status === "claimed"
      && discovered.claimedNodeId === input.node.id
      && discovered.tmuxSession === input.latestSession.sessionName;
    if (discovered.status !== "active" && !ownPaneClaim) {
      return fail({
        ok: false,
        code: "discovered_not_active",
        message: `Discovery record "${discovered.id}" is ${discovered.status}, not active.`,
        guidance: "Use an active, unclaimed discovered successor session.",
      });
    }
    // A COMPOSER-LAUNCHED successor (fresh/fork/rebuild — OPR.0.5.5.5 executes all
    // three through the same cutover) INTENTIONALLY reuses the departing session's
    // canonical name — it respawns into the retiree's pane in place, preserving the
    // seat name (that is the whole point). Only a DISCOVERED-source successor must
    // be a DISTINCT session; handing a seat to its own current session is a no-op
    // there, so the guard applies to discovered only.
    if (input.reportedSource.mode === "discovered" && discovered.tmuxSession === input.latestSession.sessionName) {
      return fail({
        ok: false,
        code: "successor_is_current",
        message: "Discovered successor is already the current occupant for this seat.",
        guidance: "Use a distinct successor session.",
      });
    }

    const runtimeMismatch = this.checkRuntimeMismatch(input.node.runtime, discovered.runtimeHint);
    if (runtimeMismatch) return fail(runtimeMismatch);

    // #141: a composer-launched successor reuses the seat's own session name, which an archived earlier
    // generation still names in its kept binding. Owners in archived rigs are skipped there, as in removeNode
    // (#174). A discovered successor is a separate session, so any other owner still blocks it.
    const managedOwner = this.lookupManagedOwner(discovered.tmuxSession, input.node.id, input.reportedSource.mode !== "discovered");
    if (managedOwner) {
      return fail({
        ok: false,
        code: "successor_already_managed",
        message: `Successor tmux session "${discovered.tmuxSession}" is already managed by ${managedOwner.logicalId}@${managedOwner.rigName}.`,
        guidance: "Use an unclaimed discovered successor session.",
      });
    }

    let tmuxPresent: boolean;
    try {
      const presence = await probePresence(this.tmuxAdapter, this.host, discovered.tmuxSession);
      // A host that does not answer is a probe failure, not an absent successor (OF-177).
      if (presence === "unknown") throw new Error("the seat host did not answer");
      tmuxPresent = presence === "present";
    } catch (err) {
      return fail({
        ok: false,
        code: "terminal_probe_failed",
        message: `Could not verify successor tmux session "${discovered.tmuxSession}": ${err instanceof Error ? err.message : String(err)}`,
        guidance: "Retry after tmux health is known; probe failures are not treated as absence.",
      });
    }
    if (!tmuxPresent) {
      return fail({
        ok: false,
        code: "successor_tmux_absent",
        message: `Successor tmux session "${discovered.tmuxSession}" is not present.`,
        guidance: "Run discovery again or provide a live discovered successor session.",
      });
    }

    const committed = this.commit({
      seatRef: input.seatRef,
      status: input.status,
      node: input.node,
      latestSession: input.latestSession,
      reportedSource: input.reportedSource,
      reason: input.reason,
      operator: input.operator,
      discovered,
      contextDelivered: input.contextDelivered,
      launchToken: input.launchToken,
      occupantGeneration: input.occupantGeneration,
      appliedLaunch: input.appliedLaunch,
      roleEvidence: input.roleEvidence,
      sourceOutcome: input.sourceOutcome,
      ...(input.codeMode !== undefined ? { codeMode: input.codeMode } : {}),
    });
    if (!committed.ok) return fail(committed);
    this.tmuxAdapter.deliveryGuard?.rebindLifecycle(input.node.id);

    // B2 (discovered): the successor is an operator-prepared live session we did
    // NOT launch, so no launch token was scraped. Best-effort capture its live
    // resume token AT COMMIT — reusing the FR-3 pure derive-helper — so a crash
    // right after handover can still resume (the window FR-3 closes elsewhere).
    // Post-commit + non-blocking (mirrors FR-3): the async derivation cannot run
    // inside better-sqlite3's synchronous transaction. Never logs the token.
    if (input.reportedSource.mode === "discovered" && "result" in committed) {
      await this.captureDiscoveredResumeToken({
        rigId: input.status.rig_id,
        nodeId: input.node.id,
        sessionId: committed.result.newSessionId,
        sessionName: discovered.tmuxSession,
        runtime: input.node.runtime,
      });
    }
    return committed;
  }

  /**
   * B2 — best-effort discovered-mode resume-token capture at commit. Derives the
   * live token via the shared FR-3 derive-helper (pure read), persists it with
   * provenance "adoption" (the rank guard governs clobber), and emits the same
   * captured/preserved/skipped events FR-3 uses. Honest failure = persist
   * nothing + a redacted skip event. NEVER throws, never logs the token.
   */
  private async captureDiscoveredResumeToken(input: {
    rigId: RigId; nodeId: NodeId; sessionId: string; sessionName: SessionName; runtime: string | null;
  }): Promise<void> {
    try {
      const derived = await deriveResumeToken(
        { runtime: input.runtime, sessionName: input.sessionName },
        this.captureDeps,
      );
      if (derived.outcome === "exempt" || derived.outcome === "noop" || input.runtime === null) return;
      const runtime = input.runtime;
      if (derived.outcome === "skipped") {
        this.emitCaptureSkip(input, runtime, derived.reason);
        return;
      }
      // workspaces-dnec: a refusal by the holder rule is named as such, never as a higher-rank token (resumeTokenCaptureRefusal).
      const write = this.sessionRecords.writeResumeToken(input.sessionId, derived.resumeType, derived.token, "adoption");
      try {
        this.eventBus.emit(write.written
          ? {
              type: "session.resume_token_captured",
              rigId: input.rigId, nodeId: input.nodeId, sessionName: input.sessionName, sessionId: input.sessionId,
              runtime, outcome: "captured", resumeType: derived.resumeType, provenance: "adoption", redacted: true,
            }
          : {
              type: "session.resume_token_captured",
              rigId: input.rigId, nodeId: input.nodeId, sessionName: input.sessionName, sessionId: input.sessionId,
              runtime, ...resumeTokenCaptureRefusal(write), resumeType: derived.resumeType, redacted: true,
            });
      } catch { /* best-effort */ }
    } catch {
      // best-effort — capture never fails or blocks the handover
    }
  }

  private emitCaptureSkip(
    input: { rigId: RigId; nodeId: NodeId; sessionId: string; sessionName: SessionName },
    runtime: string,
    reason: "missing_sidecar" | "parse_error" | "probe_timeout" | "invalid_token" | "stale_sidecar" | "process_table_unavailable",
  ): void {
    try {
      this.eventBus.emit({
        type: "session.resume_token_captured",
        rigId: input.rigId, nodeId: input.nodeId, sessionName: input.sessionName, sessionId: input.sessionId,
        runtime, outcome: "skipped", reason, redacted: true,
      });
    } catch { /* best-effort */ }
  }

  /** Best-effort capture of the departing seat's visible terminal before the
   *  successor is created. Never throws; an empty capture is honestly recorded
   *  as "no capture available" in the restore packet. */
  private async captureDepartingContext(departingSession: string): Promise<string> {
    try {
      const screen = await this.tmuxAdapter.capturePaneScreen(departingSession);
      return screen ?? "";
    } catch {
      return "";
    }
  }

  /** OPR.0.5.5.5 — deliver the rebuild priming packet through the same shipped
   *  interactive-text transport as the restore packet. The packet points the
   *  successor at the durable artifacts (it reads them itself) and names every
   *  gap and an empty chain out loud — never a silent partial priming. */
  private async deliverRebuildPrimingPacket(
    successorSession: string,
    occupants: PacketOccupants,
    info: {
      seatRef: string;
      reason: string;
      departingSession: string;
      primedArtifacts: { address: string; label: string }[];
      gaps: string[];
      emptyChainReason?: string | undefined;
    },
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    const lines = [
      `# Seat rebuild handover — ${info.seatRef}`,
      `You are a REBUILT successor for this seat (reason: ${info.reason}, at ${this.clock.now()}). Your predecessor session was ${info.departingSession}; its live context was deliberately NOT carried. Prime yourself from the durable artifacts below, highest trust first.`,
    ];
    if (info.primedArtifacts.length > 0) {
      lines.push("", "Priming artifacts (read each, in order):");
      for (const artifact of info.primedArtifacts) lines.push(`- ${artifact.address} — ${artifact.label}`);
    }
    if (info.gaps.length > 0) {
      lines.push("", "Declared but MISSING on disk (known gaps, named so nothing is silently dropped):");
      for (const gap of info.gaps) lines.push(`- ${gap}`);
    }
    if (info.emptyChainReason) {
      lines.push("", `The durable chain is EMPTY: ${info.emptyChainReason}. You start from seat identity alone — say so in your first status report.`);
    }
    return this.deliverPacket(successorSession, inertPacketText(lines.join("\n")), "rebuild", occupants);
  }

  /** Deliver the captured restore packet to a fresh successor via the shipped
   *  interactive-text transport (send_text + Enter), mirroring the startup
   *  orchestrator's initial-prompt delivery. */
  private async deliverRestorePacket(
    successorSession: string,
    occupants: PacketOccupants,
    info: {
      seatRef: string;
      reason: string;
      departingSession: string;
      capturedContext: string;
      /** The predecessor's bounded from-record recap + record path (omitted when unresolved). */
      recap?: JsonlExchange[] | undefined;
      recordPath?: string | undefined;
      /** B16 — when the recap did not resolve, the NAMED reason (rendered, never silent). */
      recapUnavailableReason?: string | undefined;
      authoredRecap?: { address: string; chainLength: number };
      authoredRecapAbsentReason?: string;
    },
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    const packet = buildRestorePacket({ ...info, handoverAt: this.clock.now() });
    return this.deliverPacket(successorSession, inertPacketText(packet), "restore", occupants);
  }

  /** A seat the pump serves takes its packet through the pump; any other keeps the paste until S5. */
  private deliverPacket(seat: string, text: string, kind: PacketKind, occupants: PacketOccupants): Promise<{ ok: true } | { ok: false; message: string }> {
    return this.tmuxAdapter.messageHandOff?.takes(seat) && occupants.successor !== null
      ? this.deliverThroughPump(seat, text, kind, occupants.successor, occupants.current)
      : this.pasteAndSubmit(seat, text);
  }

  /**
   * The handover goes on only once the seat's gate has recorded the packet, so `ok` never means Enter was accepted. Anything else unwinds the
   * candidate, and the row ends here with it, so no later attempt reaches the unwound seat.
   *
   * The id names the successor's generation, so this packet can never be another occupant's. The row's own generation is the retiring tenure's:
   * the successor has no tenure until commit, and the pump ends lifecycle text at once when a row's generation is not the seat's latest. So a row
   * still open after commit, which no live path leaves, ends there too. A daemon that dies during the wait leaves the row open, and the pump
   * delivers it to the process in the pane, which is the successor the packet was written for, unless a later tenure ended it first.
   */
  private async deliverThroughPump(seat: string, text: string, kind: PacketKind, successor: string, current: string | null): Promise<{ ok: true } | { ok: false; message: string }> {
    const handOff = this.tmuxAdapter.messageHandOff;
    if (!handOff) throw new Error("deliverThroughPump requires messageHandOff");
    const id = messageId(handoverTextId(successor, kind));
    const accepted = handOff.accept({
      id, seat, sender: HANDOVER_PACKET_SENDER, body: text, messageClass: "lifecycle", occupantGeneration: current, identityProvenance: "transport:v1",
    });
    if (accepted.kind === "conflict") return { ok: false, message: `message ${id} already names other text` };
    if (accepted.kind === "ambiguous") return { ok: false, message: accepted.reason };
    if (accepted.kind === "ended") return accepted.received ? { ok: true } : { ok: false, message: accepted.unverifiable ? `message ${id} delivery is unverifiable` : `message ${id} ended without arriving` };
    const waited = await handOff.awaitReceived(id, this.packetWaitMs);
    // A record can land between the wait's last read and this cancel; a cancel that finds the row closed asks again.
    const outcome = waited === "open" && !handOff.cancel(id, "the handover stopped waiting for this packet") ? await handOff.awaitReceived(id, 0) : waited;
    return outcome === "received" ? { ok: true } : { ok: false, message: outcome === "unverifiable" ? `message ${id} delivery is unverifiable` : `the seat's gate did not record the packet within ${String(this.packetWaitMs)} ms` };
  }

  private async pasteAndSubmit(successorSession: string, text: string): Promise<{ ok: true } | { ok: false; message: string }> {
    const sent = await this.tmuxAdapter.sendMessage(successorSession, text);
    if (!sent.ok) {
      return { ok: false, message: (sent as { message?: string }).message ?? "send_text failed" };
    }
    // B16 rework (r2 live door finding): the SHARED paste-then-submit sequencing — the transport's
    // spike-proven 200ms settle between send_text and Enter (session-transport.ts, "Wait 200ms").
    // Without it the multi-KB packet sat STAGED-UNSENT as collapsed paste blocks in the successor's
    // input box (r2 measured 46s until a manual Enter) — the handover committed complete while the
    // packet was never consumed: the staged-not-consumed class, shipped by the product itself.
    await this.sleep(200);
    const submit = await this.tmuxAdapter.submitInput(successorSession);
    if (!submit.ok) {
      return { ok: false, message: (submit as { message?: string }).message ?? "submit failed" };
    }
    return { ok: true };
  }

  private checkRuntimeMismatch(nodeRuntime: string | null, discoveredRuntime: string): SeatHandoverResult | null {
    if (!nodeRuntime || discoveredRuntime === "unknown" || nodeRuntime === discoveredRuntime) {
      return null;
    }
    return {
      ok: false,
      code: "runtime_mismatch",
      message: `Seat expects runtime "${nodeRuntime}", but discovered successor is "${discoveredRuntime}".`,
      guidance: "Use a discovered successor with a matching runtime hint.",
    };
  }

  private archivedSeatRefusal(seatRef: string): SeatHandoverResult | null {
    const status = this.statusService.getStatus(seatRef);
    if (!status.ok && status.code !== "seat_not_found") return null; // the ordinary path reports an ambiguous seat
    const refused = startableSeatRefusal(this.rigRepo, seatRef, status.ok ? status.status.rig_id : null);
    return refused ? { ok: false, code: refused.code, message: refused.message, guidance: "Unarchive the rig first; an archived rig's seats are not handed over." } : null;
  }

  private refuseRuntimeWithoutSuccessor(seatRef: string): SeatHandoverResult | null {
    const status = this.statusService.getStatus(seatRef);
    if (!status.ok) return null; // the ordinary path reports an unknown or ambiguous seat
    let runtime: string | null;
    try {
      const seat = this.facts.seat(status.status.rig_id, status.status.logical_id);
      if (!seat) return this.missingSeatRefusal(seatRef);
      runtime = seat.runtime;
    } catch { return null; }
    if (!runtime || adapterFreshStart(this.runtimeAdapters[runtime]) !== "unsupported") return null;
    return {
      ok: false,
      code: "handover_unsupported_runtime",
      message: `Seat "${seatRef}" runs ${runtime}, and a ${runtime} seat has no handover: ${runtime} owns the conversation, and OpenRig never starts, forks or adopts another one into the seat.`,
      guidance: "Keep the seat as it is; to drive another agent, re-instantiate the seat with that binding.",
    };
  }

  private missingSeatRefusal(seatRef: string): Extract<SeatStatusResult, { ok: false; code: "seat_ref_required" | "seat_not_found" }> {
    return { ok: false, code: "seat_not_found", message: `Seat "${seatRef}" not found`, guidance: "Inspect the seat with: rig seat status <seat>" };
  }

  /**
   * What the handover hands over from, read before anything is changed: the seat's current occupant, its latest session
   * row and, for a fork, the native conversation id. Each missing piece is the refusal the handover gives. The real
   * handover and the dry-run both ask here (OF-142), so a plan is never printed for a handover these refuse.
   * OPR.0.5.5.5 fork: the native id is resolved BEFORE any mutation (the respawn), so a missing/undiscoverable token is an
   * honest pre-mutation refusal — never a blank successor silently reported as a fork, and never a mid-swap abort for a
   * condition knowable up front.
   */
  /**
   * workspaces-950p: resolve the handover successor's startup policy, shared by both dry-run and real
   * cutover. Re-reads the rig's recorded spec source when wired; falls back to stored startup with a
   * named warning on a runtime cutover (`node.runtime !== spec member runtime`, which apply-spec cannot
   * repair); refuses fail-closed on missing/malformed, non-cutover identity drift, or untrusted specs.
   */
  private async resolveHandoverStartup(input: {
    rigId: RigId;
    logicalId: LogicalId;
    node: HandoverSeat;
    sessionName: SessionName;
  }): Promise<
    | { ok: true; freshStartup: FreshStartupContext | null; storedStartup: ReturnType<typeof readStoredStartupContext> | null; warnings: string[] }
    | { ok: false; refusal: Extract<SeatHandoverResult, { ok: false }> }
  > {
    if (this.seatStartupSource && this.startupRecords && this.rigNames) {
      const existsOpt = this.claudeHomeRead
        ? { exists: this.claudeHomeRead.exists }
        : { exists: this.rebuildArtifactExists };
      const sharedDeps = {
        startupRecords: this.startupRecords,
        rigNames: this.rigNames,
        rigRepo: this.rigRepo,
        specReader: this.seatStartupSource,
        runtimeAdapters: this.runtimeAdapters,
        ...existsOpt,
      };
      const sharedInput = {
        rigId: input.rigId,
        nodeId: input.node.id,
        logicalId: input.logicalId,
        runtime: input.node.runtime ?? null,
        cwd: input.node.cwd ?? ".",
        sessionName: input.sessionName,
        storedEscapeGuidance: "launch fresh with rig seat launch --fresh --startup-from stored.",
        refusalGuidance: "Fix the recorded spec source (or run rig seat apply-spec if the seat's identity drifted), or launch fresh with rig seat launch --fresh --startup-from stored.",
      };
      const decided = await resolveFreshSeatStartup(sharedDeps, { ...sharedInput, startupFrom: "spec" });
      if (decided.ok) {
        return {
          ok: true,
          freshStartup: decided.context.runtime === input.node.runtime ? decided.context : null,
          storedStartup: null,
          warnings: [],
        };
      }
      if (decided.code === "startup_source_changed" && decided.runtimeCutover === true) {
        const cutoverWarning = `Spec source was not used for handover because this seat runs on a different runtime than its recorded spec (${decided.message}); handing over with the seat's stored startup context instead.`;
        const storedDecided = await resolveFreshSeatStartup(sharedDeps, { ...sharedInput, startupFrom: "stored" });
        if (storedDecided.ok) {
          return {
            ok: true,
            freshStartup: storedDecided.context.runtime === input.node.runtime ? storedDecided.context : null,
            storedStartup: null,
            warnings: [cutoverWarning],
          };
        }
        return { ok: true, freshStartup: null, storedStartup: null, warnings: [cutoverWarning] };
      }
      if (
        decided.code === "startup_source_unavailable"
        || decided.code === "startup_source_changed"
        || decided.code === "startup_source_untrusted"
      ) {
        return {
          ok: false,
          refusal: {
            ok: false,
            code: decided.code,
            message: decided.message,
            guidance: decided.guidance ?? "Fix the recorded spec source and retry; the current occupant was left as it is.",
          },
        };
      }
      if (decided.code !== "startup_context_missing") {
        console.error(`[openrig] successor startup context unavailable (${decided.code}): ${decided.message}`);
      }
      return { ok: true, freshStartup: null, storedStartup: null, warnings: [] };
    }
    if (this.startupRecords) {
      try {
        return {
          ok: true,
          freshStartup: null,
          storedStartup: readStoredStartupContext(this.startupRecords, input.node.id, input.node.cwd ?? ".", this.rebuildArtifactExists),
          warnings: [],
        };
      } catch (error) {
        console.error(`[openrig] successor startup context unavailable: ${String(error)}`);
      }
    }
    return { ok: true, freshStartup: null, storedStartup: null, warnings: [] };
  }

  private departingOccupant(seatRef: string, source: SeatHandoverSource):
    | { ok: true; status: Extract<SeatStatusResult, { ok: true }>; node: HandoverSeat; latestSession: LatestNodeSession; forkSource: { kind: "native_id"; value: string; pendingIdAllowed: true } | null }
    | { ok: false; refusal: SeatHandoverResult } {
    const statusResult = this.statusService.getStatus(seatRef);
    if (!statusResult.ok) return { ok: false, refusal: statusResult };
    if (!statusResult.status.current_occupant) {
      return { ok: false, refusal: {
        ok: false,
        code: "current_occupant_required",
        message: `Seat "${seatRef}" has no current occupant to hand over from.`,
        guidance: "Start or claim the current seat occupant first, then retry handover.",
      } };
    }
    const node = this.facts.seat(statusResult.status.rig_id, statusResult.status.logical_id);
    if (!node) return { ok: false, refusal: this.missingSeatRefusal(seatRef) };
    const latestSession = this.lookupLatestSession(node.id);
    if (!latestSession) { // defensive: current_occupant is the latest row's name (node-inventory), so a row exists
      return { ok: false, refusal: {
        ok: false,
        code: "current_occupant_required",
        message: `Seat "${seatRef}" has no session row to supersede.`,
        guidance: "Inspect the seat with: rig seat status <seat>",
      } };
    }
    // OF-164: every source but `discovered` respawns the successor INTO the departing occupant's pane, replacing its process.
    // An adopted occupant is a session the person started, which OpenRig never ends (rig seat stop refuses it, rig down
    // leaves it running): refused before anything is touched. A discovered successor leaves it running, so it may proceed.
    if (latestSession.origin === "claimed" && source.mode !== "discovered") {
      return { ok: false, refusal: {
        ok: false,
        code: "adopted_occupant",
        message: `Seat "${seatRef}" is occupied by an adopted session, ${latestSession.sessionName} (origin=claimed), which OpenRig did not start: a handover would replace its process, and OpenRig never ends a session the person started.`,
        guidance: `Stop it yourself; then start the seat fresh with rig seat launch, or hand over to a session you started with --source discovered:<id>.`,
      } };
    }
    if (source.mode !== "fork") return { ok: true, status: statusResult, node, latestSession, forkSource: null };
    const forkRef = source.ref;
    const discovery = this.facts.discoverResumeToken(forkRef);
    if (!discovery.ok) {
      return { ok: false, refusal: {
        ok: false,
        code: discovery.failure.code === "session_not_found" ? "fork_source_not_found" : "resume_token_unavailable",
        message: discovery.failure.message,
        guidance: "Fork needs a resolvable native conversation id. Inspect the source session with: rig ps --nodes",
      } };
    }
    if (!discovery.result.nativeId) {
      return { ok: false, refusal: {
        ok: false,
        code: "resume_token_unavailable",
        message: `No native resume id is discoverable for fork source "${forkRef}" — the conversation may not have produced output yet. No successor was created and the seat is untouched.`,
        guidance: "Retry after the source session has a native conversation id, or use --source fresh.",
      } };
    }
    if (node.runtime && node.runtime !== discovery.result.runtime) {
      return { ok: false, refusal: {
        ok: false,
        code: "runtime_mismatch",
        message: `Seat expects runtime "${node.runtime}", but fork source "${forkRef}" is "${discovery.result.runtime}".`,
        guidance: "Fork from a source session that runs the seat's runtime.",
      } };
    }
    return { ok: true, status: statusResult, node, latestSession, forkSource: { kind: "native_id", value: discovery.result.nativeId, pendingIdAllowed: true } };
  }

  /**
   * OF-131: the real handover refuses a seat whose recorded folder is unusable (`seat_cwd_unusable`, OF-124) before it touches
   * the retiree, because every source except `discovered` (the operator already made that successor) launches a successor
   * into that folder. The dry-run judges the same folder with the same check and wording and touches nothing. A seat with
   * no recorded folder has none to judge. A custom `successorLauncher` carries its own check; this one uses `seatCwdFault`.
   */
  private foreseeSeatCwdRefusal(seatRef: string, sourceMode: SeatHandoverSourceMode): SeatHandoverResult | null {
    if (sourceMode === "discovered") return null;
    const status = this.statusService.getStatus(seatRef);
    if (!status.ok) return null; // the plan just resolved this seat, so this is not expected; the plan stands as before
    const node = this.facts.seat(status.status.rig_id, status.status.logical_id);
    if (!node) return this.missingSeatRefusal(seatRef);
    const departing = this.lookupLatestSession(node.id)?.sessionName ?? seatRef;
    // The successor launcher refuses a gone Claude home before the retiree is touched; the dry run says so too.
    const homeRefusal = claudeConfigDirLaunchRefusal(node.claudeConfigDir, this.seatCwdFault);
    const fault = node.cwd ? this.seatCwdFault(node.cwd) : null;
    if (!fault && homeRefusal) {
      return { ok: false, code: "claude_config_dir_missing", message: `${departing}: ${homeRefusal}`, guidance: "Create the home and log in to it, or clear the seat's choice with rig seat set-claude-home <seat> --clear; nothing was changed." };
    }
    if (!node.cwd || !fault) return null;
    return {
      ok: false,
      code: "seat_cwd_unusable",
      message: handoverCwdRefusalMessage(departing, node.cwd, fault),
      guidance: HANDOVER_CWD_REFUSAL_GUIDANCE,
    };
  }


  /** The seat's latest session row, by id: the same definition node-inventory uses for the `current_occupant` this hands over
   *  from (OF-144 review F2: kept, so the departing row is always the occupant's). It agrees with the reattach rule's
   *  `created_at DESC, id DESC` (adopted-reattach.ts) because every session row is inserted by session-registry.ts with a
   *  monotonic ULID id and the default created_at, which nothing rewrites: a created_at tie falls to the id. They differ
   *  only if the clock steps back a second or more, while a daemon runs or across a daemon restart (the id factory is per
   *  process) (z6 review F5, unit a2). */
  private lookupLatestSession(nodeId: NodeId): LatestNodeSession | null {
    return this.sessionRecords.latestSessionOf(nodeId);
  }

  private lookupManagedOwner(tmuxSession: SessionName, targetNodeId: NodeId, ignoreArchived: boolean): SessionOwner | null {
    return findSessionOwnerOtherThan(this.sessionRecords, tmuxSession, targetNodeId, { ignoreArchived });
  }

  private commit(input: {
    seatRef: string;
    status: SeatStatus;
    node: HandoverSeat;
    latestSession: LatestNodeSession;
    reportedSource: SeatHandoverSource;
    reason: string;
    operator: string | null;
    discovered: ReturnType<DiscoveryRepository["getDiscoveredSession"]> & NonNullable<unknown>;
    contextDelivered: boolean;
    launchToken: { token: string; resumeType?: string | undefined } | null;
    occupantGeneration: string | null;
    appliedLaunch: AppliedLaunchObservation | null;
    roleEvidence?: DeliveredRoleEvidence | undefined;
      sourceOutcome?: SeatHandoverMutationResult["sourceOutcome"];
    codeMode?: boolean;
  }): SeatHandoverResult {
    const handoverAt = this.clock.now();
    // The core decides the commit (binding, origin, continuity, token); the transition adapter only writes it. A refusal writes nothing.
    const decided = decideHandoverCommit({
      hostKind: this.host.hostKind(), discovered: input.discovered, sourceMode: input.reportedSource.mode,
      runtime: input.node.runtime, launchToken: input.launchToken,
    });
    if (!decided.ok) {
      return { ok: false, code: "handover_commit_failed", message: `Seat handover commit failed: ${decided.refusal}`,
        guidance: "Inspect daemon logs and retry after the seat state is consistent." };
    }

    let committed: { newSessionId: string; previousSessionIdsSuperseded: string[]; event: PersistedEvent; successorTokenRefusal: string | null };
    try {
      committed = this.transitions.commitHandover({ ...input, decision: decided.decision, rigId: input.status.rig_id, logicalId: input.status.logical_id, previousSessionName: input.latestSession.sessionName, handoverAt });
    } catch (err) {
      return {
        ok: false,
        code: "handover_commit_failed",
        message: `Seat handover commit failed: ${err instanceof Error ? err.message : String(err)}`,
        guidance: "Inspect daemon logs and retry after the seat state is consistent.",
      };
    }

    // S19 ruling 01530 — the SOLE narrow call: after the commit lands, the activity
    // oracle sees the swap as its own event, keyed by the durable node id, identified
    // by the successor tenure (never the retiree's). In-memory, post-commit, optional.
    // workspaces-21u5 F2: outside the commit's try, so an oracle that throws leaves the committed handover committed, with a warning.
    // workspaces-wlhqq: the successor tenure is the one the commit just registered; its generation, never the successor's session row id.
    const postCommitWarnings: string[] = [];
    try {
      if (this.activityOracle) {
        const successorGeneration = this.sessionRecords.currentTenureOf(input.node.id)?.generationUuid;
        if (!successorGeneration) throw new Error("the committed successor has no occupant generation");
        this.activityOracle.declareOccupantSwap(input.node.id, successorGeneration);
      }
    } catch (err) {
      const message = `the activity oracle was not told of the new occupant: ${err instanceof Error ? err.message : String(err)}. The handover is committed.`;
      console.error(`[openrig] handover of ${input.seatRef}: ${message}`);
      postCommitWarnings.push(message);
    }

    this.eventBus.notifySubscribers(committed.event);
    const postStatus = this.statusService.getStatus(`${input.status.logical_id}@${input.status.rig_name}`);
    const currentStatus = postStatus.ok
      ? {
          sessionStatus: postStatus.status.session_status,
          startupStatus: postStatus.status.startup_status,
          occupantLifecycle: postStatus.status.occupant_lifecycle,
          continuityOutcome: postStatus.status.continuity_outcome,
          handoverResult: postStatus.status.handover_result,
          previousOccupant: postStatus.status.previous_occupant,
          handoverAt: postStatus.status.handover_at,
          restoreOutcome: postStatus.status.restore_outcome,
        }
      : {
          sessionStatus: "running",
          startupStatus: "ready" as const,
          occupantLifecycle: "active" as const,
          continuityOutcome: null,
          handoverResult: handoverResultOf(committed.successorTokenRefusal),
          previousOccupant: input.latestSession.sessionName,
          handoverAt,
          restoreOutcome: input.status.restore_outcome,
        };

    return {
      ok: true,
      result: {
        ok: true,
        dryRun: false,
        mutated: true,
        continuityTransferred: false,
        seat: {
          ref: input.seatRef,
          rigId: input.status.rig_id,
          rigName: input.status.rig_name,
          logicalId: input.status.logical_id,
          podId: input.status.pod_id,
          podNamespace: input.status.pod_namespace,
          runtime: input.status.runtime,
        },
        source: input.reportedSource,
        reason: input.reason,
        operator: input.operator,
        previousOccupant: input.latestSession.sessionName,
        currentOccupant: input.discovered.tmuxSession,
        previousSessionIdsSuperseded: committed.previousSessionIdsSuperseded,
        newSessionId: committed.newSessionId,
        discovery: {
          id: input.discovered.id,
          status: "claimed",
          tmuxSession: input.discovered.tmuxSession,
          tmuxPane: input.discovered.tmuxPane,
        },
        currentStatus,
        handoverAt,
        eventSeq: committed.event.seq,
        ...(input.sourceOutcome ? { sourceOutcome: input.sourceOutcome } : {}),
        sideEffects: {
          departingSessionKilled: false,
          startupContextDelivered: input.contextDelivered,
          provenanceRecordWritten: false,
        },
        ...(committed.successorTokenRefusal || postCommitWarnings.length
          ? { warnings: [
              ...(committed.successorTokenRefusal ? [`the successor's resume token was not recorded: ${committed.successorTokenRefusal}. A restore cannot resume its conversation until it is.`] : []),
              ...postCommitWarnings,
            ] }
          : {}),
      },
    };
  }


}

/** Assemble the restore packet delivered to a fresh successor: seat identity + handover reason +
 *  predecessor session + the captured predecessor terminal, and a bounded LABELED-FROM-RECORD recap
 *  of the last few predecessor exchanges + a receipt line naming the predecessor record path
 *  (honest-degraded). The recap is the permanent claude-runtime leg of scrollback preservation —
 *  claude-code seats run in the tmux alternate screen, which keeps no scrollback buffer, so no
 *  successor pane can natively scroll into the predecessor conversation there; the cutover's
 *  respawn-pane owns native scrollback on codex seats. Never called "scrollback": the label must
 *  make replay unmistakable, because passing a replayed recap off as native history is the one
 *  thing the requirement cannot survive. Exported for unit test. */
export function buildRestorePacket(info: {
  seatRef: string;
  reason: string;
  departingSession: string;
  handoverAt: string;
  capturedContext: string;
  /** The last few predecessor exchanges read from the provider JSONL, bounded on count and per-exchange length. */
  recap?: { role: string; content: string }[] | undefined;
  /** The predecessor provider record path (claude transcript_path / codex rollout_path). */
  recordPath?: string | null | undefined;
  /** B16 — the NAMED reason when no recap resolved; rendered as its own labeled line so the absence
   *  is visible in the pane (honest-degraded means labeled, not silent). */
  recapUnavailableReason?: string | undefined;
  /** OPR.0.5.3.5 mini-req 7 — the AUTHORED seat recap (decisions-with-rationale, written by the
   *  outgoing occupant): rendered as a POINTER to its address (no-copy composition — the packet
   *  never inlines the bytes; the successor pulls by address). */
  authoredRecap?: { address: string; chainLength: number };
  /** Labeled absence for the authored leg (B16 doctrine — never a silent omission). */
  authoredRecapAbsentReason?: string;
}): string {
  const captured = info.capturedContext.trim();
  const lines = [
    "=== OpenRig seat handover — restore context ===",
    `Seat: ${info.seatRef}`,
    `Reason: ${info.reason}`,
    `Predecessor session: ${info.departingSession}`,
    `Handover at: ${info.handoverAt}`,
    "",
    "--- Predecessor terminal (captured) ---",
    captured.length > 0 ? captured : "(no capture available)",
  ];
  // The from-record recap + receipt, ONLY when a record is actually available (no fabrication).
  // B16 — an absent recap is no longer a silent omission: the packet names the reason, so a
  // successor (and the operator reading the pane) can tell "nothing resolved because X" from
  // "the feature never ran".
  if (info.recap && info.recap.length > 0 && info.recordPath) {
    lines.push(
      "",
      "--- Predecessor recap (replayed from record, not the live terminal) ---",
      ...info.recap.map((e) => `${e.role}: ${e.content}`),
      "",
      `Predecessor record: ${info.recordPath}`,
      "  (honest-degraded: durable, true, and grep-able — not human-scrollable; the recap above is replayed from it)",
    );
  } else if (info.recapUnavailableReason) {
    lines.push(
      "",
      `--- Predecessor recap unavailable: ${info.recapUnavailableReason} ---`,
    );
  }
  // The AUTHORED recap leg (mini-req 7): a pointer, never inlined bytes — the
  // successor pulls by address so there is exactly one copy to trust.
  if (info.authoredRecap) {
    const chainNote = info.authoredRecap.chainLength > 0
      ? ` (${String(info.authoredRecap.chainLength)} superseded predecessor${info.authoredRecap.chainLength === 1 ? "" : "s"} retained on the seat tree)`
      : "";
    lines.push(
      "",
      `--- Authored seat recap: ${info.authoredRecap.address}${chainNote} ---`,
      "Composed into handover/post-compaction profiles automatically (rig context profile <pack> --situation handover --rig <rig> --seat <seat>); or read it directly at the seat tree address above.",
    );
  } else if (info.authoredRecapAbsentReason) {
    lines.push(
      "",
      `--- Authored seat recap: ${info.authoredRecapAbsentReason} ---`,
    );
  }
  return lines.join("\n");
}
