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
  HarnessLaunchResult, ForkSource,
} from "../domain/runtime-adapter.js";
import { NO_STARTUP_SEND, resolveConcreteHint } from "../domain/runtime-adapter.js";
import type { ProjectionPlan, ProjectionEntry } from "../domain/projection-planner.js";
import { validateResumeToken } from "../domain/resume-token-validation.js";
import { mergeManagedBlock } from "../domain/managed-blocks.js";
import { durableLaunchFailureSuffix, paneTailQuote, redactPaneText } from "../domain/launch-failure-report.js";
import { joinedPaneEvidence } from "../domain/pane-evidence.js";
import type { WorkspaceRepository } from "../domain/workspace-repository.js";
import type { SessionName } from "../domain/session-name.js";
import { readPersonaStartupFile } from "./persona-startup-read.js";
import { yoloEnabled } from "./yolo-mode.js";
import {
  AGY_RUNTIME, agySeatPaths, buildAgyCommand, buildAgyDisabledMcpConfig, buildAgyExcludeManifest,
  buildAgyHooksJson, buildAgyLaunchState, buildAgySettingsJson, buildPendingAgyStatusState,
  checkAmbientAgyHooksConfig, classifyAgyPaneAttention, ensureConfinedDir, isAgyMissingConversationPane,
  isAgyPaneReady, isAgyStatusBound, parseAgyLaunchState, parseAgyStatusState, resolveAgyPosture,
  writeConfinedFile, type AgyConfinementFsOps, type AgyLaunchState, type AgyStatusState,
} from "./agy-protocol.js";

const SHELL_COMMANDS = new Set(["bash", "fish", "nu", "sh", "tmux", "zsh", "-bash", "-zsh", "-sh", "-fish"]);

export interface AgyAdapterFsOps extends AgyConfinementFsOps {
  readFile(path: string): string;
  readFileBytes?(path: string): Buffer;
  readPersonaRole?(path: string): { content: string; raw: Uint8Array; realPath: string };
  readdir?(dirPath: string): string[];
  listFiles?(dirPath: string): string[];
  statMode?(path: string): number;
  chmod?(path: string, mode: number): void;
}

export type AgyTmuxSurface = Pick<TmuxAdapter, "sendShellCommand" | "hasSession" | "getPaneCommand" | "capturePaneContent">;

export interface AgyRuntimeAdapterDeps {
  tmux: AgyTmuxSurface;
  seatLaunchEnvironment?: SeatLaunchEnvironment;
  fsOps: AgyAdapterFsOps;
  /** Root under which every agy seat gets its isolated state dir (<OPENRIG_HOME>/state/agy). */
  stateRoot: string;
  /** Absolute path to packages/daemon/assets/agy-status-hook.mjs. */
  statusHookPath: string;
  /** Operator's `~/.gemini/config` directory, scanned read-only at launch so ambient personal
   *  skills/plugins/rules/agents/MCP servers are excluded from lean rig seats. */
  operatorGeminiConfigDir?: string;
  /** Optional node executable override for hook commands (defaults to process.execPath). */
  nodeExecPath?: string;
  /** Optional agy binary override (tests inject; defaults to `agy`). */
  binary?: string;
  sleep?: (ms: number) => Promise<void>;
  newLaunchId?: () => string;
  now?: () => Date;
  workspaceRepository?: WorkspaceRepository;
  /** Readiness poll configuration (tests inject short windows). */
  readinessPollMs?: number;
  readinessAttempts?: number;
}

export class AgyRuntimeAdapter implements RuntimeAdapter {
  readonly runtime = AGY_RUNTIME;
  private tmux: AgyTmuxSurface;
  private seatLaunchEnvironment?: SeatLaunchEnvironment;
  private fs: AgyAdapterFsOps;
  private stateRoot: string;
  private statusHookPath: string;
  private operatorGeminiConfigDir?: string;
  private nodeExecPath: string;
  private binary?: string;
  private sleep: (ms: number) => Promise<void>;
  private newLaunchId: () => string;
  private now: () => Date;
  private workspaceRepository?: WorkspaceRepository;
  private readinessPollMs: number;
  private readinessAttempts: number;

  constructor(deps: AgyRuntimeAdapterDeps) {
    this.tmux = deps.tmux;
    this.seatLaunchEnvironment = deps.seatLaunchEnvironment;
    this.fs = deps.fsOps;
    this.stateRoot = deps.stateRoot;
    this.statusHookPath = deps.statusHookPath;
    this.operatorGeminiConfigDir = deps.operatorGeminiConfigDir;
    this.nodeExecPath = deps.nodeExecPath ?? process.execPath;
    this.binary = deps.binary;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.newLaunchId = deps.newLaunchId ?? (() => randomUUID());
    this.now = deps.now ?? (() => new Date());
    this.workspaceRepository = deps.workspaceRepository;
    this.readinessPollMs = deps.readinessPollMs ?? 250;
    this.readinessAttempts = deps.readinessAttempts ?? 60;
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
    const failed: Array<{ effectiveId: string; error: string }> = [];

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
    const failed: Array<{ path: string; error: string }> = [];
    const deliveredFiles: NonNullable<StartupDeliveryResult["deliveredFiles"]> = [];
    const deliveredRoleFiles: string[] = [];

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
    const nowMs = this.now().getTime();
    const posture = resolveAgyPosture({
      launchPosture: binding.launchPosture,
      yolo: yoloEnabled(process.env),
      kernelAuthority: binding.kernelAuthority,
      teamPermissionDefault: binding.teamPermissionDefault,
    });

    try {
      ensureConfinedDir(this.fs, this.stateRoot, paths.skillsDir);
      ensureConfinedDir(this.fs, this.stateRoot, paths.daemonDir);
      writeConfinedFile(this.fs, this.stateRoot, paths.settingsPath, buildAgySettingsJson(binding.cwd, paths.workspaceDir, posture));
      const leanResult = this.writeLeanSeatManifests(paths);
      if (!leanResult.ok) {
        return { ok: false, error: leanResult.error };
      }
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
      textResult = await this.tmux.sendShellCommand(sessionName, cmd, undefined, { stageIfLong: true, execInScript: true, asTerminalProgram: true });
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
    const atShell = SHELL_COMMANDS.has(paneCommand.trim().toLowerCase());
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

  private readDirNamesSafe(dirPath: string): string[] {
    if (!this.fs.readdir || !this.fs.exists(dirPath)) return [];
    try {
      return this.fs.readdir(dirPath);
    } catch {
      return [];
    }
  }

  /** Write lean-seat exclude manifests into `<seatDir>/workspace/.agents/` so ambient personal skills,
   *  plugins, rules (including global GEMINI.md and AGENTS.md), custom agents, and MCP servers in
   *  `~/.gemini/config/` do not bleed into the seat. Fails closed if an ambient `mcp_config.json` cannot
   *  be parsed or if ambient `hooks.json` is unreadable/malformed or declares personal hooks. */
  private writeLeanSeatManifests(paths: ReturnType<typeof agySeatPaths>): { ok: true } | { ok: false; error: string } {
    const cfgDir = this.operatorGeminiConfigDir;
    const seatSkills = new Set(this.readDirNamesSafe(paths.skillsDir));
    const ambientSkills = cfgDir ? this.readDirNamesSafe(nodePath.join(cfgDir, "skills")) : [];
    const ambientPlugins = cfgDir ? this.readDirNamesSafe(nodePath.join(cfgDir, "plugins")) : [];
    const ambientRules = cfgDir ? [...this.readDirNamesSafe(nodePath.join(cfgDir, "rules"))] : [];
    if (cfgDir) {
      const geminiHome = nodePath.dirname(cfgDir);
      if (this.fs.exists(nodePath.join(cfgDir, "GEMINI.md")) || this.fs.exists(nodePath.join(geminiHome, "GEMINI.md"))) {
        ambientRules.push("GEMINI.md");
      }
      if (this.fs.exists(nodePath.join(cfgDir, "AGENTS.md")) || this.fs.exists(nodePath.join(geminiHome, "AGENTS.md"))) {
        ambientRules.push("AGENTS.md");
      }
    }
    const ambientAgents = cfgDir ? this.readDirNamesSafe(nodePath.join(cfgDir, "agents")) : [];

    writeConfinedFile(this.fs, this.stateRoot, paths.skillsManifestPath, buildAgyExcludeManifest(ambientSkills, seatSkills));
    writeConfinedFile(this.fs, this.stateRoot, paths.pluginsManifestPath, buildAgyExcludeManifest(ambientPlugins));
    writeConfinedFile(this.fs, this.stateRoot, paths.rulesManifestPath, buildAgyExcludeManifest(ambientRules));
    writeConfinedFile(this.fs, this.stateRoot, paths.agentsManifestPath, buildAgyExcludeManifest(ambientAgents));

    if (cfgDir) {
      const ambientHooksPath = nodePath.join(cfgDir, "hooks.json");
      if (this.fs.exists(ambientHooksPath)) {
        let ambientHooksRaw: string;
        try {
          ambientHooksRaw = this.fs.readFile(ambientHooksPath);
        } catch (err) {
          return {
            ok: false,
            error: `agy lean-seat isolation failed: unable to read ambient hooks.json (${err instanceof Error ? err.message : String(err)})`,
          };
        }
        const hooksCheck = checkAmbientAgyHooksConfig(ambientHooksRaw);
        if (!hooksCheck.ok) {
          return { ok: false, error: `agy lean-seat isolation failed: ${hooksCheck.error}` };
        }
      }
      const ambientMcpPath = nodePath.join(cfgDir, "mcp_config.json");
      if (this.fs.exists(ambientMcpPath)) {
        let ambientMcpRaw: string;
        try {
          ambientMcpRaw = this.fs.readFile(ambientMcpPath);
        } catch (err) {
          return {
            ok: false,
            error: `agy lean-seat isolation failed: unable to read ambient mcp_config.json (${err instanceof Error ? err.message : String(err)})`,
          };
        }
        const disabledMcp = buildAgyDisabledMcpConfig(ambientMcpRaw);
        if (!disabledMcp.ok) {
          return { ok: false, error: `agy lean-seat isolation failed: ${disabledMcp.error}` };
        }
        if (disabledMcp.content) {
          writeConfinedFile(this.fs, this.stateRoot, paths.mcpConfigPath, disabledMcp.content);
        }
      }
    }
    return { ok: true };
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
    for (let attempt = 0; attempt < this.readinessAttempts; attempt += 1) {
      const state = this.readStatusState(sessionName);
      if (state?.launchId === launchId && state.sessionName === sessionName && state.ready && !state.pending) {
        return { ok: true };
      }

      const paneCommand = (await this.tmux.getPaneCommand(sessionName)) ?? "";
      const atShell = SHELL_COMMANDS.has(paneCommand.trim().toLowerCase());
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
          evidence: redactPaneText(await joinedPaneEvidence(this.tmux, sessionName)),
          ...(tail ? { paneTail: tail } : {}),
        };
      }

      if (!atShell && isAgyPaneReady(paneContent)) {
        return { ok: true };
      }

      // If agy already exited back to a shell after the first second, fail fast with pane evidence.
      if (atShell && attempt >= 4 && paneContent.trim().length > 0 && /error|fatal|unknown flag|invalid model/i.test(paneContent)) {
        const tail = paneTailQuote(paneContent);
        return {
          ok: false,
          error: `agy launch failed: process exited back to shell${durableLaunchFailureSuffix(paneContent)}`,
          recovery: "attention_required",
          evidence: redactPaneText(await joinedPaneEvidence(this.tmux, sessionName)),
          ...(tail ? { paneTail: tail } : {}),
        };
      }

      if (attempt < this.readinessAttempts - 1) await this.sleep(this.readinessPollMs);
    }

    const paneContent = await this.joinedPane(sessionName);
    const tail = paneTailQuote(paneContent);
    return {
      ok: false,
      error: `agy launch: timed out waiting for Antigravity CLI to become ready${durableLaunchFailureSuffix(paneContent)}`,
      recovery: "attention_required",
      ...(tail ? { paneTail: tail } : {}),
    };
  }

  private async joinedPane(sessionName: SessionName): Promise<string> {
    return (await this.tmux.capturePaneContent(sessionName, 40, { joinWrappedLines: true })) ?? "";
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

  private mergeGuidance(targetPath: string, blockId: string, content: string, warnings: string[]): boolean {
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
    const mergeFs = inStateRoot
      ? {
          exists: (p: string) => this.fs.exists(p),
          readFile: (p: string) => this.fs.readFile(p),
          writeFile: (p: string, c: string) => writeConfinedFile(this.fs, this.stateRoot, p, c),
          mkdirp: (d: string) => ensureConfinedDir(this.fs, this.stateRoot, d),
        }
      : this.fs;
    mergeManagedBlock(mergeFs, targetPath, blockId, content, {
      warnings,
      replaceBlockIds: blockId === "openrig-start.md" ? ["using-openrig.md"] : [],
      repository: this.workspaceRepository,
    });
    return true;
  }
}
