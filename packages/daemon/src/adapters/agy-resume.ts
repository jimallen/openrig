// Antigravity CLI (`agy`) seat resume — honest conversation-ID continuation via `agy --resume <id>`.
// Missing conversations return `retry_fresh` (never a silent fresh fallback); auth/trust prompts
// return `attention_required` with fixed guidance and a response-only pane quote.

import { randomUUID } from "node:crypto";
import nodePath from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { AgyTmuxSurface } from "./agy-runtime-adapter.js";
import type { SeatLaunchEnvironment } from "../domain/seat-launch-environment.js";
import type { ResumeResult } from "./claude-resume.js";
import type { AgySeatResume } from "../domain/seat-resume-ports.js";
import type { GuardedReadOps } from "../domain/credential-file.js";
import type { SessionName } from "../domain/session-name.js";
import type { RigSkillSourcesResolution } from "../domain/rig-skill-sources.js";
import type { AgyExplicitSkillSourceResolver } from "./agy-skill-source-lookup.js";
import { UNAVAILABLE_WORKSPACE_REPOSITORY, type WorkspaceRepository } from "../domain/workspace-repository.js";
import { validateResumeToken } from "../domain/resume-token-validation.js";
import { PANE_TAIL_NOT_STORED, paneTailQuote } from "../domain/launch-failure-report.js";
import { classifyLaunchFailurePane, formatLaunchFailureDiagnosis } from "../domain/launch-failure-classification.js";
import { isShellForeground } from "../domain/shell-classifier.js";
import { classifyAgyReadinessTimeout, classifyAgyShellExit } from "../domain/provider/agy/agy-pane-patterns.js";
import { yoloEnabled } from "./yolo-mode.js";
import {
  AGY_RUNTIME, agySeatPaths, buildAgyCommand, buildAgyHooksJson, buildAgyLaunchState,
  buildAgySettingsJson, buildPendingAgyStatusState, classifyAgyPaneAttention,
  copyAgyConversationIntoSeatHome, ensureConfinedDir,
  isAgyMissingConversationPane, isAgyPaneReady, parseAgyStatusState, prepareAgyLeanSeatManifests,
  prepareAgyPerSeatHome, projectAgyCodeModeMcpConfig, projectAgyExplicitSkills, resolveAgyPosture,
  stripShadowingCwdAgentsManagedBlocks, writeConfinedFile,
  type AgyConfinementFsOps,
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
import { captureLaunchOutput } from "../domain/terminal/launch-output.js";

export interface AgyResumeFsOps extends AgyConfinementFsOps {
  readFile(path: string): string;
  readFileBytes?(path: string): Uint8Array;
  readdir?(dirPath: string): string[];
  removeFile?(path: string): void;
  removeEmptyDir?(path: string): boolean;
  realpath?(path: string): string;
  guardedRead?: GuardedReadOps;
}

export interface AgyResumeOptions {
  seatLaunchEnvironment?: SeatLaunchEnvironment;
  operatorGeminiConfigDir?: string;
  daemonHome?: string;
  daemonXdgConfigHome?: string | undefined;
  platform?: string;
  perSeatHome?: boolean;
  explicitSkillSources?: readonly AgyExplicitSkillSource[] | AgyExplicitSkillSourceResolver;
  workspaceRepository?: WorkspaceRepository;
  isSharedCwdAgents?: (cwdAgentsPath: string, sessionName: SessionName) => boolean;
  pollMs?: number;
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  newLaunchId?: () => string;
  nodeExecPath?: string;
  binary?: string;
  preToolUseGuardBridgePath?: string;
  preToolUseGuard?: AgyPreToolUseGuardSetting | (() => AgyPreToolUseGuardSetting);
  preToolUseGuardProbe?: AgyPreToolUseGuardBinaryProbe;
}

export class AgyResumeAdapter implements AgySeatResume {
  private tmux: AgyTmuxSurface;
  private fs: AgyResumeFsOps;
  private paths: { stateRoot: string; statusHookPath: string };
  private options: AgyResumeOptions;
  constructor(
    tmux: AgyTmuxSurface,
    fs: AgyResumeFsOps,
    paths: { stateRoot: string; statusHookPath: string },
    options: AgyResumeOptions = {},
  ) {
    this.tmux = tmux;
    this.fs = fs;
    this.paths = paths;
    this.options = options;
  }

  canResume(resumeType: string | null, resumeToken: string | null): boolean {
    return resumeType === "agy_id" && !!resumeToken;
  }

  private resolvePreToolUseGuard(opts: {
    seat: ReturnType<typeof agySeatPaths>;
    seatHome?: string | undefined;
    seatCwd?: string | undefined;
  }): AgyPreToolUseGuardResolution {
    if (!this.options.preToolUseGuard) return { ok: true, guard: null };
    let setting: AgyPreToolUseGuardSetting;
    try {
      setting = typeof this.options.preToolUseGuard === "function"
        ? this.options.preToolUseGuard()
        : this.options.preToolUseGuard;
    } catch (err) {
      return {
        ok: false,
        error: `agy PreToolUse guard configuration read failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const forbiddenRoots: AgyPreToolUseGuardForbiddenRoot[] = [
      { label: "agy state root", path: this.paths.stateRoot },
      { label: "seat directory", path: opts.seat.seatDir },
      { label: "seat workspace", path: opts.seat.workspaceDir },
      { label: "per-seat home", path: nodePath.join(opts.seat.seatDir, "home") },
    ];
    if (opts.seatCwd) {
      forbiddenRoots.push({ label: "seat cwd", path: opts.seatCwd });
    }
    return resolveAgyPreToolUseGuardForLaunch({
      setting,
      bridgeScriptPath: this.options.preToolUseGuardBridgePath,
      probe: this.options.preToolUseGuardProbe ?? nodeAgyPreToolUseGuardBinaryProbe,
      seatHome: opts.seatHome,
      daemonHome: this.options.daemonHome,
      forbiddenRoots,
    });
  }

  async resume(
    tmuxSessionName: SessionName,
    resumeType: string | null,
    resumeToken: string | null,
    cwd: string,
    model?: string | null,
    resolvedPosture?: "floor" | "full_bypass" | "auto",
    effort?: string | null,
    codeMode?: boolean,
  ): Promise<ResumeResult> {
    if (!this.canResume(resumeType, resumeToken)) {
      return { ok: false, code: "no_resume", message: "Antigravity resume not available" };
    }
    const validation = validateResumeToken(AGY_RUNTIME, resumeToken);
    if (!validation.ok) {
      return { ok: false, code: "resume_failed", message: `Antigravity resume token invalid: ${validation.error}` };
    }

    const seat = agySeatPaths(this.paths.stateRoot, tmuxSessionName);
    const launchId = (this.options.newLaunchId ?? (() => randomUUID()))();
    const nowMs = Date.now();
    const posture = resolveAgyPosture({
      launchPosture: resolvedPosture,
      yolo: yoloEnabled(process.env),
    });

    const perSeatHomeActive = isAgyPerSeatHomeActive({
      perSeatHome: this.options.perSeatHome,
      platform: this.options.platform ?? process.platform,
      daemonHome: this.options.daemonHome,
    });
    const seatHome = perSeatHomeActive && this.options.daemonHome
      ? agyPerSeatHomePaths(seat.seatDir, seat.daemonDir, this.options.daemonHome).homeDir
      : undefined;
    const guardResolved = this.resolvePreToolUseGuard({ seat, seatHome, seatCwd: cwd });
    if (!guardResolved.ok) {
      return { ok: false, code: "resume_failed", message: guardResolved.error };
    }
    let perSeatHomeEnv: Record<string, string> | undefined;

    try {
      const isSharedCwdAgents = this.options.isSharedCwdAgents;
      stripShadowingCwdAgentsManagedBlocks(this.fs, {
        cwd,
        workspaceAgentsMdPath: seat.agentsMdPath,
        workspaceRepository: this.options.workspaceRepository ?? UNAVAILABLE_WORKSPACE_REPOSITORY,
        isSharedCwdAgents: isSharedCwdAgents
          ? (cwdAgentsPath) => isSharedCwdAgents(cwdAgentsPath, tmuxSessionName)
          : undefined,
      });
      ensureConfinedDir(this.fs, this.paths.stateRoot, seat.skillsDir);
      ensureConfinedDir(this.fs, this.paths.stateRoot, seat.daemonDir);
      writeConfinedFile(this.fs, this.paths.stateRoot, seat.settingsPath, buildAgySettingsJson(cwd, seat.workspaceDir, posture));
      if (perSeatHomeActive) {
        const daemonHome = this.options.daemonHome;
        if (!daemonHome) {
          throw new Error("per-seat HOME active without daemonHome");
        }
        perSeatHomeEnv = prepareAgyPerSeatHome(this.fs, this.paths.stateRoot, seat, {
          daemonHome,
          daemonXdgConfigHome: this.options.daemonXdgConfigHome,
        });
        copyAgyConversationIntoSeatHome(this.fs, this.paths.stateRoot, seat, {
          daemonHome,
          resumeToken: validation.token,
        });
      }
      const rawSources = typeof this.options.explicitSkillSources === "function"
        ? this.options.explicitSkillSources(tmuxSessionName)
        : (this.options.explicitSkillSources ?? []);
      const explicitResolved: RigSkillSourcesResolution = Array.isArray(rawSources)
        ? { ok: true, sources: rawSources }
        : rawSources as RigSkillSourcesResolution;
      if (!explicitResolved.ok) {
        return { ok: false, code: "resume_failed", message: explicitResolved.error };
      }
      if (explicitResolved.warning) {
        console.error(`[openrig] agy skill_sources warning (${tmuxSessionName}): ${explicitResolved.warning}`);
      }
      // dlno.5 F1: reconcile on every resume, an empty declaration included, so a withdrawn skill_sources skill leaves the seat.
      projectAgyExplicitSkills(this.fs, this.paths.stateRoot, seat, explicitResolved.sources);
      const leanResult = this.writeLeanSeatManifests(seat, perSeatHomeActive);
      if (!leanResult.ok) {
        return { ok: false, code: "resume_failed", message: leanResult.error };
      }
      projectAgyCodeModeMcpConfig(this.fs, this.paths.stateRoot, seat, {
        codeMode,
        nodeBinary: this.options.nodeExecPath ?? process.execPath,
        mcpServerPath: resolveCodeModeMcpServerPath(),
        workspaceRoot: cwd,
      });
      writeConfinedFile(
        this.fs,
        this.paths.stateRoot,
        seat.hooksPath,
        buildAgyHooksJson({
          hookScriptPath: this.paths.statusHookPath,
          statusPath: seat.statusPath,
          stateRoot: this.paths.stateRoot,
          launchId,
          sessionName: tmuxSessionName,
          nodeExecPath: this.options.nodeExecPath ?? process.execPath,
          preToolUseGuard: guardResolved.guard,
        }),
      );
      writeConfinedFile(
        this.fs,
        this.paths.stateRoot,
        seat.launchPath,
        JSON.stringify(buildAgyLaunchState(launchId, tmuxSessionName, nowMs)),
      );
      writeConfinedFile(
        this.fs,
        this.paths.stateRoot,
        seat.statusPath,
        JSON.stringify(buildPendingAgyStatusState(launchId, tmuxSessionName, nowMs)),
      );
    } catch (err) {
      return {
        ok: false,
        code: "resume_failed",
        message: `Antigravity resume state setup failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const cmd = buildAgyCommand({
      workspaceDir: seat.workspaceDir,
      settingsPath: seat.settingsPath,
      logPath: seat.logPath,
      model: model ?? undefined,
      effort: effort ?? undefined,
      posture,
      resumeToken: validation.token,
      binary: this.options.binary,
      perSeatHomeEnv,
    });

    const command = this.options.seatLaunchEnvironment
      ? await this.options.seatLaunchEnvironment.command(tmuxSessionName, cmd, { runtime: AGY_RUNTIME })
      : cmd;

    let textResult = await this.tmux.sendShellCommand(tmuxSessionName, command, undefined, { stageIfLong: true, execInScript: true, asTerminalProgram: true });
    if (!textResult.ok && textResult.code === "launch_path_too_long" && command !== cmd) {
      // workspaces-f286 review: the retry keeps the git hook override when its line fits; the bare command is the last resort.
      const send = (line: string) => this.tmux.sendShellCommand(tmuxSessionName, line, undefined, { stageIfLong: true, execInScript: true, asTerminalProgram: true });
      const launchEnvironment = this.options.seatLaunchEnvironment;
      textResult = launchEnvironment ? await launchEnvironment.retryTooLongLaunch(tmuxSessionName, cmd, send) : await send(cmd);
    }
    if (!textResult.ok) {
      return { ok: false, code: "resume_failed", message: textResult.message };
    }

    return this.verifyResume(tmuxSessionName, launchId);
  }

  private async verifyResume(tmuxSessionName: SessionName, launchId: string): Promise<ResumeResult> {
    const pollMs = this.options.pollMs ?? 250;
    const maxWaitMs = this.options.maxWaitMs ?? 15_000;
    const sleepFn = this.options.sleep ?? sleep;
    const attempts = Math.max(1, Math.floor(maxWaitMs / Math.max(pollMs, 1)) + 1);
    const { seatDir, daemonDir, statusPath } = agySeatPaths(this.paths.stateRoot, tmuxSessionName);

    let lastAtShell: boolean | null = null;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const confinedStatus = !this.fs.lstat || (
        this.fs.lstat(this.paths.stateRoot) === "directory"
        && this.fs.lstat(seatDir) === "directory"
        && this.fs.lstat(daemonDir) === "directory"
        && this.fs.lstat(statusPath) === "file"
      );
      const state = confinedStatus && this.fs.exists(statusPath) ? parseAgyStatusState(this.readSafe(statusPath)) : null;
      if (state?.launchId === launchId && state.sessionName === tmuxSessionName && state.ready && !state.pending) {
        return { ok: true };
      }

      const paneCommand = (await this.tmux.getPaneCommand(tmuxSessionName)) ?? "";
      const atShell = isShellForeground(paneCommand.trim().toLowerCase());
      lastAtShell = paneCommand.trim() ? atShell : null;
      // workspaces-siv6.4: only what this launch wrote (when its line was staged); a kept pane holds an earlier launch's output above it.
      const paneContent = (await captureLaunchOutput(this.tmux, tmuxSessionName, 40, { joinWrappedLines: true })) ?? "";

      if (isAgyMissingConversationPane(paneContent)) {
        return { ok: false, code: "retry_fresh", message: "Antigravity resume failed: conversation not found" };
      }
      const attention = classifyAgyPaneAttention(paneContent);
      if (attention) {
        return {
          ok: false,
          code: "attention_required",
          message: `Antigravity resume blocked (${attention.code}): ${attention.reason}`,
          evidence: attention.reason,
          paneTail: paneTailQuote(paneContent),
        };
      }
      if (!atShell && isAgyPaneReady(paneContent)) {
        return { ok: true };
      }
      if (atShell) {
        const shellExit = classifyAgyShellExit(paneContent);
        if (shellExit.diagnosis !== null || (attempt >= 4 && shellExit.matched)) {
          return {
            ok: false,
            code: "attention_required",
            message: `Antigravity resume failed: process exited back to shell${PANE_TAIL_NOT_STORED} [check=process_at_shell]${formatLaunchFailureDiagnosis(shellExit.diagnosis)}`,
            evidence: shellExit.diagnosis?.guidance ?? "Antigravity CLI exited back to shell; inspect the seat pane before retrying.",
            paneTail: paneTailQuote(paneContent),
          };
        }
      }
      if (attempt < attempts - 1) await sleepFn(pollMs);
    }

    const finalPane = (await captureLaunchOutput(this.tmux, tmuxSessionName, 40, { joinWrappedLines: true })) ?? "";
    const classification = classifyAgyReadinessTimeout(finalPane, lastAtShell);
    const diagnosis = classifyLaunchFailurePane("agy", finalPane);
    const tail = paneTailQuote(finalPane);
    return {
      ok: false,
      code: "resume_failed",
      message: `Antigravity resume timed out waiting for CLI readiness${PANE_TAIL_NOT_STORED} [${classification}]${formatLaunchFailureDiagnosis(diagnosis)}`,
      ...(tail ? { paneTail: tail } : {}),
    };
  }

  private writeLeanSeatManifests(
    seat: ReturnType<typeof agySeatPaths>,
    perSeatHomeActive: boolean,
  ): { ok: true } | { ok: false; error: string } {
    return prepareAgyLeanSeatManifests(
      this.fs,
      this.paths.stateRoot,
      seat,
      this.options.operatorGeminiConfigDir,
      "Antigravity lean-seat isolation failed",
      { perSeatHomeActive },
    );
  }

  private readSafe(path: string): string {
    try {
      return this.fs.readFile(path);
    } catch {
      return "";
    }
  }
}
