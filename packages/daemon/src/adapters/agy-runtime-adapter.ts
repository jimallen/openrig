// Antigravity CLI (`agy`) runtime adapter — native interactive TUI in tmux with
// `--add-dir` per-seat isolation (`AGENTS.md`, `.agents/skills`, `.agents/hooks.json`)
// and session-only `--settings` (never mutates the operator's global settings or repo worktree).

import { createHash, randomUUID } from "node:crypto";
import nodePath from "node:path";
import type { TmuxAdapter } from "./tmux.js";
import type { SeatLaunchEnvironment } from "../domain/seat-launch-environment.js";
import type {
  RuntimeAdapter, NodeBinding, ResolvedStartupFile,
  InstalledResource, ProjectionResult, StartupDeliveryResult, ReadinessResult,
  HarnessLaunchResult, ForkSource, PaneComposerFrame,
  FreshLaunchPreflightResult, FreshLaunchPreflightTarget,
} from "../domain/runtime-adapter.js";
import { NO_STARTUP_SEND, resolveConcreteHint } from "../domain/runtime-adapter.js";
import type { ProjectionPlan, ProjectionEntry } from "../domain/projection-planner.js";
import { validateResumeToken } from "../domain/resume-token-validation.js";
import { mergeManagedBlock } from "../domain/managed-blocks.js";
import { PANE_TAIL_NOT_STORED, paneTailQuote } from "../domain/launch-failure-report.js";
import { classifyLaunchFailurePane, formatLaunchFailureDiagnosis } from "../domain/launch-failure-classification.js";
import { isShellForeground } from "../domain/shell-classifier.js";
import { classifyAgyReadinessTimeout, classifyAgyShellExit } from "../domain/provider/agy/agy-pane-patterns.js";
import { captureLaunchOutput } from "../domain/terminal/launch-output.js";
import { UNAVAILABLE_WORKSPACE_REPOSITORY, type WorkspaceRepository } from "../domain/workspace-repository.js";
import type { NodeId } from "../domain/node-id.js";
import type { GuardedReadOps } from "../domain/credential-file.js";
import type { SessionName } from "../domain/session-name.js";
import type { RigSkillSourcesResolution } from "../domain/rig-skill-sources.js";
import type { AgyExplicitSkillSourceResolver } from "./agy-skill-source-lookup.js";
import { readPersonaStartupFile } from "./persona-startup-read.js";
import { nodeGeneratedFileHygieneFiles } from "./node-generated-file-hygiene-files.js";
import { nodeMonotonicClock } from "./node-monotonic-clock.js";
import { yoloEnabled } from "./yolo-mode.js";
import {
  AGY_RUNTIME, agySeatPaths, buildAgyCommand, buildAgyHooksJson, buildAgyLaunchState,
  buildAgySettingsJson, buildPendingAgyStatusState, checkAgyAmbientIsolationFences, classifyAgyPaneAttention,
  copyAgyConversationIntoSeatHome, ensureConfinedDir,
  isAgyMissingConversationPane, isAgyPaneReady, isAgyStatusBound, parseAgyLaunchState,
  parseAgyPaneComposer, parseAgyStatusState, preflightAgyExplicitSkills, preflightAgyPerSeatHome,
  prepareAgyLeanSeatManifests, prepareAgyPerSeatHome, projectAgyCodeModeMcpConfig, projectAgyExplicitSkills,
  resolveAgyPosture, stripShadowingCwdAgentsManagedBlocks, writeConfinedFile,
  type AgyConfinementFsOps, type AgyLaunchState, type AgyStatusState,
} from "./agy-protocol.js";
import { agyPerSeatHomePaths, isAgyPerSeatHomeActive, type AgyExplicitSkillSource } from "../domain/provider/agy/agy-seat-home.js";
import {
  resolveAgyPreToolUseGuardForLaunch,
  type AgyPreToolUseGuardBinaryProbe,
  type AgyPreToolUseGuardForbiddenRoot,
  type AgyPreToolUseGuardResolution,
  type AgyPreToolUseGuardSetting,
} from "../domain/provider/agy/agy-pre-tool-use-guard.js";
import { nodeAgyPreToolUseGuardBinaryProbe } from "./node-agy-pre-tool-use-guard-probe.js";
import { resolveCodeModeMcpServerPath } from "./code-mode-executor.js";
import type { Clock } from "../domain/time-values.js";

export interface AgyAdapterFsOps extends AgyConfinementFsOps {
  readFile(path: string): string;
  readFileBytes?(path: string): Buffer;
  readPersonaRole?(path: string): { content: string; raw: Uint8Array; realPath: string };
  readdir?(dirPath: string): string[];
  listFiles?(dirPath: string): string[];
  removeFile?(path: string): void;
  removeEmptyDir?(path: string): boolean;
  realpath?(path: string): string;
  statMode?(path: string): number;
  chmod?(path: string, mode: number): void;
  guardedRead?: GuardedReadOps;
}

export type AgyTmuxSurface = Pick<TmuxAdapter, "sendShellCommand" | "hasSession" | "getPaneCommand" | "capturePaneContent"> & Partial<Pick<TmuxAdapter, "launchAnchor">>;

export interface AgyRuntimeAdapterDeps {
  tmux: AgyTmuxSurface;
  seatLaunchEnvironment?: SeatLaunchEnvironment;
  fsOps: AgyAdapterFsOps;
  /** Root under which every agy seat gets its isolated state dir (<OPENRIG_HOME>/state/agy). */
  stateRoot: string;
  /** Absolute path to packages/daemon/assets/agy-status-hook.mjs. */
  statusHookPath: string;
  /** Absolute path to packages/daemon/assets/agy-pre-tool-use-guard.mjs. */
  preToolUseGuardBridgePath?: string;
  /** Operator-configured PreToolUse guard argv (`runtime.agy.pre_tool_use_guard`), read fresh per launch/preflight. */
  preToolUseGuard?: AgyPreToolUseGuardSetting | (() => AgyPreToolUseGuardSetting);
  /** Outbound executable/file probe for verifying the configured guard binary before launch (defaults to Node fs). */
  preToolUseGuardProbe?: AgyPreToolUseGuardBinaryProbe;
  /** Operator's `~/.gemini/config` directory, scanned read-only at launch so ambient personal
   *  skills/plugins/rules/agents/MCP servers are excluded from lean rig seats. */
  operatorGeminiConfigDir?: string;
  /** Daemon/operator HOME directory used as the read-only source for per-seat auth seeds and 2A resume copy-in. */
  daemonHome?: string;
  /** Daemon's original XDG_CONFIG_HOME (if set), restored inside child shells by restore-child-home.sh. */
  daemonXdgConfigHome?: string | undefined;
  /** Platform override for tests (defaults to process.platform; per-seat HOME is linux-only until darwin is verified). */
  platform?: string;
  /** Per-seat HOME toggle (defaults to true on supported platforms since workspaces-dlno.5; pass false to opt out). */
  perSeatHome?: boolean;
  /** Explicit Option 3B opt-in skill sources projected into `<seatDir>/workspace/.agents/skills/` (never ambient `~/.gemini/config/skills/`). */
  explicitSkillSources?: readonly AgyExplicitSkillSource[] | AgyExplicitSkillSourceResolver;
  /** Optional node executable override for hook commands (defaults to process.execPath). */
  nodeExecPath?: string;
  /** Optional agy binary override (tests inject; defaults to `agy`). */
  binary?: string;
  sleep?: (ms: number) => Promise<void>;
  newLaunchId?: () => string;
  clock: Clock;
  workspaceRepository?: WorkspaceRepository;
  /** Readiness poll configuration (tests inject short windows). */
  readinessPollMs?: number;
  readinessAttempts?: number;
  /** True when another active non-agy seat (e.g. Codex/Pi in legacy mode) owns `<cwd>/AGENTS.md`. */
  isSharedCwdAgents?: (cwdAgentsPath: string, sessionName: SessionName) => boolean;
}

export class AgyRuntimeAdapter implements RuntimeAdapter {
  readonly runtime: typeof AGY_RUNTIME = AGY_RUNTIME;
  private tmux: AgyTmuxSurface;
  private seatLaunchEnvironment: SeatLaunchEnvironment | undefined;
  private fs: AgyAdapterFsOps;
  private stateRoot: string;
  private statusHookPath: string;
  private preToolUseGuardBridgePath: string | undefined;
  private preToolUseGuard: AgyPreToolUseGuardSetting | (() => AgyPreToolUseGuardSetting) | undefined;
  private preToolUseGuardProbe: AgyPreToolUseGuardBinaryProbe;
  private operatorGeminiConfigDir: string | undefined;
  private daemonHome: string | undefined;
  private daemonXdgConfigHome: string | undefined;
  private platform: string;
  private perSeatHome: boolean | undefined;
  private explicitSkillSources: readonly AgyExplicitSkillSource[] | AgyExplicitSkillSourceResolver | undefined;
  private nodeExecPath: string;
  private binary: string | undefined;
  private sleep: (ms: number) => Promise<void>;
  private newLaunchId: () => string;
  private clock: Clock;
  private readonly workspaceRepository: WorkspaceRepository;
  private readinessPollMs: number;
  private readinessAttempts: number;
  private isSharedCwdAgents: ((cwdAgentsPath: string, sessionName: SessionName) => boolean) | undefined;

  constructor(deps: AgyRuntimeAdapterDeps) {
    this.tmux = deps.tmux;
    this.seatLaunchEnvironment = deps.seatLaunchEnvironment;
    this.fs = deps.fsOps;
    this.stateRoot = deps.stateRoot;
    this.statusHookPath = deps.statusHookPath;
    this.preToolUseGuardBridgePath = deps.preToolUseGuardBridgePath;
    this.preToolUseGuard = deps.preToolUseGuard;
    this.preToolUseGuardProbe = deps.preToolUseGuardProbe ?? nodeAgyPreToolUseGuardBinaryProbe;
    this.operatorGeminiConfigDir = deps.operatorGeminiConfigDir;
    this.daemonHome = deps.daemonHome;
    this.daemonXdgConfigHome = deps.daemonXdgConfigHome;
    this.platform = deps.platform ?? process.platform;
    this.perSeatHome = deps.perSeatHome;
    this.explicitSkillSources = deps.explicitSkillSources;
    this.nodeExecPath = deps.nodeExecPath ?? process.execPath;
    this.binary = deps.binary;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.newLaunchId = deps.newLaunchId ?? (() => randomUUID());
    this.clock = deps.clock;
    this.workspaceRepository = deps.workspaceRepository ?? UNAVAILABLE_WORKSPACE_REPOSITORY;
    this.readinessPollMs = deps.readinessPollMs ?? 250;
    this.readinessAttempts = deps.readinessAttempts ?? 60;
    this.isSharedCwdAgents = deps.isSharedCwdAgents;
  }

  /** Parse the Antigravity CLI framed `>` composer from a pane capture (null when absent). */
  parsePaneComposer(paneContent: string): PaneComposerFrame | null {
    return parseAgyPaneComposer(paneContent);
  }

  /** Read the seat's latest observed Antigravity conversation ID from its daemon-bound hook status sidecar. */
  readConversationId(sessionName: string): { ok: true; conversationId: string } | { ok: false; reason: string } {
    const { statusPath } = agySeatPaths(this.stateRoot, sessionName);
    const rawState = this.readStatusState(sessionName);
    if (rawState === null && this.fs.exists(statusPath)) {
      return { ok: false, reason: "parse_error" };
    }
    const bound = this.readBoundStatusState(sessionName);
    if (!bound?.conversationId) return { ok: false, reason: "missing_sidecar" };
    return { ok: true, conversationId: bound.conversationId };
  }

  /** Read the seat's latest observed Antigravity transcript path from its daemon-bound hook status sidecar. */
  readTranscriptPath(sessionName: string): string | null {
    return this.readBoundStatusState(sessionName)?.transcriptPath ?? null;
  }

  listInstalled(binding: NodeBinding): Promise<InstalledResource[]> {
    const results: InstalledResource[] = [];
    const sessionName = binding.tmuxSession;
    if (!sessionName) return Promise.resolve(results);
    const { skillsDir } = agySeatPaths(this.stateRoot, sessionName);
    if (this.fs.exists(skillsDir) && this.fs.listFiles) {
      for (const file of this.fs.listFiles(skillsDir)) {
        results.push({ effectiveId: file, category: "skill", installedPath: nodePath.join(skillsDir, file) });
      }
    }
    return Promise.resolve(results);
  }

  /** Conflict detection inspects this seat's isolated `--add-dir` copy, never a sibling runtime's copy. */
  skillTargetPath(tmuxSession: SessionName | null, effectiveId: string): string | null {
    if (!tmuxSession) return null;
    return nodePath.join(agySeatPaths(this.stateRoot, tmuxSession).skillsDir, effectiveId, "SKILL.md");
  }

  project(plan: ProjectionPlan, binding: NodeBinding): Promise<ProjectionResult> {
    const projected: string[] = [];
    const warnings: string[] = [];
    const skipped: string[] = [];
    const failed: { effectiveId: string; error: string }[] = [];

    this.cleanShadowingCwdGuidance(binding, warnings);

    for (const entry of plan.entries) {
      const directorySkill = entry.category === "skill"
        && this.fs.exists(nodePath.join(entry.absolutePath, "SKILL.md"));
      if (entry.classification === "no_op" && !directorySkill) {
        skipped.push(entry.effectiveId);
        continue;
      }
      try {
        if (this.projectEntry(entry, binding, warnings)) {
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

  async deliverStartup(
    files: ResolvedStartupFile[],
    binding: NodeBinding,
    sendInteractiveText?: (text: string, file: ResolvedStartupFile) => Promise<void>,
  ): Promise<StartupDeliveryResult> {
    const warnings: string[] = [];
    let delivered = 0;
    const failed: { path: string; error: string }[] = [];
    const deliveredFiles: NonNullable<StartupDeliveryResult["deliveredFiles"]> = [];
    const deliveredRoleFiles: string[] = [];

    this.cleanShadowingCwdGuidance(binding, warnings);

    for (const file of files) {
      try {
        const { content, raw, realPath } = readPersonaStartupFile(file, this.fs);
        const hint = file.deliveryHint === "auto" ? resolveConcreteHint(file.path, content) : file.deliveryHint;

        switch (hint) {
          case "guidance_merge": {
            const targetPath = this.resolveGuidancePath(binding);
            const merged = this.mergeGuidance(targetPath, file.path, content, warnings);
            if (!merged) continue;
            break;
          }
          case "skill_install": {
            if (!binding.tmuxSession) throw new Error("No tmux session bound — cannot resolve the agy seat state dir");
            const { skillsDir } = agySeatPaths(this.stateRoot, binding.tmuxSession);
            const targetDir = nodePath.join(skillsDir, nodePath.basename(nodePath.dirname(file.absolutePath)));
            ensureConfinedDir(this.fs, this.stateRoot, targetDir);
            writeConfinedFile(this.fs, this.stateRoot, nodePath.join(targetDir, nodePath.basename(file.path)), content);
            break;
          }
          case "send_text": {
            if (binding.tmuxSession) {
              if (!sendInteractiveText) throw new Error(NO_STARTUP_SEND);
              await sendInteractiveText(content, file);
            }
            break;
          }
        }
        delivered += 1;
        if (file.orientation === "role" && (hint !== "send_text" || binding.tmuxSession)) {
          deliveredRoleFiles.push(file.absolutePath);
          try {
            if (raw && realPath) {
              deliveredFiles.push({
                absolutePath: file.absolutePath,
                realPath,
                digest: createHash("sha256").update(raw).digest("hex"),
              });
            }
          } catch (error) {
            console.error(`[openrig] persona digest unavailable: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      } catch (err) {
        if (file.required) {
          failed.push({ path: file.path, error: (err as Error).message });
        }
      }
    }

    return {
      delivered,
      failed,
      deliveredRoleFiles,
      ...(deliveredFiles.length ? { deliveredFiles } : {}),
      ...(warnings.length ? { warnings } : {}),
    };
  }

  private resolveExplicitSkillSources(sessionName?: SessionName, nodeId?: NodeId): RigSkillSourcesResolution {
    if (!this.explicitSkillSources) return { ok: true, sources: [] };
    if (typeof this.explicitSkillSources === "function") {
      if (!sessionName) return { ok: true, sources: [] };
      const res = this.explicitSkillSources(sessionName, nodeId);
      return Array.isArray(res) ? { ok: true, sources: res } : res as RigSkillSourcesResolution;
    }
    return { ok: true, sources: this.explicitSkillSources };
  }

  private resolvePreToolUseGuard(opts: {
    seat?: ReturnType<typeof agySeatPaths> | null;
    seatHome?: string | undefined;
    seatCwd?: string | undefined;
  }): AgyPreToolUseGuardResolution {
    if (!this.preToolUseGuard) return { ok: true, guard: null };
    let setting: AgyPreToolUseGuardSetting;
    try {
      setting = typeof this.preToolUseGuard === "function" ? this.preToolUseGuard() : this.preToolUseGuard;
    } catch (err) {
      return {
        ok: false,
        error: `agy PreToolUse guard configuration read failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const forbiddenRoots: AgyPreToolUseGuardForbiddenRoot[] = [
      { label: "agy state root", path: this.stateRoot },
    ];
    if (opts.seat) {
      forbiddenRoots.push(
        { label: "seat directory", path: opts.seat.seatDir },
        { label: "seat workspace", path: opts.seat.workspaceDir },
        { label: "per-seat home", path: nodePath.join(opts.seat.seatDir, "home") },
      );
    }
    if (opts.seatCwd) {
      forbiddenRoots.push({ label: "seat cwd", path: opts.seatCwd });
    }
    return resolveAgyPreToolUseGuardForLaunch({
      setting,
      bridgeScriptPath: this.preToolUseGuardBridgePath,
      probe: this.preToolUseGuardProbe,
      seatHome: opts.seatHome,
      daemonHome: this.daemonHome,
      forbiddenRoots,
    });
  }

  /** Read-only occupant-independent preflight checked BEFORE `rig seat launch --fresh --stop` stops a live occupant
   *  (workspaces-q0o2 + workspaces-2j5m + workspaces-dlno.5). Checks per-seat HOME seed/target symlink confinement
   *  when active, ambient isolation fences when inactive, and explicit Option 3B skill-source confinement. */
  preflightFreshLaunch(
    target?: FreshLaunchPreflightTarget,
    opts?: { name: SessionName },
  ): FreshLaunchPreflightResult {
    const perSeatHomeActive = isAgyPerSeatHomeActive({
      perSeatHome: this.perSeatHome,
      platform: this.platform,
      daemonHome: this.daemonHome,
    });
    const sessionName = target?.tmuxSession ?? opts?.name;
    let seat: ReturnType<typeof agySeatPaths> | null = null;
    if (sessionName) {
      try {
        seat = agySeatPaths(this.stateRoot, sessionName);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
    if (perSeatHomeActive) {
      const daemonHome = this.daemonHome;
      if (!daemonHome) {
        throw new Error("perSeatHomeActive requires daemonHome");
      }
      const homeCheck = preflightAgyPerSeatHome(this.fs, this.stateRoot, seat, {
        daemonHome,
      });
      if (!homeCheck.ok) return homeCheck;
    } else {
      const check = checkAgyAmbientIsolationFences(
        this.fs,
        this.operatorGeminiConfigDir,
        "agy lean-seat isolation failed",
        { perSeatHomeActive },
      );
      if (!check.ok) return { ok: false, error: check.error };
    }
    const explicitResolved = this.resolveExplicitSkillSources(sessionName, target?.nodeId);
    if (!explicitResolved.ok) return { ok: false, error: explicitResolved.error };
    // dlno.5 F1: an empty declaration still reconciles at launch, so its preflight (record readable, no withdrawn file a link) runs too.
    const skillCheck = preflightAgyExplicitSkills(this.fs, this.stateRoot, seat, explicitResolved.sources);
    if (!skillCheck.ok) return skillCheck;
    const seatHome = perSeatHomeActive && seat && this.daemonHome
      ? agyPerSeatHomePaths(seat.seatDir, seat.daemonDir, this.daemonHome).homeDir
      : undefined;
    const guardCheck = this.resolvePreToolUseGuard({ seat, seatHome, seatCwd: target?.cwd });
    if (!guardCheck.ok) return { ok: false, error: guardCheck.error };
    return { ok: true };
  }

  async launchHarness(
    binding: NodeBinding,
    opts: { name: SessionName; resumeToken?: string; forkSource?: ForkSource },
  ): Promise<HarnessLaunchResult> {
    if (!binding.tmuxSession) {
      return { ok: false, error: "No tmux session bound — cannot launch the agy harness" };
    }
    if (opts.resumeToken && opts.forkSource) {
      return { ok: false, error: "resumeToken and forkSource are mutually exclusive — pick one" };
    }
    if (opts.forkSource) {
      return { ok: false, error: "agy fork is not supported yet; start a fresh seat or resume an existing conversation ID" };
    }
    if (opts.resumeToken) {
      const validation = validateResumeToken(this.runtime, opts.resumeToken);
      if (!validation.ok) {
        return { ok: false, error: `agy resume: ${validation.error}` };
      }
    }

    const sessionName = binding.tmuxSession;
    const paths = agySeatPaths(this.stateRoot, sessionName);
    const launchId = this.newLaunchId();
    const nowMs = Date.parse(this.clock.now());
    const posture = resolveAgyPosture({
      launchPosture: binding.launchPosture,
      yolo: yoloEnabled(process.env),
      kernelAuthority: binding.kernelAuthority,
      teamPermissionDefault: binding.teamPermissionDefault,
    });

    const perSeatHomeActive = isAgyPerSeatHomeActive({
      perSeatHome: this.perSeatHome,
      platform: this.platform,
      daemonHome: this.daemonHome,
    });
    const seatHome = perSeatHomeActive && this.daemonHome
      ? agyPerSeatHomePaths(paths.seatDir, paths.daemonDir, this.daemonHome).homeDir
      : undefined;
    const guardResolved = this.resolvePreToolUseGuard({ seat: paths, seatHome, seatCwd: binding.cwd });
    if (!guardResolved.ok) {
      return { ok: false, error: guardResolved.error };
    }
    let perSeatHomeEnv: Record<string, string> | undefined;

    try {
      this.cleanShadowingCwdGuidance(binding);
      ensureConfinedDir(this.fs, this.stateRoot, paths.skillsDir);
      ensureConfinedDir(this.fs, this.stateRoot, paths.daemonDir);
      writeConfinedFile(this.fs, this.stateRoot, paths.settingsPath, buildAgySettingsJson(binding.cwd, paths.workspaceDir, posture));
      if (perSeatHomeActive) {
        const daemonHome = this.daemonHome;
        if (!daemonHome) {
          throw new Error("perSeatHomeActive requires daemonHome");
        }
        perSeatHomeEnv = prepareAgyPerSeatHome(this.fs, this.stateRoot, paths, {
          daemonHome,
          daemonXdgConfigHome: this.daemonXdgConfigHome,
        });
        if (opts.resumeToken) {
          copyAgyConversationIntoSeatHome(this.fs, this.stateRoot, paths, {
            daemonHome,
            resumeToken: opts.resumeToken,
          });
        }
      }
      const explicitResolved = this.resolveExplicitSkillSources(sessionName, binding.nodeId);
      if (!explicitResolved.ok) {
        return { ok: false, error: explicitResolved.error };
      }
      if (explicitResolved.warning) {
        console.error(`[openrig] agy skill_sources warning (${sessionName}): ${explicitResolved.warning}`);
      }
      // dlno.5 F1: reconcile on every launch, an empty declaration included, so a withdrawn skill_sources skill leaves the seat.
      projectAgyExplicitSkills(this.fs, this.stateRoot, paths, explicitResolved.sources);
      const leanResult = this.writeLeanSeatManifests(paths, perSeatHomeActive);
      if (!leanResult.ok) {
        return { ok: false, error: leanResult.error };
      }
      projectAgyCodeModeMcpConfig(this.fs, this.stateRoot, paths, {
        codeMode: binding.codeMode,
        nodeBinary: this.nodeExecPath,
        mcpServerPath: resolveCodeModeMcpServerPath(),
        workspaceRoot: binding.cwd,
      });
      writeConfinedFile(
        this.fs,
        this.stateRoot,
        paths.hooksPath,
        buildAgyHooksJson({
          hookScriptPath: this.statusHookPath,
          statusPath: paths.statusPath,
          stateRoot: this.stateRoot,
          launchId,
          sessionName,
          nodeExecPath: this.nodeExecPath,
          preToolUseGuard: guardResolved.guard,
        }),
      );
      writeConfinedFile(
        this.fs,
        this.stateRoot,
        paths.launchPath,
        JSON.stringify(buildAgyLaunchState(launchId, sessionName, nowMs)),
      );
      writeConfinedFile(
        this.fs,
        this.stateRoot,
        paths.statusPath,
        JSON.stringify(buildPendingAgyStatusState(launchId, sessionName, nowMs)),
      );
    } catch (err) {
      return { ok: false, error: `agy state setup failed: ${err instanceof Error ? err.message : String(err)}` };
    }

    const cmd = buildAgyCommand({
      workspaceDir: paths.workspaceDir,
      settingsPath: paths.settingsPath,
      logPath: paths.logPath,
      model: binding.model,
      effort: binding.effort,
      posture,
      resumeToken: opts.resumeToken,
      binary: this.binary,
      perSeatHomeEnv,
    });

    const command = this.seatLaunchEnvironment
      ? await this.seatLaunchEnvironment.command(sessionName, cmd, {
          nodeId: binding.nodeId,
          generation: binding.launchGeneration,
          runtime: this.runtime,
        })
      : cmd;

    let textResult = await this.tmux.sendShellCommand(sessionName, command, undefined, { stageIfLong: true, execInScript: true, asTerminalProgram: true });
    if (!textResult.ok && textResult.code === "launch_path_too_long" && command !== cmd) {
      // workspaces-f286 review: the retry keeps the git hook override when its line fits; the bare command is the last resort.
      const send = (line: string) => this.tmux.sendShellCommand(sessionName, line, undefined, { stageIfLong: true, execInScript: true, asTerminalProgram: true });
      const launchEnvironment = this.seatLaunchEnvironment;
      textResult = launchEnvironment ? await launchEnvironment.retryTooLongLaunch(sessionName, cmd, send) : await send(cmd);
    }
    if (!textResult.ok) {
      return { ok: false, error: `Failed to send agy launch command: ${textResult.message}` };
    }

    const waitResult = await this.waitForReady(sessionName, launchId, !!opts.resumeToken);
    if (!waitResult.ok) return waitResult;

    const observedToken = opts.resumeToken ?? this.readBoundStatusState(sessionName)?.conversationId ?? undefined;
    const validatedToken = observedToken ? validateResumeToken(this.runtime, observedToken) : null;
    return {
      ok: true,
      ...(validatedToken?.ok ? { resumeToken: validatedToken.token, resumeType: "agy_id" } : {}),
    };
  }

  async checkReady(binding: NodeBinding): Promise<ReadinessResult> {
    if (!binding.tmuxSession) {
      return { ready: false, reason: "No tmux session bound" };
    }
    const alive = await this.tmux.hasSession(binding.tmuxSession);
    if (!alive) {
      return { ready: false, reason: "tmux session not responsive" };
    }
    const paneCommand = (await this.tmux.getPaneCommand(binding.tmuxSession)) ?? "";
    const atShell = isShellForeground(paneCommand.trim().toLowerCase());
    if (atShell) {
      return { ready: false, reason: "agy process is not running (pane is back at a shell)", code: "process_exited" };
    }
    const paneContent = await this.joinedPane(binding.tmuxSession);
    const attention = classifyAgyPaneAttention(paneContent);
    if (attention) {
      return { ready: false, reason: attention.reason, code: attention.code };
    }
    const state = this.readBoundStatusState(binding.tmuxSession);
    if (state?.ready || isAgyPaneReady(paneContent)) {
      return { ready: true };
    }
    return { ready: false, reason: "agy TUI has not finished booting yet", code: "awaiting_runtime" };
  }

  // ── internals ──────────────────────────────────────────────────────────────

  /** Write lean-seat exclude manifests into `<seatDir>/workspace/.agents/` and enforce all fail-closed
   *  ambient isolation fences (hooks.json, config.json permission rules, global_workflows, mcp_config.json). */
  private writeLeanSeatManifests(
    paths: ReturnType<typeof agySeatPaths>,
    perSeatHomeActive: boolean,
  ): { ok: true } | { ok: false; error: string } {
    return prepareAgyLeanSeatManifests(
      this.fs,
      this.stateRoot,
      paths,
      this.operatorGeminiConfigDir,
      "agy lean-seat isolation failed",
      { perSeatHomeActive },
    );
  }

  private isConfinedDaemonFile(seatDir: string, daemonDir: string, filePath: string): boolean {
    if (!this.fs.lstat) return true;
    return this.fs.lstat(this.stateRoot) === "directory"
      && this.fs.lstat(seatDir) === "directory"
      && this.fs.lstat(daemonDir) === "directory"
      && this.fs.lstat(filePath) === "file";
  }

  private readLaunchState(sessionName: string): AgyLaunchState | null {
    const { seatDir, daemonDir, launchPath } = agySeatPaths(this.stateRoot, sessionName);
    if (!this.fs.exists(launchPath) || !this.isConfinedDaemonFile(seatDir, daemonDir, launchPath)) return null;
    try {
      return parseAgyLaunchState(this.fs.readFile(launchPath));
    } catch {
      return null;
    }
  }

  private readStatusState(sessionName: string): AgyStatusState | null {
    const { seatDir, daemonDir, statusPath } = agySeatPaths(this.stateRoot, sessionName);
    if (!this.fs.exists(statusPath) || !this.isConfinedDaemonFile(seatDir, daemonDir, statusPath)) return null;
    try {
      return parseAgyStatusState(this.fs.readFile(statusPath));
    } catch {
      return null;
    }
  }

  private readBoundStatusState(sessionName: string): AgyStatusState | null {
    const launch = this.readLaunchState(sessionName);
    const status = this.readStatusState(sessionName);
    if (!isAgyStatusBound(status, launch, sessionName)) return null;
    if (status.pending || !status.ready) return null;
    return status;
  }

  private async waitForReady(
    sessionName: SessionName,
    launchId: string,
    isResume: boolean,
  ): Promise<HarnessLaunchResult> {
    let lastAtShell: boolean | null = null;
    for (let attempt = 0; attempt < this.readinessAttempts; attempt += 1) {
      const state = this.readStatusState(sessionName);
      if (state?.launchId === launchId && state.sessionName === sessionName && state.ready && !state.pending) {
        return { ok: true };
      }

      const paneCommand = await this.tmux.getPaneCommand(sessionName);
      const atShell = isShellForeground((paneCommand ?? "").trim().toLowerCase());
      lastAtShell = paneCommand?.trim() ? atShell : null;
      const paneContent = await this.joinedPane(sessionName);

      if (isResume && isAgyMissingConversationPane(paneContent)) {
        return {
          ok: false,
          error: "agy resume failed: conversation not found",
          recovery: "retry_fresh",
          missingConversation: true,
        };
      }

      const attention = classifyAgyPaneAttention(paneContent);
      if (attention) {
        const tail = paneTailQuote(paneContent);
        return {
          ok: false,
          error: `agy launch blocked (${attention.code}): ${attention.reason}`,
          recovery: "attention_required",
          evidence: attention.reason,
          ...(tail ? { paneTail: tail } : {}),
        };
      }

      if (!atShell && isAgyPaneReady(paneContent)) {
        return { ok: true };
      }

      // If agy exited back to a shell, fail fast with fixed classification and a response-only pane quote.
      const shellExit = atShell && attempt >= 4 ? classifyAgyShellExit(paneContent) : null;
      if (shellExit?.matched) {
        const tail = paneTailQuote(paneContent);
        return {
          ok: false,
          error: `agy launch failed: process exited back to shell${PANE_TAIL_NOT_STORED} [check=process_at_shell]${formatLaunchFailureDiagnosis(shellExit.diagnosis)}`,
          recovery: "attention_required",
          ...(tail ? { paneTail: tail } : {}),
        };
      }

      if (attempt < this.readinessAttempts - 1) await this.sleep(this.readinessPollMs);
    }

    const paneContent = await this.joinedPane(sessionName);
    const classification = classifyAgyReadinessTimeout(paneContent, lastAtShell);
    const diagnosis = classifyLaunchFailurePane("agy", paneContent);
    const tail = paneTailQuote(paneContent);
    return {
      ok: false,
      error: `agy launch: timed out waiting for Antigravity CLI to become ready${PANE_TAIL_NOT_STORED} [${classification}]${formatLaunchFailureDiagnosis(diagnosis)}`,
      recovery: "attention_required",
      ...(tail ? { paneTail: tail } : {}),
    };
  }

  private async joinedPane(sessionName: SessionName): Promise<string> {
    return (await captureLaunchOutput(this.tmux, sessionName, 40, { joinWrappedLines: true })) ?? "";
  }

  private cleanShadowingCwdGuidance(binding: NodeBinding, warnings?: string[]): void {
    if (!binding.tmuxSession) return;
    const sessionName = binding.tmuxSession;
    const { agentsMdPath } = agySeatPaths(this.stateRoot, sessionName);
    const isSharedCwdAgents = this.isSharedCwdAgents;
    stripShadowingCwdAgentsManagedBlocks(this.fs, {
      cwd: binding.cwd,
      workspaceAgentsMdPath: agentsMdPath,
      workspaceRepository: this.workspaceRepository,
      warnings,
      isSharedCwdAgents: isSharedCwdAgents
        ? (cwdAgentsPath) => isSharedCwdAgents(cwdAgentsPath, sessionName)
        : undefined,
    });
  }

  private resolveGuidancePath(binding: NodeBinding): string {
    if (binding.tmuxSession) {
      const { workspaceDir, agentsMdPath } = agySeatPaths(this.stateRoot, binding.tmuxSession);
      ensureConfinedDir(this.fs, this.stateRoot, workspaceDir);
      return agentsMdPath;
    }
    return nodePath.join(binding.cwd, "AGENTS.md");
  }

  private projectEntry(entry: ProjectionEntry, binding: NodeBinding, warnings: string[]): boolean {
    if (entry.category === "guidance" && entry.mergeStrategy === "managed_block") {
      const targetPath = this.resolveGuidancePath(binding);
      const content = this.fs.readFile(entry.absolutePath);
      return this.mergeGuidance(targetPath, entry.effectiveId, content, warnings);
    }

    if (entry.category === "skill") {
      if (!binding.tmuxSession) return false;
      const { skillsDir } = agySeatPaths(this.stateRoot, binding.tmuxSession);
      const targetDir = nodePath.join(skillsDir, entry.effectiveId);
      ensureConfinedDir(this.fs, this.stateRoot, targetDir);
      let isDir = false;
      if (this.fs.listFiles) {
        try {
          isDir = this.fs.listFiles(entry.absolutePath).length > 0;
        } catch {
          isDir = false;
        }
      }
      if (isDir && this.fs.listFiles) {
        for (const file of this.fs.listFiles(entry.absolutePath)) {
          const dest = nodePath.join(targetDir, file);
          writeConfinedFile(this.fs, this.stateRoot, dest, this.fs.readFile(nodePath.join(entry.absolutePath, file)));
          this.preserveMode(nodePath.join(entry.absolutePath, file), dest);
        }
      } else {
        const dest = nodePath.join(targetDir, nodePath.basename(entry.absolutePath));
        writeConfinedFile(this.fs, this.stateRoot, dest, this.fs.readFile(entry.absolutePath));
        this.preserveMode(entry.absolutePath, dest);
      }
      return true;
    }

    return false;
  }

  private preserveMode(source: string, target: string): void {
    if (this.fs.statMode && this.fs.chmod && (!this.fs.lstat || this.fs.lstat(target) === "file")) {
      this.fs.chmod(target, this.fs.statMode(source) & 0o777);
    }
  }

  private mergeGuidance(
    targetPath: string,
    blockId: string,
    content: string,
    warnings: string[],
  ): boolean {
    if (blockId === "rig-role") {
      console.log(
        `[openrig] skip: effectiveId is rig-role, per-seat delivery via send_text path required (target=${targetPath})`,
      );
      return false;
    }
    const relToState = nodePath.relative(nodePath.resolve(this.stateRoot), nodePath.resolve(targetPath));
    const inStateRoot = relToState.length > 0 && !relToState.startsWith("..") && !nodePath.isAbsolute(relToState);
    if (inStateRoot && this.fs.lstat) {
      const kind = this.fs.lstat(targetPath);
      if (kind !== null && kind !== "file") {
        throw new Error(`Refused: guidance target "${targetPath}" is a ${kind}, not a regular file`);
      }
    }
    const replaceBlockIds = blockId === "openrig-start.md" ? ["using-openrig.md"] : [];
    const mergeFs = inStateRoot
      ? {
          exists: (p: string) => this.fs.exists(p),
          readFile: (p: string) => this.fs.readFile(p),
          writeFile: (p: string, c: string) => { writeConfinedFile(this.fs, this.stateRoot, p, c); },
          mkdirp: (d: string) => { ensureConfinedDir(this.fs, this.stateRoot, d); },
        }
      : this.fs;
    mergeManagedBlock(mergeFs, targetPath, blockId, content, {
      warnings,
      replaceBlockIds,
      repository: this.workspaceRepository,
      hygieneFiles: nodeGeneratedFileHygieneFiles,
      monotonicClock: nodeMonotonicClock,
    });
    return true;
  }
}
