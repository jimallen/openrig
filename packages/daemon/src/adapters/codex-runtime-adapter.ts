import { answerDialogKeys } from "./hc-dialog-input.js";
import { pruneDroppedPluginFiles, type PluginCopyClaims, type ProjectionLedger } from "../domain/plugin-copy-prune.js";
import { operationalLaunchArg } from "./kernel-authority.js";
import { readGuardedStartupFile } from "./node-guarded-file-reader.js";
import nodePath from "node:path";
import fs from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import { resolveSharedDocsRoot } from "../openrig-compat.js";
import Database from "better-sqlite3";
import { parse as parseToml } from "smol-toml";
import type { TmuxAdapter } from "./tmux.js";
import type { SeatLaunchEnvironment } from "../domain/seat-launch-environment.js";
import { codexPostureArg } from "./yolo-mode.js";
import type {
  RuntimeAdapter, NodeBinding, ResolvedStartupFile,
  InstalledResource, ProjectionResult, StartupDeliveryResult, ReadinessResult,
  HarnessLaunchResult,
} from "../domain/runtime-adapter.js";
// Type-only — keeps the profile-preflight module's dynamic import lazy for
// production (no runtime import cost from this line).
import type { CodexProfileProbeResult } from "../domain/codex-profile-preflight.js";
import { NO_STARTUP_SEND, resolveConcreteHint } from "../domain/runtime-adapter.js";
import type { ProjectionPlan, ProjectionEntry } from "../domain/projection-planner.js";
import { observeCodexSandbox, type AppliedLaunchObservation } from "../domain/permission-drift.js";
import {
  defaultResolveHomeDirByPid,
  readCodexThreadIdFromCandidateHomes,
  type ResolveHomeDirByPid,
} from "../domain/codex-thread-id.js";
import { isShellForeground } from "../domain/shell-classifier.js";
import { assessNativeResumeProbe, buildCodexResumeCore, hasCodexUpdateHeader, type NativeResumeProbeResult } from "../domain/native-resume-probe.js";
import { unknownDaemonSupportMessage, type CodexDaemonSupportDetector } from "../domain/codex-daemon-support.js";
import { codexHcPreflight, type CodexVersionDetector } from "./hc-runtime-requirements.js";
import { CODEX_NETWORK_DEFAULT_OVERRIDE, codexNetworkDefaultArg, type CodexNetworkDefaultReader } from "../domain/codex-network-default.js";
import { resolveCodexGitAddDirs, type CodexGitAddDirResolver } from "../domain/codex-git-add-dirs.js";
import { mergeManagedBlock } from "../domain/managed-blocks.js";
import { CODEX_CONFIG_POLICY, type CredentialFilePolicy, type GuardedRewriteResult } from "../domain/credential-file.js";
import { excludeNewGeneratedFiles } from "../domain/generated-file-hygiene.js";
import { codexQueueStateRoot, codexTeamWorkspaceArg, type PrepareCodexTeamWorkspace } from "../domain/codex-team-workspace.js";
import { shellQuote } from "./shell-quote.js";
import { prepareSeatMcpLaunchArgs, type PathJudgeIo, type SeatMcpSelection, type codexConfigServerNames } from "../domain/codex-mcp-servers.js";
import { runSyncSite } from "../domain/sync-site-wrap.js";
import { unrestrictedCodexConfigWrites, type CodexConfigWritePolicy } from "../domain/codex-config-write-policy.js";

import { listNativeProcessesBestEffort, observeCodexPaneProcess, type NativeProcessRow } from "../domain/native-process-lineage.js";
import { joinedPaneEvidence } from "../domain/pane-evidence.js";

// Shared by all probes of ONE launch, never reset by a delayed screen or an
// ambiguous transport result. A separately requested launch gets a new attempt.
interface UpdatePromptAttempt {
  handled: boolean;
  failure?: Extract<HarnessLaunchResult, { ok: false }>;
}

type CodexProcess = NativeProcessRow;

/** What a running Codex was launched with that a launch would otherwise decide by probing (the network
 *  reader, the --no-daemon support probe) or by preparing directories (add-dirs). A relaunch that must keep the
 *  running Codex's effective settings takes these from its argv instead. */
export interface RunningCodexLaunch {
  networkOverride: boolean;
  daemonOptOut: boolean;
  addDirs: string[];
}

interface PreparedCodexLaunch {
  ok: true;
  model: string | undefined;
  modelArg: string;
  effort: string | undefined;
  effortArg: string;
  profile: string | undefined;
  appliedLaunch: AppliedLaunchObservation;
  postureArg: string;
  queueStateDirArg: string;
  daemonOptOut: boolean;
  daemonArg: string;
  networkArg: string;
  /** The seat's switched-on Codex MCP servers, one ` -c 'mcp_servers.<name>={...}'` each; "" when none. */
  mcpArg: string;
}

export interface CodexAdapterFsOps {
  readFile(path: string): string;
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
export class CodexRuntimeAdapter implements RuntimeAdapter {
  readonly runtime = "codex";
  private tmux: TmuxAdapter;
  private seatLaunchEnvironment?: SeatLaunchEnvironment;
  private fs: CodexAdapterFsOps;
  private listProcesses: () => CodexProcess[] | Promise<CodexProcess[]>;
  /** workspaces-o9o.25: record what a plugin projection wrote, so a later projection can drop what the source dropped. */
  private recordProjection: (targetPath: string, content: string) => void;
  private projectionLedger?: ProjectionLedger;
  private pluginCopyClaims?: PluginCopyClaims;
  private readThreadIdByPid: (pid: number) => Promise<string | undefined> | string | undefined;
  private sleep: (ms: number) => Promise<void>;
  private resolveHomeDirByPid: ResolveHomeDirByPid;
  private codexHome?: string;
  /** workspaces-o9o.76: OPENRIG_HOME, where the record of the managed relay path is written. */
  private stateDir?: string;
  private launchPath?: string;
  // Housekeeping B1 fixback (guard-blocking, arch HK-AR-1 = whole-probe DI):
  // the Codex profile-LOAD probe is an injectable dep in the adapter's
  // established optional-deps shape. Default = the REAL probe
  // (defaultProfilePreflight, module-private); tests inject a controlled probe
  // so no real codex subprocess runs. Contract not weakened — production uses
  // the real probe by default.
  private verifyProfilePreflight: (profile: string, cwd: string) => Promise<CodexProfileProbeResult>;
  // #69: whether the installed Codex supports --no-daemon. Startup wires the real probe;
  // absent (unit tests, other embedders) keeps the existing invocation unchanged.
  private detectDaemonSupport?: CodexDaemonSupportDetector;
  private detectVersion?: CodexVersionDetector;
  // #275: Codex's own answer on whether the plain floor may get network access. Startup wires the
  // real reader; absent keeps every invocation unchanged.
  private readNetworkDefault?: CodexNetworkDefaultReader;
  // The seat's switched-on Codex MCP servers (rig seat set-mcp), read by node id at every launch.
  // Absent (unit tests, other embedders) renders nothing: every command stays byte-identical.
  private readSeatMcpServers?: (nodeId: string) => SeatMcpSelection;
  // The MCP trust rule's file-system reads. Production never sets it; tests anchor fixtures with it.
  private mcpTrustIo?: PathJudgeIo;
  // Server names other Codex config layers define for this launch (shared config, profile, project layers).
  private existingMcpServerNames?: (launch: { cwd: string; sessionName: string; profile: string | null }) => ReturnType<typeof codexConfigServerNames>;
  // Issue #121: git metadata dirs for the fresh-launch `--add-dir`s (a linked worktree's `.git` is a file).
  // Default = the real resolver; tests may inject a controlled one.
  private resolveGitAddDirs: CodexGitAddDirResolver;
  private prepareTeamWorkspace?: PrepareCodexTeamWorkspace;
  // OPR.0.4.1.10 FR-B — absolute path to the daemon's own shipped activity-relay.cjs,
  // resolved by startup from import.meta.dirname. Used by ensureCodexActivityHooks
  // (FR-A) to write config-layer [hooks] command entries that are cwd-independent and
  // version-matched to the running daemon (NOT ${PLUGIN_ROOT}, NOT a per-cwd copy).
  private activityRelayPath?: string;
  // S2: settle the seat's seen store against its rollout. Called only with the old process gone, before the resume is typed.
  private reconcileSeatGate?: (sessionName: string, threadId: string | null) => void;
  // OF-183: whether this daemon may change a given Codex config.toml. Startup always injects the real policy; absent
  // (unit tests, other embedders) keeps every write as it was.
  private configWritePolicy: CodexConfigWritePolicy;
  private refusedConfigWrites = new Set<string>();

  constructor(deps: {
    tmux: TmuxAdapter;
    seatLaunchEnvironment?: SeatLaunchEnvironment;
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
    sleep?: (ms: number) => Promise<void>;
    activityRelayPath?: string;
    reconcileSeatGate?: (sessionName: string, threadId: string | null) => void;
    /** Explicit CODEX_HOME; absent preserves the legacy OS/PID home behavior. */
    codexHome?: string;
    stateDir?: string;
    /** Match the daemon's prerequisite probe even if the pane's login shell rewrites PATH. */
    launchPath?: string;
    verifyProfilePreflight?: (profile: string) => Promise<CodexProfileProbeResult>;
    detectDaemonSupport?: CodexDaemonSupportDetector;
    /** hc host only: the Codex version a seat would run, checked against the floor (hc-runtime-requirements.ts). */
    detectVersion?: CodexVersionDetector;
    readNetworkDefault?: CodexNetworkDefaultReader;
    readSeatMcpServers?: (nodeId: string) => SeatMcpSelection;
    mcpTrustIo?: PathJudgeIo;
    existingMcpServerNames?: (launch: { cwd: string; sessionName: string; profile: string | null }) => ReturnType<typeof codexConfigServerNames>;
    resolveGitAddDirs?: CodexGitAddDirResolver;
    prepareTeamWorkspace?: PrepareCodexTeamWorkspace;
    configWritePolicy?: CodexConfigWritePolicy;
  }) {
    this.tmux = deps.tmux;
    this.configWritePolicy = deps.configWritePolicy ?? unrestrictedCodexConfigWrites;
    this.prepareTeamWorkspace = deps.prepareTeamWorkspace;
    this.seatLaunchEnvironment = deps.seatLaunchEnvironment;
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
    this.resolveGitAddDirs = deps.resolveGitAddDirs ?? resolveCodexGitAddDirs;
    this.activityRelayPath = deps.activityRelayPath;
    this.reconcileSeatGate = deps.reconcileSeatGate;
    this.listProcesses = deps.listProcesses ?? defaultListProcesses;
    this.recordProjection = deps.recordProjection ?? (() => {});
    this.projectionLedger = deps.projectionLedger;
    this.pluginCopyClaims = deps.pluginCopyClaims;
    this.readThreadIdByPid = deps.readThreadIdByPid ?? ((pid) => this.readThreadIdFromLogs(pid));
    this.resolveHomeDirByPid = deps.resolveHomeDirByPid ?? defaultResolveHomeDirByPid;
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
  ensureCodexFeatureFlag(enabled: boolean, opts?: { codexVersion?: string }): void {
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
   * delivered into the seat (OPENRIG_URL + OPENRIG_ACTIVITY_HOOK_TOKEN + session/node/runtime)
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

  async listInstalled(binding: NodeBinding): Promise<InstalledResource[]> {
    const results: InstalledResource[] = [];
    const skillsDir = nodePath.join(binding.cwd, ".agents", "skills");
    if (this.fs.exists(skillsDir) && this.fs.listFiles) {
      for (const file of this.fs.listFiles(skillsDir)) {
        results.push({ effectiveId: file, category: "skill", installedPath: nodePath.join(skillsDir, file) });
      }
    }
    return results;
  }

  async project(plan: ProjectionPlan, binding: NodeBinding): Promise<ProjectionResult> {
    const projected: string[] = [];
    const warnings: string[] = [];
    const skipped: string[] = [];
    const failed: Array<{ effectiveId: string; error: string }> = [];

    for (const entry of plan.entries) {
      if (entry.classification === "no_op") {
        skipped.push(entry.effectiveId);
        continue;
      }

      try {
        const didProject = this.projectEntry(entry, binding.cwd, warnings, binding.nodeId);
        if (didProject) {
          projected.push(entry.effectiveId);
        } else {
          skipped.push(entry.effectiveId);
        }
      } catch (err) {
        failed.push({ effectiveId: entry.effectiveId, error: (err as Error).message });
      }
    }

    return { projected, skipped, failed, ...(warnings.length ? { warnings } : {}) };
  }

  async deliverStartup(files: ResolvedStartupFile[], binding: NodeBinding, sendInteractiveText?: (text: string) => Promise<void>): Promise<StartupDeliveryResult> {
    try { this.ensureManagedBootstrap(binding); } catch (err) {
      console.error(`[openrig] codex bootstrap warning: ${(err as Error).message}`);
    }

    const warnings: string[] = [];
    let delivered = 0;
    const failed: Array<{ path: string; error: string }> = [];

    for (const file of files) {
      try {
        const content = file.guardedRead ? readGuardedStartupFile(file) : this.fs.readFile(file.absolutePath);
        const hint = file.deliveryHint === "auto" ? this.detectDeliveryHint(file.path, content) : file.deliveryHint;

        switch (hint) {
          case "guidance_merge": {
            const targetPath = nodePath.join(binding.cwd, "AGENTS.md");
            const merged = this.mergeGuidance(targetPath, file.path, content, warnings);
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
              await sendInteractiveText(content);
            }
            break;
          }
        }
        delivered++;
      } catch (err) {
        if (file.required) {
          failed.push({ path: file.path, error: (err as Error).message });
        } else {
          // An optional file that could not be delivered is not a startup failure, but it is not silence either.
          warnings.push(`Optional startup file ${file.path} was not delivered: ${(err as Error).message}`);
        }
      }
    }

    return { delivered, failed, ...(warnings.length ? { warnings } : {}) };
  }

  async launchHarness(
    binding: NodeBinding,
    opts: { name: string; resumeToken?: string; forkSource?: import("../domain/runtime-adapter.js").ForkSource },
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
      // OPR.0.4.8.2: the FORK path uses the SAME posture decision (codexPostureArg) — YOLO forces
      // -s danger-full-access on every seat; otherwise the named profile, or OpenRig's explicit
      // -s workspace-write floor flag.
      // 0.5.2-07 A2-3: the FORK path threads the SPEC model too (fork-instantiate reverted it before).
      const cmd = `codex${daemonArg}${postureArg}${networkArg}${mcpArg}${modelArg}${effortArg} fork${queueStateDirArg} ${shellQuote(parentId)}`;
      const textResult = await this.tmux.sendShellCommand(binding.tmuxSession, await this.seatCommand(binding, cmd), undefined, { asTerminalProgram: true });
      if (!textResult.ok) {
        return { ok: false, error: `Failed to send launch command: ${textResult.message}` };
      }
      await this.dismissSkippableCodexUpdatePrompt(binding.tmuxSession, updatePrompt, 8);
      if (updatePrompt.failure) return updatePrompt.failure;
      const threadId = await this.captureFreshThreadId(binding, updatePrompt);
      if (updatePrompt.failure) return updatePrompt.failure;
      if (!threadId) {
        // For a handover a missed capture is pending metadata, not a failed launch: the fork returns
        // without a token and the handover's readiness checks still decide success. Every other fork
        // caller refuses, as before.
        if (opts.forkSource.pendingIdAllowed) return { ok: true, appliedLaunch };
        return { ok: false, error: "codex fork: could not capture new post-fork thread id" };
      }
      return { ok: true, resumeToken: threadId, resumeType: "codex_id", appliedLaunch };
    }

    // OPR.0.4.8.2: one posture decision (codexPostureArg) for the fresh launch too — YOLO forces
    // -s danger-full-access (overrides even a named profile); otherwise the named profile, or
    // OpenRig's explicit -s workspace-write floor flag.
    // Issue #121: only the fresh launch adds git metadata dirs; resume and fork never did.
    const gitDirArg = opts.resumeToken
      ? ""
      : (await this.resolveGitAddDirs(binding.cwd)).map((dir) => ` --add-dir ${shellQuote(dir)}`).join("");
    const cmd = opts.resumeToken
      // 0.5.2-07 A2-3: the pod-aware RESUME path threads the SPEC model too (reverted before — the
      // grounding map assumed codex parity with the claude adapter, but only fresh emitted -m).
      ? this.resumeCore(prepared, opts.resumeToken, binding)
      : `codex${daemonArg}${postureArg}${networkArg}${mcpArg} -C ${shellQuote(binding.cwd)}${gitDirArg}${queueStateDirArg}${modelArg}${effortArg}`;

    // On every launch, a fresh one too: the process before it may have died holding a recorded prompt (M5). With no thread, a record's own
    // rollout path is still searched.
    this.settleSeatGate(binding.tmuxSession, opts.resumeToken ?? null);
    const textResult = await this.tmux.sendShellCommand(binding.tmuxSession, await this.seatCommand(binding, cmd), undefined, { asTerminalProgram: true });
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
    if (updatePrompt.failure) return updatePrompt.failure;
    if (threadId) {
      return { ok: true, resumeToken: threadId, resumeType: "codex_id", appliedLaunch };
    }

    return { ok: true, appliedLaunch };
  }

  /** The command launchHarness would type to resume `resumeToken`, wrapped in the seat launch environment,
   *  for a caller that runs it itself (a respawned direct-native pane). Nothing is sent to the pane. */
  async buildResumeCommand(
    binding: NodeBinding,
    opts: { name: string; resumeToken: string; running?: RunningCodexLaunch },
  ): Promise<{ ok: true; command: string; core: string; appliedLaunch: AppliedLaunchObservation } | { ok: false; error: string }> {
    if (!binding.tmuxSession) return { ok: false, error: "No tmux session bound — cannot build a Codex resume command" };
    const prepared = await this.prepareLaunch(binding, opts.name, opts.running);
    if (!prepared.ok) return prepared;
    const core = this.resumeCore(prepared, opts.resumeToken, binding);
    return { ok: true, command: await this.seatCommand(binding, core), core, appliedLaunch: prepared.appliedLaunch };
  }

  /** Type a command buildResumeCommand built into the pane's shell, then verify the resume as launchHarness
   *  does. Nothing is prepared again, so the command runs exactly as it was built and checked. */
  async sendResumeCommand(tmuxSession: string, command: string, resumeToken: string): Promise<HarnessLaunchResult> {
    this.settleSeatGate(tmuxSession, resumeToken);
    const textResult = await this.tmux.sendShellCommand(tmuxSession, command, undefined, { asTerminalProgram: true });
    if (!textResult.ok) return { ok: false, error: `Failed to send launch command: ${textResult.message}` };
    // workspaces-jx8: typed into the seat's interactive shell, the resumed Codex takes the foreground as a job, so until it does a
    // Codex screen is the stopped original's and proves nothing.
    return this.verifyResumeInPane(tmuxSession, resumeToken, { requireRuntimeForeground: true });
  }

  /** A store that cannot be settled must not stop the resume: its records stay, and the next restart settles them. */
  private settleSeatGate(sessionName: string, threadId: string | null): void {
    try {
      this.reconcileSeatGate?.(sessionName, threadId);
    } catch (err) {
      console.error(`[openrig] ${sessionName}: seat gate not reconciled: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** launchHarness's resume verification for a resume the caller started itself: dismiss a skippable update
   *  prompt, then require a proven resumed conversation (never process-alive alone). */
  async verifyResumeInPane(tmuxSession: string, resumeToken: string, opts?: { requireRuntimeForeground?: boolean }): Promise<HarnessLaunchResult> {
    const updatePrompt: UpdatePromptAttempt = { handled: false };
    await this.dismissSkippableCodexUpdatePrompt(tmuxSession, updatePrompt);
    if (updatePrompt.failure) return updatePrompt.failure;
    return this.verifyResumeLaunch(tmuxSession, updatePrompt, { resumeToken, requireRuntimeForeground: opts?.requireRuntimeForeground === true });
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
    const postureArg = posture + operationalLaunchArg(this.runtime, binding);
    // Per-seat Codex MCP servers: the seat's own saved choice, decided per launch like the posture.
    const existing = this.existingMcpServerNames;
    const mcp = prepareSeatMcpLaunchArgs(this.readSeatMcpServers?.(binding.nodeId), binding.cwd, shellQuote,
      appliedLaunch.state === "observed" ? appliedLaunch.value : null,
      existing ? () => existing({ cwd: binding.cwd, sessionName: name, profile: posture.startsWith(" -p ") && profile ? profile : null }) : undefined,
      this.mcpTrustIo);
    if (!mcp.ok) return { ok: false, error: mcp.error };
    for (const warning of mcp.warnings) console.warn(`[openrig] ${name}: ${warning}`);
    const mcpArg = mcp.arg;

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
        queueStateDirArg: running.addDirs.map((dir) => ` --add-dir ${shellQuote(dir)}`).join(""),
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
    const teamWorkspaceArg = binding.teamPermissionDefault && !profile
      && appliedLaunch.state === "observed" && appliedLaunch.value === "workspace-write"
      ? codexTeamWorkspaceArg(this.prepareTeamWorkspace, name) : "";
    const queueStateDirArg = teamWorkspaceArg || this.buildQueueStateAddDirArg(name);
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

    return { ok: true, model, modelArg, effort, effortArg, profile, appliedLaunch, postureArg, queueStateDirArg, daemonOptOut, daemonArg, networkArg, mcpArg };
  }

  private resumeCore(prepared: PreparedCodexLaunch, resumeToken: string, binding: NodeBinding): string {
    const { profile, queueStateDirArg, model, postureArg, networkArg, daemonOptOut, effort, mcpArg } = prepared;
    return buildCodexResumeCore(resumeToken, profile, false, queueStateDirArg.trim() || undefined, binding.launchPosture, model, `${postureArg}${networkArg}${mcpArg}`, daemonOptOut, effort);
  }

  private async seatCommand(binding: NodeBinding, cmd: string): Promise<string> {
    return this.seatLaunchEnvironment
      ? await this.seatLaunchEnvironment.command(binding.tmuxSession!, cmd, { codexCwd: binding.cwd, nodeId: binding.nodeId, generation: binding.launchGeneration, runtime: this.runtime })
      : this.launchCommand(cmd);
  }

  private buildQueueStateAddDirArg(sessionName: string): string {
    // workspaces-o9o.46: this instance's tree (OPENRIG_SHARED_DOCS_ROOT, else <OPENRIG_HOME>/shared-docs), never the account's.
    const root = codexQueueStateRoot(sessionName, resolveSharedDocsRoot());
    return root ? ` --add-dir ${shellQuote(root)}` : "";
  }

  private async captureProbeScreen(target: string): Promise<string> {
    // Current readiness belongs to the rendered screen. Scrollback may retain
    // dismissed prompts, loading headers, or refusals from earlier attempts.
    if (this.tmux.capturePaneScreen) return await this.tmux.capturePaneScreen(target) ?? "";
    return await this.tmux.capturePaneContent(target, 40) ?? "";
  }

  async checkReady(binding: NodeBinding): Promise<ReadinessResult> {
    if (!binding.tmuxSession) {
      return { ready: false, reason: "No tmux session bound" };
    }
    const alive = await this.tmux.hasSession(binding.tmuxSession);
    if (!alive) {
      return { ready: false, reason: "tmux session not responsive" };
    }

    const paneCommand = await this.tmux.getPaneCommand(binding.tmuxSession);
    const paneContent = await this.captureProbeScreen(binding.tmuxSession);
    const probe = assessNativeResumeProbe({
      runtime: "codex",
      paneCommand,
      paneContent,
    });

    if (probe.status === "resumed") return { ready: true };
    return { ready: false, reason: probe.detail, code: probe.code };
  }

  private async dismissSkippableCodexUpdatePrompt(
    tmuxSession: string, updatePrompt: UpdatePromptAttempt, attempts = 6,
  ): Promise<boolean> {
    for (let attempt = 0; attempt < attempts; attempt++) {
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
        const currentScreen = await this.tmux.capturePaneScreen?.(tmuxSession);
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

  private projectEntry(entry: ProjectionEntry, cwd: string, warnings: string[], owner?: string): boolean {
    if (entry.category === "runtime_resource") {
      const applied = this.applyRuntimeResource(entry, warnings);
      if (applied === "applied") return true;
      if (applied === "refused") return false;
    }

    if (entry.category === "guidance" && entry.mergeStrategy === "managed_block") {
      const targetPath = nodePath.join(cwd, "AGENTS.md");
      const content = this.fs.readFile(entry.absolutePath);
      return this.mergeGuidance(targetPath, entry.effectiveId, content, warnings);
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
        const wanted = new Set<string>();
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
        if (plugin) warnings.push(...pruneDroppedPluginFiles({ cwd, targetDir, wanted, owner, ledger: this.projectionLedger, claims: this.pluginCopyClaims, fs: this.fs }));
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
      if (entry.category === "plugin") warnings.push(...excludeNewGeneratedFiles(cwd, createdFiles));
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
  private mergeGuidance(targetPath: string, blockId: string, content: string, warnings: string[]): boolean {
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
    mergeManagedBlock(this.fs, targetPath, blockId, content, {
      warnings,
      replaceBlockIds: blockId === "openrig-start.md" ? ["using-openrig.md"] : [],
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

  private readJsonObject(path: string): Record<string, unknown> {
    try {
      if (!this.fs.exists(path)) return {};
      const parsed = JSON.parse(this.fs.readFile(path));
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : {};
    } catch {
      return {};
    }
  }

  private readJsonObjectField(source: Record<string, unknown>, key: string): Record<string, unknown> {
    const value = source[key];
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {};
  }

  private workspaceTrustKeys(cwd: string): string[] {
    const keys = new Set<string>([nodePath.resolve(cwd)]);
    try {
      keys.add(fs.realpathSync.native(cwd));
    } catch {
      // Best-effort only.
    }
    return Array.from(keys);
  }

  private async captureFreshThreadId(binding: NodeBinding, updatePrompt: UpdatePromptAttempt): Promise<string | undefined> {
    const target = binding.tmuxPane ?? binding.tmuxSession;
    if (!target || !this.tmux.getPanePid) return undefined;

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

  private async verifyResumeLaunch(tmuxSession: string, updatePrompt: UpdatePromptAttempt, opts?: { resumeToken?: string; requireRuntimeForeground?: boolean }): Promise<HarnessLaunchResult> {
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

      // workspaces-jx8: where the resumed Codex must hold the foreground (a resume typed into the seat's shell), a Codex screen under
      // the shell is the stopped original's, still in the terminal: not proof. Keep waiting, within the same boot wait.
      if (opts?.requireRuntimeForeground && probe.status === "resumed" && paneCommand !== null && isShellForeground(paneCommand)) {
        probe = {
          status: "inconclusive", code: "awaiting_runtime",
          detail: "The pane's shell is still in the foreground: the resumed Codex has not started, and the Codex screen there is the stopped original's.",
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

  private async findCodexDescendantPids(parentPid: number): Promise<number[]> {
    const processes = await this.listProcesses();
    return findCodexDescendantPids(processes, parentPid);
  }

  private async readThreadIdFromLogs(pid: number): Promise<string | undefined> {
    return readCodexThreadIdFromCandidateHomes(
      pid,
      this.codexHome ? [] : [await this.resolveHomeDirByPid(pid), this.fs.homedir, os.homedir()],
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
    if (lines[i]!.trim().startsWith("[")) {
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

  return `${lines.join("\n").replace(/\n*$/, "\n")}`;
}

// ── OPR.0.4.3.33 hook-trust-autoclear ────────────────────────────────────────────────────
// Pre-write Codex's OWN hook trust record so the daemon's provisioned (unmanaged) inline
// activity hooks are trusted on every path (launch/adopt/reconcile) without a manual `/hooks`
// "Trust all" keystroke. Codex is a private impl; the key+hash below are REPRODUCED from the
// open source (RTFM, cited) and are PROVISIONAL until pinned by a byte-for-byte read-back of a
// real Codex `[hooks.state]` after `/hooks`->"Trust all" (the QA VM proof — see the unit test
// fixture marked PIN-TO-VM). A mismatch is fail-safe: Codex re-shows the gate and the launch-time
// review remains visible for the operator — never a blanket trust keystroke.
//
// RTFM sources (cite):
//   - https://developers.openai.com/codex/hooks
//   - openai/codex PR #20321 "hook trust metadata and enforcement" (merge commit 0452dca;
//     typed-identity commit ffcc9cc) — key file codex-rs/hooks/src/engine/discovery.rs.
//   - openai/codex issue #21615 (the `[hooks.state]` pre-write workaround for exactly this
//     local-wrapper-installer case) + #23259 (positional path-keying fragility).
//
// KEY — codex-rs/hooks/src/lib.rs `hook_key`:
//   `{key_source}:{event_label}:{group_index}:{handler_index}`
//   - key_source: the config source layer identity, `<CODEX_HOME>/config.toml` as loaded
//     (codex-rs/app-server/tests/suite/v2/hooks_list.rs keys `{canonicalize(config.toml)}`, but
//     measured live on 0.162.1 a symlinked seat config.toml is keyed under the SEAT path — the
//     symlink is not resolved — so each per-seat CODEX_HOME is its own key source).
//   - event_label: `hook_event_key_label()` — SessionStart→session_start,
//     UserPromptSubmit→user_prompt_submit, Stop→stop, PermissionRequest→permission_request.
//   - group_index/handler_index: positional. Our managed block writes exactly one
//     `[[hooks.<Ev>]]` group with one `[[hooks.<Ev>.hooks]]` handler (0) per event; the group
//     index counts any user `[[hooks.<Ev>]]` groups ahead of the block (codexManagedHookGroupIndex).
//     (Positional keying is a known upstream fragility (#23259); if a user pre-authored hooks
//     for the same event in the same layer our index would shift → gate reappears → fail-safe.)
//
// HASH — codex-rs/hooks/src/engine/discovery.rs `command_hook_hash`
//        → codex-rs/config/src/fingerprint.rs `version_for_toml`:
//   hash = "sha256:" + hex( sha256( canonical_json( toml_value( NormalizedHookIdentity ) ) ) )
//   NormalizedHookIdentity { event_name: <label>, #[serde(flatten)] group: MatcherGroup }
//   MatcherGroup { matcher: Option<String>, hooks: Vec<HookHandlerConfig> }
//   HookHandlerConfig::Command (codex-rs/config/src/hook_config.rs, `#[serde(tag="type")]`,
//     rename "command"): { command: String, commandWindows: Option, timeout(=timeout_sec):
//     Option<u64>, async: bool, statusMessage: Option }
//   Load-bearing serialization facts:
//     * `TomlValue::try_from` DROPS None fields (TOML has no null) → matcher / commandWindows /
//       statusMessage are omitted for our hooks; `async` is a plain bool (not Option) so
//       `async = false` IS present.
//     * event_name uses the snake_case label (session_start …), NOT the CamelCase event.
//     * `version_for_toml` converts the TomlValue → serde_json Value, `canonical_json` sorts
//       every object's keys recursively, then sha256's the COMPACT JSON bytes. serde_json's
//       compact output (no spaces, `/` unescaped, `"`/`\` JSON-escaped) matches JSON.stringify.
//   CONFIDENCE: the HASH is fully deterministic from the open source (JSON+sha256) — HIGH.
//   The KEY's exact key_source canonical form + the positional indices are what the VM
//   read-back must confirm — PROVISIONAL until then.

/** Recursively sort object keys (mirrors codex-rs fingerprint.rs `canonical_json`). */
function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJsonValue);
  if (value !== null && typeof value === "object") {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(src).sort()) out[key] = canonicalizeJsonValue(src[key]);
    return out;
  }
  return value;
}

const CODEX_HOOK_EVENT_KEY_LABEL: Record<(typeof OPENRIG_ACTIVITY_HOOK_EVENTS)[number], string> = {
  SessionStart: "session_start",
  UserPromptSubmit: "user_prompt_submit",
  Stop: "stop",
  PermissionRequest: "permission_request",
};

export interface CodexHookTrustInput {
  /** Codex hook_key source identity: the config.toml path as the reading Codex loaded it. */
  keySource: string;
  /** The command as Codex DESERIALIZES it — `node "<relay>"` (no outer TOML quote delimiters). */
  command: string;
  /** Our authored hook timeout (seconds). */
  timeoutSec: number;
  /** None for our hooks; folded into the hash when present (kept for faithful reproduction). */
  matcher?: string | null;
  /** None for our hooks; folded into the hash when present. */
  statusMessage?: string | null;
  /** Positional group index within the event's matcher-group list (our hooks: 0). */
  groupIndex?: number;
  /** Positional handler index within the group's handler list (our hooks: 0). */
  handlerIndex?: number;
}

/**
 * Reproduce Codex's persisted hook trust `{ key, trusted_hash }` for one authored activity
 * hook. Pure + deterministic. See the block comment above for the full RTFM derivation and the
 * PROVISIONAL-until-VM-read-back caveat.
 */
export function computeCodexHookTrust(
  event: (typeof OPENRIG_ACTIVITY_HOOK_EVENTS)[number],
  input: CodexHookTrustInput,
): { key: string; hash: string } {
  const label = CODEX_HOOK_EVENT_KEY_LABEL[event];
  const groupIndex = input.groupIndex ?? 0;
  const handlerIndex = input.handlerIndex ?? 0;
  const key = `${input.keySource}:${label}:${groupIndex}:${handlerIndex}`;

  // Build NormalizedHookIdentity exactly as `TomlValue::try_from` would: None fields dropped.
  const handler: Record<string, unknown> = {
    type: "command",
    command: input.command,
    timeout: input.timeoutSec,
    async: false,
  };
  if (input.statusMessage != null) handler.statusMessage = input.statusMessage;
  const identity: Record<string, unknown> = { event_name: label, hooks: [handler] };
  if (input.matcher != null) identity.matcher = input.matcher;

  const serialized = JSON.stringify(canonicalizeJsonValue(identity));
  const hex = createHash("sha256").update(serialized, "utf8").digest("hex");
  return { key, hash: `sha256:${hex}` };
}

/**
 * OF-42: the trust hash Codex computes for ANY authored command hook (a user's own hook such
 * as bash-guard, not only OpenRig's four). The hash covers the event and the hook definition,
 * never the config path, so one value serves every key source that loads the same file.
 * Mirrors `computeCodexHookTrust`; null when the definition holds a field this reproduction
 * does not model (an unmodelled field would change Codex's hash, so no value is better than a
 * wrong one).
 */
export function computeCodexHandlerHash(
  eventLabel: string,
  group: { matcher?: unknown; handler: Record<string, unknown> },
): string | null {
  const MODELLED = new Set(["type", "command", "commandWindows", "timeout", "async", "statusMessage"]);
  const h = group.handler;
  if (h["type"] !== "command" || typeof h["command"] !== "string") return null;
  if (Object.keys(h).some((k) => !MODELLED.has(k))) return null;
  if (group.matcher != null && typeof group.matcher !== "string") return null;
  // Measured on Codex 0.162.1 (hash Codex itself wrote for `[[hooks.Stop.hooks]]` with no
  // timeout): an absent timeout hashes as 600, not as an omitted field. A group with several
  // handlers hashes each handler alone, as `{event_name, matcher?, hooks:[that handler]}`.
  const handler: Record<string, unknown> = { type: "command", command: h["command"], async: h["async"] ?? false, timeout: h["timeout"] ?? 600 };
  for (const k of ["commandWindows", "statusMessage"] as const) if (h[k] != null) handler[k] = h[k];
  const identity: Record<string, unknown> = { event_name: eventLabel, hooks: [handler] };
  if (group.matcher != null) identity["matcher"] = group.matcher;
  const hex = createHash("sha256").update(JSON.stringify(canonicalizeJsonValue(identity)), "utf8").digest("hex");
  return `sha256:${hex}`;
}

/**
 * Positional group index Codex assigns to OUR managed `[[hooks.<event>]]` group: the number of
 * `[[hooks.<event>]]` array-of-tables headers that precede the managed block in the same file.
 * Null when the managed block is absent (nothing of ours to trust).
 */
export function codexManagedHookGroupIndex(
  content: string,
  event: (typeof OPENRIG_ACTIVITY_HOOK_EVENTS)[number],
): number | null {
  const begin = content.indexOf(OPENRIG_ACTIVITY_HOOKS_BEGIN);
  if (begin === -1) return null;
  // Any TOML spelling of the header: inner whitespace, a quoted key, a trailing comment.
  const header = new RegExp(`^\\[\\[\\s*hooks\\s*\\.\\s*(?:${event}|"${event}"|'${event}')\\s*\\]\\](?:\\s*#.*)?$`);
  return content.slice(0, begin).split("\n").filter((line) => header.test(line.trim())).length;
}

/**
 * Codex's trust records for OUR managed hooks as they sit in `content`, keyed under
 * `keySource` (the config path the reading Codex loaded). The command is read back from the
 * managed block, so the records always match the block on disk. Empty when there is no block.
 */
export function codexActivityHookTrustRecords(content: string, keySource: string): Array<{ key: string; hash: string }> {
  const begin = content.indexOf(OPENRIG_ACTIVITY_HOOKS_BEGIN);
  const end = content.indexOf(OPENRIG_ACTIVITY_HOOKS_END, begin);
  if (begin === -1 || end === -1) return [];
  const literal = /^command = '([^']*)'$/m.exec(content.slice(begin, end));
  if (!literal) return [];
  const records: Array<{ key: string; hash: string }> = [];
  for (const event of OPENRIG_ACTIVITY_HOOK_EVENTS) {
    // Positional: a user's own hook for the same event ahead of our block shifts our group.
    // Writing 0:0 then would overwrite the user's trust for THEIR hook and leave ours untrusted.
    const groupIndex = codexManagedHookGroupIndex(content, event);
    if (groupIndex === null) continue;
    records.push(computeCodexHookTrust(event, { keySource, command: literal[1]!, timeoutSec: 5, groupIndex }));
  }
  return records;
}

/**
 * OPR.0.4.3.33 — idempotent, non-clobbering, section-scoped writer for a single
 * `[hooks.state."<key>"] trusted_hash = "<hash>"` record. Mirrors upsertCodexProjectTrust:
 * find/create the exact table header, splice ONLY its `trusted_hash` line, leave every other
 * `[hooks.state]` / `[projects]` entry and the managed hook block byte-identical. Same key+hash
 * ⇒ no-op. Only ever called for OUR 4 authored hook keys (never a blanket/wildcard trust).
 */
export function upsertCodexHookTrust(content: string, key: string, hash: string): string {
  const header = `[hooks.state.${JSON.stringify(key)}]`;
  const trustLine = `trusted_hash = ${JSON.stringify(hash)}`;
  const lines = content.length > 0 ? content.split("\n") : [];
  const table = findTomlTable(lines, header);

  if (table === null) {
    const trimmed = content.trimEnd();
    const prefix = trimmed.length > 0 ? `${trimmed}\n\n` : "";
    return `${prefix}${header}\n${trustLine}\n`;
  }

  const atDocumentLevel = lineStartsAtDocumentLevel(lines.join("\n"));
  const hashIndex = lines.findIndex(
    (line, index) => index > table.headerIndex && index < table.end && atDocumentLevel[index] && line.trim().startsWith("trusted_hash"),
  );
  if (hashIndex >= 0) {
    lines[hashIndex] = trustLine;
  } else {
    lines.splice(table.headerIndex + 1, 0, trustLine);
  }

  return `${lines.join("\n").replace(/\n*$/, "\n")}`;
}

/**
 * The real `header` line of a document and the line where its table ends: both are found only on
 * lines that begin at document level (outside every string, array and inline table), so a header-shaped string never stands in for the
 * table. Null when no real header exists.
 */
export function findTomlTable(lines: readonly string[], header: string): { headerIndex: number; end: number } | null {
  const atDocumentLevel = lineStartsAtDocumentLevel(lines.join("\n"));
  const headerIndex = lines.findIndex((line, i) => atDocumentLevel[i] && line.trim() === header);
  if (headerIndex === -1) return null;
  let end = lines.length;
  for (let i = headerIndex + 1; i < lines.length; i++) {
    if (atDocumentLevel[i] && lines[i]!.trim().startsWith("[")) { end = i; break; }
  }
  return { headerIndex, end };
}

export function isCodex013xOrLater(version: string): boolean {
  const match = /^(\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  const major = parseInt(match[1]!, 10);
  const minor = parseInt(match[2]!, 10);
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
  if (!match) return false;
  let key = match[1]!.trim();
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
    if (lines[i]!.trim().startsWith("[")) {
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

// OPR.0.4.1.10 FR-A — config-layer activity-hook projection.
const OPENRIG_ACTIVITY_HOOKS_BEGIN = "# BEGIN OPENRIG MANAGED ACTIVITY HOOKS";
const OPENRIG_ACTIVITY_HOOKS_END = "# END OPENRIG MANAGED ACTIVITY HOOKS";
const OPENRIG_ACTIVITY_HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "Stop", "PermissionRequest"] as const;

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

  let next = upsertCodexFeaturesHooksEnabled(content);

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
  type Line = { text: string; top: boolean };
  const groups: Line[][] = [];
  for (const line of body) {
    const current = groups[groups.length - 1];
    const member = line.top ? CODEX_HOOK_MEMBER_HEADER.exec(line.text) : null;
    const joinsGroup = member !== null && current !== undefined && CODEX_HOOK_GROUP_HEADER.exec(current[0]!.text)?.[1] === member[1];
    if (line.top && CODEX_TABLE_HEADER.test(line.text) && !joinsGroup) groups.push([line]);
    else if (current !== undefined) current.push(line);
  }
  const isOpenRigStanza = (group: Line[]) => {
    const event = CODEX_HOOK_GROUP_HEADER.exec(group[0]!.text)?.[1];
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
    if (lines[i]!.trim().startsWith("[")) { nextSectionIndex = i; break; }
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

/**
 * `upsertCodexHookTrust`, but the edit is kept only when the PARSED result holds exactly the intended record:
 * the document parses, `[hooks.state."<key>"] trusted_hash` is `hash`, and nothing else changed. Anything
 * else (a spelling of the header the line match cannot see, a scanner error, an unparseable file) writes
 * nothing and returns `content` as it was. The text edit is a convenience for keeping Jim's bytes; the
 * parser decides whether it was safe.
 */
export function upsertVerifiedCodexHookTrust(content: string, key: string, hash: string): string {
  const candidate = upsertCodexHookTrust(content, key, hash);
  if (candidate === content) return content;
  return codexHookTrustEditAccepted(content, candidate, key, hash) ? candidate : content;
}

/**
 * The acceptance rule of `upsertVerifiedCodexHookTrust`, as a pure function of the parsed documents: `candidate`
 * is acceptable iff it parses, `[hooks.state."<key>"] trusted_hash` is `hash`, and everything outside that
 * record parses to what it did in `before`. Each condition is an independent backstop against a defect in the
 * line scanner (a correct scanner never reaches them with a document that still parses), so each is pinned
 * directly on candidates a broken scanner would produce.
 */
export function codexHookTrustEditAccepted(before: string, candidate: string, key: string, hash: string): boolean {
  try {
    const without = (doc: unknown): unknown => {
      const copy = JSON.parse(JSON.stringify(doc)) as { hooks?: { state?: Record<string, unknown> } };
      if (copy.hooks?.state) {
        delete copy.hooks.state[key];
        if (Object.keys(copy.hooks.state).length === 0) delete copy.hooks.state; // an emptied table is no table
        if (Object.keys(copy.hooks).length === 0) delete copy.hooks;
      }
      return copy;
    };
    const parsedBefore = parseToml(before);
    const after = parseToml(candidate) as { hooks?: { state?: Record<string, { trusted_hash?: unknown }> } };
    if (after.hooks?.state?.[key]?.trusted_hash !== hash) return false;
    return JSON.stringify(without(parsedBefore)) === JSON.stringify(without(after));
  } catch {
    return false;
  }
}

/**
 * For each line, whether it BEGINS at document level — outside every string AND
 * outside every array or inline table. At document level, TOML grammar allows
 * nothing but a table header to start with `[`, so that one bit is the whole
 * header test; anywhere else a `[` is value syntax.
 *
 * Both halves were learned the hard way, each from a silent wrong answer:
 *  - strings: `\"""` inside a multiline basic string read as the string's end,
 *    promoting the next line to a header (review50-r2, 2026-09-01).
 *  - nesting: a continuation row of a multi-line array (`  [1, 2],`) read as a
 *    header, so a valid fragment was split apart and refused (review50-r2,
 *    2026-09-01). Depth is what separates the two, not the line's own text.
 */
export function lineStartsAtDocumentLevel(content: string): boolean[] {
  const out: boolean[] = [true];
  let multiline: '"""' | "'''" | null = null;
  let depth = 0;
  let i = 0;
  while (i < content.length) {
    const ch = content[i]!;
    if (multiline) {
      // A multiline BASIC string honours backslash escapes, so `\"""` is an
      // escaped quote followed by two more — NOT the closing delimiter. A
      // multiline LITERAL string ('''), by contrast, has no escapes at all.
      // Missing this read `\"""` as the string's end and promoted the next
      // line to a table header (review50-r2, 2026-09-01).
      if (multiline === '"""' && ch === "\\") {
        // Count an escaped newline so the line index stays aligned.
        if (content[i + 1] === "\n") out.push(false);
        i += 2;
        continue;
      }
      if (content.startsWith(multiline, i)) {
        // TOML allows one or two quote characters of the same kind directly before the closing
        // delimiter (`'''a''''` holds `a'`). Taking only three left the extras to open a phantom
        // single-line string and every later line read as nested (OF-42 N10 review B1).
        const quote = multiline[0]!;
        i += 3;
        for (let extra = 0; extra < 2 && content[i] === quote; extra++) i += 1;
        multiline = null;
        continue;
      }
      if (ch === "\n") out.push(false);
      i += 1;
      continue;
    }
    if (content.startsWith('"""', i)) { multiline = '"""'; i += 3; continue; }
    if (content.startsWith("'''", i)) { multiline = "'''"; i += 3; continue; }
    if (ch === "#") { while (i < content.length && content[i] !== "\n") i += 1; continue; }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      // Single-line strings cannot span a newline; stopping at one keeps the
      // line index honest on malformed input instead of swallowing the rest.
      while (i < content.length && content[i] !== quote && content[i] !== "\n") {
        if (quote === '"' && content[i] === "\\") i += 1;
        i += 1;
      }
      if (content[i] === quote) i += 1;
      continue;
    }
    // A header's own brackets open and close on its line, so depth is back to 0
    // by the newline; a multi-line array leaves it raised for its whole body.
    if (ch === "[" || ch === "{") { depth += 1; i += 1; continue; }
    if (ch === "]" || ch === "}") { depth = Math.max(0, depth - 1); i += 1; continue; }
    if (ch === "\n") { out.push(depth === 0); i += 1; continue; }
    i += 1;
  }
  return out;
}

/** A fragment split at its table headers: a leading preamble, then one entry per table. */
function splitAtTableHeaders(fragment: string): Array<{ header: string | null; text: string }> {
  const structural = lineStartsAtDocumentLevel(fragment);
  const blocks: Array<{ header: string | null; lines: string[] }> = [{ header: null, lines: [] }];
  fragment.split("\n").forEach((line, index) => {
    const trimmed = line.trim();
    if (structural[index] === true && trimmed.startsWith("[")) {
      blocks.push({ header: trimmed, lines: [line] });
      return;
    }
    blocks[blocks.length - 1]!.lines.push(line);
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
    const collides =
      block.header !== null &&
      userParses &&
      !parsesAsToml(`${userOwned}\n${block.text}`);
    if (collides) dropped.push(block.header!);
    else kept.push(block.text);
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
async function defaultProfilePreflight(profile: string, selected?: { cwd: string; codexHome: string; launchPath?: string }): Promise<CodexProfileProbeResult> {
  const { verifyCodexProfileLoads } = await import("../domain/codex-profile-preflight.js");
  const { execSync } = await import("node:child_process");
  const execFn = async (cmd: string) =>
    runSyncSite("codex.runtime.profile_preflight", () =>
      execSync(cmd, { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"], timeout: 10_000,
        ...(selected ? { cwd: selected.cwd, env: { ...process.env, CODEX_HOME: selected.codexHome, ...(selected.launchPath ? { PATH: selected.launchPath } : {}) } } : {}),
      })
    );
  return verifyCodexProfileLoads(profile, execFn, undefined, selected?.codexHome);
}

// Exported for unit test (B12-T): the REAL async sampling path — the anti-vacuity test drives
// this default directly (every other suite injects sync stubs) and asserts the non-blocking
// property that the pre-B12 sync implementation violated.
// Best effort: an unreadable table leaves the fresh thread id pending, as an empty one always did; it never fails a launch
// that already ran (workspaces-o9o.67).
export async function defaultListProcesses(): Promise<CodexProcess[]> {
  return listNativeProcessesBestEffort();
}

function findCodexDescendantPids(
  processes: Array<{ pid: number; ppid: number; command: string }>,
  parentPid: number
): number[] {
  const childrenByParent = new Map<number, Array<{ pid: number; command: string }>>();
  for (const proc of processes) {
    const siblings = childrenByParent.get(proc.ppid) ?? [];
    siblings.push({ pid: proc.pid, command: proc.command });
    childrenByParent.set(proc.ppid, siblings);
  }

  const matches: number[] = [];
  const visit = (pid: number): void => {
    for (const child of childrenByParent.get(pid) ?? []) {
      visit(child.pid);
      if (commandLooksLikeCodex(child.command)) {
        matches.push(child.pid);
      }
    }
  };

  visit(parentPid);
  return matches;
}

function commandLooksLikeCodex(command: string): boolean {
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  return tokens.some((token) => {
    const unquoted = token.replace(/^['"]|['"]$/g, "");
    const base = nodePath.basename(unquoted);
    return base === "codex";
  });
}

function isSkippableCodexUpdatePrompt(paneContent: string): boolean {
  return hasCodexUpdateHeader(paneContent)
    && /^\s*[›>]?\s*3\. Skip until next version\s*$/m.test(paneContent);
}
