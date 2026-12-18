import { InvalidSharedCodexHomeError } from "./shared-codex-home.js";
import { isRetiredRuntime } from "./runtime.js";
import { archivedRigRefusal, type ArchivedRigRefusal } from "./archived-rig.js";
import { CredentialFileRefusedError, type CredentialFileReader } from "./credential-file.js";
import type { LaunchGenerations } from "./launch-ledger.js";
import { claudeConfigDirLaunchRefusal, claudeHomeNoModelFinding, seatClaudeConfigDirEnv, type ClaudeHomeReader } from "./provider/ports.js";
import type { RigRepository } from "./rig-repository.js";
import type { EventBus } from "./event-bus.js";
import type { SeatTerminalSurface } from "./seat-terminal.js";
import type { HostEnvironment } from "./host-environment.js";
import type { TranscriptStore } from "./transcript-store.js";
import type { PersistedEvent } from "./rig-event-types.js";
import { validateSessionName, deriveSessionName, type SessionName } from "./session-name.js";
import {
  startTranscriptRotation,
  getTranscriptRotationOptionsFromEnv,
} from "./transcript-rotation.js";
import { paneBindingFields } from "./binding-pane.js";
import { observeSolePane, paneObservationVerdict, type FreshSeatTerminalDefaults } from "./terminal/ports.js";
import { identityOfVerdict, seatId, type SeatId, type SeatIdentity, type SeatReader } from "./seat/ports.js";
import { ensureCodexSeatHome, formatCodexUntrustedHooksRefusal, type CodexSeatHomeFs } from "./provider/ports.js";
import type { CodexConfigWritePolicy } from "./provider/ports.js";
import { ensureGitWorktreeShim, withWorktreeShimPath, type ShimFiles } from "./git-worktree-shim.js";
import type { OccupantKind } from "./session-registry.js";
import { getSeatCwdFault, seatCwdUnusableMessage, type CwdFs } from "./cwd-resolution.js";
import { recreateProjectRigWorkspace, type ProjectRigFiles } from "./project-rig.js";

import type { Session, Binding, BindingFields } from "./types.js";
import type { Clock } from "./time-values.js";
import type { LogicalId } from "./logical-id.js";
import type { NodeId } from "./node-id.js";
import type { RigId } from "./rig-id.js";
import { UNAVAILABLE_WORKSPACE_REPOSITORY, type WorkspaceRepository } from "./workspace-repository.js";
import { type SeatCredentials, SEAT_CREDENTIAL_ENV } from "./seat-identity/ports.js";
import { seatBeadsActor } from "./seat/ports.js";
import { seatGitEditorEnv } from "./seat/ports.js";

export interface NodeLaunchCommit {
  readonly rigId: RigId;
  readonly nodeId: NodeId;
  readonly logicalId: LogicalId;
  readonly sessionName: SessionName;
  readonly occupantKind: OccupantKind;
  readonly occupantGeneration: string | null;
  readonly freshStart: boolean;
  readonly continuesConversation: boolean;
  readonly binding: BindingFields;
  readonly buildIdentityVerdict?: (sessionId: string) => {
    readonly seatId: SeatId;
    readonly identity: SeatIdentity;
  };
}

export interface NodeLaunchCommitResult {
  readonly sessionId: string;
  readonly persistedEvent: PersistedEvent;
}

/**
 * INV-ARCHIVED-RIG-NO-LAUNCH (workspaces-jjsga, F263): thrown from `NodeLauncherStorage.commitNodeLaunch`
 * inside its SQLite transaction if the rig became archived before launch commit, so the transaction rolls
 * back cleanly and `NodeLauncher` kills the tmux session, abandons credentials, and returns `rig_archived`.
 */
export class RigArchivedLaunchError extends Error {
  readonly refusal: ArchivedRigRefusal;
  constructor(refusal: ArchivedRigRefusal) {
    super(refusal.message);
    this.name = "RigArchivedLaunchError";
    this.refusal = refusal;
  }
}

export interface NodeLauncherStorage {
  /** SEAT-INV-1: read the Seat aggregate snapshot before launching so live occupants and bindings are checked together. */
  readLaunchOccupancy(id: SeatId): ReturnType<SeatReader["launchOccupancy"]>;
  commitNodeLaunch(input: NodeLaunchCommit): NodeLaunchCommitResult;
  readLaunchedSession(rigId: RigId, nodeId: NodeId, sessionId: string): {
    readonly session: Session | undefined;
    readonly binding: Binding | null;
  };
}

export type LaunchResult =
  | { ok: true; sessionName: SessionName; session: Session; binding: Binding; warnings?: string[] | undefined }
  | { ok: false; code: string; message: string };

interface LaunchOpts {
  sessionName?: SessionName;
  cwd?: string | undefined;
  /**
   * Per-seat silence window override (seconds). Currently inert: the
   * live SeatActivityService poller uses the global default (3s) and
   * does not read per-seat windows. Retained for future per-seat-poller
   * decision. Caller plumbs from AgentSpec.profile.activity.
   */
  silenceWindowSeconds?: number | undefined;
  /** A deliberate fresh occupant is distinct from initial rig boot in the tenure ledger. */
  occupantKind?: OccupantKind;
  /** The operator asked for this seat to start fresh (a restore with `--fresh <seat>`); recorded on the session row. */
  freshStart?: boolean;
  /** The launch resumes the seat's saved conversation (a restore with its resume token): the occupant is new, the conversation is the one before's,
   *  so a message waiting for it is not labelled as sent to someone else. Absent: a launch starts a conversation. */
  continuesConversation?: boolean;
}

interface NodeLauncherDeps {
  /** The host, for the home of the OpenRig and Codex folders a seat uses when nothing names one. */
  host: Pick<HostEnvironment, "hostKind" | "homeDir" | "openrigHome"> & Partial<Pick<HostEnvironment, "environment">>;
  /** The workspace repository the project rig's workspace folders are made through (the exclude entry) (startup.ts hands the node adapter); none handed: unavailable, never "not a repository". */
  workspaceRepository?: WorkspaceRepository | undefined;
  storage: NodeLauncherStorage;
  rigRepo: RigRepository;
  /** U12c-4c: the in-flight launch ledger's service, shared with SeatHandoverService and the hook route (one instance, built in the composition root). */
  launchGenerations: LaunchGenerations;
  /** workspaces-8en0: mints each launch's seat credential (OPENRIG_SEAT_CREDENTIAL), bound to the launch's reserved generation. Absent: the
   *  launch carries none, as before this unit. */
  seatCredentials?: SeatCredentials;
  eventBus: EventBus;
  tmuxAdapter: SeatTerminalSurface;
  transcriptStore?: TranscriptStore;
  sessionEnv?: Record<string, string | undefined> | undefined;
  /** Extra launch env for one runtime only (OMP's provider keys), merged over
   *  sessionEnv so other runtimes' seats never receive it. */
  runtimeSessionEnv?: Record<string, Record<string, string | undefined>>;
  /** workspaces-o9o.10: read-only access to a seat's own Claude home, for the no-default-model launch warning. Absent:
   *  no warning (nothing is read). The daemon wires node:fs at startup. */
  claudeHomeRead?: ClaudeHomeReader | undefined;
  /** Default silence window (seconds). Currently used only as the
   *  SeatActivityService global default (3s). Per-seat override via
   *  LaunchOpts is currently inert. */
  defaultSilenceWindowSeconds?: number;
  /**
   * OPR.0.4.6.02 S1 — the SHARED tmux option-defaults applier (mouse/status
   * session-scope + set-clipboard/copy-command server-scope), applied to the
   * just-created session at launch. Injected from startup so the same
   * instance (and its once-per-daemon server-defaults memo) is shared with
   * SuccessorSessionLauncher. When omitted (most unit tests), the launch path
   * skips option application entirely.
   */
  tmuxOptionDefaults?: FreshSeatTerminalDefaults | undefined;
  /** OF-183: whether this daemon may change the shared Codex config.toml a seat home links to. Absent = unrestricted. */
  codexConfigWritePolicy?: CodexConfigWritePolicy | undefined;
  /** workspaces-o9o.151: judges a codex seat's auth.json link and the shared login (required: wired in startup.ts). */
  credentialFiles: CredentialFileReader;
  codexSeatHomeFs?: CodexSeatHomeFs;
  cwdFs?: CwdFs;
  projectRigFiles?: ProjectRigFiles;
  /** workspaces-o9o.50: the git worktree shim's file port. Absent: the seat gets no shim on PATH and nothing is written
   *  (most unit tests). The daemon wires src/adapters/node-shim-files.ts at startup. */
  shimFiles?: ShimFiles | undefined;
  /** Wall clock for unresolved-pane identity verdicts at launch commit. */
  clock: Clock;
}

export class NodeLauncher {
  private readonly storage: NodeLauncherStorage;
  private rigRepo: RigRepository;
  private readonly launchGenerations: LaunchGenerations;
  private readonly seatCredentials: SeatCredentials | null;
  private eventBus: EventBus;
  private tmuxAdapter: SeatTerminalSurface;
  private transcriptStore: TranscriptStore | null;
  private sessionEnv: Record<string, string>;
  private runtimeSessionEnv: Record<string, Record<string, string | undefined>>;
  private claudeHomeRead: ClaudeHomeReader | undefined;
  private codexConfigWritePolicy: CodexConfigWritePolicy | null;
  private readonly credentialFiles: CredentialFileReader;
  private readonly codexSeatHomeFs: CodexSeatHomeFs | undefined;
  private readonly cwdFs: CwdFs | undefined;
  private readonly projectRigFiles: ProjectRigFiles | undefined;
  private tmuxOptionDefaults: FreshSeatTerminalDefaults | null;
  private shimFiles: ShimFiles | undefined;

  private readonly host: Pick<HostEnvironment, "hostKind" | "homeDir" | "openrigHome"> & Partial<Pick<HostEnvironment, "environment">>;

  private readonly workspaceRepository: WorkspaceRepository;
  private readonly clock: Clock;

  constructor(deps: NodeLauncherDeps) {
    this.workspaceRepository = deps.workspaceRepository ?? UNAVAILABLE_WORKSPACE_REPOSITORY;
    this.clock = deps.clock;
    this.host = deps.host;
    this.storage = deps.storage;
    this.rigRepo = deps.rigRepo;
    this.launchGenerations = deps.launchGenerations;
    this.seatCredentials = deps.seatCredentials ?? null;
    this.eventBus = deps.eventBus;
    this.tmuxAdapter = deps.tmuxAdapter;
    this.transcriptStore = deps.transcriptStore ?? null;
    this.sessionEnv = compactEnv(deps.sessionEnv ?? {});
    this.runtimeSessionEnv = deps.runtimeSessionEnv ?? {};
    this.claudeHomeRead = deps.claudeHomeRead;
    this.shimFiles = deps.shimFiles;
    this.tmuxOptionDefaults = deps.tmuxOptionDefaults ?? null;
    this.codexConfigWritePolicy = deps.codexConfigWritePolicy ?? null;
    this.credentialFiles = deps.credentialFiles;
    this.codexSeatHomeFs = deps.codexSeatHomeFs;
    this.cwdFs = deps.cwdFs;
    this.projectRigFiles = deps.projectRigFiles;
  }

  /**
   * Make (or refresh) a Codex seat's own CODEX_HOME, as a launch under `sessionName` would. Seeding is safe beside a running
   * occupant of the same seat: it is built for concurrent launches of one seat (atomic writes, copy-once, move-aside
   * under a claimed name), and the launch repeats it. workspaces-xitf: a fresh launch calls this BEFORE it stops the live
   * occupant, so a seat whose home cannot be made is refused while it still runs.
   */
  async prepareCodexSeatHome(logicalId: LogicalId, sessionName: SessionName): Promise<
    | { ok: true; path: string; warnings: string[] }
    | { ok: false; code: "codex_home_invalid" | "seat_credential_refused" | "codex_seat_home_failed" | "codex_hook_untrusted"; message: string }
  > {
    try {
      if (!this.codexSeatHomeFs) {
        throw new Error("NodeLauncher: codexSeatHomeFs is required to prepare a Codex seat home");
      }
      const seatHome = await ensureCodexSeatHome(sessionName, {
        host: this.host,
        openrigHome: this.sessionEnv["OPENRIG_HOME"],
        sharedCodexHome: this.sessionEnv["CODEX_HOME"],
        ...(this.codexConfigWritePolicy ? { configWritePolicy: this.codexConfigWritePolicy } : {}),
        credentialFiles: this.credentialFiles,
        fs: this.codexSeatHomeFs,
        clock: this.clock,
        skipWriteOnUntrustedHooks: true,
      });
      // workspaces-vax30: fail closed before stopping any live occupant or spawning a Codex pane that would block
      // unattended at "Hooks need review". OpenRig never fabricates trust or widens trust from another seat's key.
      if (seatHome.untrustedHooks.length > 0) {
        return {
          ok: false,
          code: "codex_hook_untrusted",
          message: formatCodexUntrustedHooksRefusal(logicalId, seatHome.untrustedHooks),
        };
      }
      return { ok: true, path: seatHome.path, warnings: seatHome.warnings };
    } catch (err) {
      // workspaces-o9o.151 (ruling (a)): a credential refusal stops the launch, before any session is made.
      if (err instanceof InvalidSharedCodexHomeError) {
        return { ok: false, code: "codex_home_invalid", message: `${logicalId}: ${err.message}` };
      }
      if (err instanceof CredentialFileRefusedError) {
        return { ok: false, code: "seat_credential_refused", message: `${logicalId}: ${err.message}` };
      }
      // workspaces-o5hv (Jim, 2026-12-01; reverses o9o.151's shared-home fallback for this case): any other failure to make the seat's
      // own home also stops the launch before any session is made, naming the failure. A Codex seat never launches on the shared
      // home, where it could take another seat's app-server identity. Optional assets that are absent are skipped inside the seeding
      // and never reach here.
      return {
        ok: false,
        code: "codex_seat_home_failed",
        message: `${logicalId}: this Codex seat's own CODEX_HOME could not be made (${err instanceof Error ? err.message : String(err)}); no session was started, because a Codex seat never launches on the shared home: fix the cause and launch it again`,
      };
    }
  }

  async launchNode(
    rigId: RigId,
    logicalId: LogicalId,
    opts?: LaunchOpts
  ): Promise<LaunchResult> {
    // 1. Validate node exists and is unbound
    const rig = this.rigRepo.getRig(rigId);
    if (!rig) {
      return { ok: false, code: "node_not_found", message: `Rig ${rigId} not found` };
    }
    // workspaces-43k2.19: an archived rig runs nothing. Every launch of a seat's session comes through here (restore, the node and
    // seat launch routes, a pod's first start, a new member), so the rule is asked here once, not left to each door.
    const archived = archivedRigRefusal(this.rigRepo, rigId);
    if (archived) return { ok: false, code: archived.code, message: archived.message };

    const node = rig.nodes.find((n) => n.logicalId === logicalId);
    if (!node) {
      return { ok: false, code: "node_not_found", message: `Node ${logicalId} not found in rig` };
    }

    return this.launchNodeById(rigId, node.id, opts);
  }

  /** Launch the resolved node identity, rechecking it after a lifecycle lease wait. */
  async launchNodeById(rigId: RigId, id: NodeId, opts?: LaunchOpts): Promise<LaunchResult> {
    const rig = this.rigRepo.getRig(rigId);
    if (!rig) return { ok: false, code: "node_not_found", message: `Rig ${rigId} not found` };
    const node = rig.nodes.find((entry) => entry.id === id);
    if (!node) return { ok: false, code: "node_not_found", message: `Node ${id} not found in rig` };
    const logicalId = node.logicalId;

    if (node.runtime !== null && isRetiredRuntime(node.runtime)) {
      return { ok: false, code: "unsupported_runtime", message: `Unsupported runtime '${node.runtime}' for ${logicalId}.` };
    }

    const guard = this.tmuxAdapter.deliveryGuard;
    if (guard && !guard.ownsLifecycle(node.id)) {
      return guard.lifecycle([node.id], () => this.launchNodeById(rigId, id, opts));
    }

    // INV-ARCHIVED-RIG-NO-LAUNCH (workspaces-jjsga, F263): re-check after lifecycle lease wait before creating tmux.
    const archived = archivedRigRefusal(this.rigRepo, rigId);
    if (archived) return { ok: false, code: archived.code, message: archived.message };

    // SEAT-INV-1: check the Seat aggregate's binding AND live occupant(s), not bare node.binding alone.
    const seat = this.storage.readLaunchOccupancy(seatId(rigId, node.logicalId));
    if ((seat?.bound) || (seat === null && node.binding !== null)) {
      return { ok: false, code: "already_bound", message: `Node ${logicalId} is already bound` };
    }
    if (seat?.hasLiveSession) {
      return { ok: false, code: "already_bound", message: `Node ${logicalId} already has a live session` };
    }

    // 2. Derive or validate session name
    const sessionName = opts?.sessionName ?? deriveSessionName(rig.rig.name, logicalId);
    if (!validateSessionName(sessionName)) {
      return {
        ok: false,
        code: "invalid_session_name",
        message: `Derived session name "${sessionName}" does not match OpenRig naming pattern`,
      };
    }

    // OF-69: the backstop for every launch that goes through launchNode (first start, restore, relaunch, `up --existing`,
    // `--startup-from stored`, the TUI). tmux does not refuse a missing `-c` directory: it starts the session in $HOME, so
    // the seat would run in the wrong place with no error. Nothing is created here except a project rig's own missing workspace (below). A seat with no cwd at all
    // has no folder to judge and keeps tmux's default. Callers that stop something first (fresh launch) run the same
    // check earlier, before the stop. The two respawn paths that do not come through here judge the same folder with the
    // same helper (OF-124): restart-in-place (seat-restart-in-place.ts) and handover (successor-session-launcher.ts).
    const seatCwd = opts?.cwd ?? node.cwd ?? undefined;
    // A project rig's own `.workspaces/<seat>` folder is the daemon's to keep: when it is gone (a `git clean -fdx`), the
    // launch makes it again as `rig up` did, then judges it like any other. No other folder is ever created here.
    const cwdFaultOf = (dir: string) => {
      if (!this.cwdFs) throw new Error("NodeLauncher: cwdFs is required to validate seat directories");
      return getSeatCwdFault(dir, this.cwdFs);
    };
    if (seatCwd && cwdFaultOf(seatCwd)?.kind === "missing" && this.projectRigFiles) {
      recreateProjectRigWorkspace(this.workspaceRepository, rig.rig.name, logicalId, seatCwd, this.projectRigFiles);
    }
    const cwdFault = seatCwd ? cwdFaultOf(seatCwd) : null;
    if (seatCwd && cwdFault) {
      return {
        ok: false,
        code: "seat_cwd_unusable",
        message: seatCwdUnusableMessage(logicalId, seatCwd, cwdFault),
      };
    }

    // A seat's own Claude config home must still be a directory: refused here, before any session exists, rather than
    // letting Claude start on a blank home (a login screen) or on the daemon's account.
    const claudeHomeRefusal = claudeConfigDirLaunchRefusal(node.claudeConfigDir, cwdFaultOf);
    if (claudeHomeRefusal) return { ok: false, code: "claude_config_dir_missing", message: `${logicalId}: ${claudeHomeRefusal}` };
    // workspaces-o9o.10: a Claude seat (or its stub stand-in) with its own home and no model of its own launches with no
    // --model; say what Claude will pick when the home sets none either. A warning only: the launch goes on.
    const claudeModelWarning = this.claudeHomeRead && node.claudeConfigDir && !node.model?.trim()
      && (node.runtime === "claude-code" || node.runtime === "stub")
      ? claudeHomeNoModelFinding(node.claudeConfigDir, sessionName, this.claudeHomeRead) : null;

    // 3. Reserve the source-bound occupant generation before the process starts. Reservation is
    // side-effect-free and fail-open: an unavailable ledger yields null and the launch remains valid.
    // workspaces-sl1: also the node's in-flight launch: a hook naming it before the registration below is held for that registration.
    const occupantGeneration = this.launchGenerations.reserve(node.id);
    // workspaces-8en0: the launch's seat credential, bound to that generation. It acts for the seat once the registration below makes the
    // generation current; a launch that ends before that gives it back (finally). No generation, no credential.
    const seatCredential = this.seatCredentials?.mint(node.id, occupantGeneration, "launch") ?? null;
    let launched = false;
    try {

      // Create tmux session with OpenRig identity env vars. A duplicate is a
      // collision, never authority to kill an unmanaged same-name session.
      const openRigEnv = compactEnv({
        OPENRIG_NODE_ID: node.id,
        OPENRIG_SESSION_NAME: sessionName,
        OPENRIG_RUNTIME: node.runtime ?? undefined,
        ...this.sessionEnv,
        ...(node.runtime ? this.runtimeSessionEnv[node.runtime] : undefined),
        ...seatGitEditorEnv(node.runtime, {
          sessionEnv: this.sessionEnv,
          runtimeEnv: this.runtimeSessionEnv,
          inheritedEnv: this.host.environment?.(),
        }),
        BEADS_ACTOR: seatBeadsActor(sessionName, node.runtime, this.runtimeSessionEnv),
        OPENRIG_OCCUPANT_GENERATION: occupantGeneration ?? undefined,
        // Never typed or labelled: the launch channels carry it as a secret (hc terminal.run.env; tmux's 0600 env file).
        [SEAT_CREDENTIAL_ENV]: seatCredential?.credential.reveal(),
        // The seat's own Claude config home (nodes.claude_config_dir). Absent: nothing is exported and the seat keeps the
        // daemon's own selection, byte-for-byte as before (an explicit default home is not the default: #154).
        ...seatClaudeConfigDirEnv(node),
      });
      const codexSeatWarnings: string[] = [];

      // Worktree placement law: every rig seat gets the git shim first on PATH,
      // so 'git worktree add' outside <repo>/.rig-worktrees is refused rather
      // than sprawling into ~/Code as a sibling (171-tree pileup, 2026-10-02;
      // refused, not moved, since workspaces-o9o.102).
      const shimFiles = this.shimFiles;
      if (shimFiles) {
        try {
          const shimHome = this.sessionEnv["OPENRIG_HOME"] ?? this.host.openrigHome();
          await ensureGitWorktreeShim(shimHome, shimFiles);
          withWorktreeShimPath(openRigEnv, shimHome);
        } catch (err) {
          codexSeatWarnings.push(
            `worktree shim materialization failed (${err instanceof Error ? err.message : String(err)}); seat launches without the placement shim`,
          );
        }
      }

      if (node.runtime === "codex") {
        // codex seats get a per-seat CODEX_HOME so their managed app-server
        // freezes THIS seat's env, not the first launcher's on the shared
        // ~/.codex (measured: verify seats resolved identity as
        // queue-worker@kernel through the shared daemon — see codex-seat-home).
        const seatHome = await this.prepareCodexSeatHome(logicalId, sessionName);
        if (!seatHome.ok) return seatHome;
        openRigEnv["CODEX_HOME"] = seatHome.path;
        // OF-115: a profile withheld for carrying a seat identity, or a shared config.toml that sets one, is told to the
        // operator in the launch result, not only on the daemon console.
        codexSeatWarnings.push(...seatHome.warnings);
      }
      // The one place a session is made for a seat, so every launch that comes through here carries the persisted declaration.
      const tmuxResult = await this.tmuxAdapter.createSession(sessionName, seatCwd, openRigEnv, ...(node.remoteControl ? [{ remoteControl: true }] as const : [] as const));
      if (!tmuxResult.ok) {
        return { ok: false, code: tmuxResult.code, message: tmuxResult.message };
      }

      // The session's own non-fatal warnings (#771: the parent-session identity cleanup).
      const launchWarnings: string[] = [...codexSeatWarnings, ...(tmuxResult.warnings ?? []), ...(claudeModelWarning ? [`${logicalId}: ${claudeModelWarning}`] : [])];
      const credentialWarning = !seatCredential ? this.seatCredentials?.missingWarning() : null;
      if (credentialWarning) launchWarnings.push(`${logicalId}: ${credentialWarning}`);

      // Observe the pane before the DB transaction. A concrete pane is committed
      // with session+binding; an unresolved pane gets a durable named verdict in
      // that same transaction rather than carrying an unexplained NULL forward.
      const paneObservation = await observeSolePane(this.tmuxAdapter, sessionName);

      // 3a2. OPR.0.4.6.02 S1 — apply the daemon's tmux option defaults to the
      // JUST-CREATED session via the shared applier (mouse/status session-scope
      // + set-clipboard/copy-command server-scope). Touches only this new
      // session, never an existing one (BR-1 never-retro). Option-set failures
      // come back as non-fatal launch warnings.
      if (this.tmuxOptionDefaults) {
        launchWarnings.push(...(await this.tmuxOptionDefaults.applyToFreshSession(sessionName)));
      }

      // 3b. Start transcript rotation (V1 pre-release CLI/daemon Item 1:
      // bounded capture-pane overwrite replaces the unbounded pipe-pane
      // mechanism). Failures inside individual rotation ticks are silent
      // (best-effort); only the transcript directory not being writable
      // surfaces a launch warning.
      const transcriptStore = this.transcriptStore;
      if (transcriptStore?.enabled) {
        const dirOk = transcriptStore.ensureTranscriptDir(rig.rig.name);
        if (dirOk) {
          const transcriptPath = transcriptStore.getTranscriptPath(rig.rig.name, sessionName);
          startTranscriptRotation(
            transcriptStore.files,
            this.tmuxAdapter,
            sessionName,
            transcriptPath,
            getTranscriptRotationOptionsFromEnv(transcriptStore.settings, transcriptStore.monotonicClock),
            transcriptStore.loopYield,
            transcriptStore.clock,
                    () => getTranscriptRotationOptionsFromEnv(transcriptStore.settings, transcriptStore.monotonicClock),
            transcriptStore.rotationIdentity,
            transcriptStore.monotonicClock,
          );
        } else {
          launchWarnings.push(`Transcript directory creation failed for rig ${rig.rig.name}`);
        }
      }

      // 4. Atomic launch commit: session + binding + launch generation + optional persona/verdict + node.launched event
      let persistedEvent: PersistedEvent;
      let createdSessionId: string;
      try {
        const committed = this.storage.commitNodeLaunch({
          rigId,
          nodeId: node.id,
          logicalId: node.logicalId,
          sessionName,
          occupantKind: opts?.occupantKind ?? "initial",
          occupantGeneration,
          freshStart: opts?.freshStart === true,
          continuesConversation: opts?.continuesConversation === true,
          binding: {
            tmuxSession: sessionName,
            ...paneBindingFields(this.host.hostKind(), paneObservation.ok ? paneObservation.pane : null),
          },
          ...(!paneObservation.ok
            ? {
                buildIdentityVerdict: (sessionId: string) => ({
                  seatId: seatId(rigId, node.logicalId),
                  identity: identityOfVerdict(paneObservationVerdict({
                    nodeId: node.id,
                    sessionId,
                    sessionName,
                    observation: paneObservation,
                    clock: this.clock,
                  })),
                }),
              }
            : {}),
        });
        createdSessionId = committed.sessionId;
        persistedEvent = committed.persistedEvent;
      } catch (err) {
        // DB failed — best-effort tmux cleanup
        await this.tmuxAdapter.killSession(sessionName);
        if (err instanceof RigArchivedLaunchError) {
          return { ok: false, code: err.refusal.code, message: err.refusal.message };
        }
        return {
          ok: false,
          code: "db_error",
          message: err instanceof Error ? err.message : String(err),
        };
      }

      this.tmuxAdapter.deliveryGuard?.rebindLifecycle(node.id);
      if (typeof this.tmuxAdapter.finishLaunchBinding === "function") this.tmuxAdapter.finishLaunchBinding(sessionName);

      // 5. Notify subscribers (best-effort, after commit)
      this.eventBus.notifySubscribers(persistedEvent);

      // 6. Fetch the created session + binding for the caller
      const { session, binding } = this.storage.readLaunchedSession(rigId, node.id, createdSessionId);
      if (!session) {
        throw new Error(`NodeLauncher: committed launch ${createdSessionId} for ${logicalId} missing session`);
      }
      if (!binding) {
        throw new Error(`NodeLauncher: committed launch ${createdSessionId} for ${logicalId} missing binding`);
      }

      launched = true;
      return {
        ok: true,
        sessionName,
        session,
        binding,
        warnings: launchWarnings.length > 0 ? launchWarnings : undefined,
      };
    } finally {
      if (!launched) this.seatCredentials?.abandon(seatCredential);
      // workspaces-sl1 (verify-qa2, second review, F2): every exit drops the launch, a throw included. After the registration
      // consumed it (applyHeldLaunchIdentity) this is a no-op: abandonLaunch drops only this exact generation while still in flight.
      this.launchGenerations.abandon(node.id, occupantGeneration);
    }
  }
}

function compactEnv(input: Record<string, string | undefined>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === "string" && value.length > 0) result[key] = value;
  }
  return result;
}
