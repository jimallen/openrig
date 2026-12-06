// Antigravity CLI (`agy`) seat resume — honest conversation-ID continuation via `agy --resume <id>`.
// Missing conversations return `retry_fresh` (never a silent fresh fallback); auth/trust prompts
// return `attention_required` with redacted pane evidence.

import { randomUUID } from "node:crypto";
import nodePath from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { AgyTmuxSurface } from "./agy-runtime-adapter.js";
import type { SeatLaunchEnvironment } from "../domain/seat-launch-environment.js";
import type { ResumeResult } from "./claude-resume.js";
import type { AgySeatResume } from "../domain/seat-resume-ports.js";
import type { SessionName } from "../domain/session-name.js";
import { validateResumeToken } from "../domain/resume-token-validation.js";
import { redactPaneText } from "../domain/launch-failure-report.js";
import { joinedPaneEvidence } from "../domain/pane-evidence.js";
import { yoloEnabled } from "./yolo-mode.js";
import {
  AGY_RUNTIME, agySeatPaths, buildAgyCommand, buildAgyDisabledMcpConfig, buildAgyExcludeManifest,
  buildAgyHooksJson, buildAgyLaunchState, buildAgySettingsJson, buildPendingAgyStatusState,
  checkAmbientAgyHooksConfig, classifyAgyPaneAttention, ensureConfinedDir, isAgyMissingConversationPane,
  isAgyPaneReady, parseAgyStatusState, resolveAgyPosture, writeConfinedFile, type AgyConfinementFsOps,
} from "./agy-protocol.js";

const SHELL_COMMANDS = new Set(["bash", "fish", "nu", "sh", "tmux", "zsh", "-bash", "-zsh", "-sh", "-fish"]);

export interface AgyResumeFsOps extends AgyConfinementFsOps {
  readFile(path: string): string;
  readdir?(dirPath: string): string[];
}

export interface AgyResumeOptions {
  seatLaunchEnvironment?: SeatLaunchEnvironment;
  operatorGeminiConfigDir?: string;
  pollMs?: number;
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  newLaunchId?: () => string;
  nodeExecPath?: string;
  binary?: string;
}

export class AgyResumeAdapter implements AgySeatResume {
  constructor(
    private tmux: AgyTmuxSurface,
    private fs: AgyResumeFsOps,
    private paths: { stateRoot: string; statusHookPath: string },
    private options: AgyResumeOptions = {},
  ) {}

  canResume(resumeType: string | null, resumeToken: string | null): boolean {
    return resumeType === "agy_id" && !!resumeToken;
  }

  async resume(
    tmuxSessionName: SessionName,
    resumeType: string | null,
    resumeToken: string | null,
    cwd: string,
    model?: string | null,
    resolvedPosture?: "floor" | "full_bypass" | "auto",
    effort?: string | null,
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

    try {
      ensureConfinedDir(this.fs, this.paths.stateRoot, seat.skillsDir);
      ensureConfinedDir(this.fs, this.paths.stateRoot, seat.daemonDir);
      writeConfinedFile(this.fs, this.paths.stateRoot, seat.settingsPath, buildAgySettingsJson(cwd, seat.workspaceDir, posture));
      const leanResult = this.writeLeanSeatManifests(seat);
      if (!leanResult.ok) {
        return { ok: false, code: "resume_failed", message: leanResult.error };
      }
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
    });

    const command = this.options.seatLaunchEnvironment
      ? await this.options.seatLaunchEnvironment.command(tmuxSessionName, cmd, { runtime: AGY_RUNTIME })
      : cmd;

    let textResult = await this.tmux.sendShellCommand(tmuxSessionName, command, undefined, { stageIfLong: true, execInScript: true, asTerminalProgram: true });
    if (!textResult.ok && textResult.code === "launch_path_too_long" && command !== cmd) {
      textResult = await this.tmux.sendShellCommand(tmuxSessionName, cmd, undefined, { stageIfLong: true, execInScript: true, asTerminalProgram: true });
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
      const atShell = SHELL_COMMANDS.has(paneCommand.trim().toLowerCase());
      const paneContent = (await this.tmux.capturePaneContent(tmuxSessionName, 40, { joinWrappedLines: true })) ?? "";

      if (isAgyMissingConversationPane(paneContent)) {
        return { ok: false, code: "retry_fresh", message: "Antigravity resume failed: conversation not found" };
      }
      const attention = classifyAgyPaneAttention(paneContent);
      if (attention) {
        return {
          ok: false,
          code: "attention_required",
          message: `Antigravity resume blocked (${attention.code}): ${attention.reason}`,
          evidence: redactPaneText(await joinedPaneEvidence(this.tmux, tmuxSessionName)),
        };
      }
      if (!atShell && isAgyPaneReady(paneContent)) {
        return { ok: true };
      }
      if (atShell && attempt >= 4 && paneContent.trim().length > 0 && /error|fatal|unknown flag|invalid model/i.test(paneContent)) {
        return {
          ok: false,
          code: "attention_required",
          message: "Antigravity resume failed: process exited back to shell",
          evidence: redactPaneText(await joinedPaneEvidence(this.tmux, tmuxSessionName)),
        };
      }
      if (attempt < attempts - 1) await sleepFn(pollMs);
    }

    return {
      ok: false,
      code: "resume_failed",
      message: "Antigravity resume timed out waiting for CLI readiness",
    };
  }

  private readDirNamesSafe(dirPath: string): string[] {
    if (!this.fs.readdir || !this.fs.exists(dirPath)) return [];
    try {
      return this.fs.readdir(dirPath);
    } catch {
      return [];
    }
  }

  private writeLeanSeatManifests(seat: ReturnType<typeof agySeatPaths>): { ok: true } | { ok: false; error: string } {
    const cfgDir = this.options.operatorGeminiConfigDir;
    const seatSkills = new Set(this.readDirNamesSafe(seat.skillsDir));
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

    writeConfinedFile(this.fs, this.paths.stateRoot, seat.skillsManifestPath, buildAgyExcludeManifest(ambientSkills, seatSkills));
    writeConfinedFile(this.fs, this.paths.stateRoot, seat.pluginsManifestPath, buildAgyExcludeManifest(ambientPlugins));
    writeConfinedFile(this.fs, this.paths.stateRoot, seat.rulesManifestPath, buildAgyExcludeManifest(ambientRules));
    writeConfinedFile(this.fs, this.paths.stateRoot, seat.agentsManifestPath, buildAgyExcludeManifest(ambientAgents));

    if (cfgDir) {
      const ambientHooksPath = nodePath.join(cfgDir, "hooks.json");
      if (this.fs.exists(ambientHooksPath)) {
        let ambientHooksRaw: string;
        try {
          ambientHooksRaw = this.fs.readFile(ambientHooksPath);
        } catch (err) {
          return {
            ok: false,
            error: `Antigravity lean-seat isolation failed: unable to read ambient hooks.json (${err instanceof Error ? err.message : String(err)})`,
          };
        }
        const hooksCheck = checkAmbientAgyHooksConfig(ambientHooksRaw);
        if (!hooksCheck.ok) {
          return { ok: false, error: `Antigravity lean-seat isolation failed: ${hooksCheck.error}` };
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
            error: `Antigravity lean-seat isolation failed: unable to read ambient mcp_config.json (${err instanceof Error ? err.message : String(err)})`,
          };
        }
        const disabledMcp = buildAgyDisabledMcpConfig(ambientMcpRaw);
        if (!disabledMcp.ok) {
          return { ok: false, error: `Antigravity lean-seat isolation failed: ${disabledMcp.error}` };
        }
        if (disabledMcp.content) {
          writeConfinedFile(this.fs, this.paths.stateRoot, seat.mcpConfigPath, disabledMcp.content);
        }
      }
    }
    return { ok: true };
  }

  private readSafe(path: string): string {
    try {
      return this.fs.readFile(path);
    } catch {
      return "";
    }
  }
}
