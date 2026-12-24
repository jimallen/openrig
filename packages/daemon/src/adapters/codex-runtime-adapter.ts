import { codexSocketSeatCommand, codexSocketSupervisorSh } from "./codex-socket-supervisor-sh.js";
import { renderCodexNativeCodeModeArg } from "../domain/provider/code-mode.js";
import { codexSeatHomePath } from "../domain/provider/codex/codex-seat-home.js";
import { answerDialogKeys } from "./hc-dialog-input.js";
import { systemClock } from "./system-clock.js";
import { pruneDroppedPluginFiles, type PluginCopyClaims, type ProjectionLedger } from "../domain/plugin-copy-prune.js";
import { operationalLaunchArg } from "./kernel-authority.js";
import { postureFor } from "../domain/permission-policy/ports.js";
import { readPersonaStartupFile } from "./persona-startup-read.js";
import nodePath from "node:path";
import fs from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import { resolveSharedDocsRoot } from "../openrig-compat.js";
import { parse as parseToml } from "smol-toml";
import type { TmuxAdapter } from "./tmux.js";
import type { SeatLaunchEnvironment } from "../domain/seat-launch-environment.js";
import { codexPostureArg, codexPostureDecision } from "./yolo-mode.js";
import {
  CODEX_SEAT_PROFILE_NAME, type CodexSocketRelaunch, codexSeatProfile, codexSeatProfileHolds, codexSocketPathFits, codexSocketSupervisorPlan,
  codexSocketServerLogFile, type CodexSeatSocketFiles, type CodexSocketRefusal,
} from "../domain/provider/codex/codex-seat-socket-launch.js";
import type {
  RuntimeAdapter, NodeBinding, ResolvedStartupFile,
  InstalledResource, ProjectionResult, StartupDeliveryResult, ReadinessResult,
  HarnessLaunchResult, FreshLaunchPreflightTarget, FreshLaunchPreflightResult,
} from "../domain/runtime-adapter.js";
// Type-only — keeps the profile-preflight module's dynamic import lazy for
// production (no runtime import cost from this line).
import type { CodexProfileProbeResult } from "../domain/provider/codex/codex-profile-preflight.js";
import { NO_STARTUP_SEND, resolveConcreteHint } from "../domain/runtime-adapter.js";
import type { ProjectionPlan, ProjectionEntry } from "../domain/projection-planner.js";
import { observeCodexSandbox, type AppliedLaunchObservation } from "../domain/permission-drift.js";
import {
  UNAVAILABLE_HOME_RESOLVER,
  readCodexThreadIdFromCandidateHomes,
  type ResolveHomeDirByPid,
} from "../domain/codex-thread-id.js";
import { sqliteCodexThreadLogStore } from "./sqlite-codex-thread-log-store.js";
import { assessNativeResumeProbe, buildCodexResumeCore, classifyEndedResumeTerminal, hasCodexUpdateHeader, type NativeResumeProbeResult } from "../domain/native-resume-probe.js";
import { runnerTerminalEnded } from "../domain/runner-terminal-ended.js";
import { unknownDaemonSupportMessage, type CodexDaemonSupportDetector } from "../domain/provider/codex/codex-daemon-support.js";
import { codexHcPreflight, type CodexVersionDetector } from "../domain/provider/codex/codex-hc-floor.js";
import { CODEX_NETWORK_DEFAULT_OVERRIDE, codexNetworkDefaultArg, type CodexNetworkDefaultReader } from "../domain/provider/codex/codex-network-default.js";
import { codexGitAddDirResolverOf, type CodexGitAddDirResolver } from "../domain/provider/codex/codex-git-add-dirs.js";
import { nodeDotGitProbe } from "./node-codex-files.js";
import { mergeManagedBlock } from "../domain/managed-blocks.js";
import { prepareSeatHomeAgentsFile, writeSeatHomeAgentsAtomic, type SeatHomeAgentsFsOps } from "../domain/seat-home-agents.js";
import { nodeSeatHomeAgentsFsOps } from "./node-seat-home-files.js";
import { CODEX_CONFIG_POLICY, type CredentialFilePolicy, type GuardedRewriteResult } from "../domain/credential-file.js";
import { excludeNewGeneratedFiles } from "../domain/generated-file-hygiene.js";
import { nodeGeneratedFileHygieneFiles } from "./node-generated-file-hygiene-files.js";
import { nodeMonotonicClock } from "./node-monotonic-clock.js";
import { codexQueueStateRoot, codexTeamWorkspaceRoots, type PrepareCodexTeamWorkspace } from "../domain/provider/codex/codex-team-workspace.js";
import { shellQuote } from "./shell-quote.js";
import { prepareSeatMcpLaunchArgs, type PathJudgeIo, type SeatMcpSelection, type codexConfigServerNames } from "../domain/provider/codex/codex-mcp-servers.js";
import { runSyncSite } from "../domain/sync-site-wrap.js";
import { unrestrictedCodexConfigWrites, type CodexConfigWritePolicy } from "../domain/provider/codex/codex-config-write-policy.js";

import { listNativeProcessesBestEffort, observeCodexPaneProcess, type NativeProcessRow } from "../domain/native-process-lineage.js";
import { findCodexDescendantPids } from "../domain/resume-metadata-refresher.js";
import { UNAVAILABLE_PROCESS_TABLE } from "../domain/process-table.js";
import { joinedPaneEvidence } from "../domain/terminal/pane-evidence.js";
import type { NodeId } from "../domain/node-id.js";
import { OPENRIG_ACTIVITY_HOOKS_BEGIN, OPENRIG_ACTIVITY_HOOKS_END, OPENRIG_ACTIVITY_HOOK_EVENTS, codexActivityHookTrustRecords, lineStartsAtDocumentLevel, upsertVerifiedCodexHookTrust } from "../domain/provider/codex/codex-hook-trust.js";
import type { RunningCodexLaunch } from "../domain/provider/codex/running-codex-launch.js";
import { recordedLaunch, type SeatLaunchRecorder } from "./codex-launch-records.js";
import { CODEX_HC_TITLE_ARG, CODEX_HC_TITLE_KEY, codexHcTitleCommand } from "./codex-hc-title.js";
import type { SessionName } from "../domain/session-name.js";
import { UNAVAILABLE_WORKSPACE_REPOSITORY, type WorkspaceRepository } from "../domain/workspace-repository.js";
import { captureLaunchScreen } from "../domain/terminal/launch-output.js";
export type { RunningCodexLaunch } from "../domain/provider/codex/running-codex-launch.js";

export { upsertVerifiedCodexHookTrust, codexHookTrustEditAccepted, upsertCodexHookTrust, lineStartsAtDocumentLevel, findTomlTable, computeCodexHandlerHash, codexActivityHookTrustRecords, computeCodexHookTrust, codexManagedHookGroupIndex, type CodexHookTrustInput } from "../domain/provider/codex/codex-hook-trust.js";

// Shared by all probes of ONE launch, never reset by a delayed screen or an
// ambiguous transport result. A separately requested launch gets a new attempt.
interface UpdatePromptAttempt {
  handled: boolean;
  failure?: Extract<HarnessLaunchResult, { ok: false }>;
}

function readUpdatePromptFailure(attempt: UpdatePromptAttempt): Extract<HarnessLaunchResult, { ok: false }> | undefined {
  return attempt.failure;
}

type CodexProcess = NativeProcessRow;

interface PreparedCodexLaunch {
  ok: true;
  model: string | undefined;
  modelArg: string;
  effort: string | undefined;
  effortArg: string;
  profile: string | undefined;
  appliedLaunch: AppliedLaunchObservation;
  postureArg: string;
  /** workspaces-dd8q: the state folders this launch grants (team workspace or queue state, or the running seat's own), in order.
   *  queueStateDirArg is built from them, and so is a socket seat's writable_roots: the two cannot disagree. */
  stateDirs: readonly string[];
  queueStateDirArg: string;
  daemonOptOut: boolean;
  daemonArg: string;
  networkArg: string;
  /** The seat's switched-on Codex MCP servers, one ` -c 'mcp_servers.<name>={...}'` each, then a code_mode seat's
   *  ` --enable code_mode_host` (workspaces-vf4pb.4); "" when neither. */
  mcpArg: string;
}

/** Directories as ` --add-dir <dir>` words, in order. */
function addDirArgs(dirs: readonly string[]): string {
  return dirs.map((dir) => ` --add-dir ${shellQuote(dir)}`).join("");
}

export interface CodexAdapterFsOps {
  readFile(path: string): string;
  readFileBytes?(path: string): Uint8Array;
  readPersonaRole?(path: string): { content: string; raw: Uint8Array; realPath: string };
  writeFile(path: string, content: string): void;
  exists(path: string): boolean;
  mkdirp(path: string): void;
  listFiles?(dirPath: string): string[];
  /** Source file permission bits (for mode-preserving projection). Optional: mode preservation is a no-op if absent. */
  statMode?(path: string): number;
  /** Apply permission bits to a file (for mode-preserving projection). Optional: no-op if absent. */
  chmod?(path: string, mode: number): void;
  homedir?: string;
  /** What a path is without following it (workspaces-o9o.25: the plugin-copy prune). Absent: nothing is removed. */
  lstat?(path: string): "file" | "directory" | "symlink" | "other" | null;
  /** Remove one file (the plugin-copy prune). Absent: nothing is removed. */
  removeFile?(path: string): void;
  /** workspaces-o9o.76: write `content` to `path` atomically (a sibling temp file renamed over it) with permission bits `mode`. Absent: the
   *  record of the relay path is not written, and the openrig-core plugin's own relay keeps running beside OpenRig's (fails open). */
  writeFileAtomic?(path: string, content: string, mode: number): void;
  /** workspaces-o9o.182: read-modify-write a credential-adjacent file under the credential rule (adapters/guarded-rewrite.ts): the file is
   *  judged before it is changed, a refused one is left as it is, and the write never goes through a link. The daemon wires it
   *  (startup.ts, pinned by a census row); an in-memory fixture without it keeps the plain read and write. */
  rewriteGuarded?(path: string, policy: CredentialFilePolicy, mutate: (current: string | null) => string | null, options?: { rewriteUnchanged?: boolean }): GuardedRewriteResult;
}

/** workspaces-o9o.76: under OPENRIG_HOME, the exact relay path OpenRig wrote into a Codex config.toml's managed block. The openrig-core
 *  plugin's relay steps aside for an event only when that block's stanza runs exactly this path (activity-relay.cjs codexConfigRunsManagedCopy). */
export const CODEX_MANAGED_RELAY_RECORD = ["state", "codex-activity-hooks", "relay-path"] as const;

/** workspaces-o9o.88: what the record of the relay path says: the exact path, no record at all, or a record that cannot be read. */
export type RecordedCodexRelay = { state: "path"; path: string } | { state: "absent" } | { state: "unreadable" };

/**
 * Codex runtime adapter. Projects resources to .agents/ targets (preserving
 * existing Codex filesystem contract) and delivers startup files.
 */
// Refuse a readiness decision below this floor; a wider screen still must pass the probe.
const MIN_CODEX_READY_COLUMNS = 20;
/** workspaces-izd8: the foreground name of the shell a Codex launch runs under (`exec /bin/sh <script>`) where /bin/sh is named sh. */
const CODEX_LAUNCH_SHELL = "sh";

export class CodexRuntimeAdapter implements RuntimeAdapter {
  readonly runtime = "codex";
  /** Config keys this adapter sets for presentation only. An in-place restart does not count a difference in them as settings
   *  drift (workspaces-fq2f F1: a seat launched before the hc title override has no tui.terminal_title, its relaunch does). */
  readonly presentationConfigKeys: readonly string[] = [CODEX_HC_TITLE_KEY];
  private tmux: TmuxAdapter;
  private seatLaunchEnvironment: SeatLaunchEnvironment | undefined;
  private readonly launchRecords: SeatLaunchRecorder | undefined;
  /** workspaces-hfdb.3: `transport.codex_socket` (read at each launch) and the seat-home files a socket launch needs. */
  private codexSocket: { enabled: () => boolean; files: CodexSeatSocketFiles } | undefined;
  private fs: CodexAdapterFsOps;
  private listProcesses: () => CodexProcess[] | Promise<CodexProcess[]>;
  /** workspaces-o9o.25: record what a plugin projection wrote, so a later projection can drop what the source dropped. */
  private recordProjection: (targetPath: string, content: string) => void;
  private projectionLedger: ProjectionLedger | undefined;
  private pluginCopyClaims: PluginCopyClaims | undefined;
  private readThreadIdByPid: (pid: number) => Promise<string | undefined> | string | undefined;
  private sleep: (ms: number) => Promise<void>;
  private resolveHomeDirByPid: ResolveHomeDirByPid;
  private codexHome: string | undefined;
  private readonly resolveCodexHomeByPid: ((pid: number) => Promise<string | undefined> | string | undefined) | undefined;
  /** workspaces-o9o.76: OPENRIG_HOME, where the record of the managed relay path is written. */
  private stateDir: string | undefined;
  private launchPath: string | undefined;
  // Housekeeping B1 fixback (guard-blocking, arch HK-AR-1 = whole-probe DI):
  // the Codex profile-LOAD probe is an injectable dep in the adapter's
  // established optional-deps shape. Default = the REAL probe
  // (defaultProfilePreflight, module-private); tests inject a controlled probe
  // so no real codex subprocess runs. Contract not weakened — production uses
  // the real probe by default.
  private verifyProfilePreflight: (profile: string, cwd: string) => Promise<CodexProfileProbeResult>;
  // #69: whether the installed Codex supports --no-daemon. Startup wires the real probe;
  // absent (unit tests, other embedders) keeps the existing invocation unchanged.
  private detectDaemonSupport: CodexDaemonSupportDetector | undefined;
  private detectVersion: CodexVersionDetector | undefined;
  // #275: Codex's own answer on whether the plain floor may get network access. Startup wires the
  // real reader; absent keeps every invocation unchanged.
  private readNetworkDefault: CodexNetworkDefaultReader | undefined;
  // The seat's switched-on Codex MCP servers (rig seat set-mcp), read by node id at every launch.
  // Absent (unit tests, other embedders) renders nothing: every command stays byte-identical.
  private readSeatMcpServers: ((nodeId: NodeId) => SeatMcpSelection) | undefined;
  // The MCP trust rule's file-system reads. Production never sets it; tests anchor fixtures with it.
  private mcpTrustIo: PathJudgeIo | undefined;
  // Server names other Codex config layers define for this launch (shared config, profile, project layers).
  private existingMcpServerNames: ((launch: { cwd: string; sessionName: string; profile: string | null }) => ReturnType<typeof codexConfigServerNames>) | undefined;
  // Issue #121: git metadata dirs for the fresh-launch `--add-dir`s (a linked worktree's `.git` is a file).
  // Default = the real resolver; tests may inject a controlled one.
  private resolveGitAddDirs: CodexGitAddDirResolver;
  private prepareTeamWorkspace: PrepareCodexTeamWorkspace | undefined;
  // OPR.0.4.1.10 FR-B — absolute path to the daemon's own shipped activity-relay.cjs,
  // resolved by startup from import.meta.dirname. Used by ensureCodexActivityHooks
  // (FR-A) to write config-layer [hooks] command entries that are cwd-independent and
  // version-matched to the running daemon (NOT ${PLUGIN_ROOT}, NOT a per-cwd copy).
  private activityRelayPath: string | undefined;
  // S2: settle the seat's seen store against its rollout. Called only with the old process gone, before the resume is typed.
  private reconcileSeatGate: ((sessionName: SessionName, threadId: string | null) => Promise<void>) | undefined;
  // OF-183: whether this daemon may change a given Codex config.toml. Startup always injects the real policy; absent
  // (unit tests, other embedders) keeps every write as it was.
  private configWritePolicy: CodexConfigWritePolicy;
  private refusedConfigWrites: Set<string> = new Set();

  private readonly workspaceRepository: WorkspaceRepository;

  constructor(deps: {
    /** The workspace repository the generated-file hygiene asks git through (startup.ts hands the node adapter); none handed: unavailable, never "not a repository". */
    workspaceRepository?: WorkspaceRepository;
    tmux: TmuxAdapter;
    seatLaunchEnvironment?: SeatLaunchEnvironment;
    /** workspaces-hfdb.3: launch each seat under hc on its own app-server socket while `enabled()` answers true. Absent: paste. */
    codexSocket?: { enabled: () => boolean; files: CodexSeatSocketFiles };
    /** workspaces-hsx5w: has the launch shell record itself and its directory just before it starts Codex. Absent: no record. */
    launchRecords?: SeatLaunchRecorder;
    fsOps: CodexAdapterFsOps;
    listProcesses?: () => CodexProcess[] | Promise<CodexProcess[]>;
    /** workspaces-o9o.25: record-at-apply for plugin files (startup wires the projection manifest). Absent: no-op. */
    recordProjection?: (targetPath: string, content: string) => void;
    /** workspaces-o9o.25: what OpenRig recorded writing. Absent: nothing is removed. */
    projectionLedger?: ProjectionLedger;
    /** workspaces-o9o.25 (verify-sec review): which seats still project each plugin file. Absent: nothing is removed. */
    pluginCopyClaims?: PluginCopyClaims;
    readThreadIdByPid?: (pid: number) => Promise<string | undefined> | string | undefined;
    resolveHomeDirByPid?: ResolveHomeDirByPid;
    /** 43k2.68: the process's own Codex home (codexHomeResolverOf); a fresh launch's thread is read there first. */
    resolveCodexHomeByPid?: (pid: number) => Promise<string | undefined> | string | undefined;
    sleep?: (ms: number) => Promise<void>;
    activityRelayPath?: string;
    reconcileSeatGate?: (sessionName: SessionName, threadId: string | null) => Promise<void>;
    /** Explicit CODEX_HOME; absent preserves the legacy OS/PID home behavior. */
    codexHome?: string | undefined;
    stateDir?: string;
    /** Match the daemon's prerequisite probe even if the pane's login shell rewrites PATH. */
    launchPath?: string | undefined;
    verifyProfilePreflight?: (profile: string) => Promise<CodexProfileProbeResult>;
    detectDaemonSupport?: CodexDaemonSupportDetector | undefined;
    /** hc host only: the Codex version a seat would run, checked against the floor (hc-runtime-requirements.ts). */
    detectVersion?: CodexVersionDetector;
    readNetworkDefault?: CodexNetworkDefaultReader;
    readSeatMcpServers?: (nodeId: NodeId) => SeatMcpSelection;
    mcpTrustIo?: PathJudgeIo;
    existingMcpServerNames?: (launch: { cwd: string; sessionName: string; profile: string | null }) => ReturnType<typeof codexConfigServerNames>;
    resolveGitAddDirs?: CodexGitAddDirResolver;
    prepareTeamWorkspace?: PrepareCodexTeamWorkspace;
    configWritePolicy?: CodexConfigWritePolicy;
  }) {
    this.workspaceRepository = deps.workspaceRepository ?? UNAVAILABLE_WORKSPACE_REPOSITORY;
    this.tmux = deps.tmux;
    this.configWritePolicy = deps.configWritePolicy ?? unrestrictedCodexConfigWrites;
    this.prepareTeamWorkspace = deps.prepareTeamWorkspace;
    this.seatLaunchEnvironment = deps.seatLaunchEnvironment;
    this.codexSocket = deps.codexSocket;
    this.launchRecords = deps.launchRecords;
    this.fs = deps.fsOps;
    this.codexHome = deps.codexHome;
    this.stateDir = deps.stateDir;
    this.launchPath = deps.launchPath;
    this.detectDaemonSupport = deps.detectDaemonSupport;
    this.detectVersion = deps.detectVersion;
    this.readNetworkDefault = deps.readNetworkDefault;
    this.readSeatMcpServers = deps.readSeatMcpServers;
    this.mcpTrustIo = deps.mcpTrustIo;
    this.existingMcpServerNames = deps.existingMcpServerNames;
    this.resolveGitAddDirs = deps.resolveGitAddDirs ?? codexGitAddDirResolverOf(this.workspaceRepository, nodeDotGitProbe);
    this.activityRelayPath = deps.activityRelayPath;
    this.reconcileSeatGate = deps.reconcileSeatGate;
    this.listProcesses = deps.listProcesses ?? (() => listNativeProcessesBestEffort(UNAVAILABLE_PROCESS_TABLE));
    const ignoreProjectionRecord = (): void => undefined;
    this.recordProjection = deps.recordProjection ?? ignoreProjectionRecord;
    this.projectionLedger = deps.projectionLedger;
    this.pluginCopyClaims = deps.pluginCopyClaims;
    this.readThreadIdByPid = deps.readThreadIdByPid ?? ((pid) => this.readThreadIdFromLogs(pid));
    this.resolveHomeDirByPid = deps.resolveHomeDirByPid ?? UNAVAILABLE_HOME_RESOLVER;
    this.resolveCodexHomeByPid = deps.resolveCodexHomeByPid;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.verifyProfilePreflight = deps.verifyProfilePreflight
      ?? ((profile, cwd) => defaultProfilePreflight(profile, this.codexHome ? { cwd, codexHome: this.codexHome, launchPath: this.launchPath } : undefined));
  }

  /**
   * plugin-primitive Phase 3a slice 3.5 — ensure Codex feature flag.
   *
   * When `enabled` is true, idempotently writes `codex_hooks = true` under
   * `[features]` in `~/.codex/config.toml`, creating the file if missing.
   * When `enabled` is false, makes ZERO modifications — the operator is
   * managing Codex config independently and the daemon does not touch it.
   *
   * Replaces the activity-hook-injection-coupled feature-flag set call
   * that lived inside the auto-injected activity-hook provisioning path
   * pre-rip (plugin-primitive Phase 3a slice 3.1).
   */
  ensureCodexFeatureFlag(enabled: boolean, opts?: { codexVersion?: string | undefined }): void {
    if (!enabled) return;
    if (!opts?.codexVersion) return;
    if (isCodex013xOrLater(opts.codexVersion)) return;
    const configPath = this.resolveCodexConfigPath();
    if (!this.mayChangeConfig(configPath)) return;
    this.rewriteConfig(configPath, (existing) => upsertCodexHooksFeature(existing ?? ""));
  }

  /**
   * OPR.0.4.1.10 FR-A — write the OpenRig activity hooks into Codex's config layer
   * (`~/.codex/config.toml` inline `[hooks]`) so an OpenRig-launched Codex seat is
   * hook-PRIMARY from clean shipped config. Idempotent managed-block upsert for the
   * four events SessionStart / UserPromptSubmit / Stop / PermissionRequest; each
   * command is `node "<activityRelayPath>"` (the daemon's OWN shipped relay, FR-B —
   * cwd-independent, version-matched, NOT `${PLUGIN_ROOT}` nor a per-cwd copy). Also
   * pins `[features].hooks = true` (canonical key; the deprecated `codex_hooks` alias
   * is intentionally NOT used here). Trust is scoped to the exact authored hook
   * hashes below; remaining native review prompts require an operator decision.
   * The relay inherits the seat's OPENRIG_* env from the tmux session.
   *
   * Fail-safe: skips + warns when the relay asset is missing — never writes a hook that
   * points at a nonexistent script. Verified-firsthand (Codex 0.139, dev1-qa AC-2 proof):
   * on the OpenRig-managed launch path — managed inline hooks + trusted + the relay env
   * delivered into the seat (OPENRIG_URL + session/node/runtime; no token since workspaces-06u5)
   * — all four events, SessionStart included, deliver as runtime_hook activity. Without the
   * relay env the hooks are still trusted/visible but no activity rows land. (A bare/manual
   * codex TUI launch lacks that context and may not deliver SessionStart — not how OpenRig
   * launches seats.)
   */
  ensureCodexActivityHooks(): void {
    const relay = this.activityRelayPath;
    if (!relay || !this.fs.exists(relay)) {
      if (relay) {
        console.error(`[openrig] codex activity hooks skipped: relay asset not found at ${relay}`);
      }
      return;
    }
    const configPath = this.resolveCodexConfigPath();
    if (!this.mayChangeConfig(configPath)) return;
    const recorded = this.recordedManagedRelay();
    // A config the credential rule refuses is left as it is, and so is the trust below: nothing is written, nothing is recorded.
    if (!this.rewriteConfig(configPath, (existing) => upsertCodexActivityHooks(existing ?? "", relay, recorded))) return;
    // OPR.0.4.3.33 hook-trust-autoclear — pre-write Codex's OWN hook trust record
    // ([hooks.state."<key>"] trusted_hash) for exactly our 4 authored hooks, on the SAME
    // seam that provisions them, so the daemon's unmanaged inline hooks are trusted from
    // clean config on EVERY path a fresh Codex process reads config (launch/adopt/reconcile)
    // — without a blanket native trust keystroke. If native identity/hash semantics
    // change, the remaining review is surfaced for a decision. Idempotent
    // + non-clobbering; only touches our 4 keys. See applyCodexActivityHookTrust for the RTFM.
    if (!this.rewriteConfig(configPath, (withHooks) => this.applyCodexActivityHookTrust(withHooks ?? "", configPath))) return;
    this.recordManagedRelay(relay);
  }

  /** workspaces-o9o.88: the relay path OpenRig last recorded writing into the managed block (workspaces-o9o.76). With the current relay
   *  path, it is how OpenRig tells its own stanzas from a person's: by the exact path, never by name. `absent` (no record, or no state dir to
   *  hold one) means a daemon older than the record wrote the block; `unreadable` (the record exists but cannot be read, or is empty) is
   *  unknown, and unknown never widens what OpenRig claims. */
  private recordedManagedRelay(): RecordedCodexRelay {
    if (!this.stateDir) return { state: "absent" };
    const record = nodePath.join(this.stateDir, ...CODEX_MANAGED_RELAY_RECORD);
    try {
      if (!this.fs.exists(record)) return { state: "absent" };
      const recorded = this.fs.readFile(record).trim();
      return recorded.length > 0 ? { state: "path", path: recorded } : { state: "unreadable" };
    } catch {
      return { state: "unreadable" };
    }
  }

  /** workspaces-o9o.76: record the exact relay path the managed block runs, mode 0600 in a 0700 directory, written atomically. Without the
   *  ops or a state dir it writes nothing (the plugin copy then keeps relaying). */
  private recordManagedRelay(relay: string | null): void {
    if (!this.stateDir || !this.fs.writeFileAtomic) return;
    const record = nodePath.join(this.stateDir, ...CODEX_MANAGED_RELAY_RECORD);
    if (relay === null) {
      if (this.fs.exists(record)) this.fs.removeFile?.(record);
      return;
    }
    const dir = nodePath.dirname(record);
    this.fs.mkdirp(dir);
    this.fs.chmod?.(dir, 0o700);
    this.fs.writeFileAtomic(record, `${relay}\n`, 0o600);
  }

  /**
   * OPR.0.4.3.33 — compute + splice Codex's `[hooks.state."<key>"] trusted_hash` for our 4
   * authored activity hooks into `content`. `key_source` is the config path under the CODEX_HOME
   * the reading Codex loaded. Measured on Codex 0.162.1: a seat whose CODEX_HOME/config.toml is a
   * symlink to this file gets trust keyed under the SEAT path, so the symlinked file itself is not
   * followed (per-seat keys are mirrored by codex-seat-home). For the shared home we best-effort
   * `realpathSync` the config path to match — on a miss (file not yet on real disk, or a mock
   * fs in tests) we fall back to the plain absolute path, and any resulting key mismatch just
   * degrades to the launch-time trust gate (Layer-2 floor), never a broken run. The command
   * string is the value Codex deserializes from our TOML literal `'node "<relay>"'` — i.e.
   * `node "<relay>"` WITHOUT the outer TOML quote delimiters. Timeout=5, matcher/status None.
   */
  private applyCodexActivityHookTrust(content: string, configPath: string): string {
    let keySource = configPath;
    try {
      keySource = fs.realpathSync.native(configPath);
    } catch {
      // config.toml not on the real filesystem (first write / unit-test mock fs) — the plain
      // absolute path is the honest best guess; a canonicalization delta is fail-safe (gate reappears).
    }
    let next = content;
    for (const { key, hash } of codexActivityHookTrustRecords(content, keySource)) {
      next = upsertVerifiedCodexHookTrust(next, key, hash);
    }
    return next;
  }

  /**
   * OPR.0.4.1.10 B3 — durable disable. When runtime.codex.hooks_enabled is false, strip the
   * OpenRig-managed activity-hooks sentinel block from ~/.codex/config.toml so a seat that was
   * previously provisioned with hooks does not keep firing them after the operator disables.
   * Removes ONLY the managed block — preserves any user-owned hooks and leaves [features].hooks
   * (the Codex 0.139 default) intact. Idempotent; no-op when the config or the block is absent.
   */
  removeCodexActivityHooks(): void {
    const configPath = this.resolveCodexConfigPath();
    if (!this.mayChangeConfig(configPath)) return;
    const recorded = this.recordedManagedRelay();
    // Nothing to strip from a config that is not there (null: no file is created).
    if (!this.rewriteConfig(configPath, (existing) => (existing === null ? null : stripCodexActivityHooks(existing, this.activityRelayPath ?? null, recorded)))) return;
    this.recordManagedRelay(null);
  }

  listInstalled(binding: NodeBinding): Promise<InstalledResource[]> {
    const results: InstalledResource[] = [];
    const skillsDir = nodePath.join(binding.cwd, ".agents", "skills");
    if (this.fs.exists(skillsDir) && this.fs.listFiles) {
      for (const file of this.fs.listFiles(skillsDir)) {
        results.push({ effectiveId: file, category: "skill", installedPath: nodePath.join(skillsDir, file) });
      }
    }
    return Promise.resolve(results);
  }

  project(plan: ProjectionPlan, binding: NodeBinding): Promise<ProjectionResult> {
    const projected: string[] = [];
    const warnings: string[] = [];
    const skipped: string[] = [];
    const failed: { effectiveId: string; error: string }[] = [];

    for (const entry of plan.entries) {
      if (entry.classification === "no_op") {
        skipped.push(entry.effectiveId);
        continue;
      }

      try {
        const didProject = this.projectEntry(entry, binding, warnings, binding.nodeId);
        if (didProject) {
          projected.push(entry.effectiveId);
        } else {
          skipped.push(entry.effectiveId);
        }
      } catch (err) {
        failed.push({ effectiveId: entry.effectiveId, error: (err as Error).message });
      }
    }

    return Promise.resolve({ projected, skipped, failed, ...(warnings.length ? { warnings } : {}) });
  }

  async deliverStartup(files: ResolvedStartupFile[], binding: NodeBinding, sendInteractiveText?: (text: string, file: ResolvedStartupFile) => Promise<void>): Promise<StartupDeliveryResult> {
    try { this.ensureManagedBootstrap(binding); } catch (err) {
      console.error(`[openrig] codex bootstrap warning: ${(err as Error).message}`);
    }

    const warnings: string[] = [];
    let delivered = 0;
    const failed: { path: string; error: string }[] = [];
    const deliveredFiles: NonNullable<StartupDeliveryResult["deliveredFiles"]> = [];
    const deliveredRoleFiles: string[] = [];

    for (const file of files) {
      try {
        const { content, raw, realPath } = readPersonaStartupFile(file, this.fs);
        const hint = file.deliveryHint === "auto" ? this.detectDeliveryHint(file.path, content) : file.deliveryHint;

        switch (hint) {
          case "guidance_merge": {
            const target = this.resolveCodexGuidanceTarget(binding);
            const merged = this.mergeGuidance(target.path, file.path, content, warnings, target.isSeatHome);
            if (!merged) continue; // rig-role skip: do not count as delivered
            break;
          }
          case "skill_install": {
            const targetDir = nodePath.join(binding.cwd, ".agents", "skills", nodePath.basename(nodePath.dirname(file.absolutePath)));
            this.fs.mkdirp(targetDir);
            this.fs.writeFile(nodePath.join(targetDir, nodePath.basename(file.path)), content);
            break;
          }
          case "send_text": {
            if (binding.tmuxSession) {
              // One send for every runtime: the orchestrator's, which strips the paste-end marker and picks the pump or the paste.
              if (!sendInteractiveText) throw new Error(NO_STARTUP_SEND);
              await sendInteractiveText(content, file);
            }
            break;
          }
        }
        delivered++;
        if (file.orientation === "role" && (hint !== "send_text" || binding.tmuxSession)) {
          deliveredRoleFiles.push(file.absolutePath);
          try { if (raw && realPath) deliveredFiles.push({ absolutePath: file.absolutePath, realPath, digest: createHash("sha256").update(raw).digest("hex") }); }
          catch (error) { console.error(`[openrig] persona digest unavailable: ${error instanceof Error ? error.message : String(error)}`); }
        }
      } catch (err) {
        if (file.required) {
          failed.push({ path: file.path, error: (err as Error).message });
        } else {
          // An optional file that could not be delivered is not a startup failure, but it is not silence either.
          warnings.push(`Optional startup file ${file.path} was not delivered: ${(err as Error).message}`);
        }
      }
    }

    return { delivered, failed, deliveredRoleFiles, ...(deliveredFiles.length ? { deliveredFiles } : {}), ...(warnings.length ? { warnings } : {}) };
  }

  /** Read-only occupant-independent preflight checked BEFORE `rig seat launch --fresh --stop` stops a live occupant. */
  async preflightFreshLaunch(
    target: FreshLaunchPreflightTarget,
    opts: { name: SessionName },
  ): Promise<FreshLaunchPreflightResult> {
    const profile = target.codexConfigProfile?.trim();
    const profileArg = profile ? ` -p ${shellQuote(profile)}` : "";
    const posture = codexPostureArg(profileArg, process.env, target.launchPosture);
    const appliedLaunch = observeCodexSandbox(posture);
    const existing = this.existingMcpServerNames;
    const mcp = prepareSeatMcpLaunchArgs(
      this.readSeatMcpServers?.(target.nodeId),
      target.cwd,
      shellQuote,
      appliedLaunch.state === "observed" ? appliedLaunch.value : null,
      existing ? () => existing({ cwd: target.cwd, sessionName: opts.name, profile: posture.startsWith(" -p ") && profile ? profile : null }) : undefined,
      this.mcpTrustIo,
    );
    if (!mcp.ok) return { ok: false, error: mcp.error };
    if (profile) {
      const probeResult = await this.verifyProfilePreflight(profile, target.cwd);
      if (!probeResult.ok) {
        return {
          ok: false,
          error: `${probeResult.error}${probeResult.migrationHint ? `\n  Fix: ${probeResult.migrationHint}` : ""}`,
        };
      }
    }
    const daemonSupport = this.detectDaemonSupport ? await this.detectDaemonSupport(target.cwd) : undefined;
    if (this.tmux.hostKind === "hc") {
      const refusal = await codexHcPreflight(target.cwd, this.detectVersion, daemonSupport);
      if (refusal) return { ok: false, error: refusal };
    }
    if (daemonSupport?.kind === "unknown") {
      return { ok: false, error: unknownDaemonSupportMessage(daemonSupport.detail) };
    }
    return { ok: true };
  }

  async launchHarness(
    binding: NodeBinding,
    opts: { name: SessionName; resumeToken?: string; forkSource?: import("../domain/runtime-adapter.js").ForkSource },
  ): Promise<HarnessLaunchResult> {
    if (!binding.tmuxSession) {
      return { ok: false, error: "No tmux session bound — cannot launch Codex harness" };
    }

    if (opts.resumeToken && opts.forkSource) {
      return { ok: false, error: "resumeToken and forkSource are mutually exclusive — pick one" };
    }

    const updatePrompt: UpdatePromptAttempt = { handled: false };
    const prepared = await this.prepareLaunch(binding, opts.name);
    if (!prepared.ok) return prepared;
    const { modelArg, effortArg, appliedLaunch, postureArg, queueStateDirArg, daemonArg, networkArg, mcpArg } = prepared;

    // Fork branch: `codex fork <parent_thread_id>`. Captures the NEW thread id
    // post-fork. Parent thread id is NOT persisted onto the new seat record
    // (identity-honesty bedrock).
    if (opts.forkSource) {
      if (opts.forkSource.kind !== "native_id") {
        return {
          ok: false,
          error: `codex fork: ref.kind="${opts.forkSource.kind}" is not supported in v1; use ref.kind="native_id" with the prior conversation's thread id`,
        };
      }
      const parentId = opts.forkSource.value?.trim();
      if (!parentId) {
        return { ok: false, error: "codex fork: forkSource.value is required (parent native_id)" };
      }
      // The FORK path uses the same posture decision as every other Codex launch.
      // 0.5.2-07 A2-3: the FORK path threads the SPEC model too (fork-instantiate reverted it before).
      const cmd = `codex${daemonArg}${postureArg}${networkArg}${mcpArg}${modelArg}${effortArg} fork${queueStateDirArg} ${shellQuote(parentId)}`;
      const wrap = this.socketWrap(binding, prepared, opts.name, cmd, ` fork ${shellQuote(parentId)}`, prepared.stateDirs);
      const textResult = await this.tmux.sendShellCommand(binding.tmuxSession, await this.scriptCommand(binding, binding.tmuxSession, cmd, opts.name, wrap), undefined, { asTerminalProgram: true });
      if (!textResult.ok) {
        return { ok: false, error: `Failed to send launch command: ${textResult.message}` };
      }
      await this.dismissSkippableCodexUpdatePrompt(binding.tmuxSession, updatePrompt, 8);
      if (updatePrompt.failure) return updatePrompt.failure;
      const threadId = await this.captureFreshThreadId(binding, updatePrompt);
      const forkPromptFailure = readUpdatePromptFailure(updatePrompt);
      if (forkPromptFailure) return forkPromptFailure;
      if (!threadId) {
        // For a handover a missed capture is pending metadata, not a failed launch: the fork returns
        // without a token and the handover's readiness checks still decide success. Every other fork
        // caller refuses, as before.
        if (opts.forkSource.pendingIdAllowed) return { ok: true, appliedLaunch };
        return { ok: false, error: "codex fork: could not capture new post-fork thread id" };
      }
      return { ok: true, resumeToken: threadId, resumeType: "codex_id", appliedLaunch };
    }

    // The fresh path uses the same posture decision as fork and resume.
    // Issue #121: only the fresh launch adds git metadata dirs; resume and fork never did.
    const gitDirs = opts.resumeToken ? [] : await this.resolveGitAddDirs(binding.cwd);
    const gitDirArg = addDirArgs(gitDirs);
    const cmd = opts.resumeToken
      // 0.5.2-07 A2-3: the pod-aware RESUME path threads the SPEC model too (reverted before — the
      // grounding map assumed codex parity with the claude adapter, but only fresh emitted -m).
      ? this.resumeCore(prepared, opts.resumeToken, binding)
      : `codex${daemonArg}${postureArg}${networkArg}${mcpArg} -C ${shellQuote(binding.cwd)}${gitDirArg}${queueStateDirArg}${modelArg}${effortArg}`;

    // On every launch, a fresh one too: the process before it may have died holding a recorded prompt (M5). With no thread, a record's own
    // rollout path is still searched.
    await this.settleSeatGate(binding.tmuxSession, opts.resumeToken ?? null);
    const wrap = this.socketWrap(binding, prepared, opts.name, cmd, opts.resumeToken ? ` resume ${shellQuote(opts.resumeToken)}` : "",
      [...gitDirs, ...prepared.stateDirs]);
    const textResult = await this.tmux.sendShellCommand(binding.tmuxSession, await this.scriptCommand(binding, binding.tmuxSession, cmd, opts.name, wrap), undefined, { asTerminalProgram: true });
    if (!textResult.ok) {
      return { ok: false, error: `Failed to send launch command: ${textResult.message}` };
    }

    await this.dismissSkippableCodexUpdatePrompt(binding.tmuxSession, updatePrompt);
    if (updatePrompt.failure) return updatePrompt.failure;

    if (opts.resumeToken) {
      const verification = await this.verifyResumeLaunch(binding.tmuxSession, updatePrompt, { resumeToken: opts.resumeToken });
      if (!verification.ok) return verification;
      return { ok: true, resumeToken: opts.resumeToken, resumeType: "codex_id", appliedLaunch };
    }

    const threadId = await this.captureFreshThreadId(binding, updatePrompt);
    const freshPromptFailure = readUpdatePromptFailure(updatePrompt);
    if (freshPromptFailure) return freshPromptFailure;
    if (threadId) {
      return { ok: true, resumeToken: threadId, resumeType: "codex_id", appliedLaunch };
    }

    return { ok: true, appliedLaunch };
  }

  /** The command launchHarness would type to resume `resumeToken`, wrapped in the seat launch environment,
   *  for a caller that runs it itself (a respawned direct-native pane). Nothing is sent to the pane. */
  async buildResumeCommand(
    binding: NodeBinding,
    opts: { name: SessionName; resumeToken: string; running?: RunningCodexLaunch },
  ): Promise<{ ok: true; command: string; core: string; appliedLaunch: AppliedLaunchObservation; socket?: CodexSocketRelaunch } | { ok: false; error: string }> {
    if (!binding.tmuxSession) return { ok: false, error: "No tmux session bound — cannot build a Codex resume command" };
    const prepared = await this.prepareLaunch(binding, opts.name, opts.running);
    if (!prepared.ok) return prepared;
    const core = this.resumeCore(prepared, opts.resumeToken, binding);
    if (opts.running?.transport === "socket") {
      // workspaces-kox5: a running socket seat comes back through its wrapper, whatever the setting says now, or not at all: never on paste.
      const socket = this.socketLaunch(binding, prepared, opts.name, core, ` resume ${shellQuote(opts.resumeToken)}`, prepared.stateDirs, "restart");
      if (!socket.ok) return { ok: false, error: `the seat's socket relaunch is unavailable (${socket.reason})` };
      const wrapState = { wrapped: false };
      const command = await this.seatCommand(binding, binding.tmuxSession, core, opts.name, (entry) => { wrapState.wrapped = true; return socket.wrap(entry); });
      if (!wrapState.wrapped) return { ok: false, error: "the seat's socket relaunch is unavailable (the launch environment could not run the wrapper)" };
      return { ok: true, command, core, appliedLaunch: prepared.appliedLaunch, socket: { tui: socket.tui, server: socket.server, home: socket.home } };
    }
    return { ok: true, command: await this.seatCommand(binding, binding.tmuxSession, core, opts.name), core, appliedLaunch: prepared.appliedLaunch };
  }

  /** Type a command buildResumeCommand built into the pane's shell, then verify the resume as launchHarness
   *  does. Nothing is prepared again, so the command runs exactly as it was built and checked. */
  async sendResumeCommand(tmuxSession: SessionName, command: string, resumeToken: string): Promise<HarnessLaunchResult> {
    await this.settleSeatGate(tmuxSession, resumeToken);
    const textResult = await this.tmux.sendShellCommand(tmuxSession, recordedLaunch(this.launchRecords, tmuxSession, command), undefined, { asTerminalProgram: true, preserveVisibleScreen: true });
    if (!textResult.ok) return { ok: false, error: `Failed to send launch command: ${textResult.message}` };
    return this.verifyResumeInPane(tmuxSession, resumeToken);
  }

  /** A store that cannot be settled must not stop the resume: its records stay, and the next restart settles them. */
  private async settleSeatGate(sessionName: SessionName, threadId: string | null): Promise<void> {
    try {
      await this.reconcileSeatGate?.(sessionName, threadId);
    } catch (err) {
      console.error(`[openrig] ${sessionName}: seat gate not reconciled: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** launchHarness's resume verification for a resume the caller started itself: dismiss a skippable update
   *  prompt, then require a proven resumed conversation (never process-alive alone). */
  async verifyResumeInPane(tmuxSession: SessionName, resumeToken: string): Promise<HarnessLaunchResult> {
    const updatePrompt: UpdatePromptAttempt = { handled: false };
    await this.dismissSkippableCodexUpdatePrompt(tmuxSession, updatePrompt);
    if (updatePrompt.failure) return updatePrompt.failure;
    return this.verifyResumeLaunch(tmuxSession, updatePrompt, { resumeToken });
  }

  /** Launch flags shared by fresh, fork and resume, decided once per launch. With `running`, the probed and
   *  prepared parts come from the running Codex instead, and no Codex process is started to decide them.
   *  Under hc the section 15 guards still apply: they read `codex --version` and `--help`, and choose nothing. */
  private async prepareLaunch(binding: NodeBinding, name: string, running?: RunningCodexLaunch): Promise<PreparedCodexLaunch | { ok: false; error: string }> {
    const model = binding.model?.trim();
    const modelArg = model ? ` -m ${shellQuote(model)}` : "";
    const effort = binding.effort?.trim();
    const effortArg = effort ? ` -c ${shellQuote(`model_reasoning_effort="${effort}"`)}` : "";
    const profile = binding.codexConfigProfile?.trim();
    const profileArg = profile ? ` -p ${shellQuote(profile)}` : "";
    const posture = codexPostureArg(profileArg, process.env, binding.launchPosture);
    const appliedLaunch = observeCodexSandbox(posture);
    const postureArg = posture + operationalLaunchArg(this.runtime, binding) + (this.tmux.hostKind === "hc" ? CODEX_HC_TITLE_ARG : "");
    // Per-seat Codex MCP servers: the seat's own saved choice, decided per launch like the posture.
    const existing = this.existingMcpServerNames;
    const mcp = prepareSeatMcpLaunchArgs(this.readSeatMcpServers?.(binding.nodeId), binding.cwd, shellQuote,
      appliedLaunch.state === "observed" ? appliedLaunch.value : null,
      existing ? () => existing({ cwd: binding.cwd, sessionName: name, profile: posture.startsWith(" -p ") && profile ? profile : null }) : undefined,
      this.mcpTrustIo);
    if (!mcp.ok) return { ok: false, error: mcp.error };
    for (const warning of mcp.warnings) console.warn(`[openrig] ${name}: ${warning}`);
    // workspaces-vf4pb.4: a code_mode seat runs Codex's native code mode; it rides with the MCP servers so the socket
    // path puts it on the app-server that owns the thread, like them.
    const mcpArg = mcp.arg + renderCodexNativeCodeModeArg(binding.codeMode);

    if (running) {
      if (this.tmux.hostKind === "hc") {
        // Copied from the running argv, so a missing flag would stay missing: no probe can make this relaunch safe.
        if (!running.daemonOptOut) {
          return { ok: false, error: "This Codex is running without --no-daemon. Under hc a Codex that shares one app-server daemon runs its commands outside hc, so OpenRig did not restart it in place." };
        }
        // The relaunch runs the Codex on PATH now, which need not be the one that started.
        const refusal = await codexHcPreflight(binding.cwd, this.detectVersion, await this.detectDaemonSupport?.(binding.cwd));
        if (refusal) return { ok: false, error: refusal };
      }
      // The running Codex already loaded its profile; drift in -p is the caller's to compare.
      return { ok: true, model, modelArg, effort, effortArg, profile, appliedLaunch, postureArg,
        stateDirs: running.addDirs, queueStateDirArg: addDirArgs(running.addDirs),
        daemonOptOut: running.daemonOptOut, daemonArg: running.daemonOptOut ? " --no-daemon" : "",
        networkArg: running.networkOverride ? ` -c ${shellQuote(CODEX_NETWORK_DEFAULT_OVERRIDE)}` : "", mcpArg };
    }

    // OPR.0.3.4.7 — profile-LOAD probe before launch/resume. A legacy
    // [profiles.<name>] table or invalid TOML must fail BEFORE the opaque
    // `codex -p <profile> resume` failure. An absent .config.toml passes
    // (Codex default-layers it; advisor Option B).
    if (profile) {
      const probeResult = await this.verifyProfilePreflight(profile, binding.cwd);
      if (!probeResult.ok) {
        return {
          ok: false,
          error: `${probeResult.error}${probeResult.migrationHint ? `\n  Fix: ${probeResult.migrationHint}` : ""}`,
        };
      }
    }
    const permissionPosture = postureFor({
      runtime: this.runtime,
      env: process.env,
      launchPosture: binding.launchPosture,
      kernelAuthority: binding.kernelAuthority,
      teamPermissionDefault: binding.teamPermissionDefault,
      nonInterruptive: binding.nonInterruptive,
      codexProfile: profile !== undefined && profile.length > 0 ? profile : null,
    });
    const teamWorkspaceRoots = permissionPosture.codexWorkspaceRootsGrant
      ? codexTeamWorkspaceRoots(this.prepareTeamWorkspace, name)
      : [];
    const stateDirs = teamWorkspaceRoots.length > 0 ? teamWorkspaceRoots : this.queueStateDirs(name);
    const queueStateDirArg = addDirArgs(stateDirs);
    // #69: one daemon-support decision for this launch, for the Codex the seat pane runs
    // (its cwd, the launch PATH), applied to fresh, fork and resume.
    const daemonSupport = this.detectDaemonSupport ? await this.detectDaemonSupport(binding.cwd) : undefined;
    // Under hc the version floor and the --no-daemon requirement are enforced (design section 15). On tmux nothing changes.
    if (this.tmux.hostKind === "hc") {
      const refusal = await codexHcPreflight(binding.cwd, this.detectVersion, daemonSupport);
      if (refusal) return { ok: false, error: refusal };
    }
    if (daemonSupport?.kind === "unknown") {
      return { ok: false, error: unknownDaemonSupportMessage(daemonSupport.detail) };
    }
    const daemonOptOut = daemonSupport?.kind === "supported";
    const daemonArg = daemonOptOut ? " --no-daemon" : "";
    // #275: on the plain floor, network access unless Codex reports an opt-out or policy.
    const networkArg = await codexNetworkDefaultArg(this.readNetworkDefault, appliedLaunch, binding.cwd, name);

    return { ok: true, model, modelArg, effort, effortArg, profile, appliedLaunch, postureArg, stateDirs, queueStateDirArg, daemonOptOut, daemonArg, networkArg, mcpArg };
  }

  private resumeCore(prepared: PreparedCodexLaunch, resumeToken: string, binding: NodeBinding): string {
    const { profile, queueStateDirArg, model, postureArg, networkArg, daemonOptOut, effort, mcpArg } = prepared;
    return buildCodexResumeCore(resumeToken, profile, false, queueStateDirArg.trim() || undefined, binding.launchPosture, model, `${postureArg}${networkArg}${mcpArg}`, daemonOptOut, effort);
  }

  private async seatCommand(binding: NodeBinding, tmuxSession: SessionName, cmd: string, name: SessionName, codexWrap?: (entry: string) => string): Promise<string> {
    const command = this.seatLaunchEnvironment
      ? await this.seatLaunchEnvironment.command(tmuxSession, cmd, { codexCwd: binding.cwd, nodeId: binding.nodeId, generation: binding.launchGeneration, runtime: this.runtime, ...(codexWrap ? { codexWrap } : {}) })
      : this.launchCommand(cmd);
    return this.tmux.hostKind === "hc" ? codexHcTitleCommand(name, command) : command;
  }

  /** The seat command as the launch script runs it. A paste launch is a child of that script's shell, so that shell records itself first
   *  (workspaces-hsx5w). A socket launch is a child of its wrapper, which records itself: the script's shell may stand elsewhere. */
  private async scriptCommand(binding: NodeBinding, tmuxSession: SessionName, cmd: string, name: SessionName, codexWrap?: (entry: string) => string): Promise<string> {
    const wrapState = { wrapped: false };
    const command = await this.seatCommand(binding, tmuxSession, cmd, name, codexWrap && ((entry) => { wrapState.wrapped = true; return codexWrap(entry); }));
    return wrapState.wrapped ? command : recordedLaunch(this.launchRecords, name, command);
  }

  /**
   * workspaces-hfdb.3 (design workspaces-hfdb-design.md, Amendment 2): the socket form of `legacy`, as a wrap for the seat launch
   * environment, or undefined for paste. Only under hc, with the launch environment (its fallback keeps paste when the entry cannot be
   * resolved) and the setting on. Both processes carry the posture (measured, m33): the TUI through the seat profile file it selects
   * with -p, the app-server, which refuses -p (m32), through the same keys as -c. A remote TUI refuses -s, -a, the network -c,
   * --add-dir and --no-daemon (m30, m31, m34), so the writable roots and the network default go in the profile too. The roots are
   * passed in as the same values `legacy`'s --add-dir words were built from (workspaces-dd8q), so the two forms cannot disagree on
   * them. The wrapper runs `legacy` when its server does not
   * come up. Any refusal here is logged and the seat launches on paste.
   */
  private socketWrap(binding: NodeBinding, prepared: PreparedCodexLaunch, name: SessionName, legacy: string, subcommand: string,
    writableRoots: readonly string[]): ((entry: string) => string) | undefined {
    if (!this.codexSocket?.enabled()) return undefined;
    const socket = this.socketLaunch(binding, prepared, name, legacy, subcommand, writableRoots, "launch");
    if (socket.ok) return socket.wrap;
    if (socket.reason !== "socket_unavailable") console.warn(`[openrig] ${name}: Codex socket launch not used (${socket.reason}); the seat launches on paste.`);
    return undefined;
  }

  /**
   * The socket launch itself, for a launch (it writes the seat profile) or for an in-place restart of a running socket seat (workspaces-kox5:
   * it never writes; the seat profile must already hold exactly what the seat's posture gives, the file the running TUI loaded).
   * `socket_unavailable`: no socket deps, not hc, or no launch environment.
   */
  private socketLaunch(binding: NodeBinding, prepared: PreparedCodexLaunch, name: SessionName, legacy: string, subcommand: string,
    writableRoots: readonly string[], purpose: "launch" | "restart"):
    | { ok: true; wrap: (entry: string) => string; tui: string; server: string; home: string }
    | { ok: false; reason: CodexSocketRefusal | "socket_unavailable" | "seat_profile_changed" } {
    const socket = this.codexSocket;
    if (!socket || this.tmux.hostKind !== "hc" || !this.seatLaunchEnvironment) return { ok: false, reason: "socket_unavailable" };
    const paste = (reason: CodexSocketRefusal) => ({ ok: false as const, reason });
    if (this.codexHome !== undefined) return paste("codex_home_selected");
    const { home, socket: sock } = socket.files.seatPaths(name);
    if (!codexSocketPathFits(sock, process.platform)) return paste("socket_path_too_long");
    if (!socket.files.secureSeatHome(home)) return paste("seat_home_unsafe");
    if (!socket.files.prepareRunFolder(home)) return paste("run_folder_unsafe");
    const decision = codexPostureDecision(prepared.profile !== undefined && prepared.profile.length > 0 ? prepared.profile : null, process.env, binding.launchPosture);
    const profile = codexSeatProfile({
      decision, namedProfileText: decision.profile ? socket.files.readNamedProfile(home, decision.profile) : null,
      writableRoots: [...writableRoots], networkAccess: prepared.networkArg !== "",
    });
    if (!profile.ok) return paste(profile.reason);
    if (purpose === "restart") {
      if (!codexSeatProfileHolds(profile.toml, socket.files.readSeatProfile(home))) return { ok: false, reason: "seat_profile_changed" };
    } else {
      try { socket.files.writeSeatProfile(home, profile.toml); } catch { return paste("seat_profile_unwritable"); }
    }
    const operational = operationalLaunchArg(this.runtime, binding);
    const url = shellQuote(`unix://${sock}`);
    // workspaces-3akt: the seat's MCP servers go on the server, which owns the thread's MCP connections; a remote TUI's
    // `-c mcp_servers.<name>` never reaches the thread (measured, Codex 0.166.0). Model and effort do, so they stay on the TUI.
    const serverArgs = `${profile.serverArgs.map((w) => ` ${shellQuote(w)}`).join("")}${operational}${prepared.mcpArg} app-server --listen ${url}`;
    const tuiArgs = ` -p ${CODEX_SEAT_PROFILE_NAME}${operational}${CODEX_HC_TITLE_ARG}${prepared.modelArg}${prepared.effortArg} --remote ${url}${subcommand}`;
    const plan = codexSocketSupervisorPlan({ seatHome: home, socket: sock, log: codexSocketServerLogFile(home), cwd: binding.cwd, purpose });
    const script = codexSocketSupervisorSh.render(plan, { serverArgs, tuiArgs, fallbackArgs: legacy.slice("codex".length), launchRecord: this.launchRecords?.command(name) ?? "" });
    return { ok: true, wrap: (entry) => codexSocketSeatCommand(entry, script), tui: `codex${tuiArgs}`, server: `codex${serverArgs}`, home };
  }

  private queueStateDirs(sessionName: string): string[] {
    // workspaces-o9o.46: this instance's tree (OPENRIG_SHARED_DOCS_ROOT, else <OPENRIG_HOME>/shared-docs), never the account's.
    const root = codexQueueStateRoot(sessionName, resolveSharedDocsRoot());
    return root ? [root] : [];
  }

  private async captureProbeScreen(target: string): Promise<string> {
    // Current readiness belongs to the rendered screen. Scrollback may retain
    // dismissed prompts, loading headers, or refusals from earlier attempts.
    // workspaces-siv6.4: and the screen can still show an earlier launch's refusal above this launch's output (a kept pane), so
    // with this launch anchored only its own rows are read.
    return await captureLaunchScreen(this.tmux, target) ?? "";
  }

  async checkReady(binding: NodeBinding): Promise<ReadinessResult> {
    if (!binding.tmuxSession) {
      return { ready: false, reason: "No tmux session bound" };
    }
    const alive = await this.tmux.hasSession(binding.tmuxSession);
    if (!alive) {
      // workspaces-siv6.5: on hc, a finished terminal (reason "exited") is positive evidence the runtime exited at start.
      // Preserve any auth refusal shown on the finished screen; otherwise fail fast with code "runner_exited".
      if (await runnerTerminalEnded(this.tmux, binding.tmuxSession)) {
        const endedContent = await this.captureProbeScreen(binding.tmuxSession);
        const endedProbe = assessNativeResumeProbe({ runtime: "codex", paneCommand: null, paneContent: endedContent });
        if (endedProbe.status === "attention_required") {
          return { ready: false, code: endedProbe.code, reason: endedProbe.detail };
        }
        return { ready: false, code: "runner_exited", reason: "Codex exited at start and its terminal ended." };
      }
      return { ready: false, reason: "tmux session not responsive" };
    }

    // A viewer can shrink an hc terminal after it starts. At a degenerate width
    // Codex truncates its readiness markers, so a shell wrapper is not evidence
    // that the runtime exited. Keep polling so a re-tile can recover the launch.
    const panes = await this.tmux.listPanes(binding.tmuxSession).catch(() => []);
    const activePane = panes.find((pane) => pane.active);
    if (activePane && activePane.width > 0 && activePane.width < MIN_CODEX_READY_COLUMNS) {
      const width: unknown = activePane.width;
      const description = typeof width === "number" ? `${String(width)} columns` : "width unavailable";
      return { ready: false, code: "terminal_too_narrow", reason: `terminal too narrow (${description}): close or resize the viewer and retry` };
    }

    const paneCommand = await this.tmux.getPaneCommand(binding.tmuxSession);
    const paneContent = await this.captureProbeScreen(binding.tmuxSession);
    const probe = assessNativeResumeProbe({
      runtime: "codex",
      paneCommand,
      paneContent,
    });

    if (probe.status === "resumed") return { ready: true };
    // workspaces-izd8: Codex runs under its launch shell (`exec /bin/sh <script>`, the script does not exec codex), so the pane's
    // foreground is that `sh` for the whole run where /bin/sh is named sh (macOS). There, a screen the probe does not recognise is
    // not a shell fallback; keep waiting, as the resume path does. An interactive shell (zsh, bash, ...) still reads as one.
    if (probe.code === "returned_to_shell" && paneCommand?.trim() === CODEX_LAUNCH_SHELL) {
      return { ready: false, code: "awaiting_runtime", reason: "Codex has not reached an interactive conversation yet; the pane's foreground is still its launch shell." };
    }
    return { ready: false, reason: probe.detail, code: probe.code };
  }

  private async dismissSkippableCodexUpdatePrompt(
    tmuxSession: SessionName, updatePrompt: UpdatePromptAttempt, attempts = 6,
  ): Promise<boolean> {
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (await runnerTerminalEnded(this.tmux, tmuxSession)) return false;
      const paneCommand = await this.tmux.getPaneCommand(tmuxSession);
      const paneContent = await this.captureProbeScreen(tmuxSession);
      const probe = assessNativeResumeProbe({ runtime: "codex", paneCommand, paneContent });

      if (probe.code === "update_gate") {
        if (updatePrompt.handled || !isSkippableCodexUpdatePrompt(paneContent)) return false;
        const identity = await this.observeMenuProcess(tmuxSession, paneCommand);
        if (!identity) return false;
        // The npm launcher may be foreground Node with a native Codex child.
        // Recheck identity and CURRENT screen after sampling, never scrollback.
        const currentCommand = await this.tmux.getPaneCommand(tmuxSession);
        if (await this.observeMenuProcess(tmuxSession, currentCommand) !== identity) {
          updatePrompt.handled = true;
          return false;
        }
        const currentScreen = typeof this.tmux.capturePaneScreen === "function" ? await this.tmux.capturePaneScreen(tmuxSession) : undefined;
        if (!currentScreen || !isSkippableCodexUpdatePrompt(currentScreen)
          || assessNativeResumeProbe({ runtime: "codex", paneCommand: currentCommand, paneContent: currentScreen }).code !== "update_gate") {
          updatePrompt.handled = true;
          return false;
        }

        // Codex 0.155.1 ignores Paste; Key3 selects AND submits DontRemind
        // (including its version-cache write). An Enter would hit the next
        // screen. Consume the attempt before sending, even if delivery fails.
        updatePrompt.handled = true;
        const result = await answerDialogKeys(this.tmux, tmuxSession, ["3"]);
        if (!result.ok) {
          updatePrompt.failure = {
            ok: false, recovery: "attention_required",
            error: `Could not skip the Codex update prompt: ${result.message}. Inspect the session before retrying.`,
            evidence: await joinedPaneEvidence(this.tmux, tmuxSession),
          };
          return false;
        }
        await this.sleep(500);
        continue; // Observe transition; never send a second choice on this launch.
      }

      // Readiness or another native decision closes update automation. A later
      // stale capture must not reopen it. Trust/auth decisions remain in-pane.
      if (probe.status === "resumed" || probe.status === "attention_required"
        || probe.code === "trust_gate" || probe.code === "hook_trust_gate") {
        updatePrompt.handled = true;
        return probe.status === "resumed";
      }
      if (attempt < attempts - 1) await this.sleep(200);
    }
    return false;
  }

  private async observeMenuProcess(target: string, paneCommand: string | null): Promise<string | null> {
    // tmux may name the shell wrapper; native ancestry and foreground group decide identity.
    if (!paneCommand) return null;
    const observation = await observeCodexPaneProcess({ target, tmux: this.tmux, listProcesses: this.listProcesses });
    return observation ? JSON.stringify([paneCommand, observation.fingerprint]) : null;
  }

  ensureManagedBootstrap(binding: { cwd?: string | null }): void {
    this.provisionWorkspaceTrust(binding.cwd ?? null);
  }

  private seatHomeOps(): SeatHomeAgentsFsOps {
    return nodeSeatHomeAgentsFsOps;
  }

  /** #64: resolve where Codex managed guidance blocks land (`<cwd>/AGENTS.md` or `<CODEX_HOME>/AGENTS.md`).
   *  When `seat_home` is selected, refuses any symlinked ancestor directory and materializes any leaf symlink
   *  into a seat-owned regular file via atomic temp-file + rename so shared files are never mutated. */
  private resolveCodexGuidanceTarget(binding: NodeBinding): { path: string; isSeatHome: boolean } {
    if (binding.codexManagedBlockDestination === "seat_home" && this.stateDir && binding.tmuxSession) {
      const seatAgents = nodePath.join(codexSeatHomePath(this.stateDir, binding.tmuxSession), "AGENTS.md");
      const prep = prepareSeatHomeAgentsFile(this.seatHomeOps(), seatAgents, this.stateDir);
      if (!prep.ok) throw new Error(prep.error);
      return { path: seatAgents, isSeatHome: true };
    }
    return { path: nodePath.join(binding.cwd, "AGENTS.md"), isSeatHome: false };
  }

  private projectEntry(entry: ProjectionEntry, binding: NodeBinding, warnings: string[], owner?: string): boolean {
    const cwd = binding.cwd;
    if (entry.category === "runtime_resource") {
      const applied = this.applyRuntimeResource(entry, warnings);
      if (applied === "applied") return true;
      if (applied === "refused") return false;
    }

    if (entry.category === "guidance" && entry.mergeStrategy === "managed_block") {
      const target = this.resolveCodexGuidanceTarget(binding);
      const content = this.fs.readFile(entry.absolutePath);
      return this.mergeGuidance(target.path, entry.effectiveId, content, warnings, target.isSeatHome);
    }

    // HG-1.3 plugin runtime applicability filter (per DESIGN.md §5.1):
    // - explicit pluginType="claude" → skip Codex projection
    // - pluginType="auto" (or unset) + no .codex-plugin/ manifest dir → skip
    // - explicit pluginType="codex" → project regardless of manifest presence
    if (entry.category === "plugin" && !this.pluginAppliesToCodex(entry)) {
      return false;
    }

    const targetDir = this.resolveTargetDir(entry, cwd);
    if (!targetDir) return true;

    this.fs.mkdirp(targetDir);
    let isDir = false;
    if (this.fs.listFiles) {
      try {
        isDir = this.fs.listFiles(entry.absolutePath).length > 0;
      } catch {
        // File-shaped sources make the production listFiles (recursive
        // fs.readdirSync walk) throw ENOTDIR — treat the entry as file-shaped.
        isDir = false;
      }
    }

    const createdFiles: string[] = [];
    try {
      if (isDir && this.fs.listFiles) {
        const plugin = entry.category === "plugin";
        const fsListFiles = this.fs.listFiles.bind(this.fs);
        const listFiles = (dir: string): string[] => fsListFiles(dir);
        const copy = () => {
        const wanted: Set<string> = new Set();
        for (const file of listFiles(entry.absolutePath)) {
          const src = nodePath.join(entry.absolutePath, file);
          const dest = nodePath.join(targetDir, file);
          const content = this.fs.readFile(src);
          wanted.add(dest);
          // Reconcile mode even when the content write is skipped: a byte-identical dest
          // projected earlier may still carry the wrong (default) mode.
          if (this.fs.exists(dest) && hashContent(content) === hashContent(this.fs.readFile(dest))) {
            this.preserveMode(src, dest);
            if (plugin) this.recordProjection(dest, content);
            continue;
          }
          const existed = this.fs.exists(dest);
          this.fs.mkdirp(nodePath.dirname(dest));
          this.fs.writeFile(dest, content);
          if (!existed) createdFiles.push(dest);
          this.preserveMode(src, dest);
          if (plugin) this.recordProjection(dest, content);
        }
        // workspaces-o9o.25: drop from the seat copy what the source dropped, only what OpenRig wrote and still unchanged.
        if (plugin) warnings.push(...pruneDroppedPluginFiles({ cwd, targetDir, wanted, owner, ledger: this.projectionLedger, claims: this.pluginCopyClaims, fs: this.fs, clock: systemClock }));
        };
        // The copy, its claims and the prune of a plugin target run as one unit under that target's lock (o9o.25 review r2).
        if (plugin && this.pluginCopyClaims) this.pluginCopyClaims.withTargetLock(targetDir, copy); else copy();
      } else {
        const content = this.fs.readFile(entry.absolutePath);
        const destFile = nodePath.join(targetDir, nodePath.basename(entry.absolutePath));
        if (this.fs.exists(destFile) && hashContent(content) === hashContent(this.fs.readFile(destFile))) {
          this.preserveMode(entry.absolutePath, destFile);
          return true;
        }
        const existed = this.fs.exists(destFile);
        this.fs.writeFile(destFile, content);
        if (!existed) createdFiles.push(destFile);
        this.preserveMode(entry.absolutePath, destFile);
      }
    } finally {
      if (entry.category === "plugin") warnings.push(...excludeNewGeneratedFiles(this.workspaceRepository, cwd, createdFiles, nodeGeneratedFileHygieneFiles, nodeMonotonicClock));
    }
    return true;
  }

  /**
   * Reapply the source file's permission bits to the projected dest. Plain
   * readFile+writeFile (writeFileSync) creates the dest with the process default
   * mode, dropping executable bits on nested plugin helpers (e.g. the
   * claude-compaction-restore/scripts/*.mjs 0755 hooks). No-op when the fs adapter
   * does not expose mode primitives (keeps existing mock-fs callers unaffected).
   */
  private preserveMode(src: string, dest: string): void {
    if (!this.fs.statMode || !this.fs.chmod) return;
    const srcMode = this.fs.statMode(src) & 0o777;
    if ((this.fs.statMode(dest) & 0o777) !== srcMode) this.fs.chmod(dest, srcMode);
  }

  private pluginAppliesToCodex(entry: ProjectionEntry): boolean {
    const explicit = entry.pluginType ?? "auto";
    if (explicit === "codex") return true;
    if (explicit === "claude") return false;
    // auto: detect via .codex-plugin/plugin.json presence in the source tree
    return this.fs.exists(nodePath.join(entry.absolutePath, ".codex-plugin", "plugin.json"));
  }

  private resolveTargetDir(entry: ProjectionEntry, cwd: string): string | null {
    switch (entry.category) {
      case "skill": return nodePath.join(cwd, ".agents", "skills", entry.effectiveId);
      case "guidance": return null; // handled via merge
      case "subagent": return nodePath.join(cwd, ".agents"); // .agents/{id}.yaml per preserved contract
      case "plugin": return nodePath.join(cwd, ".codex", "plugins", entry.effectiveId);
      case "runtime_resource": return nodePath.join(cwd, ".agents", "extensions", entry.effectiveId);
      default: return null;
    }
  }

  private applyRuntimeResource(entry: ProjectionEntry, warnings: string[]): "applied" | "refused" | "not_applicable" {
    if (entry.resourceType !== "codex_config_fragment") {
      return "not_applicable";
    }

    const configPath = this.resolveCodexConfigPath();
    const decision = this.configWritePolicy.decide(configPath);
    if (!decision.allowed) {
      warnings.push(`codex config fragment ${entry.effectiveId} not applied: ${decision.reason}`);
      this.logRefusedConfigWrite(configPath, decision.reason);
      return "refused";
    }
    const fragment = this.fs.readFile(entry.absolutePath);
    // Before anything is dropped: a fragment that is invalid on its own must
    // fail loudly, never be "resolved" by the collision filter deleting it.
    assertFragmentParsesStandalone(fragment, entry.absolutePath, entry.effectiveId);
    // Ordered after the parse: an unparseable fragment gets the TOML error that
    // names its line and column, not a root-scope complaint about wreckage.
    assertFragmentOpensWithTable(fragment, entry.absolutePath, entry.effectiveId);
    const refusal: string[] = [];
    const written = this.rewriteConfig(configPath, (existing) => {
      const rendered = upsertManagedCodexConfigFragment(existing ?? "", entry.effectiveId, fragment);
      assertRendersAsLoadableToml(rendered, configPath, entry.effectiveId);
      return rendered;
    }, refusal);
    if (!written) {
      warnings.push(`codex config fragment ${entry.effectiveId} not applied: ${refusal.join("; ")}`);
      return "refused";
    }
    return "applied";
  }

  /**
   * Merge a managed block into the target guidance file. Returns `true` when
   * the merge happened, `false` when intentionally skipped (rig-role). Callers
   * propagate the skip signal so ProjectionResult and StartupDeliveryResult
   * report honest counts.
   */
  private mergeGuidance(targetPath: string, blockId: string, content: string, warnings: string[], isSeatHome = false): boolean {
    // Mirrors Claude Code adapter: the `rig-role` managed block collides across
    // pod-mates because the regenerator pairs (target-file × spec) without
    // seat correlation. Per-seat role content is delivered through `send_text`
    // startup instead. Refuse the merge loudly; silent skip would mask the
    // collision. See ADR-0006.
    if (blockId === "rig-role") {
      console.log(
        `[openrig] skip: effectiveId is rig-role, per-seat delivery via send_text path required (target=${targetPath})`
      );
      return false;
    }
    const mergeFs = isSeatHome
      ? {
          exists: (p: string) => this.seatHomeOps().lstat(p) !== "missing",
          readFile: (p: string) => this.seatHomeOps().readFile(p),
          mkdirp: (p: string) => { this.seatHomeOps().mkdirp(p); },
          writeFile: (p: string, next: string) => {
            const wrote = writeSeatHomeAgentsAtomic(this.seatHomeOps(), p, next, this.stateDir);
            if (!wrote.ok) throw new Error(wrote.error);
          },
        }
      : this.fs;
    mergeManagedBlock(mergeFs, targetPath, blockId, content, {
      warnings,
      replaceBlockIds: blockId === "openrig-start.md" ? ["using-openrig.md"] : [],
      repository: this.workspaceRepository,
      hygieneFiles: nodeGeneratedFileHygieneFiles,
      monotonicClock: nodeMonotonicClock,
    });
    return true;
  }

  private detectDeliveryHint(path: string, content: string): "guidance_merge" | "skill_install" | "send_text" {
    return resolveConcreteHint(path, content);
  }

  private provisionWorkspaceTrust(cwd: string | null): void {
    if (!cwd) return;
    const configPath = this.resolveCodexConfigPath();
    if (!this.mayChangeConfig(configPath)) return;
    // workspaces-o9o.182: a config that cannot be read or that the credential rule refuses is left as it is. (It used to be treated as
    // empty and REPLACED by the trust entries alone, losing the operator's whole config.)
    this.rewriteConfig(configPath, (existing) => {
      let content = existing ?? "";
      for (const trustKey of this.workspaceTrustKeys(cwd)) content = upsertCodexProjectTrust(content, trustKey);
      return content;
    }, undefined, { rewriteUnchanged: true });  // it has always rewritten the config on every bootstrap, changed or not
  }

  /** workspaces-o9o.182: read-modify-write the Codex config under CODEX_CONFIG_POLICY (its link followed to the judged real file, never
   *  chmod-ed, never written through a link). `mutate` gets the content, or null when there is no file, and returns the new text or
   *  null for no change. False when the rule refused the file (said once per file, and pushed onto `refusal` when given). Without the
   *  guarded op (an in-memory fixture), the plain read and write. */
  private rewriteConfig(configPath: string, mutate: (existing: string | null) => string | null, refusal?: string[], options: { rewriteUnchanged?: boolean } = {}): boolean {
    const writes = (next: string | null, existing: string | null): next is string => next !== null && (next !== existing || options.rewriteUnchanged === true);
    // The directory is made only for a write: a pass that changes nothing creates nothing.
    const change = (existing: string | null): string | null => {
      const next = mutate(existing);
      if (writes(next, existing)) this.fs.mkdirp(nodePath.dirname(configPath));
      return next;
    };
    if (this.fs.rewriteGuarded) {
      const result = this.fs.rewriteGuarded(configPath, CODEX_CONFIG_POLICY, change, options);
      if (result.ok) return true;
      refusal?.push(result.message);
      this.logRefusedConfigWrite(configPath, result.message);
      return false;
    }
    const existing = this.fs.exists(configPath) ? this.fs.readFile(configPath) : null;
    const next = change(existing);
    if (writes(next, existing)) this.fs.writeFile(configPath, next);
    return true;
  }

  /** OF-183: false (and said once per file) when this daemon must leave the Codex config at `configPath` unchanged. */
  private mayChangeConfig(configPath: string): boolean {
    const decision = this.configWritePolicy.decide(configPath);
    if (!decision.allowed) this.logRefusedConfigWrite(configPath, decision.reason);
    return decision.allowed;
  }

  private logRefusedConfigWrite(configPath: string, reason: string): void {
    if (this.refusedConfigWrites.has(configPath)) return;
    this.refusedConfigWrites.add(configPath);
    console.warn(`[openrig] codex config unchanged: ${reason}`);
  }

  private resolveCodexConfigPath(): string {
    const root = this.codexHome
      ?? nodePath.join(this.fs.homedir ?? os.homedir(), ".codex");
    return nodePath.join(root, "config.toml");
  }

  private workspaceTrustKeys(cwd: string): string[] {
    const keys: Set<string> = new Set([nodePath.resolve(cwd)]);
    try {
      keys.add(fs.realpathSync.native(cwd));
    } catch {
      // Best-effort only.
    }
    return Array.from(keys);
  }

  private async captureFreshThreadId(binding: NodeBinding, updatePrompt: UpdatePromptAttempt): Promise<string | undefined> {
    if (typeof this.tmux.getPanePid !== "function") return undefined;
    const target = binding.tmuxPane ?? binding.tmuxSession;
    if (!target) return undefined;

    for (let attempt = 0; attempt < 20; attempt++) {
      const shellPid = await this.tmux.getPanePid(target);
      if (shellPid) {
        const codexPids = await this.findCodexDescendantPids(shellPid);
        for (const codexPid of codexPids) {
          const threadId = await this.readThreadIdByPid(codexPid);
          if (threadId) return threadId;
        }
      }
      if (binding.tmuxSession) {
        await this.dismissSkippableCodexUpdatePrompt(binding.tmuxSession, updatePrompt, 1);
        if (updatePrompt.failure) return undefined;
      }
      await this.sleep(250);
    }

    return undefined;
  }

  private async verifyResumeLaunch(tmuxSession: SessionName, updatePrompt: UpdatePromptAttempt, opts?: { resumeToken?: string }): Promise<HarnessLaunchResult> {
    const quickAttempts = 6;
    const extendedAttempts = 24;
    const quickSleepMs = 200;
    const extendedSleepMs = 500;

    // OPR.0.3.3.21 (FR-2): process-alive is NOT proof of a restored
    // conversation. verifyResumeLaunch must NOT return ok:true unless the probe
    // proves `resumed`. Unresolved operator-action gates (update/trust/model)
    // and a bounded poll that never reaches `resumed` are `attention_required`,
    // not launch success.
    //
    // OPR.0.3.4.13: a slow-but-valid Codex resume (boot-in-progress on the
    // original thread, no real gate) gets an extended poll window (~15s) beyond
    // the quick 1.2s. Genuine gates (auth/trust/model/update) still classify
    // within the quick window. Only the awaiting_runtime boot case extends.
    let lastUnresolved: NativeResumeProbeResult | null = null;
    let sawRealGate = false;

    const totalAttempts = quickAttempts + extendedAttempts;

    for (let attempt = 0; attempt < totalAttempts; attempt++) {
      // After the quick phase, only continue if we're in the boot-in-progress
      // case (awaiting_runtime, no real gate). Real gates won't self-resolve.
      if (attempt >= quickAttempts && (sawRealGate || lastUnresolved?.code !== "awaiting_runtime")) {
        break;
      }

      // workspaces-siv6.5: hc terminal.read succeeds on finished terminals (reason "exited"), so an ended hc terminal
      // must fail closed before reading the finished screen as a live Codex TUI or burning retry sleeps.
      if (await runnerTerminalEnded(this.tmux, tmuxSession)) {
        return this.classifyEndedResumeTerminal(tmuxSession);
      }

      const paneCommand = await this.tmux.getPaneCommand(tmuxSession);
      const paneContent = await this.captureProbeScreen(tmuxSession);
      let probe = assessNativeResumeProbe({
        runtime: "codex",
        paneCommand,
        paneContent,
      });

      if (probe.code === "no_saved_session") {
        return {
          ok: false,
          error: "Codex resume failed: no saved session found for the requested session",
          recovery: "retry_fresh",
          missingConversation: true,
        };
      }

      if (probe.code === "returned_to_shell") {
        // sendShellCommand starts asynchronously, and a shell can remain the
        // pane's wrapper while Codex loads. Use the existing bounded boot wait;
        // this label proves neither launch failure nor readiness. A usable
        // screen is still required here, followed by joined native identity
        // proof in restore before the seat is reported resumed.
        probe = {
          status: "inconclusive", code: "awaiting_runtime",
          detail: "Codex resume has not yet reached an interactive conversation in the launch pane.",
        };
      }

      if (probe.status === "attention_required") {
        return {
          ok: false,
          error: probe.detail,
          recovery: "attention_required",
          evidence: await joinedPaneEvidence(this.tmux, tmuxSession),
        };
      }

      if (probe.status === "resumed") {
        if (await runnerTerminalEnded(this.tmux, tmuxSession)) {
          return this.classifyEndedResumeTerminal(tmuxSession);
        }
        return {
          ok: true,
          resumeToken: opts?.resumeToken,
          resumeType: opts?.resumeToken ? "codex_id" : undefined,
        };
      }

      if (probe.code === "update_gate") {
        const dismissed = await this.dismissSkippableCodexUpdatePrompt(tmuxSession, updatePrompt, 1);
        if (updatePrompt.failure) return updatePrompt.failure;
        if (dismissed) {
          lastUnresolved = null;
          sawRealGate = false;
          const sleepMs = attempt < quickAttempts ? quickSleepMs : extendedSleepMs;
          if (attempt < totalAttempts - 1) await this.sleep(sleepMs);
          continue;
        }
        lastUnresolved = probe;
        sawRealGate = true;
      } else if (probe.status === "inconclusive") {
        lastUnresolved = probe;
        if (probe.code !== "awaiting_runtime") {
          sawRealGate = true;
        }
      }

      const sleepMs = attempt < quickAttempts ? quickSleepMs : extendedSleepMs;
      if (attempt < totalAttempts - 1) await this.sleep(sleepMs);
    }

    return {
      ok: false,
      error: lastUnresolved?.detail
        ?? "Codex resume could not be confirmed: the process is alive but a restored conversation was never proven.",
      recovery: "attention_required",
      evidence: await joinedPaneEvidence(this.tmux, tmuxSession),
    };
  }

  private async classifyEndedResumeTerminal(tmuxSession: SessionName): Promise<HarnessLaunchResult> {
    const endedContent = await this.captureProbeScreen(tmuxSession);
    const endedProbe = assessNativeResumeProbe({ runtime: "codex", paneCommand: null, paneContent: endedContent });
    const decision = classifyEndedResumeTerminal("codex", endedProbe);
    return {
      ok: false,
      error: decision.error,
      recovery: decision.recovery,
      ...(decision.missingConversation ? { missingConversation: true } : {}),
      ...(decision.includeEvidence ? { evidence: await joinedPaneEvidence(this.tmux, tmuxSession) } : {}),
    };
  }

  private async findCodexDescendantPids(parentPid: number): Promise<number[]> {
    const processes = await this.listProcesses();
    return findCodexDescendantPids(processes, parentPid);
  }

  private async readThreadIdFromLogs(pid: number): Promise<string | undefined> {
    // 43k2.68: a launched seat's codex records into its own CODEX_HOME (its seat home), which no candidate below names. A KNOWN own home
    // is the only home read (verify-qa F1): this read has no start-time gate, so a miss there (normal while Codex is still starting) must
    // stay a miss, never fall through to another home where an earlier process with the same pid left a record. The candidates below
    // are read only when the process's own home is unknown.
    const own = this.resolveCodexHomeByPid ? await this.resolveCodexHomeByPid(pid) : undefined;
    if (own) return readCodexThreadIdFromCandidateHomes(pid, [], { accountHomeDir: () => os.userInfo().homedir }, sqliteCodexThreadLogStore, (path) => this.fs.exists(path), own);
    return readCodexThreadIdFromCandidateHomes(
      pid,
      this.codexHome ? [] : [await this.resolveHomeDirByPid(pid), this.fs.homedir, os.homedir()],
      { accountHomeDir: () => os.userInfo().homedir },
      sqliteCodexThreadLogStore,
      (path) => this.fs.exists(path),
      this.codexHome,
    );
  }

  private launchCommand(command: string): string {
    const env = [this.launchPath ? `PATH=${shellQuote(this.launchPath)}` : "", this.codexHome ? `CODEX_HOME=${shellQuote(this.codexHome)}` : ""].filter(Boolean);
    return env.length ? `env ${env.join(" ")} ${command}` : command;
  }
}

function hashContent(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function upsertCodexProjectTrust(content: string, projectPath: string): string {
  const header = `[projects.${JSON.stringify(projectPath)}]`;
  const lines = content.length > 0 ? content.split("\n") : [];
  const headerIndex = lines.findIndex((line) => line.trim() === header);

  if (headerIndex === -1) {
    const trimmed = content.trimEnd();
    const prefix = trimmed.length > 0 ? `${trimmed}\n\n` : "";
    return `${prefix}${header}\ntrust_level = "trusted"\n`;
  }

  let nextSectionIndex = lines.length;
  for (let i = headerIndex + 1; i < lines.length; i++) {
    if (lines[i]?.trim().startsWith("[")) {
      nextSectionIndex = i;
      break;
    }
  }

  const trustIndex = lines.findIndex((line, index) => index > headerIndex && index < nextSectionIndex && line.trim().startsWith("trust_level"));
  if (trustIndex >= 0) {
    lines[trustIndex] = 'trust_level = "trusted"';
  } else {
    lines.splice(headerIndex + 1, 0, 'trust_level = "trusted"');
  }

  return lines.join("\n").replace(/\n*$/, "\n");
}

export function isCodex013xOrLater(version: string): boolean {
  const match = /^(\d+)\.(\d+)/.exec(version);
  const [, majorStr, minorStr] = match ?? [];
  if (majorStr === undefined || minorStr === undefined) return false;
  const major = parseInt(majorStr, 10);
  const minor = parseInt(minorStr, 10);
  if (major > 0) return true;
  return minor >= 130;
}

// OPR.0.4.1.10 B2 — true for a real TOML `[features]` table header in ANY valid spelling.
// Normalize-and-compare (not incremental regex): a table header is `[ <key> ]` optionally
// followed by a comment. Per the TOML v1.0.0 spec (toml.io/en/v1.0.0, Keys/Table): whitespace
// around the bracketed key is ignored (`[ features ]` == `[features]`), and the key may be bare
// (`features`) or quoted as a basic/literal string (`"features"` / `'features'`) — all denote the
// same `features` table. A leading-`#` line is a comment, never a section. The `[^[\]]*` body
// excludes the array-of-tables `[[...]]` form. Used by BOTH feature upserts (DRY) so no header
// spelling is missed — a missed header appends a duplicate table that Codex 0.139 --strict-config
// rejects (config-could-not-be-loaded).
function isCodexFeaturesHeader(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.startsWith("#")) return false;
  const match = /^\[([^[\]]*)\]\s*(#.*)?$/.exec(trimmed);
  const rawKey = match?.[1];
  if (rawKey === undefined) return false;
  let key = rawKey.trim();
  if (
    key.length >= 2 &&
    ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'")))
  ) {
    key = key.slice(1, -1);
  }
  return key === "features";
}

function upsertCodexHooksFeature(content: string): string {
  const lines = content.length > 0 ? content.replace(/\n*$/, "").split("\n") : [];
  const featuresIndex = lines.findIndex(isCodexFeaturesHeader);

  if (featuresIndex === -1) {
    const prefix = lines.length > 0 ? `${lines.join("\n")}\n\n` : "";
    return `${prefix}[features]\ncodex_hooks = true\n`;
  }

  let nextSectionIndex = lines.length;
  for (let i = featuresIndex + 1; i < lines.length; i++) {
    if (lines[i]?.trim().startsWith("[")) {
      nextSectionIndex = i;
      break;
    }
  }

  const flagIndex = lines.findIndex((line, index) =>
    index > featuresIndex &&
    index < nextSectionIndex &&
    line.trim().startsWith("codex_hooks")
  );
  if (flagIndex >= 0) {
    lines[flagIndex] = "codex_hooks = true";
  } else {
    lines.splice(featuresIndex + 1, 0, "codex_hooks = true");
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Idempotently write the OpenRig activity hooks into a Codex config.toml: pin
 * `[features].hooks = true` (canonical key) and a sentinel-wrapped managed block of
 * inline `[[hooks.<Event>]]` stanzas (one representation per layer — never a sibling
 * hooks.json). Re-running with the same relay path is a no-op; a changed daemon path
 * replaces the block. `command` is a TOML literal string so the absolute relay path
 * needs no escaping; the inner double-quotes quote the path arg for the shell Codex
 * runs the hook under. No matcher (verified on 0.139: no-matcher fires for every
 * turn-scope event).
 */
export function upsertCodexActivityHooks(content: string, relayPath: string, recorded: RecordedCodexRelay = { state: "absent" }): string {
  const command = `'node "${relayPath}"'`;
  const stanzas = OPENRIG_ACTIVITY_HOOK_EVENTS
    .map((ev) => `[[hooks.${ev}]]\n[[hooks.${ev}.hooks]]\ntype = "command"\ncommand = ${command}\ntimeout = 5`)
    .join("\n\n");
  const block = `${OPENRIG_ACTIVITY_HOOKS_BEGIN}\n${stanzas}\n${OPENRIG_ACTIVITY_HOOKS_END}\n`;

  const next = upsertCodexFeaturesHooksEnabled(content);

  const pattern = new RegExp(
    `${escapeRegExp(OPENRIG_ACTIVITY_HOOKS_BEGIN)}[\\s\\S]*?${escapeRegExp(OPENRIG_ACTIVITY_HOOKS_END)}\\n?`,
    "m"
  );
  const existing = pattern.exec(next);
  if (existing) {
    // workspaces-o9o.88: what Codex (or a person) put inside the sentinels that is not OpenRig's goes on, just after the block.
    const { before, after } = foreignTablesInManagedBlock(existing[0], relayPath, recorded);
    return next.replace(pattern, () => `${before ? `${before}\n` : ""}${block}${after ? `\n${after}` : ""}`); // literal: no `$` expansion
  }
  const prefix = next.replace(/\n*$/, "");
  return prefix.length > 0 ? `${prefix}\n\n${block}` : block;
}

/**
 * OPR.0.4.1.10 B3 — remove the OpenRig-managed activity-hooks sentinel block (durable disable).
 * Strips ONLY the BEGIN..END block (plus the leading blank-line separator it was appended with);
 * leaves all other content — user-owned hooks, [features], project trust — untouched. Returns the
 * input unchanged when the block is absent.
 */
function stripCodexActivityHooks(content: string, relayPath: string | null, recorded: RecordedCodexRelay): string {
  const pattern = new RegExp(
    `\\n*${escapeRegExp(OPENRIG_ACTIVITY_HOOKS_BEGIN)}[\\s\\S]*?${escapeRegExp(OPENRIG_ACTIVITY_HOOKS_END)}[ \\t]*\\n?`,
    "m"
  );
  const existing = pattern.exec(content);
  if (!existing) return content;
  const { before, after } = foreignTablesInManagedBlock(existing[0], relayPath, recorded);
  const kept = [before, after].filter((part) => part.length > 0).join("\n");
  return content.replace(pattern, () => (kept ? `\n${kept}` : "\n"));
}

/**
 * workspaces-o9o.88: the managed block owns OpenRig's activity-hook stanzas and nothing else. Measured on Codex 0.166.0: `codex plugin add`
 * appends its [marketplaces.*] and [plugins."<plugin>@<market>"] tables just before the closing sentinel when the block is last in the file,
 * and replacing the whole BEGIN..END range deleted them. Returns, in order, every table found between the sentinels that is not OpenRig's:
 * any table other than a hooks group, and any [[hooks.<Event>]] group (with its [[hooks.<Event>.hooks]] tables) whose command does not run
 * exactly a relay path OpenRig wrote, split into what came before OpenRig's first stanza and what came after it (order matters: Codex keys a
 * hook's trust by its group's position within its event), each empty when there is none. Blank lines and comments before the first table are
 * the block's own.
 *
 * verify-qa's review of 2492700bd: OpenRig's stanzas are those whose command is exactly `node "<path>"` for the current relay or the one
 * OpenRig recorded writing (workspaces-o9o.76), never any script that shares the name activity-relay.cjs; and a line counts as a header, or
 * as a command, only at the top level outside any string (lineStartsAtDocumentLevel), so a header-looking line inside a multiline string
 * stays in its string.
 *
 * With NO record (a daemon older than workspaces-o9o.76 wrote the block), a stanza is also OpenRig's when its command runs a relay at the
 * one path shape OpenRig has ever written: `<daemon package>/assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs`, the daemon's own
 * asset resolved from its dist folder (startup.ts; the same expression in every version since the Codex hooks were added in 0.4.1). An
 * installed CLI carries the daemon at `@openrig/cli/daemon/` and a checkout at `packages/daemon/`, so both end in OPENRIG_LEGACY_RELAY_SUFFIX.
 * Position never counts, and neither does the file name alone. With a record that cannot be read, the shape is not used: unknown keeps.
 */
const CODEX_TABLE_HEADER = /^\s*\[/;
const CODEX_HOOK_GROUP_HEADER = /^\s*\[\[hooks\.([A-Za-z]+)\]\]\s*$/;
const CODEX_HOOK_MEMBER_HEADER = /^\s*\[\[hooks\.([A-Za-z]+)\.hooks\]\]\s*$/;

const OPENRIG_LEGACY_RELAY_SUFFIX = "/daemon/assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs";
const CODEX_NODE_COMMAND = /^command = 'node "([^"]*)"'$/;

function foreignTablesInManagedBlock(blockText: string, relayPath: string | null, recorded: RecordedCodexRelay): { before: string; after: string } {
  const exact = new Set([relayPath, recorded.state === "path" ? recorded.path : null].filter((p): p is string => p !== null));
  const runsOpenRigRelay = (line: string) => {
    const path = CODEX_NODE_COMMAND.exec(line)?.[1];
    if (path === undefined) return false;
    if (exact.has(path)) return true;
    return recorded.state === "absent" && path.startsWith("/") && path.endsWith(OPENRIG_LEGACY_RELAY_SUFFIX);
  };
  const topLevel = lineStartsAtDocumentLevel(blockText);
  const body = blockText.split("\n")
    .map((text, index) => ({ text, top: topLevel[index] === true }))
    .filter(({ text, top }) => !(top && (text.includes(OPENRIG_ACTIVITY_HOOKS_BEGIN) || text.includes(OPENRIG_ACTIVITY_HOOKS_END))));
  // Split into groups: each top-level table starts one, except an [[hooks.<E>.hooks]] table, which belongs to the [[hooks.<E>]] group before it.
  interface Line { text: string; top: boolean }
  const groups: Line[][] = [];
  for (const line of body) {
    const current = groups[groups.length - 1];
    const currentHead = current?.[0];
    const member = line.top ? CODEX_HOOK_MEMBER_HEADER.exec(line.text) : null;
    const joinsGroup = member !== null && currentHead !== undefined && CODEX_HOOK_GROUP_HEADER.exec(currentHead.text)?.[1] === member[1];
    if (line.top && CODEX_TABLE_HEADER.test(line.text) && !joinsGroup) groups.push([line]);
    else if (current !== undefined) current.push(line);
  }
  const isOpenRigStanza = (group: Line[]) => {
    const head = group[0];
    const event = head ? CODEX_HOOK_GROUP_HEADER.exec(head.text)?.[1] : undefined;
    return event !== undefined && (OPENRIG_ACTIVITY_HOOK_EVENTS as readonly string[]).includes(event)
      && group.some((line) => line.top && runsOpenRigRelay(line.text.trim()));
  };
  const firstOpenRig = groups.findIndex(isOpenRigStanza);
  const text = (part: Line[][]) => {
    const kept = part.filter((group) => !isOpenRigStanza(group)).map((group) => group.map((line) => line.text).join("\n").replace(/\s+$/, ""));
    return kept.length > 0 ? `${kept.join("\n\n")}\n` : "";
  };
  if (firstOpenRig === -1) return { before: "", after: text(groups) };
  return { before: text(groups.slice(0, firstOpenRig)), after: text(groups.slice(firstOpenRig)) };
}

/** Ensure `[features].hooks = true` (canonical key; not the deprecated codex_hooks alias). */
function upsertCodexFeaturesHooksEnabled(content: string): string {
  const lines = content.length > 0 ? content.replace(/\n*$/, "").split("\n") : [];
  const featuresIndex = lines.findIndex(isCodexFeaturesHeader);
  if (featuresIndex === -1) {
    const prefix = lines.length > 0 ? `${lines.join("\n")}\n\n` : "";
    return `${prefix}[features]\nhooks = true\n`;
  }
  let nextSectionIndex = lines.length;
  for (let i = featuresIndex + 1; i < lines.length; i++) {
    if (lines[i]?.trim().startsWith("[")) { nextSectionIndex = i; break; }
  }
  const flagIndex = lines.findIndex(
    (line, index) => index > featuresIndex && index < nextSectionIndex && /^\s*hooks\s*=/.test(line)
  );
  if (flagIndex >= 0) {
    lines[flagIndex] = "hooks = true";
  } else {
    lines.splice(featuresIndex + 1, 0, "hooks = true");
  }
  return `${lines.join("\n")}\n`;
}

/** A fragment split at its table headers: a leading preamble, then one entry per table. */
function splitAtTableHeaders(fragment: string): { header: string | null; text: string }[] {
  const structural = lineStartsAtDocumentLevel(fragment);
  let current: { header: string | null; lines: string[] } = { header: null, lines: [] };
  const blocks: { header: string | null; lines: string[] }[] = [current];
  fragment.split("\n").forEach((line, index) => {
    const trimmed = line.trim();
    if (structural[index] === true && trimmed.startsWith("[")) {
      current = { header: trimmed, lines: [line] };
      blocks.push(current);
      return;
    }
    current.lines.push(line);
  });
  return blocks.map((b) => ({ header: b.header, text: b.lines.join("\n") }));
}

function parsesAsToml(candidate: string): boolean {
  try { parseToml(candidate); return true; } catch { return false; }
}

/**
 * Refuse a fragment that declares keys before its first table header.
 *
 * TOML HAS NO ROOT-REOPEN SYNTAX. The managed block is appended at the end of
 * the user's document, so once their file has opened any table there is no way
 * for appended text to bind a key at document root — the key silently joins
 * whatever table the user was last inside. This is not a limitation we can
 * engineer around inside this seam: prepending the block inverts the same bug
 * onto the managed content, and re-serializing the whole document would destroy
 * the user's comments and formatting. So the honest contract is to refuse.
 *
 * REFUSAL IS DETERMINISTIC — it never consults the user's file. A fragment
 * author cannot see user state, so a rule that depended on it would pass in
 * testing and fail in the field for reasons the author could not reproduce.
 *
 * Detected from the fragment's PREAMBLE (everything ahead of its first
 * document-level table header) rather than from the parsed object's value
 * shapes. The ruling proposed the latter; the preamble is the same intent with
 * a tighter edge, because a parsed root key holding an inline table (`x = [{a=1}]`)
 * is indistinguishable from an array-of-tables after parsing, and would slip
 * through — while it binds into the user's table exactly like any other root key.
 */
function assertFragmentOpensWithTable(fragment: string, sourcePath: string, id: string): void {
  const preamble = splitAtTableHeaders(fragment)[0];
  const declaresSomething = (preamble?.text ?? "")
    .split("\n")
    .map((line) => line.trim())
    .some((line) => line.length > 0 && !line.startsWith("#"));
  if (!declaresSomething) return;
  throw new Error(
    `Codex config fragment '${id}' declares root-level keys before its first table header ` +
    `(${sourcePath}); appended TOML cannot bind at document root — open a table first. ` +
    `Nothing was projected and the existing config was left unchanged.`,
  );
}

/**
 * A managed fragment must be a valid TOML document on its own, checked BEFORE
 * any collision filtering. Without this, an authoring error in the fragment is
 * indistinguishable from a user collision and gets silently dropped — the
 * write then succeeds precisely because the bad input was deleted, which is the
 * opposite of what the render guard is for.
 */
function assertFragmentParsesStandalone(fragment: string, sourcePath: string, id: string): void {
  try {
    parseToml(fragment);
  } catch (err) {
    throw new Error(
      `Codex config fragment '${id}' is not valid TOML on its own (${sourcePath}); ` +
      `nothing was projected and the existing config was left unchanged. ${(err as Error).message}`,
      { cause: err },
    );
  }
}

/**
 * Drop the fragment tables that would collide with the user's own.
 *
 * THE COLLISION DECISION IS THE PARSER'S, NOT OURS. For each table the fragment
 * declares, we ask smol-toml whether the user's document still parses with that
 * table appended. A duplicate declaration is exactly what TOML rejects, so the
 * question the parser answers IS the question we need, on the arbitrary input —
 * the user's file — where a lexical guess is least defensible.
 *
 * The earlier version scanned the USER's document for header lines and compared
 * paths. That scanner mishandled a backslash-escaped delimiter inside a
 * multiline basic string, so `\"""` read as the string's end, the next line read
 * as a declared table, and a genuinely non-conflicting managed table was dropped
 * while projection reported success (review50-r2, 2026-09-01, reproduced). A
 * lexer over user input can be wrong in that silent direction; the parser cannot.
 *
 * The user's values are never merged, rewritten or overwritten — a colliding
 * managed table simply stands down.
 *
 * CALLERS MUST VALIDATE THE FRAGMENT STANDALONE FIRST. "Appending this block
 * makes the document unparseable" has two causes — the user owns a conflicting
 * path, or the block is malformed on its own — and this predicate cannot tell
 * them apart. Left unguarded it answered both with "collides" and DELETED an
 * invalid authored fragment, turning a resource error into a clean-looking empty
 * managed block while the receipt said projected (review50-r2, 2026-09-01,
 * reproduced). `assertFragmentParsesStandalone` eliminates the second cause
 * before we get here, so a failure that survives to this point is a real
 * collision.
 *
 * Keys ahead of the fragment's first header never reach here: OPR.0.5.8.15
 * refuses that shape upstream in `assertFragmentOpensWithTable`, because an
 * appended root key cannot bind at document root and would silently join the
 * user's last table. Every block this function sees is therefore a table.
 */
function dropCollidingFragmentTables(
  fragment: string,
  userOwned: string,
): { kept: string; dropped: string[] } {
  const userParses = parsesAsToml(userOwned);
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const block of splitAtTableHeaders(fragment)) {
    if (block.header !== null && userParses && !parsesAsToml(`${userOwned}\n${block.text}`)) {
      dropped.push(block.header);
    } else {
      kept.push(block.text);
    }
  }
  return {
    kept: kept.join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "").replace(/\n*$/, ""),
    dropped,
  };
}

function upsertManagedCodexConfigFragment(content: string, id: string, fragment: string): string {
  const start = `# BEGIN OPENRIG MANAGED CODEX CONFIG FRAGMENT: ${id}`;
  const end = `# END OPENRIG MANAGED CODEX CONFIG FRAGMENT: ${id}`;
  const pattern = new RegExp(`${escapeRegExp(start)}[\\s\\S]*?${escapeRegExp(end)}\\n?`, "m");

  // Everything outside THIS block is what the fragment must not collide with.
  // Our own previous block is excluded because re-projection replaces it
  // wholesale — counting it would make the second projection drop everything
  // the first one legitimately landed.
  const userOwned = content.replace(pattern, "");
  const { kept } = dropCollidingFragmentTables(fragment, userOwned);
  const block = `${start}\n${kept}\n${end}\n`;

  if (pattern.test(content)) {
    return content.replace(pattern, () => block); // literal: a string would expand `$` patterns in the fragment
  }

  const prefix = content.replace(/\n*$/, "");
  return prefix.length > 0 ? `${prefix}\n\n${block}` : block;
}

/**
 * Refuse to hand Codex a config it cannot load. Throwing here (rather than
 * writing and hoping) is what keeps a malformed render off disk entirely:
 * `project()` records the entry as failed and the existing file is untouched.
 */
function assertRendersAsLoadableToml(rendered: string, configPath: string, id: string): void {
  try {
    parseToml(rendered);
  } catch (err) {
    throw new Error(
      `Codex config projection '${id}' would write a config Codex cannot parse; ` +
      `${configPath} left unchanged. ${(err as Error).message}`,
      { cause: err },
    );
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Module-private (P1 pin — NEVER exported). The REAL Codex profile-LOAD probe,
// extracted verbatim from launchHarness: dynamic imports keep it lazy for
// production, execFn runs the real `codex -p <profile> mcp list` via execSync
// (utf-8, piped stdio, 10s timeout). Injected as the adapter's default
// verifyProfilePreflight; tests substitute a controlled stub.
async function defaultProfilePreflight(profile: string, selected?: { cwd: string; codexHome: string; launchPath?: string | undefined }): Promise<CodexProfileProbeResult> {
  const { verifyCodexProfileLoads } = await import("../domain/provider/codex/codex-profile-preflight.js");
  const { createNodeCodexProfileProbe } = await import("./node-codex-profile-probe.js");
  const { execSync } = await import("node:child_process");
  const execFn = (cmd: string): Promise<string> => {
    try {
      return Promise.resolve(
        runSyncSite("codex.runtime.profile_preflight", () =>
          execSync(cmd, { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"], timeout: 10_000,
            ...(selected ? { cwd: selected.cwd, env: { ...process.env, CODEX_HOME: selected.codexHome, ...(selected.launchPath ? { PATH: selected.launchPath } : {}) } } : {}),
          })
        ),
      );
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  };
  const envCodexHome = process.env["CODEX_HOME"];
  return verifyCodexProfileLoads(profile, createNodeCodexProfileProbe(execFn), undefined, selected?.codexHome ?? (envCodexHome !== undefined && envCodexHome.length > 0 ? envCodexHome : "~/.codex"));
}

// Exported for unit test (B12-T): the REAL async sampling path — the anti-vacuity test drives
// this default directly (every other suite injects sync stubs) and asserts the non-blocking
// property that the pre-B12 sync implementation violated.
// Best effort: an unreadable table leaves the fresh thread id pending, as an empty one always did; it never fails a launch
// that already ran (workspaces-o9o.67).

function isSkippableCodexUpdatePrompt(paneContent: string): boolean {
  return hasCodexUpdateHeader(paneContent)
    && /^\s*[›>]?\s*3\. Skip until next version\s*$/m.test(paneContent);
}
