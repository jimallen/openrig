import { timeTextOf, type Clock } from "./time-values.js";
import { InvalidSharedCodexHomeError } from "./shared-codex-home.js";
import { CredentialFileRefusedError, type CredentialFileReader } from "./credential-file.js";
import { SEAT_CREDENTIAL_ENV } from "./seat-identity/ports.js";
import { seatBeadsActor } from "./seat/ports.js";
import { seatGitEditorEnv } from "./seat/ports.js";
import { claudeConfigDirLaunchRefusal, claudeHomeNoModelFinding, seatClaudeConfigDirEnv, type ClaudeHomeReader } from "./provider/ports.js";
import type { PaneObservation, PanePidReads, SessionControl, SessionLifecycle } from "./seat-terminal.js";
import type { HostEnvironment } from "./host-environment.js";
import type { DiscoveryRepository } from "./discovery-repository.js";
import type { RuntimeHint } from "./discovery-types.js";
import type { RuntimeAdapter, NodeBinding, ReadinessResult, ForkSource } from "./runtime-adapter.js";
import { isAttentionRequiredReadinessCode } from "./runtime-adapter.js";
import type { AppliedLaunchObservation } from "./permission-drift.js";
import { isShellForeground } from "./shell-classifier.js";
import { ensureCodexSeatHome, formatCodexUntrustedHooksRefusal, type CodexSeatHomeFs } from "./provider/ports.js";
import type { CodexConfigWritePolicy } from "./provider/ports.js";
import { resolveReadinessTimeoutMs, type ReadinessWarningSink } from "./readiness-timeout.js";
import { launchFailureSuffix } from "./launch-failure-report.js";
import { DEFAULT_SETTINGS, type SettingsReader } from "./user-settings/ports.js";
import { stopForegroundJob, terminatePaneInPlace, type ForegroundJobStop, type FreshSeatTerminalDefaults, type PaneTerminationResult } from "./terminal/ports.js";
import { UNAVAILABLE_NATIVE_LISTER, type NativeProcessLister } from "./native-process-lineage.js";
import { handoverCwdRefusalMessage, type SeatCwdFault } from "./cwd-resolution.js";
import { ensureGitWorktreeShim, withWorktreeShimPath, type ShimFiles } from "./git-worktree-shim.js";
import type { NodeId } from "./node-id.js";
import type { SessionName } from "./session-name.js";
import type { MonotonicClock } from "./monotonic-clock.js";

/**
 * OPR.0.4.3.04 — the explicit successor-creation seam for the seat-handover
 * full-cycle composer (IMPL-SPEC §2.1b; resolves the rev1-dual BLOCKING B1).
 *
 * It creates an UNMANAGED, discoverable tmux successor for a non-discovered
 * handover source (fresh), routes it through REAL runtime startup so it becomes
 * a LIVE, READY agent (not a bare shell), records it as an ACTIVE discovery
 * candidate, and returns that candidate + the captured launch resume token so
 * the composer can route it through the EXISTING discovered->commit rebind path.
 * It deliberately does NOT `registerClaimedSession`/`upsertBinding` — the
 * session stays unmanaged until the handover `commit` claims it, so the
 * departing seat's binding is never touched before successor readiness.
 *
 * B1 (rev1-dual fix): the successor is launched through the runtime adapter's
 * `launchHarness` + readiness poll — the SAME startup/readiness primitives
 * `StartupOrchestrator` drives — WITHOUT the ahead-of-commit managed-session
 * registration those `StartupOrchestrator.startNode` bookkeeping steps would
 * require (transitionStartup / node_startup_context / updateResumeToken by
 * sessionId all need a registered session row). Driving the adapter primitives
 * directly is how we make the successor a live agent while keeping it unmanaged
 * until commit. Any launch/readiness failure UNWINDS the created session and
 * leaves the original binding intact (commit never runs).
 *
 * Why not `NodeLauncher.launchNode`: it refuses a bound node and, on success,
 * registers a managed session + binding in the same transaction — which would
 * trip `successor_already_managed` in the commit path. This seam creates a
 * DISTINCT unmanaged session instead.
 */
export interface SuccessorNode {
  id: NodeId;
  runtime: string | null;
  cwd: string | null;
  /** OPR.0.4.8.3 Seam B: the departing seat's PERSISTED resolved launch posture —
   *  the successor is a CONTINUITY edge of the same seat, so its policy posture
   *  carries (populated by the caller from node provenance; absent = env decision). */
  launchPosture?: "floor" | "full_bypass" | "auto";
  nonInterruptive?: boolean;
  kernelAuthority?: boolean | undefined;
  teamPermissionDefault?: boolean | undefined;
  permissionMode?: string;
  /** 0.5.2-07 model fidelity: the seat's SPEC-pinned model (nodes.model). The successor is a continuity
   *  edge of the same seat, so its launch must READ THE SPEC — a launch path that drops it makes the
   *  running topology drift from the founder-designed one. Populated by the caller from node provenance;
   *  absent → the adapter emits no model flag (unchanged for legacy/unpinned seats). */
  model?: string | null;
  /** #75: the seat's effort, from the shared resolver (OPR.0.7.0.7 seat-effort.ts). Carried to successor launch. */
  effort?: string | null | undefined;
  /** The seat's declared remote_control (nodes.remote_control): the successor launches with
   *  `--remote-control <its session name>` exactly as the departing occupant did. */
  remoteControl?: boolean;
  chrome?: boolean;
  /** The seat's declared ask_in_modal (nodes.ask_in_modal): the successor launches with the ask-in-modal Stop hook
   *  exactly as the departing occupant did. */
  askInModal?: boolean;
  /** The seat's declared code_mode (nodes.code_mode, workspaces-o9o.123): the successor runs in Code Mode as the departing occupant did. */
  codeMode?: boolean;
  /** The seat's own Claude config home (nodes.claude_config_dir): the successor runs on the same home, and so the same
   *  login and conversation store, as the departing occupant. Absent: nothing exported (the daemon's own selection). */
  claudeConfigDir?: string;
  /** 0.5.2-07 A4-profile: the seat's SPEC-pinned codex config profile (nodes.codex_config_profile).
   *  Same continuity rationale as model — populated by the caller from node provenance; absent → the
   *  adapter emits no -p flag (unchanged for legacy/unpinned seats). */
  codexConfigProfile?: string | null | undefined;
}

export type SuccessorLaunchResult =
  | {
      ok: true;
      discoveredId: string;
      tmuxSession: SessionName;
      tmuxPane: string;
      resumeToken?: string | undefined;
      resumeType?: string | undefined;
      appliedLaunch?: AppliedLaunchObservation | undefined;
      /**
       * OPR.0.4.6.02 S1 — non-fatal tmux option-default warnings from the
       * fresh successor's launch (mouse/status/clipboard). Present only when
       * an option-set degraded; omitted (undefined) on the clean path so the
       * shape stays byte-compatible with pre-02 successors.
       */
      warnings?: string[];
    }
  | {
      ok: false;
      code: string;
      step: "create_successor" | "resolve_pane" | "start_agent";
      message: string;
      /** True once the predecessor process has been replaced in its pane. */
      replacementStarted: boolean;
      /** workspaces-y6h49: the pane the successor was launched into, once it is known (a failure after the blank shell was found). */
      tmuxPane?: string;
    };

/** What launching a successor into a seat's pane asks of the terminal: reading panes, respawning, and the blank shell to respawn into. */
export type SuccessorTerminal = PaneObservation & SessionLifecycle & Pick<SessionControl, "getDefaultShell"> & PanePidReads;

export class SuccessorSessionLauncher {
  private readonly monotonicClock: MonotonicClock;
  private tmuxAdapter: SuccessorTerminal;
  private host: Pick<HostEnvironment, "hostKind" | "homeDir" | "openrigHome"> & Partial<Pick<HostEnvironment, "environment">>;
  private discoveryRepo: DiscoveryRepository;
  private sessionEnv: Record<string, string | undefined>;
  private runtimeSessionEnv: Record<string, Record<string, string | undefined>>;
  private runtimeAdapters: Record<string, RuntimeAdapter>;
  private readinessTimeoutMs: number | undefined;
  private readinessSettings: SettingsReader;
  private readinessWarning: ReadinessWarningSink | undefined;
  private sleep: (ms: number) => Promise<void>;
  private codexConfigWritePolicy: CodexConfigWritePolicy | null;
  private readonly credentialFiles: CredentialFileReader;
  private readonly codexSeatHomeFs: CodexSeatHomeFs | undefined;
  private readonly clock: Clock | undefined;
  private exitPollMs: number;
  private exitTimeoutMs: number;
  private seatCwdFault: (cwd: string) => SeatCwdFault | null;
  private claudeHomeRead: ClaudeHomeReader | null;
  private shimFiles: ShimFiles | null;
  private listProcesses: NativeProcessLister;
  private localPane: (paneId: string) => boolean;

  constructor(
    tmuxAdapter: SuccessorTerminal,
    discoveryRepo: DiscoveryRepository,
    opts: {
      monotonicClock: MonotonicClock;
      /** Which terminal host the daemon runs on and its home, for the Codex seat folders a successor's seat uses when nothing names one (the HostEnvironment startup.ts builds). */
      host: Pick<HostEnvironment, "hostKind" | "homeDir" | "openrigHome"> & Partial<Pick<HostEnvironment, "environment">>;
      sessionEnv?: Record<string, string | undefined> | undefined;
      /** Extra env for one runtime only, merged over sessionEnv (see NodeLauncher). */
      runtimeSessionEnv?: Record<string, Record<string, string | undefined>> | undefined;
      newId?: (() => string) | undefined;
      /** Runtime adapters keyed by runtime, used to launch + ready-probe the
       *  successor agent. Absent → a fresh successor cannot be launched. */
      runtimeAdapters?: Record<string, RuntimeAdapter> | undefined;
      /** Explicit readiness timeout in ms; otherwise use the runtime setting. */
      readinessTimeoutMs?: number | undefined;
      readinessSettings?: SettingsReader | undefined;
      readinessWarning?: ReadinessWarningSink | undefined;
      /** Injectable sleep (tests). */
      sleep?: ((ms: number) => Promise<void>) | undefined;
      /**
       * OPR.0.4.6.02 S1 — the SHARED tmux option-defaults applier. A FRESH
       * successor is a new operator/agent seat (same launch-only class as
       * NodeLauncher), so it gets the same mouse/status/clipboard defaults on
       * its just-created session. Omitted → option application is skipped.
       */
      tmuxOptionDefaults?: FreshSeatTerminalDefaults | undefined;
      /** OF-183: whether this daemon may change the shared Codex config.toml a seat home links to. Absent = unrestricted. */
      codexConfigWritePolicy?: CodexConfigWritePolicy;
      /** workspaces-o9o.151: judges a codex seat's auth.json link and the shared login (required). */
      credentialFiles: CredentialFileReader;
      codexSeatHomeFs?: CodexSeatHomeFs;
      clock?: Clock;
      /** Cutover retiree-exit poll interval + total bounded timeout (per graceful/forced phase). */
      exitPollMs?: number;
      exitTimeoutMs?: number;
      /** What is wrong with the folder the successor is handed (null when it is a directory). Tests inject a fake. */
      seatCwdFault?: (cwd: string) => SeatCwdFault | null;
      /** workspaces-o9o.10: reads the seat's own Claude home for the no-model warning, as NodeLauncher does. Absent: no warning. */
      claudeHomeRead?: ClaudeHomeReader;
      /** workspaces-o9o.50: the git worktree shim's file port, as NodeLauncher takes it: the successor's PATH starts with
       *  <OPENRIG_HOME>/rig-bin, refreshed first. Absent: no shim on PATH and nothing is written (most unit tests). */
      shimFiles?: ShimFiles;
      /** workspaces-y6h49: the process table, for stopping a successor that will not be committed. Absent: the stop reads "unknown". */
      listProcesses?: NativeProcessLister;
      /** workspaces-y6h49: whether a pane runs on this machine, so its pid is one this daemon can signal (hc: an address with a machine
       *  is not). Absent: every pane is local, as on tmux. */
      localPane?: (paneId: string) => boolean;
    },
  ) {
    this.monotonicClock = opts.monotonicClock;
    this.host = opts.host;
    this.seatCwdFault = opts.seatCwdFault ?? (() => null);
    this.tmuxAdapter = tmuxAdapter;
    this.discoveryRepo = discoveryRepo;
    this.sessionEnv = opts.sessionEnv ?? {};
    this.runtimeSessionEnv = opts.runtimeSessionEnv ?? {};
    this.runtimeAdapters = opts.runtimeAdapters ?? {};
    this.readinessTimeoutMs = opts.readinessTimeoutMs;
    this.readinessSettings = opts.readinessSettings ?? DEFAULT_SETTINGS;
    this.readinessWarning = opts.readinessWarning;
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.codexConfigWritePolicy = opts.codexConfigWritePolicy ?? null;
    this.credentialFiles = opts.credentialFiles;
    this.codexSeatHomeFs = opts.codexSeatHomeFs;
    this.clock = opts.clock;
    this.exitPollMs = opts.exitPollMs ?? 100;
    this.exitTimeoutMs = opts.exitTimeoutMs ?? 3_000;
    this.claudeHomeRead = opts.claudeHomeRead ?? null;
    this.shimFiles = opts.shimFiles ?? null;
    this.listProcesses = opts.listProcesses ?? UNAVAILABLE_NATIVE_LISTER;
    this.localPane = opts.localPane ?? (() => true);
  }

  /**
   * Create the unmanaged successor tmux session, launch it into a LIVE agent,
   * and record it as an active discovery candidate. The candidate satisfies the
   * discovered->commit guards: active (upsert sets status='active'), distinct
   * name, matching runtime hint, unmanaged (no binding/session claims it),
   * tmux-present (just created). The returned resume token (if any) is the
   * launch-scraped token the composer persists at commit (B2 for fresh).
   */
  async createSuccessor(input: {
    node: SuccessorNode;
    departingSessionName: SessionName;
    occupantGeneration?: string | null;
    /** workspaces-8en0: the successor's seat credential (OPENRIG_SEAT_CREDENTIAL), carried as a secret through the respawn's 0600 env file. */
    seatCredential?: string;
    /** Reuse startup delivery around the successor harness without launching it twice. */
    startupDelivery?: {
      beforeLaunch(adapter: RuntimeAdapter, binding: NodeBinding): Promise<void>;
      afterReady(adapter: RuntimeAdapter, binding: NodeBinding): Promise<void>;
    };
    /** Synchronous physical-cutover observer; runs after the retiree is proven gone and before respawn. */
    onReplacementStarted?: () => void;
    /** workspaces-y6h49 (review-258 F1): told the successor's pane as soon as it is resolved after the respawn, before the agent starts, so a
     *  throw at any later step (the discovery record write, say) still leaves the caller able to stop the successor in that pane. */
    onSuccessorPane?: (paneId: string) => void;
    /** Internal deferred-renewal check, called under the handover lease immediately before termination. */
    beforeTermination?: () => Promise<boolean>;
    /** Persist the lifecycle start before the retiring process is touched. */
    beforeReplacement: () => void;
    /** OPR.0.5.5.5 fork source: the successor launches as a NATIVE FORK of this
     *  resolved id (adapter forkSource seam) — it carries the incumbent's
     *  conversation from its first byte; the returned resume token is the NEW
     *  post-fork token, never the parent's. Absent → a plain fresh launch. */
    forkSource?: ForkSource;
  }): Promise<SuccessorLaunchResult> {
    // CUTOVER MODEL (plan 411c43de): a SEAT = one durable tmux session; the successor takes over the
    // retiree's EXACT pane via respawn-pane, so the canonical session name is PRESERVED (no -h shuffle)
    // and native scrollback survives — predecessor history stays above the successor boot (the money
    // proof). The retiree exits in place; its provider session file is the durable wake target, so the
    // new unwind invariant is that a failed successor NEVER destroys that recoverable state.
    const departingSession = input.departingSessionName;

    // OpenRig identity env mirrors NodeLauncher.launchNode's pattern so the successor self-identifies +
    // reports activity like a launched seat. OPENRIG_SESSION_NAME is the PRESERVED canonical name.
    const env = compactEnv({
      OPENRIG_NODE_ID: input.node.id,
      OPENRIG_SESSION_NAME: departingSession,
      OPENRIG_RUNTIME: input.node.runtime ?? undefined,
      ...this.sessionEnv,
      ...(input.node.runtime ? this.runtimeSessionEnv[input.node.runtime] : undefined),
      ...seatGitEditorEnv(input.node.runtime, {
        sessionEnv: this.sessionEnv,
        runtimeEnv: this.runtimeSessionEnv,
        inheritedEnv: this.host.environment?.(),
      }),
      BEADS_ACTOR: seatBeadsActor(departingSession, input.node.runtime, this.runtimeSessionEnv),
      OPENRIG_OCCUPANT_GENERATION: input.occupantGeneration ?? undefined,
      [SEAT_CREDENTIAL_ENV]: input.seatCredential,
      ...seatClaudeConfigDirEnv(input.node),
    });
    // Same per-seat codex home as fresh launches (see codex-seat-home.ts):
    // without it the successor's codex re-inherits the shared app-server's
    // frozen first-launcher identity. Fail-closed (workspaces-o5hv): a home that
    // cannot be made stops the handover before the retiree is touched; the
    // successor never starts on the shared CODEX_HOME.
    const seatHomeWarnings: string[] = [];
    if (input.node.runtime === "codex") {
      try {
        if (!this.codexSeatHomeFs) {
          throw new Error("SuccessorSessionLauncher: codexSeatHomeFs is required to prepare a Codex seat home");
        }
        if (!this.clock) {
          throw new Error("SuccessorSessionLauncher: clock is required to prepare a Codex seat home");
        }
        const seatHome = await ensureCodexSeatHome(departingSession, {
          host: this.host,
          openrigHome: this.sessionEnv["OPENRIG_HOME"],
          sharedCodexHome: this.sessionEnv["CODEX_HOME"],
          ...(this.codexConfigWritePolicy ? { configWritePolicy: this.codexConfigWritePolicy } : {}),
          credentialFiles: this.credentialFiles,
          fs: this.codexSeatHomeFs,
          clock: this.clock,
          skipWriteOnUntrustedHooks: true,
        });
        // workspaces-vax30: stop the handover before the retiree is touched when the shared config has hooks
        // that have no current-hash trust for this seat.
        if (seatHome.untrustedHooks.length > 0) {
          return {
            ok: false,
            code: "codex_hook_untrusted",
            step: "resolve_pane",
            replacementStarted: false,
            message: formatCodexUntrustedHooksRefusal(departingSession, seatHome.untrustedHooks),
          };
        }
        env["CODEX_HOME"] = seatHome.path;
        seatHomeWarnings.push(...seatHome.warnings); // OF-115: returned as warnings; the handover result carries them and rig seat handover prints them
      } catch (err) {
        // workspaces-o9o.151 (ruling (a)): a credential refusal stops the handover before the retiree is touched.
        if (err instanceof InvalidSharedCodexHomeError) {
          return { ok: false, code: "codex_home_invalid", step: "resolve_pane", replacementStarted: false, message: `${departingSession}: ${err.message}` };
        }
        if (err instanceof CredentialFileRefusedError) {
          return { ok: false, code: "seat_credential_refused", step: "resolve_pane", replacementStarted: false, message: `${departingSession}: ${err.message}` };
        }
        // workspaces-o5hv (Jim, 2026-12-01; reverses o9o.151's shared-home fallback for this case): any other failure to make the seat's
        // own home stops the handover the same way, naming the failure, as a fresh launch does.
        return {
          ok: false, code: "codex_seat_home_failed", step: "resolve_pane", replacementStarted: false,
          message: `${departingSession}: the successor's own CODEX_HOME could not be made (${err instanceof Error ? err.message : String(err)}); the handover stopped and the current occupant was left as it is, because a Codex seat never launches on the shared home: fix the cause and hand over again`,
        };
      }
    }
    // workspaces-o9o.50: the same worktree placement shim a fresh launch gets (NodeLauncher), first on the successor's
    // PATH. Fail-open like the launch: a refusal or failure is a warning and the successor launches without it.
    const shimFiles = this.shimFiles;
    const shimHome = this.sessionEnv["OPENRIG_HOME"];
    if (shimFiles && shimHome) {
      try {
        await ensureGitWorktreeShim(shimHome, shimFiles);
        withWorktreeShimPath(env, shimHome);
      } catch (err) {
        seatHomeWarnings.push(`worktree shim materialization failed (${err instanceof Error ? err.message : String(err)}); the successor launches without the placement shim`);
      }
    }
    const cwd = input.node.cwd ?? undefined;

    // OF-124: respawn-pane, like new-session, starts in $HOME when the folder it is handed is gone, so the successor would
    // run in the wrong place with no error. Refused before the retiree is touched (before any pane probe or stop), with the
    // launcher's refusal code. A seat with no recorded cwd has no folder to judge. Nothing is created.
    const cwdFault = cwd ? this.seatCwdFault(cwd) : null;
    if (cwd && cwdFault) {
      return {
        ok: false,
        code: "seat_cwd_unusable",
        step: "resolve_pane",
        replacementStarted: false,
        message: handoverCwdRefusalMessage(departingSession, cwd, cwdFault),
      };
    }
    // Likewise a seat's own Claude home that is gone: refused before the retiree is touched.
    const claudeHomeRefusal = claudeConfigDirLaunchRefusal(input.node.claudeConfigDir, this.seatCwdFault);
    if (claudeHomeRefusal) {
      return { ok: false, code: "claude_config_dir_missing", step: "resolve_pane", replacementStarted: false, message: `${departingSession}: ${claudeHomeRefusal}` };
    }
    // workspaces-o9o.10: the same no-model warning a fresh launch gives (NodeLauncher), for a Claude seat (or its stub
    // stand-in) with its own home and no model of its own. A warning only: the handover goes on.
    const claudeModelWarning = this.claudeHomeRead && input.node.claudeConfigDir && !input.node.model?.trim()
      && (input.node.runtime === "claude-code" || input.node.runtime === "stub")
      ? claudeHomeNoModelFinding(input.node.claudeConfigDir, departingSession, this.claudeHomeRead) : null;
    if (claudeModelWarning) seatHomeWarnings.push(claudeModelWarning);

    // 1. Resolve the DEPARTING session's active pane — the retiree's pane we take over. A probe throw or
    //    an empty result is a structured resolve_pane failure BEFORE any respawn, so the seat is wholly
    //    untouched (still the live retiree; nothing to recover).
    let pane: { id: string } | undefined;
    try {
      const panes = await this.tmuxAdapter.listPanes(departingSession);
      pane = panes.find((p) => p.active) ?? panes[0];
    } catch (err) {
      return {
        ok: false,
        code: "pane_probe_failed",
        step: "resolve_pane",
        replacementStarted: false,
        message: `Could not probe tmux panes for departing session "${departingSession}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (!pane) {
      return {
        ok: false,
        code: "pane_unresolved",
        step: "resolve_pane",
        replacementStarted: false,
        message: `Could not resolve a tmux pane for departing session "${departingSession}".`,
      };
    }

    // 2. Terminate the retiree IN PLACE, then respawn the now-dead pane WITHOUT -k so native scrollback
    //    survives (respawn-pane -k CLEARS the pane history — verified on tmux 3.6a; that would defeat the
    //    money-proof). The swap: hold the pane so it survives the exit → graceful SIGTERM
    //    ("exits in place"; also protects the provider session state the successor's resume depends on) →
    //    bounded-timeout SIGKILL fallback (pinned degraded path) → respawn-pane (no -k) on the dead pane.
    if (input.beforeTermination && !await input.beforeTermination()) {
      return { ok: false, code: "renewal_deferred", step: "create_successor", message: "The renewal is no longer ready for cutover.", replacementStarted: false };
    }
    try { input.beforeReplacement(); }
    catch (error) {
      return { ok: false, code: "handover_start_unrecorded", step: "create_successor", replacementStarted: false,
        message: `Could not record the handover start: ${error instanceof Error ? error.message : String(error)}` };
    }

    const terminated = await this.terminateRetiree(pane.id);
    if (!terminated.ok) {
      return { ok: false, code: "retiree_not_terminated", step: "create_successor", message: terminated.message, replacementStarted: false };
    }
    input.onReplacementStarted?.();
    // KI-14: the respawn command must be EXPLICIT. `respawn-pane` without a command re-runs the
    // pane's creation (or last-respawn) command — the default shell only for createSession panes.
    // Adopted/hand-recovered panes carry a full harness invocation there (`codex … resume
    // <old-token>`), which is exactly how the 2026-08-22 wave's "fresh" successors booted 14-day-old
    // contexts. An explicit shell also resets the pane's respawn default, self-healing the pane.
    const blankShell = (await this.tmuxAdapter.getDefaultShell()) ?? "/bin/sh";
    // A seat with no home of its own must not inherit one from the session environment an earlier occupant was made with
    // (tmux keeps it across a respawn): after `rig seat set-claude-home --clear` the successor is on the daemon's own home.
    // The session environment outlives the respawn: a name the successor does not set itself is unset, so it never inherits the retiree's value
    // (its Claude home since cleared; workspaces-8en0: the retiree's seat credential, when this successor carries none).
    const unsetEnv = [...(input.node.claudeConfigDir ? [] : ["CLAUDE_CONFIG_DIR"]), ...(input.seatCredential ? [] : [SEAT_CREDENTIAL_ENV])];
    const respawned = await this.tmuxAdapter.respawnPane(pane.id, blankShell, { cwd, env, ...(input.node.remoteControl ? { remoteControl: true } : {}),
      ...(unsetEnv.length ? { unsetEnv } : {}) });
    if (!respawned.ok) {
      return {
        ok: false,
        code: (respawned as { code?: string }).code ?? "respawn_failed",
        step: "create_successor",
        replacementStarted: true,
        message: `Could not respawn the successor into pane "${pane.id}" of "${departingSession}": ${(respawned as { message?: string }).message ?? "respawn-pane failed"}`,
      };
    }

    // The respawn can change the pane's address (hc: kill, then run again mints a new terminal; the seat's name and label are
    // what follow), so everything after it addresses the pane as the session now reports it, never by the retiree's id. On
    // tmux the id is the same one. A pane that cannot be found again is a refusal here, before any launch.
    let successorPane: { id: string } | undefined;
    try {
      const after = await this.tmuxAdapter.listPanes(departingSession);
      successorPane = after.find((p) => p.active) ?? after[0];
    } catch (err) {
      return {
        ok: false,
        code: "pane_probe_failed",
        step: "create_successor",
        replacementStarted: true,
        message: `The successor was respawned into "${departingSession}" but its pane could not be probed afterwards: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (!successorPane) {
      return {
        ok: false,
        code: "pane_unresolved",
        step: "create_successor",
        replacementStarted: true,
        message: `The successor was respawned into "${departingSession}" but no pane could be resolved for it afterwards.`,
      };
    }
    const livePane = successorPane;
    input.onSuccessorPane?.(livePane.id);

    // KI-14: VERIFY the blank slate before any launch. The fresh contract is a verified blank shell
    // or a loud refusal — never a launch driven into a resumed harness that then gets committed as a
    // fresh successor. A bounded wait absorbs shell startup. On failure the seat is
    // preserved (unwind invariant: never killSession) and no discovery candidate exists yet.
    const blank = await this.verifyPaneIsBlankShell(livePane.id, blankShell);
    if (!blank.ok) {
      return {
        ok: false,
        code: "successor_pane_not_blank",
        step: "create_successor",
        replacementStarted: true,
        tmuxPane: livePane.id,
        message: `Fresh successor pane "${livePane.id}" of "${departingSession}" is running "${blank.observed ?? "unknown"}" instead of a blank shell — refusing to launch into a non-blank pane. The pane's start command likely bakes in a harness invocation; recreate the pane (or hand over with --source discovered:<id>) and retry.`,
      };
    }

    // Ghost-stage (e) re-key: the retiring occupant's seat-name-keyed stores are invalidated so the
    // successor never inherits a ghost. That call is made ATOMICALLY at SeatHandoverService.commit()
    // (inside the rebind tx, where the retiring + successor names are in scope), per the ghost-stage
    // contract — NOT here at the swap, so it commits together with the rebind. See occupant-invalidator.ts.

    // 3. Route the successor through REAL runtime startup (launchHarness send-keys + readiness) so it
    //    becomes a LIVE, READY agent in the reused pane BEFORE it can be committed. UNWIND INVARIANT:
    //    on ANY launch/readiness failure we do NOT killSession the preserved seat — that would destroy
    //    the retiree's recoverable state. We return the structured failure and leave the re-wakeable
    //    shell in the pane; commit never runs, so the binding is not repointed.
    const started = await this.startAgent(input.node, departingSession, livePane.id, cwd, input.forkSource, input.occupantGeneration, input.startupDelivery);
    if (!started.ok) {
      return { ok: false, code: started.code, step: "start_agent", message: started.message, replacementStarted: true, tmuxPane: livePane.id };
    }

    const discovered = this.discoveryRepo.upsertDiscoveredSession({
      tmuxSession: departingSession,
      tmuxPane: livePane.id,
      // The hint equals the node's own runtime, so the commit-path runtime check always matches; null
      // runtime records as "unknown" (which the check skips).
      runtimeHint: (input.node.runtime ?? "unknown") as RuntimeHint,
      confidence: "high",
      cwd: input.node.cwd ?? undefined,
    });

    return {
      ok: true,
      discoveredId: discovered.id,
      tmuxSession: departingSession,
      tmuxPane: livePane.id,
      resumeToken: started.resumeToken,
      resumeType: started.resumeType,
      appliedLaunch: started.appliedLaunch,
      // workspaces-o9o.123: the successor launch's own warnings (a Code Mode answer not written) ride the handover result too.
      ...(respawned.warnings || seatHomeWarnings.length > 0 || started.warnings ? { warnings: [...seatHomeWarnings, ...(respawned.warnings ?? []), ...(started.warnings ?? [])] } : {}),
    };
  }

  /**
   * B1 — launch the successor into a live, ready agent via the runtime adapter's
   * `launchHarness` + readiness probe (the same primitives StartupOrchestrator
   * drives), capturing the launch resume token. No session/binding is
   * registered — the successor stays unmanaged until commit. The token is NEVER
   * logged or placed in a returned message.
   */
  private async startAgent(
    node: SuccessorNode,
    tmuxSession: SessionName,
    tmuxPane: string,
    cwd: string | undefined,
    forkSource?: ForkSource,
    launchGeneration?: string | null,
    startupDelivery?: { beforeLaunch(adapter: RuntimeAdapter, binding: NodeBinding): Promise<void>; afterReady(adapter: RuntimeAdapter, binding: NodeBinding): Promise<void> },
  ): Promise<{ ok: true; resumeToken?: string | undefined; resumeType?: string | undefined; appliedLaunch?: AppliedLaunchObservation | undefined; warnings?: string[] } | { ok: false; code: string; message: string }> {
    const adapter = node.runtime ? this.runtimeAdapters[node.runtime] : undefined;
    if (!adapter) {
      return {
        ok: false,
        code: "successor_runtime_unsupported",
        message: `No runtime adapter for "${node.runtime ?? "unknown"}"; a live successor cannot be launched for this seat.`,
      };
    }

    // Transient binding for the adapter launch/readiness probe — the successor
    // is unmanaged, so there is no persisted binding row (id/updatedAt are inert
    // for the adapter; it reads tmuxSession/tmuxPane/cwd/model). 0.5.2-07 (model
    // fidelity): the SPEC-pinned model IS carried now — a successor is a continuity
    // edge of the same seat, so its launch must read the seat's spec, else the
    // running topology silently drifts from the founder-designed one at every
    // handover. (config profile is still a tracked follow-on.)
    const binding: NodeBinding = {
      id: "",
      nodeId: node.id,
      attachmentType: this.host.hostKind(),
      tmuxSession,
      tmuxWindow: null,
      ...(this.host.hostKind() === "hc" ? { tmuxPane: null, terminalAddress: tmuxPane } : { tmuxPane }),
      updatedAt: timeTextOf(""),
      cwd: cwd ?? "",
      launchGeneration: launchGeneration ?? undefined,
      nonInterruptive: node.nonInterruptive,
      kernelAuthority: node.kernelAuthority,
      teamPermissionDefault: node.teamPermissionDefault,
      // Seam B: continuity — the successor launches at the departing seat's posture.
      ...(node.launchPosture ? { launchPosture: node.launchPosture } : {}),
      ...(node.permissionMode ? { permissionMode: node.permissionMode } : {}),
      // 0.5.2-07: the successor reads the seat's SPEC-pinned model (adapter emits -m/--model).
      model: node.model ?? undefined,
      // #75: the successor reads the seat's resolved effort (saved choice, else authored).
      effort: node.effort ?? undefined,
      ...(node.remoteControl ? { remoteControl: true } : {}),
      ...(node.chrome ? { chrome: true } : {}),
      ...(node.askInModal ? { askInModal: true } : {}),
      ...(node.codeMode !== undefined ? { codeMode: node.codeMode } : {}),
      // 0.5.2-07 A4-profile: the successor reads the seat's SPEC-pinned codex config profile (adapter emits -p).
      codexConfigProfile: node.codexConfigProfile ?? undefined,
    };

    try { await startupDelivery?.beforeLaunch(adapter, binding); }
    catch (error) { return { ok: false, code: "successor_startup_delivery_failed", message: `Successor startup delivery failed before launch: ${String(error)}` }; }

    let launch: Awaited<ReturnType<RuntimeAdapter["launchHarness"]>>;
    try {
      launch = await adapter.launchHarness(binding, { name: tmuxSession, ...(forkSource ? { forkSource } : {}) });
    } catch (err) {
      return { ok: false, code: "successor_launch_failed", message: `Successor harness launch threw: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (!launch.ok) {
      return { ok: false, code: "successor_launch_failed", message: `Successor harness launch failed: ${launch.error}` };
    }

    // Capture the launch-scraped resume token (never logged). Persisted by the
    // composer at commit with provenance "scrape" (B2, launched modes).
    let resumeToken: string | undefined;
    let resumeType: string | undefined;
    const trimmed = launch.resumeToken?.trim();
    if (trimmed) {
      resumeToken = trimmed;
      resumeType = launch.resumeType;
    }

    // OPR.0.4.3.04 rev2 code-review fix — checkReady/waitForReady can THROW after
    // createSession already succeeded (adapter/socket/permission errors rethrow).
    // A thrown exception must NOT reject createSuccessor before its kill/unwind
    // runs (that would LEAK the unmanaged successor + surface an unstructured 500).
    // Catch it here and return a STRUCTURED ok:false so the caller kills the
    // just-created session (killBestEffort) and fails loudly at step=start_agent —
    // exactly like a returned readiness failure.
    let readiness: ReadinessResult;
    try {
      readiness = await this.waitForReady(adapter, binding);
    } catch (err) {
      return {
        ok: false,
        code: "successor_readiness_failed",
        message: `Successor readiness probe threw: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (!readiness.ready) {
      const attention = isAttentionRequiredReadinessCode(readiness.code);
      // workspaces-o9o.3: a successor that never became ready says what its pane showed, redacted (the message is surfaced
      // to the handover caller). An attention gate already names its own cause.
      const shown = attention ? "" : launchFailureSuffix(await this.successorPaneContent(binding.tmuxSession));
      return {
        ok: false,
        code: attention ? "successor_attention_required" : "successor_not_ready",
        message: `Successor did not become a ready agent: ${readiness.reason ?? "readiness timeout"}${shown}`,
      };
    }

    try { await startupDelivery?.afterReady(adapter, binding); }
    catch (error) { return { ok: false, code: "successor_startup_delivery_failed", message: `Successor startup delivery failed after readiness: ${String(error)}` }; }

    return { ok: true, resumeToken, resumeType, appliedLaunch: launch.appliedLaunch, ...(launch.warnings?.length ? { warnings: launch.warnings } : {}) };
  }

  /** The successor pane's recent text for a failure report; "" when it cannot be read (never a throw). */
  private async successorPaneContent(session: string | null | undefined): Promise<string> {
    if (!session) return "";
    try {
      // Soft-wrapped lines joined (workspaces-o9o.3 review): a token wider than the pane must reach redaction whole.
      return (await this.tmuxAdapter.capturePaneContent(session, 40, { joinWrappedLines: true })) ?? "";
    } catch { return ""; }
  }

  /**
   * Wait for harness readiness with exponential backoff (1s→2s→…→16s cap,
   * configured timeout (30s by default) — mirrors StartupOrchestrator.waitForReady.
   */
  private async waitForReady(adapter: RuntimeAdapter, binding: NodeBinding): Promise<ReadinessResult> {
    const timeoutMs = resolveReadinessTimeoutMs(this.readinessTimeoutMs, this.readinessSettings, this.readinessWarning);
    const startTime = this.monotonicClock.nowMs();
    let delay = 1000;
    const maxDelay = 16_000;

    for (;;) {
      const result = await adapter.checkReady(binding);
      if (result.ready) return result;
      if (isAttentionRequiredReadinessCode(result.code)) return result;

      const remaining = timeoutMs - (this.monotonicClock.nowMs() - startTime);
      if (remaining <= 0) {
        return { ready: false, reason: `readiness timeout after ${String(timeoutMs / 1000)}s: ${result.reason ?? "harness did not become interactive"}` };
      }

      await this.sleep(Math.min(delay, remaining));
      delay = Math.min(delay * 2, maxDelay);
    }
  }

  /**
   * Cutover: terminate the retiree occupant in its pane so the successor can respawn into it while
   * preserving scrollback (the shared in-place cutover, pane-cutover.ts). Returns which path terminated
   * the retiree, or a failure if it never became dead (then commit never runs).
   * (Graceful signal = SIGTERM as the desk-provisional default under build-ahead; dev-planner ratifies
   * the exact graceful mechanism — SIGTERM vs a runtime-specific quit — at their resume.)
   */
  /**
   * workspaces-y6h49: stop, in place, a successor that started and will not be committed. The job in the foreground of its pane is
   * stopped first (stopForegroundJob: the agent is a process group of its own, which signalling the shell does not reach), then the
   * pane shell is ended. The answer is what the process table showed for that job, never whether the shell ended. It never kills the
   * session: the seat stays re-wakeable from its provider session file. A pane on another machine answers "unknown" without a signal
   * to the job.
   */
  async stopSuccessor(paneId: string): Promise<ForegroundJobStop> {
    const timing = { pollMs: this.exitPollMs, timeoutMs: this.exitTimeoutMs, sleep: this.sleep };
    const stopped = this.localPane(paneId) ? await stopForegroundJob(this.tmuxAdapter, this.listProcesses, paneId, timing) : "unknown";
    const shell = await terminatePaneInPlace(this.tmuxAdapter, paneId, timing, "Successor shell");
    if (!shell.ok) console.error(`[openrig] ${shell.message}`);
    return stopped;
  }

  private async terminateRetiree(paneId: string): Promise<PaneTerminationResult> {
    return terminatePaneInPlace(this.tmuxAdapter, paneId, { pollMs: this.exitPollMs, timeoutMs: this.exitTimeoutMs, sleep: this.sleep });
  }

  /** KI-14: is the respawned pane's foreground a bare shell? A non-shell here means the pane booted
   *  a baked-in command (the resumed-old-context defect) or the respawn was ignored. Classification
   *  is the shared shell-classifier PLUS the basename of the shell this launcher itself selected
   *  (r2-B1: a configured tcsh/csh — or any configured default shell — is a valid blank; a
   *  hard-coded set here false-refused AFTER the destructive cutover). Wait within a fixed polling
   *  bound for shell startup to finish; an unverified or non-shell foreground is refused. */
  private async verifyPaneIsBlankShell(paneId: string, expectedShell: string): Promise<{ ok: true } | { ok: false; observed: string | null }> {
    let observed = await this.tmuxAdapter.getPaneCommand(paneId);
    if (observed && isShellForeground(observed, expectedShell)) return { ok: true };
    await this.sleep(this.exitPollMs);
    observed = await this.tmuxAdapter.getPaneCommand(paneId);
    if (observed && isShellForeground(observed, expectedShell)) return { ok: true };
    // A fresh shell may briefly run initialization commands (such as locale), and hc can report
    // its env wrapper or no foreground before the shell starts. Wait for any of these to settle;
    // only a verified shell permits launch, and a persistent foreground is refused at the bound.
    const polls = Math.ceil(this.exitTimeoutMs / this.exitPollMs);
    for (let i = 0; i < polls; i++) {
      await this.sleep(this.exitPollMs);
      observed = await this.tmuxAdapter.getPaneCommand(paneId);
      if (observed && isShellForeground(observed, expectedShell)) return { ok: true };
    }
    return { ok: false, observed };
  }

  /**
   * Composer unwind for a successor that launched but failed downstream (context delivery or continuity
   * verify). CUTOVER INVARIANT: the successor occupies the retiree's PRESERVED pane, so cleanup NEVER
   * kills the session — that would destroy the seat's recoverable state. It only marks the discovery
   * candidate vanished; the re-wakeable shell stays in the pane and the seat is recoverable from its
   * provider session file. (`tmuxSession` is retained for signature stability + call-site logging.)
   */
  cleanup(_tmuxSession: string, discoveredId: string | null): Promise<void> {
    if (discoveredId) this.discoveryRepo.markVanished([discoveredId]);
    return Promise.resolve();
  }
}

function compactEnv(input: Record<string, string | undefined>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === "string" && value.length > 0) result[key] = value;
  }
  return result;
}
