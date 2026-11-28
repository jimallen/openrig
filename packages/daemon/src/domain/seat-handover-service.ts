import type { CredentialFileReader } from "./credential-file.js";
import type { LaunchGenerations } from "./launch-ledger.js";
import type { SeatInventory } from "./node-inventory.js";
import type Database from "better-sqlite3";
import { claudeConfigDirLaunchRefusal } from "./claude-config-dir.js";
import { readSeatEffort } from "./seat-effort.js";
import { NativePermissionStore } from "./native-permission-store.js";
import { mintSessionRowId } from "./session-row-id.js";
import type { RigRepository } from "./rig-repository.js";
import { describeResumeTokenRefusal, resumeTokenCaptureRefusal, resumeTokenNotRecorded, type SessionRegistry } from "./session-registry.js";
import type { DiscoveryRepository } from "./discovery-repository.js";
import type { EventBus } from "./event-bus.js";
import type { PaneObservation, SeatDelivery, SessionLifecycle } from "./seat-terminal.js";
import type { HostEnvironment } from "./host-environment.js";
import type { SuccessorTerminal } from "./successor-session-launcher.js";
import type { TmuxOptionDefaultsApplier } from "./tmux-option-defaults.js";
import { SeatStatusService, type SeatStatus, type SeatStatusResult } from "./seat-status-service.js";
import { SeatHandoverPlanner, parseHandoverSource, SEAT_HANDOVER_SOURCE_CAPABILITIES, type SeatHandoverPlan, type SeatHandoverSource, type SeatHandoverSourceMode } from "./seat-handover-planner.js";
import { discoverResumeToken } from "./agent-images/resume-token-discovery.js";
import { resolveRebuildArtifacts } from "./session-source-rebuild-resolver.js";
import { existsSync } from "node:fs";
import { SuccessorSessionLauncher } from "./successor-session-launcher.js";
import { deriveResumeToken, type ResumeTokenCaptureDeps } from "./resume-token-capture.js";
import { validateResumeToken } from "./resume-token-validation.js";
import { adapterFreshStart, type RuntimeAdapter } from "./runtime-adapter.js";
import type { OccupantInvalidator } from "./occupant-invalidator.js";
import type { JsonlExchange } from "./session-jsonl.js";
import type { PersistedEvent } from "./types.js";
import type { AppliedLaunchObservation } from "./permission-drift.js";
import { AppliedLaunchObservationStore } from "./applied-launch-observation-store.js";
import type { SessionRecords } from "./session-records.js";
import { probePresence } from "./session-liveness.js";
import { getSeatCwdFault, handoverCwdRefusalMessage, HANDOVER_CWD_REFUSAL_GUIDANCE, type SeatCwdFault } from "./cwd-resolution.js";
import { inertPacketText } from "./packet-text.js";
import { handoverTextId } from "./seat-messaging/long-message.js";
import { PUMP_PAUSE_RECHECK_MS } from "./seat-messaging/message-pump.js";
import { messageId } from "./seat-messaging/ports.js";
import { blockingChecks, describeHeld, RELAUNCH_CHECK_NAMES, type OccupantReplacementChecks, type RelaunchCheckName, type RelaunchChecks } from "./relaunch-checks.js";
import type { SettingsReader } from "./user-settings/settings-store.js";
import type { LogicalId } from "./logical-id.js";
import type { RigId } from "./rig-id.js";
import type { NodeId } from "./node-id.js";
import type { SessionName } from "./session-name.js";
import type { SeatCredentials } from "./seat-identity/seat-credentials.js";

/**
 * How long a handover waits for the gate to record its packet. Under the pump's pause recheck on purpose: a typed attempt from the pump's
 * timer waits for the handover's lifecycle lease, so one that started during the wait would hold the seat's pass until the lease ends, and
 * then type a packet the handover has already cancelled. So a gated seat gets the one attempt `accept` starts, under this lease.
 */
export const HANDOVER_PACKET_WAIT_MS = PUMP_PAUSE_RECHECK_MS - 3_000;
const HANDOVER_PACKET_SENDER = "handover@system";

type PacketKind = "restore" | "rebuild";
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
  sourceOutcome?:
    | { mode: "fork"; forkedFrom: string; forkId?: "captured" | "pending"; limit?: string }
    | { mode: "rebuild"; primedArtifacts: Array<{ address: string; label: string }>; gaps: string[]; emptyChainReason?: string };
  /** Non-fatal warnings from launching the successor (codex seat home, tmux defaults, a Claude home with no model).
   *  Absent when there are none, and for a discovered successor, which OpenRig did not launch. */
  warnings?: string[];
}

/** workspaces-o9o.93: the handover sources that launch the successor INTO the retiree's pane, force-replacing the live occupant. A discovered
 *  successor is one the operator already made; that handover stops nothing. */
const REPLACES_RETIREE: ReadonlySet<string> = new Set(["fresh", "fork", "rebuild"]);

export type SeatHandoverResult =
  | { ok: true; plan: SeatHandoverPlan; blockers?: Array<{ code: string; message: string; guidance?: string }>; warnings?: string[] }
  | { ok: false; code: "invalid_despite"; message: string; guidance: string }
  | { ok: false; code: "relaunch_check_held"; message: string; guidance: string; relaunchChecks: RelaunchChecks }
  | { ok: true; result: SeatHandoverMutationResult }
  | { ok: false; code: "missing_reason" | "invalid_source" | "successor_creation_not_implemented" | "source_not_supported" | "resume_token_unavailable" | "fork_source_not_found" | "handover_unsupported_runtime"; message: string; guidance: string }
  | { ok: false; code: "current_occupant_required" | "adopted_occupant" | "discovered_not_active" | "successor_tmux_absent" | "successor_already_managed" | "successor_is_current" | "runtime_mismatch"; message: string; guidance: string }
  | { ok: false; code: "discovered_not_found"; message: string; guidance: string }
  | { ok: false; code: "tmux_probe_failed" | "handover_commit_failed" | "successor_create_failed" | "context_delivery_failed" | "seat_cwd_unusable" | "claude_config_dir_missing"; message: string; guidance: string }
  | Extract<SeatStatusResult, { ok: false }>;

interface NodeRow {
  id: NodeId;
  runtime: string | null;
  cwd: string | null;
  // 0.5.2-07: the seat's SPEC-pinned model, threaded onto the successor binding so handover
  // does not silently revert a spec-pinned seat to the runtime default (adapter emits -m/--model).
  model: string | null;
  // 0.5.2-07 A4-profile: the seat's SPEC-pinned codex config profile (nodes.codex_config_profile),
  // threaded onto the successor binding for the same reason as model — the adapter emits `-p <profile>`.
  codex_config_profile: string | null;
  // #75: the seat's authored reasoning effort (nodes.effort). The successor binding reads the shared
  // resolver (OPR.0.7.0.7: a saved seat choice first), not this column alone.
  effort: string | null;
  // The seat's declared remote_control (nodes.remote_control, 1/NULL), threaded onto the successor binding.
  remote_control: number | null;
  // The seat's declared ask_in_modal (nodes.ask_in_modal, 1/NULL; NULL when the column is missing), threaded onto the successor binding.
  ask_in_modal: number | null;
  // The seat's declared code_mode (nodes.code_mode, migration 133, 1/NULL; NULL when the column is missing), threaded the same way.
  code_mode: number | null;
  // The seat's own Claude config home (nodes.claude_config_dir; null = the daemon's own), carried to the successor's env.
  claude_config_dir: string | null;
}

interface SessionRow {
  id: string;
  session_name: SessionName;
  status: string;
  /** `claimed` for a session OpenRig adopted rather than launched (OF-164). */
  origin?: string | null;
}

interface BindingOwnerRow {
  node_id: NodeId;
  logical_id: LogicalId;
  rig_name: string;
}

/** What a seat handover asks of the terminal: delivering the packet, reading the departing screen, probing the successor, and launching it. */
export type SeatHandoverTerminal = SeatDelivery & Pick<PaneObservation, "capturePaneScreen"> & Pick<SessionLifecycle, "probeSession"> & SuccessorTerminal;

interface SeatHandoverServiceDeps {
  /** The seat inventory (U12d-3a): the seat status the planner and the service read. */
  inventory: SeatInventory;
  /** The host: which terminal host the daemon runs on, and its home, which the successor launcher uses for a Codex seat's folders. */
  host: Pick<HostEnvironment, "hostKind" | "homeDir" | "openrigHome">;
  /** The daemon's settings, for the successor launcher this service builds (the readiness window); DEFAULT_SETTINGS when absent
   *  (workspaces-6ul). */
  settings?: SettingsReader;
  db: Database.Database;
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
  /** workspaces-o9o.93: judges replacing the live retiree (the seat's leases and the agent's children), as a fresh launch that stops it does.
   *  Absent: nothing is judged (as before). */
  replacementChecks?: OccupantReplacementChecks;
  /** Passed to the default successor launcher: what is wrong with the seat folder it would hand tmux (tests inject a fake). */
  seatCwdFault?: (cwd: string) => import("./cwd-resolution.js").SeatCwdFault | null;
  now?: () => Date;
  /** OpenRig identity/activity env stamped onto a created successor session,
   *  mirroring the launch identity env. Defaults to {} (the three core identity
   *  vars are always derived internally). */
  sessionEnv?: Record<string, string | undefined>;
  /** Extra env for one runtime only (OMP's provider keys), merged over sessionEnv. */
  runtimeSessionEnv?: Record<string, Record<string, string | undefined>>;
  /** Injectable id source for the successor session name (tests). */
  newSuccessorId?: () => string;
  /** Runtime adapters keyed by runtime — used to launch a fresh successor into
   *  a LIVE agent (B1) before commit. Absent → fresh handover cannot launch. */
  runtimeAdapters?: Record<string, RuntimeAdapter>;
  /** Claude sidecar reader for discovered-mode resume-token capture (B2). */
  contextUsageStore?: ResumeTokenCaptureDeps["contextUsageStore"];
  /** #421 — start time of the pane's current Claude process; a sidecar sampled earlier is skipped. */
  claudeProcessStartedAt?: ResumeTokenCaptureDeps["claudeProcessStartedAt"];
  /** Codex thread-id capturer for discovered-mode resume-token capture (B2). */
  resumeTokenCapturer?: ResumeTokenCaptureDeps["resumeTokenCapturer"];
  /** OPR.0.4.6.PI1 FR-6 — pi-runner sidecar reader for Pi resume-token capture. */
  piRunnerStateStore?: ResumeTokenCaptureDeps["piRunnerStateStore"];
  /** OMP runner sidecar reader for independently isolated OMP seats. */
  ompRunnerStateStore?: ResumeTokenCaptureDeps["ompRunnerStateStore"];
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
  tmuxOptionDefaults?: TmuxOptionDefaultsApplier;
  /** OF-183: forwarded to the successor launcher. */
  codexConfigWritePolicy?: import("./codex-config-write-policy.js").CodexConfigWritePolicy;
  /** workspaces-o9o.10: forwarded to the successor launcher for the no-model warning. */
  claudeHomeRead?: import("./claude-config-dir.js").ClaudeHomeReader;
  /** workspaces-o9o.151: the successor launcher judges a codex seat's auth.json link with it (required: the route wires it). */
  credentialFiles: CredentialFileReader;
  /** workspaces-o9o.50: the git worktree shim's file port, handed to the successor launcher this service builds. */
  shimFiles?: import("./git-worktree-shim.js").ShimFiles;
  /**
   * Ghost-stage (e) seam — the per-store retiring-occupant invalidator, authored by the ghost-stage
   * slice and CALLED once at commit() so the cutover successor never inherits a predecessor's seat-name-
   * keyed state. Optional: absent until the ghost-stage slice lands → the commit call is skipped (never
   * blocking the handover). See occupant-invalidator.ts.
   */
  occupantInvalidator?: OccupantInvalidator;
  /**
   * Resolves the predecessor's bounded from-record recap for the successor boot packet (claude
   * transcript_path / codex rollout_path → parseJsonlExchanges). Optional: absent → the recap
   * sections are omitted honestly. The recap is the permanent claude-runtime leg of scrollback
   * preservation (alternate-screen seats keep no native scrollback); on codex seats the preserved
   * native scrollback is the money proof. Wired in production to ContextUsageStore + parseJsonlExchanges.
   */
  predecessorRecapResolver?: PredecessorRecapResolver;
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
  activityOracle?: { declareOccupantSwap: (seatNodeId: NodeId, generation: string) => void };
  /**
   * OPR.0.5.5.5 — resolves the seat's durable rebuild-priming chain (authored
   * recap chain, LEARNED, restore-packet record) in trust-precedence order for
   * `--source rebuild`. Optional: absent → rebuild executes with a named empty
   * chain. Wired in production to seat-recap-store (listRecapChain) + the
   * topology.root seat layout.
   */
  rebuildPrimingResolver?: (seatRef: string) => { artifacts: Array<{ address: string; label: string }> } | { emptyReason: string };
  /** OPR.0.5.5.5 — filesystem existence check for declared rebuild artifacts
   *  (the session-source-rebuild-resolver seam). Default: node:fs existsSync;
   *  tests inject. */
  rebuildArtifactExists?: (path: string) => boolean;
}

export class SeatHandoverService {
  private db: Database.Database;
  private statusService: SeatStatusService;
  private planner: SeatHandoverPlanner;
  private seatCwdFault: (cwd: string) => SeatCwdFault | null;
  private rigRepo: RigRepository;
  private sessionRegistry: SessionRegistry;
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
  private occupantInvalidator: OccupantInvalidator | null;
  private predecessorRecapResolver: PredecessorRecapResolver | null;
  private authoredRecapResolver: SeatHandoverServiceDeps["authoredRecapResolver"] | null;
  private activityOracle: SeatHandoverServiceDeps["activityOracle"] | null;
  private rebuildPrimingResolver: SeatHandoverServiceDeps["rebuildPrimingResolver"] | null;
  private rebuildArtifactExists: (path: string) => boolean;
  /** Injectable sleep (tests): also carries the shared paste-then-submit settle in deliverRestorePacket. */
  private sleep: (ms: number) => Promise<void>;
  private packetWaitMs: number;
  private appliedLaunchObservations: AppliedLaunchObservationStore;
  private now: () => Date;
  private runtimeAdapters: Record<string, RuntimeAdapter | undefined>;

  constructor(deps: SeatHandoverServiceDeps) {
    if (deps.db !== deps.rigRepo.db) throw new Error("SeatHandoverService: rigRepo must share the same db handle");
    if (deps.db !== deps.sessionRegistry.db) throw new Error("SeatHandoverService: sessionRegistry must share the same db handle");
    if (!deps.sessionRecords.sharesConnectionWith(deps.db)) throw new Error("SeatHandoverService: sessionRecords must share the same db handle");
    if (!deps.discoveryRepo.sharesConnectionWith(deps.db)) throw new Error("SeatHandoverService: discoveryRepo must share the same db handle");
    if (deps.db !== deps.eventBus.db) throw new Error("SeatHandoverService: eventBus must share the same db handle");
    this.db = deps.db;
    this.rigRepo = deps.rigRepo;
    this.sessionRegistry = deps.sessionRegistry;
    this.launchGenerations = deps.launchGenerations;
    this.seatCredentials = deps.seatCredentials ?? null;
    this.sessionRecords = deps.sessionRecords;
    this.discoveryRepo = deps.discoveryRepo;
    this.eventBus = deps.eventBus;
    this.tmuxAdapter = deps.tmuxAdapter;
    this.host = deps.host;
    this.occupantInvalidator = deps.occupantInvalidator ?? null;
    this.activityOracle = deps.activityOracle ?? null;
    this.predecessorRecapResolver = deps.predecessorRecapResolver ?? null;
    this.authoredRecapResolver = deps.authoredRecapResolver ?? null;
    this.rebuildPrimingResolver = deps.rebuildPrimingResolver ?? null;
    this.rebuildArtifactExists = deps.rebuildArtifactExists ?? existsSync;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.packetWaitMs = deps.packetWaitMs ?? HANDOVER_PACKET_WAIT_MS;
    this.appliedLaunchObservations = new AppliedLaunchObservationStore(deps.db);
    this.now = deps.now ?? (() => new Date());
    this.runtimeAdapters = deps.runtimeAdapters ?? {};
    this.statusService = new SeatStatusService({ rigRepo: deps.rigRepo, eventLog: deps.eventBus.eventLog, inventory: deps.inventory });
    this.planner = new SeatHandoverPlanner({ rigRepo: deps.rigRepo, eventLog: deps.eventBus.eventLog, inventory: deps.inventory });
    this.seatCwdFault = deps.seatCwdFault ?? ((cwd) => getSeatCwdFault(cwd));
    this.replacementChecks = deps.replacementChecks ?? null;
    this.successorLauncher = deps.successorLauncher ?? new SuccessorSessionLauncher(deps.tmuxAdapter, deps.discoveryRepo, {
      host: deps.host,
      sessionEnv: deps.sessionEnv,
      runtimeSessionEnv: deps.runtimeSessionEnv,
      newId: deps.newSuccessorId,
      runtimeAdapters: deps.runtimeAdapters,
      readinessTimeoutMs: deps.readinessTimeoutMs,
      readinessSettings: deps.settings,
      sleep: deps.sleep,
      tmuxOptionDefaults: deps.tmuxOptionDefaults,
      ...(deps.codexConfigWritePolicy ? { codexConfigWritePolicy: deps.codexConfigWritePolicy } : {}),
      ...(deps.seatCwdFault ? { seatCwdFault: deps.seatCwdFault } : {}),
      ...(deps.claudeHomeRead ? { claudeHomeRead: deps.claudeHomeRead } : {}),
      credentialFiles: deps.credentialFiles,
      ...(deps.shimFiles ? { shimFiles: deps.shimFiles } : {}),
    });
    this.captureDeps = {
      contextUsageStore: deps.contextUsageStore ?? null,
      claudeProcessStartedAt: deps.claudeProcessStartedAt ?? null,
      resumeTokenCapturer: deps.resumeTokenCapturer ?? null,
      piRunnerStateStore: deps.piRunnerStateStore ?? null,
      ompRunnerStateStore: deps.ompRunnerStateStore ?? null,
    };
  }

  async handover(input: {
    seatRef: string;
    reason?: string | null;
    source?: string | null;
    operator?: string | null;
    dryRun?: boolean;
    /** workspaces-o9o.93: the relaunch checks the operator overrides by name (lease, children). */
    despite?: readonly string[];
  }): Promise<SeatHandoverResult> {
    // pda L2a (design D4 site 4, census row 15): every handover source puts a new conversation in the seat (fresh,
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
        return {
          ok: true, plan: planResult.plan,
          ...(judged?.refusal ? { blockers: [{ code: judged.refusal.code, message: judged.refusal.message, guidance: judged.refusal.guidance }] } : {}),
          ...(judged?.warnings.length ? { warnings: judged.warnings } : {}),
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
      const release = carriesPacket ? this.tmuxAdapter.messageHandOff?.holdContentLane(latestSession.session_name) : undefined;
      try {
        return await guard.lifecycle([node.id], () => this.handover(input));
      } finally {
        release?.();
      }
    }

    const operator = input.operator?.trim() || null;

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

    const capturedContext = await this.captureDepartingContext(latestSession.session_name);
    const predecessorGeneration = this.sessionRecords.currentTenureOf(node.id)?.generationUuid;

    // 1b. B16 — resolve the predecessor's from-record recap NOW, before the successor exists: the
    // claude sidecar is keyed by SESSION NAME and the cutover reuses the canonical name, so once the
    // successor harness boots it overwrites the very sidecar the resolver reads (the live defect:
    // the resolver ran post-launch, read the successor's fresh sidecar, and honestly found nothing —
    // silently). Resolution is a pure read; nothing downstream of it depends on the launch.
    const rawRecapResolution = this.predecessorRecapResolver
      ? this.predecessorRecapResolver({ nodeId: node.id, runtime: node.runtime, sessionName: latestSession.session_name })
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
    let permissionOverride: ReturnType<NativePermissionStore["launchOverride"]>;
    try {
      permissionOverride = new NativePermissionStore(this.db).launchOverride(node.id, node.runtime ?? "");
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
    // write (domain/seat-identity/seat-credentials.ts invariant 1). Given back on every exit that did not commit.
    const seatCredential = this.seatCredentials?.mint(node.id, occupantGeneration, "handover") ?? null;
    const abandonLaunch = () => {
      this.launchGenerations.abandon(node.id, occupantGeneration);
      if (seatCredential && this.sessionRecords.currentTenureOf(node.id)?.generationUuid !== occupantGeneration) this.seatCredentials?.abandon(seatCredential);
    };
    try {
      // workspaces-o9o.123, finding 4: a fork continues the forked conversation, so the successor runs in the mode that conversation was
      // launched in (its session row); a fresh or rebuilt successor is a new conversation and takes the seat's declaration.
      const successorCodeMode = forkSource ? this.sessionRecords.conversationCodeModeOf(forkSource.value) : node.code_mode === 1;
      const launch = await this.successorLauncher.createSuccessor({
        // Seam B: the successor is the SAME seat continuing — persisted policy posture carries.
        // 0.5.2-07 model fidelity: carry the seat's SPEC-pinned model so the successor launch reads the
        // spec (else the running topology drifts from the founder-designed one at every handover).
        // A4-profile: likewise carry the codex config profile (adapter emits -p) — the restore path
        // already threads it; handover must too, or a profile-pinned codex seat reverts at handover.
        node: { id: node.id, runtime: node.runtime, cwd: node.cwd, kernelAuthority: permissionOverride.kernelAuthority, teamPermissionDefault: permissionOverride.teamPermissionDefault, nonInterruptive: this.rigRepo.getRigNonInterruptive(statusResult.status.rig_id), launchPosture: effectivePosture, ...(effectivePermissionMode ? { permissionMode: effectivePermissionMode } : {}), model: node.model, effort: readSeatEffort(this.db, node.id)?.effective ?? undefined, ...(node.remote_control === 1 ? { remoteControl: true } : {}), ...(node.ask_in_modal === 1 ? { askInModal: true } : {}), ...(successorCodeMode ? { codeMode: true } : {}), ...(node.claude_config_dir ? { claudeConfigDir: node.claude_config_dir } : {}), codexConfigProfile: node.codex_config_profile ?? undefined },
        departingSessionName: latestSession.session_name,
        occupantGeneration,
        ...(seatCredential ? { seatCredential: seatCredential.credential.reveal() } : {}),
        // OPR.0.5.5.5: a fork-sourced successor launches as a NATIVE FORK of the
        // resolved id — it carries the incumbent context from its first byte.
        ...(forkSource ? { forkSource } : {}),
        ...(predecessorGeneration
          ? { onReplacementStarted: () => { this.appliedLaunchObservations.invalidateGeneration(predecessorGeneration); } }
          : {}),
      });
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
            : "The seat's registry binding is unchanged. If the failure was after the in-place respawn, the seat is re-wakeable from its provider session file. Inspect tmux/daemon logs and retry.",
        };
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
          departingSession: latestSession.session_name,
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
      const launchedId = launch.resumeToken?.trim() || null;
      const retireeId = this.sessionRecords.resumeTokenOf(latestSession.id)?.trim() || null;
      const forkOwnId = forkSource && launchedId && launchedId !== forkSource.value && launchedId !== retireeId ? launchedId : null;
      const launchToken = forkSource
        ? (forkOwnId ? { token: forkOwnId, resumeType: launch.resumeType } : null)
        : (launchedId ? { token: launchedId, resumeType: launch.resumeType } : null);
      if (parsed.source.mode === "fork" && forkSource) {
        // A fork whose own conversation id wasn't captured at launch commits with no resume token and
        // says so: its exact resumability isn't established until the id is recorded.
        sourceOutcome = forkOwnId
          ? { mode: "fork", forkedFrom: parsed.source.ref ?? latestSession.session_name, forkId: "captured" }
          : { mode: "fork", forkedFrom: parsed.source.ref ?? latestSession.session_name, forkId: "pending",
              limit: "The fork's own conversation id wasn't captured at launch, so no resume token is recorded for this seat. It may stay unrecorded (for example when the process has logged more than one conversation); `rig ps --nodes --json` shows whether one has been. Until it is, exact resumption of this conversation isn't established, and a restore of the seat can't resume it; what restore does instead follows the seat's restore policy." };
      }
      if (parsed.source.mode === "rebuild") {
        // rebuild: the successor is a FRESH conversation primed from the seat's
        // durable chain — the live incumbent's context is deliberately not
        // trusted. The executed set, its gaps, and an empty chain are all named.
        const chain = this.rebuildPrimingResolver
          ? this.rebuildPrimingResolver(input.seatRef)
          : { emptyReason: "no rebuild priming resolver wired on this daemon" };
        let primedArtifacts: Array<{ address: string; label: string }> = [];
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
          departingSession: latestSession.session_name,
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
    } finally {
      // workspaces-sl1 (verify-qa2, second review, F2): every exit that did not commit drops the launch, a throw included. After the
      // commit consumed it (applyHeldLaunchIdentity) this is a no-op: abandonLaunch drops only this exact generation while in flight.
      abandonLaunch();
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
    node: NodeRow;
    latestSession: SessionRow;
    discoveredRef: string;
    reportedSource: SeatHandoverSource;
    reason: string;
    operator: string | null;
    contextDelivered: boolean;
    /** Launch-scraped resume token for a fresh successor (persisted at commit). */
    launchToken: { token: string; resumeType?: string } | null;
    /** Source-bound generation reserved before a fresh successor started; null for discovered seats. */
    occupantGeneration: string | null;
    /** Exact enforcing value returned by the launch adapter; absent for adopted/discovered successors. */
    appliedLaunch: AppliedLaunchObservation | null;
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
      && discovered.tmuxSession === input.latestSession.session_name;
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
    if (input.reportedSource.mode === "discovered" && discovered.tmuxSession === input.latestSession.session_name) {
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
        message: `Successor tmux session "${discovered.tmuxSession}" is already managed by ${managedOwner.logical_id}@${managedOwner.rig_name}.`,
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
        code: "tmux_probe_failed",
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
      if (derived.outcome === "exempt" || derived.outcome === "noop") return;
      const runtime = input.runtime as string; // non-null past exempt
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
      primedArtifacts: Array<{ address: string; label: string }>;
      gaps: string[];
      emptyChainReason?: string;
    },
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    const lines = [
      `# Seat rebuild handover — ${info.seatRef}`,
      `You are a REBUILT successor for this seat (reason: ${info.reason}, at ${this.now().toISOString()}). Your predecessor session was ${info.departingSession}; its live context was deliberately NOT carried. Prime yourself from the durable artifacts below, highest trust first.`,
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
      recap?: JsonlExchange[];
      recordPath?: string;
      /** B16 — when the recap did not resolve, the NAMED reason (rendered, never silent). */
      recapUnavailableReason?: string;
      authoredRecap?: { address: string; chainLength: number };
      authoredRecapAbsentReason?: string;
    },
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    const packet = buildRestorePacket({ ...info, handoverAt: this.now().toISOString() });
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
    const handOff = this.tmuxAdapter.messageHandOff!;
    const id = messageId(handoverTextId(successor, kind));
    const accepted = handOff.accept({
      id, seat, sender: HANDOVER_PACKET_SENDER, body: text, messageClass: "lifecycle", occupantGeneration: current, identityProvenance: "transport:v1",
    });
    if (accepted.kind === "conflict") return { ok: false, message: `message ${id} already names other text` };
    if (accepted.kind === "ambiguous") return { ok: false, message: accepted.reason };
    if (accepted.kind === "ended") return accepted.received ? { ok: true } : { ok: false, message: `message ${id} ended without arriving` };
    const waited = await handOff.awaitReceived(id, this.packetWaitMs);
    // A record can land between the wait's last read and this cancel; a cancel that finds the row closed asks again.
    const outcome = waited === "open" && !handOff.cancel(id, "the handover stopped waiting for this packet") ? await handOff.awaitReceived(id, 0) : waited;
    return outcome === "received" ? { ok: true } : { ok: false, message: `the seat's gate did not record the packet within ${this.packetWaitMs} ms` };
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
    const submit = await this.tmuxAdapter.sendKeystrokes(successorSession, ["Enter"]);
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

  private refuseRuntimeWithoutSuccessor(seatRef: string): SeatHandoverResult | null {
    const status = this.statusService.getStatus(seatRef);
    if (!status.ok) return null; // the ordinary path reports an unknown or ambiguous seat
    let runtime: string | null;
    try { runtime = this.lookupNode(status.status).runtime; } catch { return null; }
    if (!runtime || adapterFreshStart(this.runtimeAdapters[runtime]) !== "unsupported") return null;
    return {
      ok: false,
      code: "handover_unsupported_runtime",
      message: `Seat "${seatRef}" runs ${runtime}, and a ${runtime} seat has no handover: ${runtime} owns the conversation, and OpenRig never starts, forks or adopts another one into the seat.`,
      guidance: "Keep the seat as it is; to drive another agent, re-instantiate the seat with that binding.",
    };
  }

  /**
   * What the handover hands over from, read before anything is changed: the seat's current occupant, its latest session
   * row and, for a fork, the native conversation id. Each missing piece is the refusal the handover gives. The real
   * handover and the dry-run both ask here (OF-142), so a plan is never printed for a handover these refuse.
   * OPR.0.5.5.5 fork: the native id is resolved BEFORE any mutation (the respawn), so a missing/undiscoverable token is an
   * honest pre-mutation refusal — never a blank successor silently reported as a fork, and never a mid-swap abort for a
   * condition knowable up front.
   */
  private departingOccupant(seatRef: string, source: SeatHandoverSource):
    | { ok: true; status: Extract<SeatStatusResult, { ok: true }>; node: NodeRow; latestSession: SessionRow; forkSource: { kind: "native_id"; value: string; pendingIdAllowed: true } | null }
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
    const node = this.lookupNode(statusResult.status);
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
        message: `Seat "${seatRef}" is occupied by an adopted session, ${latestSession.session_name} (origin=claimed), which OpenRig did not start: a handover would replace its process, and OpenRig never ends a session the person started.`,
        guidance: `Stop it yourself; then start the seat fresh with rig seat launch, or hand over to a session you started with --source discovered:<id>.`,
      } };
    }
    if (source.mode !== "fork") return { ok: true, status: statusResult, node, latestSession, forkSource: null };
    const forkRef = source.ref ?? latestSession.session_name;
    const discovery = discoverResumeToken(this.db, forkRef);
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
    if (node.runtime && discovery.result.runtime && node.runtime !== discovery.result.runtime) {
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
    const node = this.lookupNode(status.status);
    const departing = this.lookupLatestSession(node.id)?.session_name ?? seatRef;
    // The successor launcher refuses a gone Claude home before the retiree is touched; the dry run says so too.
    const homeRefusal = claudeConfigDirLaunchRefusal(node.claude_config_dir);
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

  private lookupNode(status: SeatStatus): NodeRow {
    const row = this.db.prepare(
      "SELECT id, runtime, cwd, model, codex_config_profile, effort, remote_control FROM nodes WHERE rig_id = ? AND logical_id = ?"
    ).get(status.rig_id, status.logical_id) as NodeRow;
    if (!row) return row;
    // The seat's own Claude home (migration 129); a database without the column reads as the daemon's own home.
    const hasClaudeHome = this.db.prepare("SELECT 1 FROM pragma_table_info('nodes') WHERE name = 'claude_config_dir'").get() !== undefined;
    row.claude_config_dir = hasClaudeHome
      ? (this.db.prepare("SELECT claude_config_dir AS dir FROM nodes WHERE id = ?").get(row.id) as { dir: string | null }).dir : null;
    // The seat's ask_in_modal declaration (migration 131); a database without the column reads as undeclared.
    const hasAskInModal = this.db.prepare("SELECT 1 FROM pragma_table_info('nodes') WHERE name = 'ask_in_modal'").get() !== undefined;
    row.ask_in_modal = hasAskInModal
      ? (this.db.prepare("SELECT ask_in_modal AS v FROM nodes WHERE id = ?").get(row.id) as { v: number | null }).v : null;
    // The seat's code_mode declaration (migration 133, workspaces-o9o.123); a database without the column reads as undeclared.
    const hasCodeMode = this.db.prepare("SELECT 1 FROM pragma_table_info('nodes') WHERE name = 'code_mode'").get() !== undefined;
    row.code_mode = hasCodeMode
      ? (this.db.prepare("SELECT code_mode AS v FROM nodes WHERE id = ?").get(row.id) as { v: number | null }).v : null;
    return row;
  }

  /** The seat's latest session row, by id: the same definition node-inventory uses for the `current_occupant` this hands over
   *  from (OF-144 review F2: kept, so the departing row is always the occupant's). It agrees with the reattach rule's
   *  `created_at DESC, id DESC` (adopted-reattach.ts) because every session row is inserted by session-registry.ts with a
   *  monotonic ULID id and the default created_at, which nothing rewrites: a created_at tie falls to the id. They differ
   *  only if the clock steps back a second or more, while a daemon runs or across a daemon restart (the id factory is per
   *  process) (z6 review F5, unit a2). */
  private lookupLatestSession(nodeId: NodeId): SessionRow | null {
    return this.sessionRecords.latestSessionOf(nodeId);
  }

  private lookupManagedOwner(tmuxSession: SessionName, targetNodeId: NodeId, ignoreArchived: boolean): BindingOwnerRow | null {
    return this.sessionRecords.ownerOtherThan(tmuxSession, targetNodeId, { ignoreArchived });
  }

  private commit(input: {
    seatRef: string;
    status: SeatStatus;
    node: NodeRow;
    latestSession: SessionRow;
    reportedSource: SeatHandoverSource;
    reason: string;
    operator: string | null;
    discovered: ReturnType<DiscoveryRepository["getDiscoveredSession"]> & NonNullable<unknown>;
    contextDelivered: boolean;
    launchToken: { token: string; resumeType?: string } | null;
    occupantGeneration: string | null;
    appliedLaunch: AppliedLaunchObservation | null;
      sourceOutcome?: SeatHandoverMutationResult["sourceOutcome"];
    codeMode?: boolean;
  }): SeatHandoverResult {
    const handoverAt = this.now().toISOString();
    const tx = this.db.transaction(() => {
      const previousSessionIdsSuperseded = this.sessionRecords.supersedeLiveSessions(input.node.id);

      // The discovery record's pane is what the successor launch observed: on hc that is the address of the terminal the
      // respawn minted (the record's `tmuxPane` field holds it), and the binding follows it, as a binding follows the seat's
      // label. A record with no pane has no terminal to bind: refused inside the transaction, nothing is written.
      if (this.host.hostKind() === "hc") {
        if (!input.discovered.tmuxPane) throw new Error(`The successor record for "${input.discovered.tmuxSession}" names no terminal, so the seat's binding cannot follow it.`);
        this.upsertBinding(input.node.id, { attachmentType: "hc", tmuxSession: input.discovered.tmuxSession, terminalAddress: input.discovered.tmuxPane });
      } else {
        this.upsertBinding(input.node.id, {
          attachmentType: "tmux",
          tmuxSession: input.discovered.tmuxSession,
          tmuxWindow: input.discovered.tmuxWindow,
          tmuxPane: input.discovered.tmuxPane,
        });
      }
      // (e/Class-B): capture the RETIRING occupant's generation BEFORE registerClaimedSession mints the
      // successor's tenure below — after that mint the node's "current" generation IS the successor's
      // (the name is reused), so this is the only point the retiree's generation is resolvable.
      const retiringGeneration =
        this.sessionRecords.currentGenerationOfSessionName(input.latestSession.session_name) ?? undefined;
      // atom-B: a seat handover mints a HANDOVER-kind occupant generation (not the default 'adopt').
      // OF-155 review: a successor OpenRig launched (fresh, fork, rebuild: respawned into the seat's pane) is OpenRig's,
      // so it is recorded 'launched'; only a discovered successor, a session the person started, is 'claimed'.
      const newSession = this.sessionRecords.registerClaimedSession(input.node.id, input.discovered.tmuxSession, {
        kind: "handover",
        reservedGeneration: input.occupantGeneration,
        origin: input.reportedSource.mode === "discovered" ? "claimed" : "launched",
      });
      // workspaces-o9o.123: the mode the successor's conversation was launched in (a fork: the forked conversation's).
      if (input.codeMode !== undefined) this.sessionRecords.recordCodeMode(newSession.id, input.codeMode);
      // W3: registerClaimedSession mints the successor generation. Only now may
      // the exact adapter-returned launch effect be attached to that tenure.
      // The store is best-effort, so observation persistence can never make an
      // otherwise successful handover fail.
      if (input.appliedLaunch) {
        const successorGeneration = this.sessionRecords.currentTenureOf(input.node.id)?.generationUuid;
        if (successorGeneration) {
          this.appliedLaunchObservations.recordGeneration(successorGeneration, input.appliedLaunch);
        }
      }
      // B2 (launched/fresh): persist the launch-scraped resume token atomically
      // with the claim, provenance "scrape" (mirrors StartupOrchestrator's
      // launch-token capture). Validity-guarded; a malformed token is dropped,
      // never a bad write. The token is never logged.
      // workspaces-dnec (verify-qa2 F4): a token the registry refuses (another live seat holds it) leaves the successor without one,
      // so the handover is recorded 'partial', and the result says why (seats named, never the token).
      let successorTokenRefusal: string | null = null;
      if (input.launchToken) {
        const validated = validateResumeToken(input.node.runtime, input.launchToken.token);
        if (validated.ok) {
          const write = this.sessionRecords.writeResumeToken(newSession.id, validated.resumeType, validated.token, "scrape");
          if (resumeTokenNotRecorded(write)) successorTokenRefusal = describeResumeTokenRefusal(write);
        }
      }
      this.discoveryRepo.markClaimed(input.discovered.id, input.node.id);
      // KI-14: the continuity label must describe THIS launch. A NULL here let node-inventory derive
      // the seat's continuity from restore_outcome — a stamp from a restore days earlier — so the
      // 2026-08-22 wave's seats reported fresh/fresh-primed while their panes ran resumed contexts.
      // fresh mode is now verified-blank at launch (successor_pane_not_blank guards it), so 'fresh'
      // is earned; a discovered successor's continuity is genuinely unknown and stays NULL.
      // OPR.0.5.5.5 — the executed source records its own continuity vocabulary
      // (the startup-orchestrator set): fresh->fresh, fork->forked,
      // rebuild->rebuilt; discovered stays null (continuity unknown to us).
      const continuityOutcome = input.reportedSource.mode === "fresh" ? "fresh"
        : input.reportedSource.mode === "fork" ? "forked"
        : input.reportedSource.mode === "rebuild" ? "rebuilt"
        : null;
      this.db.prepare(`
        UPDATE nodes SET
          occupant_lifecycle = 'active',
          continuity_outcome = ?,
          handover_result = ?,
          previous_occupant = ?,
          handover_at = ?
        WHERE id = ?
      `).run(continuityOutcome, successorTokenRefusal ? "partial" : "complete", input.latestSession.session_name, handoverAt, input.node.id);
      // workspaces-sl1: the id the successor's hook reported while it launched (its exact generation, held by the registry, never
      // written to the retiree's row) lands on the successor's row now, through the registry's one decision; after the continuity
      // above, so a fork never takes an id another row holds.
      this.launchGenerations.applyHeld(input.node.id, newSession.id, input.occupantGeneration);

      // Ghost-stage (e) re-key seam — the rebind is done; now invalidate the RETIRING occupant's
      // seat-name-keyed stores so the successor never inherits a ghost (drained compaction stage, frozen
      // telemetry sample, delayed lifecycle message to the retired generation). The ghost-stage slice
      // owns the per-store impls behind OccupantInvalidator; this seat owns this single call. Under the
      // cutover the successor reuses the seat name, so retiring === successor here — Class-A is safe by
      // TIMING (runs before the successor writes) and Class-B is gen-scoped via retiringGeneration (the
      // retiree's generation, captured above pre-mint). Optional dep: absent → skipped, never blocks.
      this.occupantInvalidator?.invalidateRetiringOccupant({
        retiringSessionName: input.latestSession.session_name,
        successorSessionName: input.discovered.tmuxSession,
        retiringGeneration,
      });

      const event = this.eventBus.persistWithinTransaction({
        type: "seat.handover_completed",
        rigId: input.status.rig_id,
        nodeId: input.node.id,
        logicalId: input.status.logical_id,
        previousOccupant: input.latestSession.session_name,
        currentOccupant: input.discovered.tmuxSession,
        source: input.reportedSource.raw,
        reason: input.reason,
        operator: input.operator,
        ...(input.sourceOutcome ? { sourceOutcome: input.sourceOutcome } : {}),
      });
      return { newSessionId: newSession.id, previousSessionIdsSuperseded, event, successorTokenRefusal };
    });

    let committed: { newSessionId: string; previousSessionIdsSuperseded: string[]; event: PersistedEvent; successorTokenRefusal: string | null };
    try {
      committed = tx();
      // S19 ruling 01530 — the SOLE narrow call: after the commit lands, the activity
      // oracle sees the swap as its own event, keyed by the durable node id, identified
      // by the successor tenure (never the retiree's). In-memory, post-commit, optional.
      this.activityOracle?.declareOccupantSwap(input.node.id, committed.newSessionId);
    } catch (err) {
      return {
        ok: false,
        code: "handover_commit_failed",
        message: `Seat handover commit failed: ${err instanceof Error ? err.message : String(err)}`,
        guidance: "Inspect daemon logs and retry after the seat state is consistent.",
      };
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
          handoverResult: committed.successorTokenRefusal ? "partial" as const : "complete" as const,
          previousOccupant: input.latestSession.session_name,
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
        previousOccupant: input.latestSession.session_name,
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
        ...(committed.successorTokenRefusal
          ? { warnings: [`the successor's resume token was not recorded: ${committed.successorTokenRefusal}. A restore cannot resume its conversation until it is.`] }
          : {}),
      },
    };
  }

  private upsertBinding(nodeId: NodeId, fields: SeatBindingWrite): void {
    writeSeatBinding(this.db, nodeId, fields);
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
  recap?: Array<{ role: string; content: string }>;
  /** The predecessor provider record path (claude transcript_path / codex rollout_path). */
  recordPath?: string | null;
  /** B16 — the NAMED reason when no recap resolved; rendered as its own labeled line so the absence
   *  is visible in the pane (honest-degraded means labeled, not silent). */
  recapUnavailableReason?: string;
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
      ? ` (${info.authoredRecap.chainLength} superseded predecessor${info.authoredRecap.chainLength === 1 ? "" : "s"} retained on the seat tree)`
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

/** What a seat's binding row is rewritten to. `hc` names the terminal the core minted (`t7`); a pane id means nothing there. */
export type SeatBindingWrite =
  | { attachmentType: "tmux"; tmuxSession: SessionName; tmuxWindow: string | null; tmuxPane: string | null }
  | { attachmentType: "hc"; tmuxSession: SessionName; terminalAddress: string };

/**
 * Point a node's binding at a new occupant, inserting the row if the node has none. The column DEFAULT is 'tmux' (SQLite
 * cannot change one), so `attachment_type` is always written, and `terminal_address` with it: an hc row carries its
 * address and no pane, and a tmux row clears any address a previous hc binding left (a tmux row never names a terminal).
 * `tmux_session` stays the seat's canonical name in both (the hc terminal name is
 * derived from it).
 */
export function writeSeatBinding(db: Database.Database, nodeId: NodeId, fields: SeatBindingWrite): void {
  const window = fields.attachmentType === "tmux" ? fields.tmuxWindow : null;
  const pane = fields.attachmentType === "tmux" ? fields.tmuxPane : null;
  const address = fields.attachmentType === "hc" ? fields.terminalAddress : null;
  const existing = db.prepare("SELECT id FROM bindings WHERE node_id = ?").get(nodeId) as { id: string } | undefined;
  if (existing) {
    db.prepare(`
      UPDATE bindings SET
        attachment_type = ?,
        tmux_session = ?,
        tmux_window = ?,
        tmux_pane = ?,
        terminal_address = ?,
        external_session_name = NULL,
        updated_at = datetime('now')
      WHERE node_id = ?
    `).run(fields.attachmentType, fields.tmuxSession, window, pane, address, nodeId);
    return;
  }

  db.prepare(`
    INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_window, tmux_pane, terminal_address)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(mintSessionRowId(), nodeId, fields.attachmentType, fields.tmuxSession, window, pane, address);
}
