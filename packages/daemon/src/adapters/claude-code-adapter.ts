import { answerDialogKeys } from "./hc-dialog-input.js";
import { systemClock } from "./system-clock.js";
import { getOpenRigHome } from "../openrig-compat.js";
import { pruneDroppedPluginFiles, type PluginCopyClaims, type ProjectionLedger } from "../domain/plugin-copy-prune.js";
import { renderClaudeSeatMcpConfig, resolveClaudeSeatMcpConfigPath } from "../domain/seat/seat-mcp-render.js";
import type { PathJudgeIo, SeatMcpSelection } from "../domain/provider/codex/codex-mcp-servers.js";
import { claudeForkHomeRefusal } from "../domain/provider/claude/claude-config-dir.js";
import { findClaudeTranscriptByToken } from "../domain/continuity-policy-materializer.js";
import { nodeClaudeTranscriptFiles } from "./node-claude-transcript-files.js";
import { operationalLaunchArgs, operationalLaunchArg } from "./kernel-authority.js";
import { readPersonaStartupFile } from "./persona-startup-read.js";
import nodePath from "node:path";
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import type { TmuxAdapter } from "./tmux.js";
import type { SeatLaunchEnvironment } from "../domain/seat-launch-environment.js";
import { claudePostureFlag, claudeClassicRendererEnvPrefix } from "./yolo-mode.js";
import type {
  RuntimeAdapter, NodeBinding, ResolvedStartupFile,
  InstalledResource, ProjectionResult, StartupDeliveryResult, ReadinessResult,
  HarnessLaunchResult, FreshLaunchPreflightTarget, FreshLaunchPreflightResult,
} from "../domain/runtime-adapter.js";
import { NO_STARTUP_SEND, resolveConcreteHint } from "../domain/runtime-adapter.js";
import type { ProjectionPlan, ProjectionEntry } from "../domain/projection-planner.js";
import { assessNativeResumeProbe, classifyEndedResumeTerminal, type NativeResumeProbeResult } from "../domain/native-resume-probe.js";
import { claudeChromeIntroductionRemedy } from "../domain/provider/claude/claude-chrome-introduction.js";
import { claudeCodeModeEnv, claudeCodeModePrefix, codeModeAnswerPlan } from "../domain/provider/claude/claude-code-mode.js";
import { writeGuardedClaudeState, type GuardedStateFs, type GuardedStateOutcome } from "./claude-state-write.js";

/** What managed Claude bootstrap did not write: guard refusals (each aborts the launch as a delivery failure, naming the refused path)
 *  and other non-fatal warnings (workspaces-o9o.176, verify-sec2 round 2). */
interface ManagedBootstrapOutcome {
  refusals: { path: string; message: string }[];
  warnings: string[];
}
import { launchedProcessOf, observeClaudePaneProcess, validateClaudeSingleTokenFlag, type ClaudeLaunchedProcess, type NativeProcessLister } from "../domain/native-process-lineage.js";
import { mergeManagedBlock, DEFAULT_CLAUDE_MANAGED_BLOCK_FILE, type ClaudeManagedBlockFile } from "../domain/managed-blocks.js";
import { nodeGeneratedFileHygieneFiles } from "./node-generated-file-hygiene-files.js";
import { nodeMonotonicClock } from "./node-monotonic-clock.js";
import { claudeResumeLaunchEnv, claudeResumeLaunchPrefix } from "./claude-resume-launch.js";
import { claudeRemoteControlArg, claudeRemoteControlArgs, claudeRemoteControlNameMissing } from "./claude-remote-control.js";
import { shellQuote } from "./shell-quote.js";
import { shellWord } from "./tmux-server.js";
import { claudeRigBodyGuardRefusal, claudeRigBodyGuardScriptPath } from "./claude-rig-body-guard.js";
import { prepareClaudeSeatLspWrapper, resolveClaudeSeatConfigDir, type ClaudeLspWrapperResult } from "./claude-lsp-wrapper.js";
import { validateClaudeActivityHookDelivery, claudeActivityRelayPath, claudeManagedHookPath, CLAUDE_ACTIVITY_RELAY_RELATIVE_PATH, CLAUDE_MANAGED_HOOK_SCRIPTS, CREDENTIAL_TRANSPORT_SCRIPT, type ClaudeManagedHookScript } from "../domain/provider/claude/claude-activity-hooks.js";
import { isFilesystemRoot } from "../domain/cwd-resolution.js";
import { observeClaudePermission } from "../domain/permission-drift.js";
import { unresolvedClaudePermissionModes } from "../domain/native-permission-selection.js";
import type { ClaudeManagedLaunch } from "../domain/provider/claude/claude-managed-launch.js";
import { registeredPaneOf } from "../domain/binding-pane.js";
import { contextUsageDirectory, providerUsageDirectory } from "../domain/telemetry-state-paths.js";
import { joinedPaneEvidence } from "../domain/terminal/pane-evidence.js";
import { runnerTerminalEnded } from "../domain/runner-terminal-ended.js";
import { DEFAULT_READINESS_TIMEOUT_MS } from "../domain/readiness-timeout.js";
import { paneTailQuote } from "../domain/launch-failure-report.js";
import { isShellForeground } from "../domain/shell-classifier.js";
import { programOfNative } from "../domain/runtime.js";
import { CLAUDE_MCP_POLICY, CLAUDE_SETTINGS_POLICY, type CredentialFilePolicy, type GuardedRewriteResult } from "../domain/credential-file.js";
import type { NodeId } from "../domain/node-id.js";
import type { SessionName } from "../domain/session-name.js";
import { UNAVAILABLE_WORKSPACE_REPOSITORY, type WorkspaceRepository } from "../domain/workspace-repository.js";
import { captureLaunchOutput, launchOutputObserved } from "../domain/terminal/launch-output.js";

export interface ClaudeAdapterFsOps {
  readFile(path: string): string;
  readFileBytes?(path: string): Uint8Array;
  readPersonaRole?(path: string): { content: string; raw: Uint8Array; realPath: string };
  writeFile(path: string, content: string): void;
  exists(path: string): boolean;
  mkdirp(path: string): void;
  copyFile(src: string, dest: string): void;
  listFiles?(dirPath: string): string[];
  /** Source file permission bits (for mode-preserving projection). Optional: mode preservation is a no-op if absent. */
  statMode?(path: string): number;
  /** Apply permission bits to a file (for mode-preserving projection). Optional: no-op if absent. */
  chmod?(path: string, mode: number): void;
  /** List files in a directory (for session token capture). */
  readdir?(dirPath: string): string[];
  /** User home directory (for session file lookup). */
  homedir?: string;
  /** What a path is without following it (workspaces-o9o.25: the plugin-copy prune). Absent: nothing is removed. */
  lstat?(path: string): "file" | "directory" | "symlink" | "other" | null;
  /** Remove one file (the plugin-copy prune). Absent: nothing is removed. */
  removeFile?(path: string): void;
  /** workspaces-o9o.182: read-modify-write one of Claude's files under the credential rule (adapters/guarded-rewrite.ts): the file is
   *  judged before it is changed, a refused one is left as it is, and the write never goes through a link. The daemon wires it
   *  (startup.ts, pinned by a census row); an in-memory fixture without it keeps the plain read and write. */
  rewriteGuarded?(path: string, policy: CredentialFilePolicy, mutate: (current: string | null) => string | null, options?: { rewriteUnchanged?: boolean }): GuardedRewriteResult;
}

/** A launch result's warnings field, present only when there is one (an undeclared seat's result is unchanged). */
const withWarnings = (warnings: readonly string[]): { warnings?: string[] } => (warnings.length > 0 ? { warnings: [...warnings] } : {});

/** A JSON object's text as an object; anything else (absent, unparseable, not an object) is {}. */
function jsonObjectOrEmpty(text: string | null): Record<string, unknown> {
  if (text === null) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/**
 * Claude Code runtime adapter. Projects resources to .claude/ targets
 * and delivers startup files via guidance merge, skill install, or tmux send-text.
 */
// Refuse a readiness decision below this floor; a wider screen still must pass the probe.
// Measured with real Claude Code 2.1.337 (workspaces-yl92): at <= 30 columns the
// "Claude Code v2.1.337" banner wraps across lines (11-col mascot + 20-char banner = 31 cols),
// and at <= 21 columns "accept edits on" truncates to "accept edits".
const MIN_CLAUDE_READY_COLUMNS = 31;

export class ClaudeCodeAdapter implements RuntimeAdapter {
  readonly runtime = "claude-code";
  private tmux: TmuxAdapter;
  private seatLaunchEnvironment: SeatLaunchEnvironment | undefined;
  private fs: ClaudeAdapterFsOps;
  private sessionIdFactory: () => string;
  private sleep: (ms: number) => Promise<void>;
  private stateDir: string | null;
  private collectorAssetPath: string | null;
  private autoDriveProviderPrompts: boolean;
  private nativeInboxEnabled: () => boolean;

  /** The launch choice with native comms step 3's inbox setting decided now. */
  private launchChoice(
    binding: NodeBinding,
    disabledPlugins?: readonly string[],
  ): NodeBinding & { nativeInbox: boolean; rigBodyGuardScript: string; disabledPlugins?: readonly string[] } {
    return {
      ...binding,
      nativeInbox: this.nativeInboxEnabled(),
      rigBodyGuardScript: this.rigBodyGuardScript,
      ...(disabledPlugins && disabledPlugins.length > 0 ? { disabledPlugins } : {}),
    };
  }
  private listProcesses: NativeProcessLister | undefined;
  private autoLaunches: Map<string, { binding: NodeBinding; token: string; executable?: string; fingerprint?: string; process?: ClaudeLaunchedProcess }> = new Map();
  readonly claudeManagedLaunch: ClaudeManagedLaunch | undefined;
  private activityRelayPath: string | null;
  private claudeHooksManifestPath: string | null;
  /** OF-250: the rig-body guard hook script (DI for tests; default is the shipped asset). */
  private rigBodyGuardScript: string;
  /** P20 — called after a projected file is written to a target, so the manifest
   *  records what we last wrote (→ operator-vs-stale discrimination). No-op by default. */
  private recordProjection: (targetPath: string, content: string) => void;
  private projectionLedger: ProjectionLedger | undefined;
  private pluginCopyClaims: PluginCopyClaims | undefined;
  private readSeatMcpServers: ((nodeId: NodeId) => SeatMcpSelection) | undefined;
  private mcpTrustIo: PathJudgeIo | undefined;
  private mcpConfigRoot: string | null;
  private mcpFilterProxyPath: string;
  private lspWrapperRoot: string | null;
  private claudeConfigDir: string | null;
  private readonly seedGlobalSkills: ((claudeHome: string) => string[]) | null;

  private readonly workspaceRepository: WorkspaceRepository;

  constructor(deps: {
    /** The workspace repository the generated-file hygiene asks git through (startup.ts hands the node adapter); none handed: unavailable, never "not a repository". */
    workspaceRepository?: WorkspaceRepository;
    tmux: TmuxAdapter;
    seatLaunchEnvironment?: SeatLaunchEnvironment | undefined;
    fsOps: ClaudeAdapterFsOps;
    sessionIdFactory?: () => string;
    sleep?: (ms: number) => Promise<void>;
    stateDir?: string;
    collectorAssetPath?: string;
    autoDriveProviderPrompts?: boolean;
    /** Native comms step 3: `transport.native_claude`, read at each launch. */
    nativeInboxEnabled?: () => boolean;
    listProcesses?: NativeProcessLister;
    claudeManagedLaunch?: ClaudeManagedLaunch;
    /** DI source of the activity-relay.cjs asset (parity with the Codex adapter). */
    activityRelayPath?: string;
    /** DI source of the canonical claude.json hooks manifest — the event vocabulary
     *  is derived (filtered to relay events) from it, not a parallel constant. */
    claudeHooksManifestPath?: string;
    /** OF-250: DI seam for the guard hook script path. */
    rigBodyGuardScript?: string;
    /** P20 — record-at-apply hook (startup wires it to the projection manifest store).
     *  Absent → no-op (the manifest stays empty → discrimination safe-degrades to P17). */
    recordProjection?: (targetPath: string, content: string) => void;
    /** workspaces-o9o.25: what OpenRig recorded writing, so a seat's plugin copy can drop what its source dropped.
     *  Absent: nothing is removed. */
    projectionLedger?: ProjectionLedger;
    /** workspaces-o9o.25 (verify-sec review): which seats still project each plugin file. Absent: nothing is removed. */
    pluginCopyClaims?: PluginCopyClaims;
    /** HarnessTax 3C: reads this seat's activated MCP servers (`nodes.seat_mcp_servers`). */
    readSeatMcpServers?: (nodeId: NodeId) => SeatMcpSelection;
    /** HarnessTax 3C: path-trust I/O port for verifying pinned MCP binaries & arg files. */
    mcpTrustIo?: PathJudgeIo;
    /** HarnessTax 3C: directory where per-seat Claude `--mcp-config` files are written (defaults to `<stateDir>/state/claude-mcp`). */
    mcpConfigRoot?: string;
    /** HarnessTax U8 F1: compiled stdio MCP tool-filter proxy entrypoint (defaults to `dist/adapters/mcp-tool-filter-proxy.js`). */
    mcpFilterProxyPath?: string;
    /** workspaces-pszz: directory where per-seat Claude LSP wrapper plugins are written (defaults to `<stateDir>/state/claude-lsp`). */
    lspWrapperRoot?: string;
    /** workspaces-pszz: explicit Claude config dir override (tests); defaults to seat home / `CLAUDE_CONFIG_DIR` / `<homedir>/.claude`. */
    claudeConfigDir?: string;
    /** workspaces-vj3vg: seeds OpenRig's global skills into a seat's own Claude home; returns what it did not do, as warnings. */
    seedGlobalSkills?: (claudeHome: string) => string[];
  }) {
    this.workspaceRepository = deps.workspaceRepository ?? UNAVAILABLE_WORKSPACE_REPOSITORY;
    this.tmux = deps.tmux;
    this.seatLaunchEnvironment = deps.seatLaunchEnvironment;
    this.fs = deps.fsOps;
    this.sessionIdFactory = deps.sessionIdFactory ?? randomUUID;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.stateDir = deps.stateDir ?? null;
    this.readSeatMcpServers = deps.readSeatMcpServers;
    this.mcpTrustIo = deps.mcpTrustIo;
    this.mcpConfigRoot = deps.mcpConfigRoot ?? (deps.stateDir ? nodePath.join(deps.stateDir, "state", "claude-mcp") : null);
    this.mcpFilterProxyPath = deps.mcpFilterProxyPath ?? nodePath.resolve(import.meta.dirname, "mcp-tool-filter-proxy.js");
    this.lspWrapperRoot = deps.lspWrapperRoot ?? (deps.stateDir ? nodePath.join(deps.stateDir, "state", "claude-lsp") : null);
    this.claudeConfigDir = deps.claudeConfigDir ?? null;
    this.seedGlobalSkills = deps.seedGlobalSkills ?? null;
    this.collectorAssetPath = deps.collectorAssetPath ?? null;
    this.autoDriveProviderPrompts = deps.autoDriveProviderPrompts ?? false;
    this.nativeInboxEnabled = deps.nativeInboxEnabled ?? (() => false);
    this.listProcesses = deps.listProcesses;
    this.claudeManagedLaunch = deps.claudeManagedLaunch;
    this.activityRelayPath = deps.activityRelayPath ?? null;
    this.claudeHooksManifestPath = deps.claudeHooksManifestPath ?? null;
    this.rigBodyGuardScript = deps.rigBodyGuardScript ?? claudeRigBodyGuardScriptPath();
    const ignoreProjectionRecord = (): void => undefined;
    this.recordProjection = deps.recordProjection ?? ignoreProjectionRecord;
    this.projectionLedger = deps.projectionLedger;
    this.pluginCopyClaims = deps.pluginCopyClaims;
  }

  listInstalled(binding: NodeBinding): Promise<InstalledResource[]> {
    const results: InstalledResource[] = [];
    const skillsDir = nodePath.join(binding.cwd, ".claude", "skills");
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
        const didProject = this.projectEntry(entry, binding.cwd, binding.claudeManagedBlockFile ?? DEFAULT_CLAUDE_MANAGED_BLOCK_FILE, warnings, binding.nodeId);
        if (didProject) {
          projected.push(entry.effectiveId);
        } else {
          skipped.push(entry.effectiveId);
        }
      } catch (err) {
        failed.push({ effectiveId: entry.effectiveId, error: (err as Error).message });
      }
    }

    // Activity-hook reconciliation is driven from this ALWAYS-RUN seam (not a
    // per-entry projection): a profile that REMOVES the resource emits no entry,
    // so the strip/disable branch must fire off the plan's ABSENCE — not off an
    // entry — for durable disable to be production-reachable. Exactly one call.
    const activityEntries = plan.entries.filter(
      (e) => e.category === "runtime_resource" && e.resourceType === "claude_activity_hooks",
    );
    let activityOutcome: ActivityHookOutcome;
    try {
      activityOutcome = this.reconcileClaudeActivityHooks(binding.cwd, activityEntries.length > 0);
    } catch (err) {
      // #226: delivery at '/' is still attempted (it works where '/' is writable); when it fails there, say why.
      // A binding without a cwd (startup bootstraps the stored node's selection) gets the plain warning.
      const atRoot = binding.cwd && isFilesystemRoot(binding.cwd)
        ? ` (cwd '${binding.cwd}' resolves to the filesystem root, not a project workspace)`
        : "";
      console.error(`[openrig] claude activity-hook reconcile warning${atRoot}: ${(err as Error).message}`);
      activityOutcome = { changed: false, delivered: false, sourceMissing: false, manifestUnavailable: false, settingsUnparseable: false };
    }
    // Never claim a resource as PROJECTED when delivery could not happen (missing
    // relay source or a fail-closed malformed settings file): demote to skipped so
    // no false projected claim + no dangling hooks are reported as success.
    if (activityEntries.length > 0 && !activityOutcome.delivered) {
      for (const e of activityEntries) {
        const idx = projected.indexOf(e.effectiveId);
        if (idx >= 0) projected.splice(idx, 1);
        if (!skipped.includes(e.effectiveId)) skipped.push(e.effectiveId);
      }
    }

    return Promise.resolve({ projected, skipped, failed, ...(warnings.length ? { warnings } : {}) });
  }

  async deliverStartup(files: ResolvedStartupFile[], binding: NodeBinding, sendInteractiveText?: (text: string, file: ResolvedStartupFile) => Promise<void>): Promise<StartupDeliveryResult> {
    // workspaces-o9o.176 (verify-sec2 round 2): a bootstrap GUARD REFUSAL — a DETECTED symbolic link or wrong-typed path at the trust
    // state file or a seat's own home — becomes a delivery FAILURE naming the file, so the orchestrator aborts before launchHarness and
    // the seat never starts with its trust state written through a link. Every other bootstrap problem, a file system that cannot guard
    // included, keeps today's non-fatal warning (the real adapter always wires the no-follow primitives, so cannot-guard is test-only).
    const bootstrapRefusals: { path: string; error: string }[] = [];
    try {
      const bootstrap = this.ensureManagedBootstrap(binding);
      for (const r of bootstrap.refusals) bootstrapRefusals.push({ path: r.path, error: r.message });
      for (const w of bootstrap.warnings) console.error(`[openrig] claude bootstrap warning: ${w}`);
    } catch (err) {
      // An unforeseen throw from bootstrap stays non-fatal, as before (a guard refusal never throws — it is returned above).
      console.error(`[openrig] claude bootstrap warning: ${(err as Error).message}`);
    }

    // Best-effort: provision context collector for managed Claude sessions
    try { this.ensureContextCollector(binding); } catch (err) {
      // Log but don't fail — collector provisioning is best-effort
      console.error(`[openrig] context collector provisioning warning: ${(err as Error).message}`);
    }

    const warnings: string[] = [];
    let delivered = 0;
    const failed: { path: string; error: string }[] = [...bootstrapRefusals];
    const deliveredFiles: NonNullable<StartupDeliveryResult["deliveredFiles"]> = [];
    const deliveredRoleFiles: string[] = [];

    for (const file of files) {
      try {
        const { content, raw, realPath } = readPersonaStartupFile(file, this.fs);
        const hint = file.deliveryHint === "auto" ? this.detectDeliveryHint(file.path, content) : file.deliveryHint;

        switch (hint) {
          case "guidance_merge": {
            const targetPath = nodePath.join(binding.cwd, binding.claudeManagedBlockFile ?? DEFAULT_CLAUDE_MANAGED_BLOCK_FILE);
            const merged = this.mergeGuidance(targetPath, file.path, content, warnings);
            if (!merged) continue; // rig-role skip: do not count as delivered
            break;
          }
          case "skill_install": {
            const targetDir = nodePath.join(binding.cwd, ".claude", "skills", nodePath.basename(nodePath.dirname(file.absolutePath)));
            this.fs.mkdirp(targetDir);
            const skillTarget = nodePath.join(targetDir, nodePath.basename(file.path));
            this.fs.writeFile(skillTarget, content);
            // P20 — record what we just wrote so the next projection can tell a
            // stale re-projection (safe overwrite) from an operator edit (protect).
            this.recordProjection(skillTarget, content);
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
  preflightFreshLaunch(
    target: FreshLaunchPreflightTarget,
    opts: { name: SessionName },
  ): FreshLaunchPreflightResult {
    if (claudeRemoteControlNameMissing(target.remoteControl, opts.name)) {
      return { ok: false, error: "claude-code remote_control: the seat has no session name to pass to --remote-control" };
    }
    const guardRefusal = claudeRigBodyGuardRefusal(this.rigBodyGuardScript);
    if (guardRefusal) return { ok: false, error: guardRefusal };
    if (this.readSeatMcpServers) {
      const rendered = renderClaudeSeatMcpConfig(this.readSeatMcpServers(target.nodeId), target.cwd, this.mcpTrustIo, {
        proxyEntryPath: this.mcpFilterProxyPath,
        nodeExecPath: process.execPath,
      });
      if (!rendered.ok) return { ok: false, error: rendered.error };
      if (rendered.active && !this.mcpConfigRoot) {
        return { ok: false, error: "Claude Code MCP servers for this seat cannot start: no state directory is configured for per-seat MCP config files" };
      }
    }
    return { ok: true };
  }

  async launchHarness(
    binding: NodeBinding,
    opts: { name: SessionName; resumeToken?: string; forkSource?: import("../domain/runtime-adapter.js").ForkSource; readinessTimeoutMs?: number },
  ): Promise<HarnessLaunchResult> {
    binding = { ...binding };
    this.autoLaunches.delete(binding.nodeId);
    opts = { ...opts, ...(opts.forkSource ? { forkSource: { ...opts.forkSource } } : {}) };
    if (!binding.tmuxSession) {
      return { ok: false, error: "No tmux session bound — cannot launch Claude Code harness" };
    }

    if (opts.resumeToken && opts.forkSource) {
      return { ok: false, error: "resumeToken and forkSource are mutually exclusive — pick one" };
    }

    if (claudeRemoteControlNameMissing(binding.remoteControl, opts.name)) {
      return { ok: false, error: "claude-code remote_control: the seat has no session name to pass to --remote-control" };
    }

    // OF-250: every Claude launch carries the rig-body guard in its one --settings (operationalLaunchArgs adds it) or does not happen.
    const guardRefusal = claudeRigBodyGuardRefusal(this.rigBodyGuardScript);
    if (guardRefusal) return { ok: false, error: guardRefusal };

    // workspaces-t2u2: --model and --effort are CLAUDE_VALUE_FLAGS parsed by claudeSessionIdentity;
    // refuse whitespace or flag-like values fail-closed before writing any file or sending any command.
    const modelCheck = validateClaudeSingleTokenFlag("--model", binding.model);
    if (!modelCheck.ok) return { ok: false, error: modelCheck.error };
    const effortCheck = validateClaudeSingleTokenFlag("--effort", binding.effort);
    if (!effortCheck.ok) return { ok: false, error: effortCheck.error };

    // workspaces-o9o.123: a code_mode seat's first Code Mode launch in a Claude home would stop at a one-time picker. The answer is
    // written only into the seat's own home and only where it is absent; anything it does not write is a warning on the launch result
    // (the launch goes ahead, and the picker then shows; nothing is lost).
    const codeModeWarnings = binding.codeMode === true ? this.provisionCodeModeAccepted(binding) : [];
    for (const warning of codeModeWarnings) console.error(`[openrig] ${warning}`);
    // workspaces-vj3vg: a seat on its own Claude home reads its user skills there, so OpenRig's global seeds go there too. Non-fatal.
    for (const warning of this.provisionGlobalSkillSeeds(binding)) console.error(`[openrig] ${warning}`);

    // OPR.0.4.8.2: the acceptEdits floor by default; YOLO (opt-in) swaps in the full-bypass flag.
    // The SAME decision (claudePostureFlag) is used on the restore path (claude-resume.ts).
    // OPR.0.4.8.3 Seam B: a per-seat resolved policy posture (binding.launchPosture) overrides env.
    let managed: Awaited<ReturnType<ClaudeManagedLaunch["prepare"]>> | undefined;
    const managedPermissionMode = (): NonNullable<NodeBinding["permissionMode"]> => {
      if (binding.permissionMode === undefined) {
        throw new Error("Managed Claude launch requires an explicit permissionMode");
      }
      return binding.permissionMode;
    };
    if (binding.permissionMode !== undefined) {
      try {
        const claudeManagedLaunch = this.claudeManagedLaunch;
        if (!claudeManagedLaunch) {
          await unresolvedClaudePermissionModes();
          throw new Error("Claude managed launch is unavailable for explicit permissionMode");
        }
        managed = await claudeManagedLaunch.prepare({ nodeId: binding.nodeId, cwd: binding.cwd,
          session: binding.tmuxSession, pane: registeredPaneOf(binding), generation: binding.launchGeneration }, binding.permissionMode);
      } catch (error) { return { ok: false, error: (error as Error).message }; }
    }
    const posture = claudePostureFlag(process.env, binding.launchPosture, binding.permissionMode);
    const appliedLaunch = observeClaudePermission(posture);
    // workspaces-pszz: root enabled marketplace LSP servers at <runDir> for seat workspaces (<runDir>/.workspaces/<seat>).
    // Fails open with a warning so LSP wrapper errors never block launching a seat.
    const lspWrapper = this.prepareSeatLspWrapper(binding);
    const launchWarnings = [...codeModeWarnings];
    const lspWrapperWarnings = lspWrapper.warnings ?? (!lspWrapper.active && lspWrapper.warning ? [lspWrapper.warning] : []);
    for (const warning of lspWrapperWarnings) {
      launchWarnings.push(warning);
      console.error(`[openrig] ${warning}`);
    }
    const disabledLspPlugins = lspWrapper.active ? lspWrapper.disabledPluginIds : undefined;
    const lspArgv = lspWrapper.active ? ["--plugin-dir", lspWrapper.pluginDir] : [];
    const lspArg = lspWrapper.active ? ` --plugin-dir ${shellQuote(lspWrapper.pluginDir)}` : "";
    const permissionMode = posture + operationalLaunchArg(this.runtime, this.launchChoice(binding, disabledLspPlugins));
    // OPR.0.5.3.1: classic-renderer env prefix (default on) → native scrollback for every
    // managed launch path (fresh/resume/fork). "" when overridden off → byte-identical command.
    const rendererPrefix = claudeClassicRendererEnvPrefix(process.env);
    // workspaces-o9o.123: a code_mode seat runs every launch with CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1 ("" / {} otherwise: unchanged).
    const codeModePrefix = claudeCodeModePrefix(binding.codeMode);
    const codeModeEnv = claudeCodeModeEnv(binding.codeMode);
    const managedEnv = (env: Record<string, string> | undefined): Record<string, string> | undefined =>
      Object.keys(codeModeEnv).length === 0 ? env : { ...(env ?? {}), ...codeModeEnv };

    // 51-07: a per-agent model declared in the spec (member.model ?? profile ?? defaults, resolved
    // onto binding.model at instantiate) is emitted as `--model <x>` on the launch command. Absent →
    // empty string → the command is byte-identical (regression pin). ADDITIVE ONLY: this sits beside
    // the permissionMode/posture flag but never alters it (the D1 model-only fence). Mirrors codex's
    // modelArg (codex-runtime-adapter.ts). NOTE: the restore path (claude-resume.ts) + the native
    // resume-cmd builder are the named A2 restore-parity follow-on, not this atom.
    const model = modelCheck.value ?? undefined;
    const modelArg = model ? ` --model ${shellQuote(model)}` : "";
    const effort = effortCheck.value ?? undefined;
    const effortArg = effort ? ` --effort ${shellQuote(effort)}` : "";
    // Remote Control: a member that declared `remote_control: true` (resolved onto binding.remoteControl,
    // persisted on the node so restore and successor launches know it) starts every launch with
    // `--remote-control <session name>`. Absent/false → empty → the command is byte-identical.
    const remoteControlArgv = claudeRemoteControlArgs(binding.remoteControl, opts.name);
    const remoteControlArg = claudeRemoteControlArg(binding.remoteControl, opts.name);
    const chromeArgv = binding.chrome ? ["--chrome"] : [];
    const chromeArg = binding.chrome ? " --chrome" : "";

    // HarnessTax 3C: per-seat activated MCP servers rendered into an isolated file under
    // `<mcpConfigRoot>/<session>.mcp.json` with `--strict-mcp-config` + `--allowedTools`.
    // Zero activated servers → empty args (100% byte-identical launch command).
    let mcpArgv: string[] = [];
    let mcpArg = "";
    if (this.readSeatMcpServers) {
      const rendered = renderClaudeSeatMcpConfig(this.readSeatMcpServers(binding.nodeId), binding.cwd, this.mcpTrustIo, {
        proxyEntryPath: this.mcpFilterProxyPath,
        nodeExecPath: process.execPath,
      });
      if (!rendered.ok) return { ok: false, error: rendered.error };
      if (rendered.active) {
        const resolvedConfig = resolveClaudeSeatMcpConfigPath(this.mcpConfigRoot, binding.tmuxSession);
        if (!resolvedConfig.ok) return { ok: false, error: resolvedConfig.error };
        const { configPath } = resolvedConfig;
        this.fs.mkdirp(nodePath.dirname(configPath));
        this.fs.writeFile(configPath, rendered.configJson);
        if (this.fs.chmod) try { this.fs.chmod(configPath, 0o600); } catch { /* best-effort */ }
        const allowed = rendered.allowedTools.join(",");
        mcpArgv = ["--mcp-config", configPath, "--strict-mcp-config", ...(allowed ? ["--allowedTools", allowed] : [])];
        mcpArg = ` --mcp-config ${shellQuote(configPath)} --strict-mcp-config${allowed ? ` --allowedTools ${shellQuote(allowed)}` : ""}`;
      }
    }

    // Fork branch: `claude --resume <parent> --fork-session --session-id <fork> --name <seat>`
    // (Claude Code 2.0.73 or later). The fork's own id is chosen here, like a fresh launch's,
    // so the parent token is NEVER persisted onto the new seat record (identity-honesty
    // bedrock) and the fork's argv names the conversation it runs.
    if (opts.forkSource) {
      if (opts.forkSource.kind !== "native_id") {
        return {
          ok: false,
          error: `claude-code fork: ref.kind="${opts.forkSource.kind}" is not supported in v1; use ref.kind="native_id" with the prior conversation's session id`,
        };
      }
      const parentId = opts.forkSource.value?.trim();
      if (!parentId) {
        return { ok: false, error: "claude-code fork: forkSource.value is required (parent native_id)" };
      }
      // The parent must be in the home this seat launches with; refused up front when it is only in another home.
      const forkHomeRefusal = this.forkHomeRefusal(binding.nodeId, parentId);
      if (forkHomeRefusal) return { ok: false, error: forkHomeRefusal };
      const forkSessionId = this.sessionIdFactory();
      const cmd = managed ? managed.command(["--permission-mode", managedPermissionMode(), ...operationalLaunchArgs(this.runtime, this.launchChoice(binding, disabledLspPlugins)), ...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : []), ...remoteControlArgv, ...chromeArgv, ...mcpArgv, ...lspArgv,
        "--resume", parentId, "--fork-session", "--session-id", forkSessionId, `--name=${opts.name}`], managedEnv(undefined))
        // The non-managed command text is parsed by the pane shell, so the
        // parent id needs the same quoting as --model/--effort above (and as
        // the codex fork path) — a hostile id must not leave --resume.
        : `${rendererPrefix}${codeModePrefix}claude ${permissionMode}${modelArg}${effortArg}${remoteControlArg}${chromeArg}${mcpArg}${lspArg} --resume ${shellQuote(parentId)} --fork-session --session-id ${forkSessionId} --name=${shellWord(opts.name)}`;
      // Every branch stages the command: only the source line is typed into the pane shell.
      const textResult = managed ? await this.tmux.sendShellCommand(binding.tmuxSession, cmd, managed.assertCurrent, { asTerminalProgram: true })
        : await this.tmux.sendShellCommand(binding.tmuxSession, this.seatLaunchEnvironment
          ? await this.seatLaunchEnvironment.command(binding.tmuxSession, cmd, { nodeId: binding.nodeId, generation: binding.launchGeneration, runtime: this.runtime })
          : cmd, undefined, { sourceInPane: true, asTerminalProgram: true });
      if (!textResult.ok) {
        return { ok: false, error: `Failed to send launch command: ${textResult.message}` };
      }
      // As with a fresh launch, nothing is read back from Claude's session files: a same-name
      // file can belong to an earlier occupant or another seat sharing the config directory.
      return { ok: true, resumeToken: forkSessionId, resumeType: "claude_id", appliedLaunch, ...withWarnings(launchWarnings) };
    }

    const launchChoice: { kind: "resume"; token: string } | { kind: "fresh"; id: string } = opts.resumeToken
      ? { kind: "resume", token: opts.resumeToken }
      : { kind: "fresh", id: this.sessionIdFactory() };
    const cmd = managed ? managed.command(["--permission-mode", managedPermissionMode(), ...operationalLaunchArgs(this.runtime, this.launchChoice(binding, disabledLspPlugins)), ...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : []), ...remoteControlArgv, ...chromeArgv, ...mcpArgv, ...lspArgv,
      ...(launchChoice.kind === "resume" ? ["--resume", launchChoice.token] : ["--session-id", launchChoice.id]), `--name=${opts.name}`],
      managedEnv(launchChoice.kind === "resume" ? claudeResumeLaunchEnv(launchChoice.token) : undefined)) : launchChoice.kind === "resume"
      ? `${claudeResumeLaunchPrefix(launchChoice.token)}${rendererPrefix}${codeModePrefix}claude ${permissionMode}${modelArg}${effortArg}${remoteControlArg}${chromeArg}${mcpArg}${lspArg} --resume ${shellQuote(launchChoice.token)} --name=${shellWord(opts.name)}`
      : `${rendererPrefix}${codeModePrefix}claude ${permissionMode}${modelArg}${effortArg}${remoteControlArg}${chromeArg}${mcpArg}${lspArg} --session-id ${launchChoice.id} --name=${shellWord(opts.name)}`;

    const textResult = managed ? await this.tmux.sendShellCommand(binding.tmuxSession, cmd, managed.assertCurrent, { asTerminalProgram: true })
      : await this.tmux.sendShellCommand(binding.tmuxSession, this.seatLaunchEnvironment
        ? await this.seatLaunchEnvironment.command(binding.tmuxSession, cmd, { nodeId: binding.nodeId, generation: binding.launchGeneration, runtime: this.runtime })
        : cmd, undefined, { sourceInPane: true, asTerminalProgram: true });
    if (!textResult.ok) {
      return { ok: false, error: `Failed to send launch command: ${textResult.message}` };
    }

    const launchToken = launchChoice.kind === "resume" ? launchChoice.token : launchChoice.id;
    const launch: { binding: NodeBinding; token: string; executable?: string; fingerprint?: string; process?: ClaudeLaunchedProcess } = {
      binding,
      token: launchToken,
      ...(managed ? { executable: managed.executable } : {}),
    };
    this.autoLaunches.set(binding.nodeId, launch);
    if (launchChoice.kind === "resume") {
      const verification = await this.verifyResumeLaunch(binding, binding.tmuxSession, opts.readinessTimeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS);
      // The process readiness pinned first, if it observed one: the caller records it, not a later read.
      const launchedProcess = launch.process ? { launchedProcess: { ...launch.process } } : {};
      if (!verification.ok) return { ...verification, ...launchedProcess };
      return { ok: true, resumeToken: launchChoice.token, resumeType: "claude_id", appliedLaunch, ...launchedProcess, ...withWarnings(launchWarnings) };
    }

    // Fresh launches already have an explicit --session-id. A same-name file
    // can belong to another seat sharing the Claude config directory.
    return { ok: true, resumeToken: launchChoice.id, resumeType: "claude_id", appliedLaunch, ...withWarnings(launchWarnings) };
  }

  async checkReady(binding: NodeBinding): Promise<ReadinessResult> {
    binding = { ...binding };
    if (!binding.tmuxSession) {
      return { ready: false, reason: "No tmux session bound" };
    }
    const alive = await this.tmux.hasSession(binding.tmuxSession);
    if (!alive) {
      if (await runnerTerminalEnded(this.tmux, binding.tmuxSession)) {
        const endedContent = (await captureLaunchOutput(this.tmux, binding.tmuxSession, 40)) ?? "";
        const endedProbe = await this.assessManagedProbe(binding, null, endedContent, launchOutputObserved(this.tmux, binding.tmuxSession, endedContent));
        if (endedProbe.status === "attention_required" || endedProbe.code === "claude_auto_identity_required") {
          return { ready: false, code: endedProbe.code, reason: endedProbe.detail };
        }
        return { ready: false, code: "runner_exited", reason: "Claude exited at start and its terminal ended." };
      }
      return { ready: false, reason: "tmux session not responsive" };
    }

    // A viewer can shrink an hc terminal after it starts. At a degenerate width
    // Claude wraps/truncates its readiness markers, so a shell wrapper is not
    // evidence that the runtime exited. Keep polling so a re-tile can recover.
    const panes = await this.tmux.listPanes(binding.tmuxSession).catch(() => []);
    const activePane = panes.find((pane) => pane.active);
    if (activePane && activePane.width > 0 && activePane.width < MIN_CLAUDE_READY_COLUMNS) {
      const width: unknown = activePane.width;
      const description = typeof width === "number" ? `${String(width)} columns` : "width unavailable";
      return { ready: false, code: "terminal_too_narrow", reason: `terminal too narrow (${description}): close or resize the viewer and retry` };
    }

    const paneCommand = await this.tmux.getPaneCommand(binding.tmuxSession);
    // workspaces-siv6.4: only what this launch wrote; a kept pane still holds an earlier launch's output above it.
    const paneContent = (await captureLaunchOutput(this.tmux, binding.tmuxSession, 40)) ?? "";
    const probe = await this.assessManagedProbe(binding, paneCommand, paneContent, launchOutputObserved(this.tmux, binding.tmuxSession, paneContent));

    if (probe.status === "resumed") return { ready: true };
    if (probe.code === "claude_chrome_intro") {
      return { ready: false, code: probe.code, reason: `${probe.detail} ${claudeChromeIntroductionRemedy(binding.tmuxSession)}` };
    }
    return { ready: false, reason: probe.detail, code: probe.code };
  }

  private prepareSeatLspWrapper(binding: NodeBinding): ClaudeLspWrapperResult {
    if (!this.lspWrapperRoot || !binding.cwd || !binding.tmuxSession) return { active: false };
    const seatConfigDir = this.claudeManagedLaunch?.seatConfigDir(binding.nodeId) ?? null;
    const claudeConfigDir = resolveClaudeSeatConfigDir({
      seatConfigDir,
      explicitConfigDir: this.claudeConfigDir,
      homedir: this.fs.homedir,
    });
    return prepareClaudeSeatLspWrapper({
      cwd: binding.cwd,
      sessionName: binding.tmuxSession,
      lspWrapperRoot: this.lspWrapperRoot,
      claudeConfigDir,
      fsOps: this.fs,
    });
  }

  /** fork_across_claude_homes, or null. Without the managed-launch database there is nothing to compare: null. */
  private forkHomeRefusal(nodeId: NodeId, parentId: string): string | null {
    const managed = this.claudeManagedLaunch;
    if (!managed) return null;
    const home = this.fs.homedir ?? process.env["HOME"];
    if (!home) return null;
    const envClaudeConfigDir = process.env["CLAUDE_CONFIG_DIR"];
    const daemonHome = envClaudeConfigDir !== undefined && envClaudeConfigDir.length > 0 ? envClaudeConfigDir : nodePath.join(home, ".claude");
    try {
      const targetHome = managed.seatConfigDir(nodeId) ?? daemonHome;
      return claudeForkHomeRefusal(parentId, targetHome, [daemonHome, ...managed.knownSeatHomes()],
        (dir, id) => findClaudeTranscriptByToken(nodePath.join(dir, "projects"), id, nodeClaudeTranscriptFiles) !== null);
    } catch {
      // The check is a courtesy before a fork Claude would refuse anyway; a lookup that fails decides nothing.
      return null;
    }
  }

  /** Best-effort public seam for tmux-bound Claude sessions adopted outside the launch path. */
  ensureContextCollector(binding: { cwd?: string | null; tmuxSession?: SessionName | null }): void {
    this.provisionContextCollector(binding);
  }

  /** workspaces-o9o.123: the restore path's seam (claude-resume.ts) for Code Mode's one-time answer: a restored seat newly declared
   *  code_mode resumes a session started without Code Mode, and that resume shows the picker too (measured, Claude Code 2.1.327). */
  ensureCodeModeAccepted(binding: { nodeId?: NodeId | undefined; cwd?: string | null; permissionMode?: NodeBinding["permissionMode"] }): string[] {
    return this.provisionCodeModeAccepted(binding);
  }

  /** workspaces-vj3vg: the restore path's seam (claude-resume.ts) for OpenRig's global skill seeds in a seat's own Claude home. */
  ensureGlobalSkillSeeds(binding: { nodeId?: NodeId | undefined }): string[] {
    return this.provisionGlobalSkillSeeds(binding);
  }

  /** Best-effort public seam for user-scope Claude bootstrap used by managed sessions. Returns the guard refusals (each a launch-aborting
   *  delivery failure: the state file or a seat's own home is a DETECTED link or wrong-typed path) and the non-fatal warnings (any other
   *  reason, a file system that cannot guard included — the real adapter always wires the no-follow primitives, so that is test-only). */
  ensureManagedBootstrap(binding: { nodeId?: NodeId; cwd?: string | null | undefined; tmuxSession?: SessionName | null; permissionMode?: NodeBinding["permissionMode"] }): ManagedBootstrapOutcome {
    return this.provisionManagedBootstrap(binding);
  }

  // -- Private helpers --

  private async assessManagedProbe(binding: NodeBinding, paneCommand: string | null, paneContent: string, outputObserved = true) {
    const input = { runtime: "claude-code", paneCommand, paneContent, launchOutputObserved: outputObserved };
    const probe = assessNativeResumeProbe(input);
    // Headerless managed launches (including bypass mode) use the same readiness
    // precedence as resume. This candidate result is returned only after the
    // exact launch identity below is proved; screen text alone is insufficient.
    const verifiedProbe = assessNativeResumeProbe({ ...input,
      claudeAutoIdentityVerified: true, claudeResumeIdentityVerified: true });
    if (probe.status === "resumed" || verifiedProbe.status !== "resumed") return probe;
    const launch = this.autoLaunches.get(binding.nodeId);
    const boundPane = registeredPaneOf(binding);
    if (!launch || !boundPane || !binding.tmuxSession
      || launch.binding.id !== binding.id || registeredPaneOf(launch.binding) !== boundPane
      || launch.binding.tmuxSession !== binding.tmuxSession
      || launch.binding.launchGeneration !== binding.launchGeneration) return probe;
    try {
      const panes = await this.tmux.listPanes(binding.tmuxSession);
      if (panes.length !== 1 || panes[0]?.id !== boundPane) return probe;
      const observation = { target: boundPane, tmux: this.tmux,
        listProcesses: this.listProcesses, expectedToken: launch.token, selectedExecutable: launch.executable };
      const first = await observeClaudePaneProcess(observation);
      if (!first) return probe;
      // Pin the first exact process for this launch; retries cannot adopt a replacement. It is also
      // the launch's record of the process it started (#1077).
      if (!launch.fingerprint) {
        launch.fingerprint = first.fingerprint;
        const launched = launchedProcessOf(first.process);
        if (launched) launch.process = launched;
      }
      if (first.fingerprint !== launch.fingerprint) return probe;
      const native = await observeClaudePaneProcess(observation);
      if (native?.fingerprint !== launch.fingerprint) return probe;
      const currentPanes = await this.tmux.listPanes(binding.tmuxSession);
      if (this.autoLaunches.get(binding.nodeId) !== launch || currentPanes.length !== 1
        || currentPanes[0]?.id !== boundPane
        || await this.tmux.getPanePid(binding.tmuxSession) !== native.panePid) return probe;
      return verifiedProbe;
    } catch { return probe; }
  }

  private async verifyResumeLaunch(binding: NodeBinding, tmuxSession: SessionName, timeoutMs: number): Promise<HarnessLaunchResult> {
    const attempts = Math.max(1, Math.ceil(timeoutMs / 200) + 1);
    let observedClaude = false;
    let shellReads = 0;

    for (let attempt = 0; attempt < attempts; attempt++) {
      const paneCommand = await this.tmux.getPaneCommand(tmuxSession);
      const paneContent = (await captureLaunchOutput(this.tmux, tmuxSession, 40)) ?? "";
      const probe = await this.assessManagedProbe(binding, paneCommand, paneContent, launchOutputObserved(this.tmux, tmuxSession, paneContent));

      if (probe.code === "no_conversation_found") {
        return {
          ok: false,
          error: "Claude resume failed: no conversation found for the requested session",
          recovery: "retry_fresh",
          missingConversation: true,
        };
      }

      if (await runnerTerminalEnded(this.tmux, tmuxSession)) {
        return this.endedResumeResult(tmuxSession, probe);
      }

      if (probe.status === "resumed") {
        if (await runnerTerminalEnded(this.tmux, tmuxSession)) {
          return this.endedResumeResult(tmuxSession, probe);
        }
        return { ok: true };
      }

      if (paneCommand === programOfNative("claude-code") || (paneCommand && !isShellForeground(paneCommand.trim().toLowerCase())
        && ["trust_gate", "mcp_gate", "login_required"].includes(probe.code))) observedClaude = true;
      shellReads = observedClaude && isShellForeground((paneCommand ?? "").trim().toLowerCase()) ? shellReads + 1 : 0;
      if (shellReads >= 2) {
        return { ok: false, error: "Claude resume failed: pane returned to shell instead of entering Claude", recovery: "retry_fresh" };
      }

      // OPR.0.3.4.5: Claude resume-selection prompt -> attention_required,
      // never timed-out. The menu is alive and recoverable; auto-selecting
      // is governance BLOCKING. Surface evidence and exit immediately.
      if (probe.status === "attention_required") {
        return {
          ok: false,
          error: probe.detail,
          recovery: "attention_required",
          evidence: await joinedPaneEvidence(this.tmux, tmuxSession),
        };
      }

      if (this.autoDriveProviderPrompts && probe.code === "trust_gate") {
        const enterResult = await answerDialogKeys(this.tmux, tmuxSession, ["Enter"]);
        if (!enterResult.ok) {
          return { ok: false, error: `Claude trust prompt auto-drive failed: ${enterResult.message}` };
        }
        await this.sleep(Math.min(200, Math.max(0, timeoutMs - attempt * 200)));
        continue;
      }

      if (attempt < attempts - 1) {
        await this.sleep(Math.min(200, Math.max(0, timeoutMs - attempt * 200)));
      }
    }

    const finalCommand = await this.tmux.getPaneCommand(tmuxSession);
    const finalContent = (await captureLaunchOutput(this.tmux, tmuxSession, 40)) ?? "";
    const finalProbe = await this.assessManagedProbe(binding, finalCommand, finalContent, launchOutputObserved(this.tmux, tmuxSession, finalContent));

    if (await runnerTerminalEnded(this.tmux, tmuxSession)) {
      return this.endedResumeResult(tmuxSession, finalProbe);
    }

    if (finalProbe.status === "resumed") {
      return { ok: true };
    }

    if (finalProbe.status === "attention_required" || finalProbe.code === "claude_auto_identity_required") {
      return {
        ok: false,
        error: finalProbe.detail,
        recovery: "attention_required",
        evidence: await joinedPaneEvidence(this.tmux, tmuxSession),
      };
    }

    // The wait can end on the read that first shows Claude's missing-conversation report.
    if (finalProbe.code === "no_conversation_found") {
      return {
        ok: false,
        error: "Claude resume failed: no conversation found for the requested session",
        recovery: "retry_fresh",
        missingConversation: true,
      };
    }

    // The shell might still run the staged command; timeout is not evidence of exit.
    const paneTail = paneTailQuote(finalContent);
    return { ok: false, error: `Claude resume was not ready within ${String(timeoutMs / 1000)} seconds`, ...(paneTail ? { paneTail } : {}) };
  }

  private async endedResumeResult(tmuxSession: SessionName, endedProbe: NativeResumeProbeResult): Promise<HarnessLaunchResult> {
    const decision = classifyEndedResumeTerminal("claude-code", endedProbe);
    return {
      ok: false,
      error: decision.error,
      recovery: decision.recovery,
      ...(decision.missingConversation ? { missingConversation: true } : {}),
      ...(decision.includeEvidence ? { evidence: await joinedPaneEvidence(this.tmux, tmuxSession) } : {}),
    };
  }

  private projectEntry(entry: ProjectionEntry, cwd: string, managedBlockFile: ClaudeManagedBlockFile, warnings: string[], owner?: string): boolean {
    if (entry.category === "runtime_resource" && this.applyRuntimeResource(entry, cwd)) {
      return true;
    }

    if (entry.category === "guidance" && entry.mergeStrategy === "managed_block") {
      const targetPath = nodePath.join(cwd, managedBlockFile);
      const content = this.fs.readFile(entry.absolutePath);
      return this.mergeGuidance(targetPath, entry.effectiveId, content, warnings);
    }

    // HG-1.3 plugin runtime applicability filter (per DESIGN.md §5.1):
    // explicit pluginType="codex" → skip Claude projection;
    // pluginType="auto" (or unset) + no .claude-plugin/ manifest dir → skip;
    // explicit pluginType="claude" → project regardless of manifest presence.
    if (entry.category === "plugin" && !this.pluginAppliesToClaude(entry)) {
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

    if (isDir && this.fs.listFiles) {
      // Directory-shaped: recursive copy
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
        this.fs.mkdirp(nodePath.dirname(dest));
        this.fs.writeFile(dest, content);
        this.preserveMode(src, dest);
        if (plugin) this.recordProjection(dest, content);
      }
      // workspaces-o9o.25: drop from the seat copy what the source dropped, only what OpenRig wrote and still unchanged.
      if (plugin) warnings.push(...pruneDroppedPluginFiles({ cwd, targetDir, wanted, owner, ledger: this.projectionLedger, claims: this.pluginCopyClaims, fs: this.fs, clock: systemClock }));
      };
      // The copy, its claims and the prune of a plugin target run as one unit under that target's lock (o9o.25 review r2).
      if (plugin && this.pluginCopyClaims) this.pluginCopyClaims.withTargetLock(targetDir, copy); else copy();
    } else {
      // File-shaped: single file copy (subagents, hooks as YAML files)
      const content = this.fs.readFile(entry.absolutePath);
      const destFile = nodePath.join(targetDir, nodePath.basename(entry.absolutePath));
      if (this.fs.exists(destFile) && hashContent(content) === hashContent(this.fs.readFile(destFile))) {
        this.preserveMode(entry.absolutePath, destFile);
        return true;
      }
      this.fs.writeFile(destFile, content);
      this.preserveMode(entry.absolutePath, destFile);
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

  private pluginAppliesToClaude(entry: ProjectionEntry): boolean {
    const explicit = entry.pluginType ?? "auto";
    if (explicit === "claude") return true;
    if (explicit === "codex") return false;
    // auto: detect via .claude-plugin/plugin.json presence in the source tree
    return this.fs.exists(nodePath.join(entry.absolutePath, ".claude-plugin", "plugin.json"));
  }

  private resolveTargetDir(entry: ProjectionEntry, cwd: string): string | null {
    switch (entry.category) {
      case "skill": return nodePath.join(cwd, ".claude", "skills", entry.effectiveId);
      case "guidance": return null; // handled via merge
      case "subagent": return nodePath.join(cwd, ".claude", "agents");
      case "plugin": return nodePath.join(cwd, ".claude", "plugins", entry.effectiveId);
      case "runtime_resource": return nodePath.join(cwd, ".claude", "extensions", entry.effectiveId);
      default: return null;
    }
  }

  private applyRuntimeResource(entry: ProjectionEntry, cwd: string): boolean {
    switch (entry.resourceType) {
      case "claude_settings_fragment":
        this.mergeJsonFragment(entry.absolutePath, nodePath.join(cwd, ".claude", "settings.local.json"), CLAUDE_SETTINGS_POLICY);
        return true;
      case "claude_mcp_fragment":
        this.mergeJsonFragment(entry.absolutePath, nodePath.join(cwd, ".mcp.json"), CLAUDE_MCP_POLICY);
        return true;
      case "claude_activity_hooks":
        // Handled (no generic .claude/extensions copy): the relay asset is
        // delivered + the settings hooks reconciled by reconcileClaudeActivityHooks
        // off the always-run project() seam, not by per-entry projection.
        return true;
      default:
        return false;
    }
  }

  private mergeJsonFragment(sourcePath: string, targetPath: string, policy: CredentialFilePolicy): void {
    const fragment = this.readJsonObjectStrict(sourcePath);
    // workspaces-o9o.182: judged first and never written through a link. (An existing target that does not parse is still merged as
    // empty, as before.)
    // It has always rewritten the target, changed or not (rewriteUnchanged keeps that).
    this.rewriteClaudeFile(targetPath, policy, (text) => JSON.stringify(mergeJsonObjects(jsonObjectOrEmpty(text), fragment), null, 2), { rewriteUnchanged: true });
  }

  /** workspaces-o9o.182 (CoS ruling (A)): read-modify-write one of Claude's files under its policy (CLAUDE_*_POLICY: a link, a
   *  non-regular file, a second name, another user's file or an oversized one is refused; group/other write is neither refused nor
   *  changed). It is written as a fresh file with its own mode, renamed into place, never through a link. A refusal is THROWN, naming
   *  the file and the fix: every caller already reports a throw (a projection failure, a bootstrap or collector warning). `mutate` gets
   *  the text (null when absent) and returns the new text, or null for no change; the directory is made only for a write. Without the
   *  guarded op (an in-memory fixture), the plain read and write. */
  private rewriteClaudeFile(path: string, policy: CredentialFilePolicy, mutate: (current: string | null) => string | null, options: { rewriteUnchanged?: boolean } = {}): void {
    const writes = (next: string | null, current: string | null): next is string => next !== null && (next !== current || options.rewriteUnchanged === true);
    const change = (current: string | null): string | null => {
      const next = mutate(current);
      if (writes(next, current)) this.fs.mkdirp(nodePath.dirname(path));
      return next;
    };
    if (this.fs.rewriteGuarded) {
      const result = this.fs.rewriteGuarded(path, policy, change, options);
      if (!result.ok) throw new Error(`${result.message}; OpenRig left it as it is`);
      return;
    }
    const current = this.fs.exists(path) ? this.fs.readFile(path) : null;
    const next = change(current);
    if (writes(next, current)) this.fs.writeFile(path, next);
  }

  /**
   * Merge a managed block into the target guidance file. Returns `true` when
   * the merge happened, `false` when intentionally skipped (currently only the
   * `rig-role` case — see comment). Callers propagate the skip signal so
   * ProjectionResult and StartupDeliveryResult report honest counts instead
   * of claiming a merge that never landed.
   */
  private mergeGuidance(targetPath: string, blockId: string, content: string, warnings: string[]): boolean {
    // The `rig-role` managed block is authored per seat but delivered through a
    // projection path that pairs (target-file × spec) without seat correlation,
    // so multiple pod-mates' role bodies collide into one CLAUDE.md. The fix
    // is to route per-seat content through the `send_text` startup path
    // instead, which preserves seat identity. Here we refuse the merge loudly
    // so the collision can't land silently. See ADR-0006.
    if (blockId === "rig-role") {
      console.log(
        `[openrig] skip: effectiveId is rig-role, per-seat delivery via send_text path required (target=${targetPath})`
      );
      return false;
    }
    mergeManagedBlock(this.fs, targetPath, blockId, content, {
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

  private provisionManagedBootstrap(binding: { nodeId?: NodeId; cwd?: string | null | undefined; tmuxSession?: SessionName | null; permissionMode?: NodeBinding["permissionMode"] }): ManagedBootstrapOutcome {
    // OPR.0.4.8.2 agnostic rip-out: provisionRigPermissions (C2) removed — OpenRig no longer
    // authors any config-file permission policy. Trust/onboarding (C3/C4) are neutral plumbing, kept.
    const home = this.fs.homedir ?? (typeof process !== "undefined" ? process.env["HOME"] : undefined);
    // Match launchHarness: an explicit permission mode exports the selected home to the child, so
    // only that home is provisioned.
    const managed = binding.permissionMode !== undefined ? this.claudeManagedLaunch : undefined;
    const cwd = binding.cwd === undefined && managed && binding.nodeId
      ? managed.boundCwd(binding.nodeId) : binding.cwd;
    const statePaths: string[] = [];
    // workspaces-o9o.176 (verify-sec2 round 2): a guard refusal aborts the launch (returned as a delivery failure); any other reason is a
    // non-fatal warning, as before.
    const refusals: { path: string; message: string }[] = [];
    const warnings: string[] = [];
    // A seat's own Claude config home (nodes.claude_config_dir): its launch exports exactly that home on every path,
    // so its trust and onboarding state lives in <home>/.claude.json and nowhere else.
    const seatHome = binding.nodeId ? this.claudeManagedLaunch?.seatConfigDir(binding.nodeId) ?? null : null;
    // workspaces-o9o.176: the state file that lives under the seat's own managed home — that write guards the home against a link too.
    const seatHomeStatePath = seatHome ? nodePath.join(seatHome, ".claude.json") : null;
    if (managed) {
      if (cwd) statePaths.push(managed.configPaths(cwd, seatHome).statePath);
    } else if (seatHome) {
      statePaths.push(nodePath.join(seatHome, ".claude.json"));
    } else {
      if (home) statePaths.push(nodePath.join(home, ".claude.json"));
      // A classic seat types `claude` into its pane's shell, which inherits the tmux server's
      // environment, not the daemon's, so the bootstrap cannot see which home that child reads.
      // When the daemon selects CLAUDE_CONFIG_DIR, provision that home too. This deliberately
      // replaces #565's rule that classic bootstrap writes exactly one file and leaves the
      // selected home untouched: a child that inherits the daemon's selection read neither.
      try {
        const selectedCwd = cwd ?? (binding.nodeId ? this.claudeManagedLaunch?.boundCwd(binding.nodeId) : undefined);
        const selected = selectedCwd ? this.claudeManagedLaunch?.selectedStatePath(selectedCwd) : undefined;
        if (selected && !statePaths.includes(selected)) statePaths.push(selected);
      } catch (err) {
        // Resolving the daemon-selected home failed — not a guard refusal; keep today's non-fatal warning.
        warnings.push((err as Error).message);
      }
    }
    // Each file is merged on its own: unmergeable state in one is preserved and reported,
    // and never stops the other from being provisioned. workspaces-o9o.176: a seat home's own state file guards that home against a
    // symbolic link too (the same rule the Code Mode writer uses); HOME and the daemon-selected home are not a seat's managed dir.
    for (const statePath of statePaths) {
      const outcome = this.provisionClaudeState(statePath, cwd, seatHome !== null && statePath === seatHomeStatePath ? [seatHome] : []);
      if (outcome.ok) continue;
      if (outcome.refused) refusals.push({ path: outcome.path, message: outcome.message });
      else warnings.push(outcome.message);
    }
    return { refusals, warnings };
  }

  /** workspaces-vj3vg: seed OpenRig's global skills into the seat's OWN Claude home (nodes.claude_config_dir). A seat without one
   *  runs on the daemon's selected or default home, which daemon start seeds. The seeding keeps its own guards (a link on the way is
   *  refused, a copy in a repo work tree, a link or an unversioned folder is left alone) and never stops the launch. */
  private provisionGlobalSkillSeeds(binding: { nodeId?: NodeId | undefined }): string[] {
    const seed = this.seedGlobalSkills;
    if (!seed || !binding.nodeId) return [];
    let seatHome: string | null = null;
    try {
      seatHome = this.claudeManagedLaunch?.seatConfigDir(binding.nodeId) ?? null;
      return seatHome ? seed(seatHome) : [];
    } catch (err) {
      return [`global skills: not seeded into ${seatHome ?? "the seat's own Claude home"}: ${(err as Error).message}`];
    }
  }

  /** workspaces-o9o.123: record Code Mode's one-time answer in the seat's OWN Claude home (nodes.claude_config_dir) where it is absent.
   *  verify-sec2's review and the CoS's acceptance bound it:
   *  - never the daemon's default or selected home (one the spec author did not choose for the seat; a seat home shared on purpose
   *    is fine, CoS ruling): no per-seat home means nothing is written (spec validation refuses that declaration; a home
   *    cleared later lands here);
   *  - never through a link: the home and its .claude.json are checked with lstat, and the guarded atomic rewrite does not follow one,
   *    so a link swapped in after the check is refused too; a file system that offers neither is refused;
   *  - only ABSENT keys (codeModeAnswerPlan): a present answer that is not true is kept, and said so.
   *  Every field other than the keys is kept, an answered file is not rewritten (running Claude processes write it too), and nothing
   *  here stops the launch. Returns what it did not do, as warnings naming the file and key, for the launch result. */
  private provisionCodeModeAccepted(binding: { nodeId?: NodeId | undefined }): string[] {
    const seatHome = binding.nodeId ? this.claudeManagedLaunch?.seatConfigDir(binding.nodeId) ?? null : null;
    if (!seatHome) {
      return ["code_mode: this seat has no claude_config_dir of its own, so Code Mode's one-time answer was not written (the launch may stop at the picker); OpenRig writes it only into a seat's own Claude home"];
    }
    const statePath = nodePath.join(seatHome, ".claude.json");
    // workspaces-o9o.176: the same symlink-safe write rule as the bootstrap, shared. Only ABSENT keys are written; a present answer that
    // is not true is kept, with a warning. The seat home and the file are both refused if they are links.
    // Code Mode's answer is non-fatal by design: a guard refusal or any other reason is returned as a warning and the launch proceeds
    // (it may stop at the picker). Only the trust bootstrap turns a refusal into a launch-aborting failure.
    const outcome = writeGuardedClaudeState(this.guardedStateFs(), statePath, {
      subject: "Code Mode's one-time answer",
      prefix: "code_mode: ",
      guardDirs: [seatHome],
      mutate: (state) => {
        const plan = codeModeAnswerPlan(state);
        if (plan.kind === "answered") return { changed: false };
        if (plan.kind === "declined") {
          return { changed: false, warning: `code_mode: ${statePath} already answers ${plan.keys.map((key) => `${key}=${JSON.stringify(state[key])}`).join(", ")}; kept as it is, so the launch may stop at Code Mode's picker` };
        }
        for (const key of plan.keys) state[key] = true;
        return { changed: true };
      },
    });
    return outcome.ok ? [] : [outcome.message];
  }

  /** The seat-state writer's view of this adapter's file system: lstat and the guarded atomic rewrite. */
  private guardedStateFs(): GuardedStateFs {
    return {
      mkdirp: (path) => { this.fs.mkdirp(path); },
      ...(this.fs.lstat ? { lstat: this.fs.lstat.bind(this.fs) } : {}),
      ...(this.fs.rewriteGuarded ? { rewriteGuarded: this.fs.rewriteGuarded.bind(this.fs) } : {}),
    };
  }

  /** Write the seat's onboarding and trust state, preserving every existing field, through the one symlink-safe rule (o9o.176): the
   *  file is never written through a link, and a seat's own home (guardDirs) is refused if it is a link. Returns the structured outcome;
   *  the bootstrap turns a guard refusal into a launch-aborting delivery failure and keeps any other reason as a warning. */
  private provisionClaudeState(statePath: string, cwd: string | null | undefined, guardDirs: readonly string[]): GuardedStateOutcome {
    return writeGuardedClaudeState(this.guardedStateFs(), statePath, {
      subject: "the Claude onboarding and trust state",
      guardDirs,
      // Running Claude processes read and write this file, so it is rewritten only when a flag is missing: an already-provisioned file
      // (every relaunch, resume and post-launch delivery) is left alone. Malformed sub-objects throw; the writer returns that as a warning.
      mutate: (state) => {
        let changed = false;
        if (cwd) {
          const projects = this.readJsonObjectField(state, "projects");
          if (Object.hasOwn(state, "projects") && projects !== state["projects"]) throw new Error("Claude bootstrap projects must be a JSON object; existing state preserved.");
          for (const trustKey of this.workspaceTrustKeys(cwd)) {
            const projectState = this.readJsonObjectField(projects, trustKey);
            if (Object.hasOwn(projects, trustKey) && projectState !== projects[trustKey]) throw new Error("Claude bootstrap project state must be a JSON object; existing state preserved.");
            if (projectState["hasTrustDialogAccepted"] === true) continue;
            projectState["hasTrustDialogAccepted"] = true;
            projects[trustKey] = projectState;
            changed = true;
          }
          state["projects"] = projects;
        }
        if (state["hasCompletedOnboarding"] !== true) {
          state["hasCompletedOnboarding"] = true;
          changed = true;
        }
        return { changed };
      },
    });
  }

  // OPR.0.4.8.2 agnostic rip-out: the CONVENIENCE_BASELINE (global `Bash(rig:*)` allow) and its
  // provisionRigPermissions writer (assessment row C2 — wrote into ~/.claude/settings.json with an
  // `_openrig_provenance` marker) are DELETED. OpenRig no longer authors any config-file permission
  // policy; the harness-native permission surface is the control surface. Existing provenance-marked
  // user files are NOT retro-scrubbed — the new code simply never touches settings.json.

  private workspaceTrustKeys(cwd: string): string[] {
    const keys: Set<string> = new Set([nodePath.resolve(cwd)]);
    try {
      keys.add(fs.realpathSync.native(cwd));
    } catch {
      // Best-effort only — non-existent test paths can still use the resolved input.
    }
    return Array.from(keys);
  }

  private readJsonObjectStrict(path: string): Record<string, unknown> {
    const parsed: unknown = JSON.parse(this.fs.readFile(path));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    throw new Error(`${path} must be a JSON object`);
  }

  private readJsonObjectField(source: Record<string, unknown>, key: string): Record<string, unknown> {
    const value = source[key];
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {};
  }

  // OPR.0.4.8.2 rip-out: readStringArray removed — its only caller was provisionRigPermissions (C2).

  /**
   * Best-effort: provision the OpenRig context collector for managed Claude sessions.
   * Writes a collector script and merges status line config into .claude/settings.local.json.
   * Idempotent: safe to call multiple times (merge preserves existing settings). A user's own
   * status line command (anything but the exact command written below), or a file that does not
   * parse, is left as it is. The collector then never runs for that seat. While a valid sidecar
   * from an earlier collector is retained, context usage (shown as stale once it ages) and Claude
   * resume-token capture keep using it. That sidecar's session id may belong to an earlier Claude
   * session, so capture can record an older session id for such a seat. Once none exists:
   * - context usage reads unknown (`missing_sidecar`);
   * - resume-token capture at adoption or handover is skipped (`missing_sidecar`);
   * - its provider-usage row is an explicit unknown (`no_statusline_cache_yet`) unless an earlier
   *   cache for that seat is retained.
   * The read-modify-write below is not safe against a concurrent writer of the same file.
   */
  private provisionContextCollector(binding: { cwd?: string | null; tmuxSession?: SessionName | null }): void {
    if (!this.stateDir || !this.collectorAssetPath || !binding.cwd) return;
    const contextDir = contextUsageDirectory(this.stateDir);
    const providerUsageDir = providerUsageDirectory(this.stateDir);
    this.fs.mkdirp(contextDir);
    this.fs.mkdirp(providerUsageDir);

    // 1. Copy collector script to project
    const collectorDest = nodePath.join(binding.cwd, ".openrig", "context-collector.cjs");
    this.fs.mkdirp(nodePath.dirname(collectorDest));
    this.fs.copyFile(this.collectorAssetPath, collectorDest);

    // 2. Merge status line config into .claude/settings.local.json
    const settingsPath = nodePath.join(binding.cwd, ".claude", "settings.local.json");
    this.fs.mkdirp(nodePath.dirname(settingsPath));

    // The seat cwd can be a shared repo whose project-local settings other sessions read (#421).
    // Like the activity hooks, never clobber text we cannot parse. An empty file holds no settings
    // and is treated as `{}`. Valid JSON that is not an object (for example `[]`) is still
    // replaced, as before.
    // workspaces-o9o.182: judged first (CLAUDE_SETTINGS_POLICY) and never written through a link.
    const collectorCmd = `node ${shellQuote(collectorDest)} ${shellQuote(contextDir)} ${shellQuote(providerUsageDir)}`;
    this.rewriteClaudeFile(settingsPath, CLAUDE_SETTINGS_POLICY, (text) => {
      let existing: Record<string, unknown> = {};
      if (text !== null && text.trim() !== "") {
        let parsed: unknown;
        try { parsed = JSON.parse(text); } catch { return null; }
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) existing = parsed as Record<string, unknown>;
      }
      const statusLine = typeof existing["statusLine"] === "object" && existing["statusLine"] !== null
        ? existing["statusLine"] as Record<string, unknown> : {};
      // A user's own status line command wins; only OpenRig's collector command is installed or refreshed.
      // If this command's shape changes, keep the old shape recognised in isOwnedCollectorCommand, or
      // seats holding it will never be refreshed.
      const current = statusLine["command"];
      if (typeof current === "string" && current.trim() !== "" && current !== collectorCmd && !isOwnedCollectorCommand(current)) return null;
      existing["statusLine"] = { ...statusLine, type: "command", command: collectorCmd };
      return JSON.stringify(existing, null, 2);
    }, { rewriteUnchanged: true });  // it has always rewritten the file on every provision, changed or not
  }

  /**
   * Reconcile the OpenRig-managed activity-relay hooks in `.claude/settings.local.json`
   * to the desired `enabled` state, driven ONCE from the always-run `project()` seam.
   *
   * ENABLE (only when the relay SOURCE is readable): deliver `activity-relay.cjs` →
   * the configured instance state directory (mode preserved, 0755 from the source asset) and upsert
   * the owned command for each relay event DERIVED from the canonical claude.json manifest
   * (compaction hooks excluded). If the source is missing, deliver NOTHING (no dangling
   * commands) and report `sourceMissing` so the caller can surface a warning + not claim
   * projection. DISABLE: strip owned entries and prune emptied containers.
   *
   * Ownership is the EXACT `node <quoted relay path>` command shape, so a stale/changed
   * absolute prefix is replaced (never duplicated) while a user command that merely CONTAINS
   * the path is preserved. Fail-closed: a settings file we cannot parse is left byte-for-byte
   * untouched. Not `mergeJsonFragment` (additive union-by-key can't strip on disable).
   */
  private reconcileClaudeActivityHooks(cwd: string, enabled: boolean): ActivityHookOutcome {
    const relayDest = claudeActivityRelayPath(this.stateDir ?? getOpenRigHome());
    const settingsPath = nodePath.join(cwd, ".claude", "settings.local.json");

    // PREVALIDATE BEFORE ANY MUTATION using the SHARED delivery validation (same gate
    // preflight uses — one parser, no drift). Enable is deliverable ONLY when BOTH the relay
    // source AND a nonempty canonical event set resolve. If enable is requested but not
    // deliverable (missing relay, or a missing/malformed/zero-relay-event manifest), do
    // NOTHING — no strip, no copy, no write — so existing managed hooks + settings bytes
    // are preserved and the resource is NOT claimed delivered/projected (⇒ warn + skip).
    const delivery = validateClaudeActivityHookDelivery(this.fs, this.activityRelayPath, this.claudeHooksManifestPath);
    // OF-278: a companion script is delivered only when its source sits beside the relay's; otherwise its entries are left out (no dangling command).
    const scriptSource = (script: ClaudeManagedHookScript): string | null =>
      script === "activity-relay.cjs" ? this.activityRelayPath ?? null
        : this.activityRelayPath && this.fs.exists(nodePath.join(nodePath.dirname(this.activityRelayPath), script)) ? nodePath.join(nodePath.dirname(this.activityRelayPath), script) : null;
    const derivedEvents = delivery.events.filter((e) => scriptSource(e.script ?? "activity-relay.cjs") !== null);
    const deliverable = enabled && delivery.deliverable;
    if (enabled && !deliverable) {
      return {
        changed: false, delivered: false,
        sourceMissing: !delivery.relaySourceOk,
        manifestUnavailable: delivery.relaySourceOk && delivery.events.length === 0,
        settingsUnparseable: false,
      };
    }

    // workspaces-o9o.182: the settings file is judged first (CLAUDE_SETTINGS_POLICY) and never written through a link; a refusal is
    // thrown, naming the file and the fix, and project() reports it and claims nothing delivered.
    const rewriteState = { unparseable: false, changed: false };
    this.rewriteClaudeFile(settingsPath, CLAUDE_SETTINGS_POLICY, (text) => {
      // Fail closed: never clobber a settings file we cannot parse — preserve its bytes.
      let settings: Record<string, unknown>;
      if (text !== null) {
        try {
          const parsed: unknown = JSON.parse(text);
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`${settingsPath} must be a JSON object`);
          settings = parsed as Record<string, unknown>;
        } catch { rewriteState.unparseable = true; return null; }
      } else {
        settings = {};
      }

      const hooks = new Map(Object.entries(this.readJsonObjectField(settings, "hooks")));

      // 1. Strip OpenRig-owned relay entries (EXACT node-command shape) from all events;
      //    prune emptied groups + events. User-authored hooks are untouched.
      for (const [event, value] of hooks) {
        const groups = Array.isArray(value) ? value : null;
        if (!groups) continue;
        const keptGroups: unknown[] = [];
        for (const group of groups) {
          if (!isPlainObject(group) || !Array.isArray(group["hooks"])) { keptGroups.push(group); continue; }
          const groupHooks = group["hooks"] as unknown[];
          const keptHooks = groupHooks.filter((h) => !isOwnedRelayCommand(hookCommand(h)));
          if (keptHooks.length !== groupHooks.length) rewriteState.changed = true;
          if (keptHooks.length === 0) continue; // prune emptied group
          keptGroups.push({ ...group, hooks: keptHooks });
        }
        if (keptGroups.length === 0) hooks.delete(event); // prune emptied event
        else hooks.set(event, keptGroups);
      }

      // 2. Deliverable enable: copy the relay asset + upsert the owned entry for each
      //    PREVALIDATED relay event (derived from the canonical manifest above).
      if (deliverable && this.activityRelayPath) {
        this.fs.mkdirp(nodePath.dirname(relayDest));
        const helperSource = nodePath.join(nodePath.dirname(this.activityRelayPath), CREDENTIAL_TRANSPORT_SCRIPT);
        const helperDest = nodePath.join(nodePath.dirname(relayDest), CREDENTIAL_TRANSPORT_SCRIPT);
        if (!this.fs.exists(helperDest) || this.fs.readFile(helperDest) !== this.fs.readFile(helperSource)) this.fs.copyFile(helperSource, helperDest);
        this.preserveMode(helperSource, helperDest);
        // Sibling seats share these scripts. Do not truncate identical bytes while a hook reads one.
        for (const script of CLAUDE_MANAGED_HOOK_SCRIPTS) {
          const source = scriptSource(script);
          if (source === null || !derivedEvents.some((e) => (e.script ?? "activity-relay.cjs") === script)) continue;
          const dest = claudeManagedHookPath(script, this.stateDir ?? getOpenRigHome());
          if (!this.fs.exists(dest) || this.fs.readFile(dest) !== this.fs.readFile(source)) this.fs.copyFile(source, dest);
          this.preserveMode(source, dest);
        }
        for (const { event, timeout, async: background, matcher, script } of derivedEvents) {
          const current = hooks.get(event);
          const groups = Array.isArray(current) ? current : [];
          const hook: Record<string, unknown> = { type: "command", command: `node ${shellQuote(claudeManagedHookPath(script ?? "activity-relay.cjs", this.stateDir ?? getOpenRigHome()))}` };
          if (typeof timeout === "number") hook["timeout"] = timeout;
          if (background) hook["async"] = true;
          groups.push(matcher ? { matcher, hooks: [hook] } : { hooks: [hook] });
          hooks.set(event, groups);
          rewriteState.changed = true;
        }
      }

      // 3. Persist only when something changed (never touch an unchanged / never-managed file).
      if (!rewriteState.changed) return null;
      if (hooks.size > 0) settings["hooks"] = Object.fromEntries(hooks);
      else delete settings["hooks"];
      return JSON.stringify(settings, null, 2);
    });
    if (rewriteState.unparseable) return { changed: false, delivered: false, sourceMissing: false, manifestUnavailable: false, settingsUnparseable: true };
    return { changed: rewriteState.changed, delivered: deliverable, sourceMissing: false, manifestUnavailable: false, settingsUnparseable: false };
  }

}

interface ActivityHookOutcome {
  /** A write happened (owned entries added or stripped). */
  changed: boolean;
  /** Enable succeeded — relay + hooks were actually delivered (stays PROJECTED). */
  delivered: boolean;
  /** Enable requested but the relay source was absent — nothing delivered (⇒ warn + skip). */
  sourceMissing: boolean;
  /** Enable requested, relay present, but the canonical manifest was missing/malformed/
   *  yielded zero relay events — nothing delivered, existing managed hooks preserved (⇒ warn + skip). */
  manifestUnavailable: boolean;
  /** Fail-closed: an unparseable settings file was preserved untouched. */
  settingsUnparseable: boolean;
}

// OpenRig-owned relay path suffix. Ownership is the EXACT `node <arg>` command whose single
// argument ends with this path — a changed prefix still matches (replace, not duplicate); a
// user command that merely contains the path (echo, or node with extra args) does NOT.
const CLAUDE_QUESTION_WAIT_RELATIVE_PATH = CLAUDE_ACTIVITY_RELAY_RELATIVE_PATH.replace(/activity-relay\.cjs$/, "question-wait.cjs");
const LEGACY_OWNED_RELAY_SUFFIX = "/.openrig/hooks/scripts/activity-relay.cjs";

function hookCommand(hook: unknown): string | undefined {
  return isPlainObject(hook) && typeof hook["command"] === "string" ? hook["command"] : undefined;
}

// OpenRig-owned collectors use canonical POSIX-quoted paths. Recognise older unquoted
// three/four-token commands too, but preserve commands composed with shell operators or
// extra arguments. Old unquoted paths containing spaces cannot be identified unambiguously.
const OWNED_COLLECTOR_SUFFIX = nodePath.sep + nodePath.join(".openrig", "context-collector.cjs");

function isOwnedCollectorCommand(cmd: string): boolean {
  if (/[\r\n]/.test(cmd)) return false;
  const quoted = /^node ('(?:[^']|'"'"')*') ('(?:[^']|'"'"')*')(?: ('(?:[^']|'"'"')*'))?$/.exec(cmd.trim());
  if (quoted) {
    const tokens = (quoted.slice(1) as (string | undefined)[]).filter((token): token is string => token !== undefined);
    const decoded = tokens.map(unquoteSingleShellToken);
    if (decoded.some((value, index) => value === null || shellQuote(value) !== tokens[index])) return false;
    const [firstDecoded] = decoded;
    return firstDecoded?.endsWith(OWNED_COLLECTOR_SUFFIX) ?? false;
  }
  const tokens = cmd.trim().split(/\s+/);
  const [cmdName, scriptToken] = tokens;
  if ((tokens.length !== 3 && tokens.length !== 4) || cmdName !== "node" || scriptToken === undefined) return false;
  if (tokens.some((token) => /[;&|<>`$()'"\\]/.test(token))) return false;
  return scriptToken.endsWith(OWNED_COLLECTOR_SUFFIX);
}

function isOwnedRelayCommand(cmd: string | undefined): boolean {
  if (!cmd) return false;
  const m = /^node\s+(.+)$/.exec(cmd.trim());
  const arg = m?.[1];
  if (arg === undefined) return false;
  const decoded = unquoteSingleShellToken(arg);
  if (decoded === null) return false;
  // Canonical ONE-TOKEN round-trip: the argument must be EXACTLY one shellQuote token — re-encoding
  // the decoded path must reproduce the argument VERBATIM. This is the ownership test's core: the
  // command is `node ${shellQuote(relayDest)}`, so any owned entry re-encodes to itself (including
  // an apostrophe cwd O'Brien via the '"'"' escape). It REJECTS a user command whose multiple quoted
  // args merely concatenate to text ending in the relay suffix (e.g. `node 'x' '<relay>'`), which
  // must never be recognised as owned and deleted.
  if (shellQuote(decoded) !== arg) return false;
  return decoded.endsWith(LEGACY_OWNED_RELAY_SUFFIX)
    || decoded.endsWith(`/${CLAUDE_ACTIVITY_RELAY_RELATIVE_PATH}`)
    || decoded.endsWith(`/${CLAUDE_QUESTION_WAIT_RELATIVE_PATH}`);
}

/** Decode ONE POSIX single-quoted shell token as produced by shellQuote (outer `'…'` with an
 *  embedded `'` escaped as `'"'"'`). Returns null when the token is not single-quote wrapped. The
 *  caller re-encodes to confirm the token is canonical/single — this decode alone does not. */
function unquoteSingleShellToken(token: string): string | null {
  if (token.length < 2 || !token.startsWith("'") || !token.endsWith("'")) return null;
  return token.slice(1, -1).split(`'"'"'`).join("'");
}

function hashContent(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function mergeJsonObjects(base: Record<string, unknown>, fragment: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(fragment)) {
    merged[key] = mergeJsonValue(merged[key], value);
  }
  return merged;
}

function mergeJsonValue(base: unknown, fragment: unknown): unknown {
  if (isPlainObject(base) && isPlainObject(fragment)) {
    return mergeJsonObjects(base, fragment);
  }
  if (Array.isArray(base) && Array.isArray(fragment)) {
    return mergeJsonArrays(base, fragment);
  }
  return fragment;
}

function mergeJsonArrays(base: unknown[], fragment: unknown[]): unknown[] {
  const result = [...base];
  const seen = new Set(base.map(stableJsonKey));
  for (const item of fragment) {
    const key = stableJsonKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stableJsonKey(value: unknown): string {
  if (!isPlainObject(value)) return JSON.stringify(value);
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    sorted[key] = value[key];
  }
  return JSON.stringify(sorted);
}

// ── OPR.0.5.5.19 A5 — the Claude self-report rung (r3): sessions/<pid>.json ──
// Claude Code's OWN status registry (since v2.1.139): one JSON file per live process
// under <configDir>/sessions/, carrying {name: <canonical tmux session name>, status:
// busy|idle|shell|waiting, statusUpdatedAt, ...}. Self-reported truth, SELF-DATED
// (statusUpdatedAt) — the research doc's top rung, resolved here by the `name` field
// (OpenRig's canonical session name; no pane-pid plumbing needed on this path).
// UNDOCUMENTED INTERNAL: any read/parse/shape failure returns null — the ladder falls
// to the next rung, NEVER errors (SPEC mini-req 2a).

export interface ClaudeSelfReportRead {
  listFiles(dir: string): string[];
  readFile(path: string): string;
}

const defaultSelfReportRead: ClaudeSelfReportRead = {
  listFiles: (dir) => fs.readdirSync(dir),
  readFile: (p) => fs.readFileSync(p, "utf8"),
};

/** Read the freshest self-report for `sessionName` as ladder evidence, or null.
 *  Mapping: busy→working; idle→idle-at-prompt; shell→idle-at-prompt (turn over, a
 *  background shell lives — the omnigent-proven mapping); waiting→needs-input (a dialog
 *  owns input; Claude's internal `waiting` ≠ omnigent's — the collision both codebases
 *  warn about, kept OUT of the activity enum). */
export function readClaudeSelfReportEvidence(input: {
  sessionsDir: string;
  sessionName: string;
  seatNodeId: NodeId;
  read?: ClaudeSelfReportRead;
}): import("../domain/activity-taxonomy.js").ActivityEvidence | null {
  const read = input.read ?? defaultSelfReportRead;
  try {
    let best: { status: string; statusUpdatedAt: number } | null = null;
    for (const file of read.listFiles(input.sessionsDir)) {
      if (!file.endsWith(".json")) continue;
      let record: { name?: unknown; status?: unknown; statusUpdatedAt?: unknown };
      try {
        record = JSON.parse(read.readFile(nodePath.join(input.sessionsDir, file))) as typeof record;
      } catch {
        continue; // one malformed file never breaks the rung
      }
      if (record.name !== input.sessionName) continue;
      if (typeof record.status !== "string" || typeof record.statusUpdatedAt !== "number") continue;
      if (!best || record.statusUpdatedAt > best.statusUpdatedAt) {
        best = { status: record.status, statusUpdatedAt: record.statusUpdatedAt };
      }
    }
    if (!best) return null;
    const base = {
      seatNodeId: input.seatNodeId,
      sessionName: input.sessionName,
      rung: "self-report" as const,
      sourceId: "claude:pid-json",
      seq: best.statusUpdatedAt, // self-dated monotonic
      observedAt: new Date(best.statusUpdatedAt).toISOString(),
    };
    switch (best.status) {
      case "busy":
        return { ...base, activity: "working" };
      case "idle":
      case "shell":
        return { ...base, activity: "idle-at-prompt" };
      case "waiting":
        return { ...base, needsInput: { count: 1, reason: "dialog owns input" } };
      default:
        return null; // unknown vocabulary — undocumented internal, never guess
    }
  } catch {
    return null; // unreadable dir ⇒ fall down the ladder
  }
}
