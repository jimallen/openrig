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
import { yoloEnabled } from "./yolo-mode.js";
import {
  AGY_RUNTIME, agySeatPaths, buildAgyCommand, buildAgyDisabledMcpConfig, buildAgyExcludeManifest,
  buildAgyHooksJson, buildAgySettingsJson, buildPendingAgyStatusState, classifyAgyPaneAttention,
  isAgyMissingConversationPane, isAgyPaneReady, parseAgyStatusState, resolveAgyPosture,
} from "./agy-protocol.js";

const SHELL_COMMANDS = new Set(["bash", "fish", "nu", "sh", "tmux", "zsh", "-bash", "-zsh", "-sh", "-fish"]);

export interface AgyResumeFsOps {
  readFile(path: string): string;
  writeFile(path: string, content: string): void;
  exists(path: string): boolean;
  mkdirp(path: string): void;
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
    this.fs.mkdirp(seat.skillsDir);

    const launchId = (this.options.newLaunchId ?? (() => randomUUID()))();
    const prior = this.fs.exists(seat.statusPath) ? parseAgyStatusState(this.readSafe(seat.statusPath)) : null;

    this.fs.writeFile(seat.settingsPath, buildAgySettingsJson(cwd, seat.seatDir));
    this.writeLeanSeatManifests(seat);
    this.fs.writeFile(
      seat.hooksPath,
      buildAgyHooksJson({
        hookScriptPath: this.paths.statusHookPath,
        statusPath: seat.statusPath,
        launchId,
        sessionName: tmuxSessionName,
        nodeExecPath: this.options.nodeExecPath ?? process.execPath,
      }),
    );
    this.fs.writeFile(
      seat.statusPath,
      JSON.stringify(buildPendingAgyStatusState(launchId, tmuxSessionName, Date.now(), prior)),
    );

    const posture = resolveAgyPosture({
      launchPosture: resolvedPosture,
      yolo: yoloEnabled(process.env),
    });
    const cmd = buildAgyCommand({
      seatDir: seat.seatDir,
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
    const { statusPath } = agySeatPaths(this.paths.stateRoot, tmuxSessionName);

    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const state = this.fs.exists(statusPath) ? parseAgyStatusState(this.readSafe(statusPath)) : null;
      if (state?.launchId === launchId && state.ready) {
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
          evidence: redactPaneText(paneContent.split("\n").slice(-12).join("\n")),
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
          evidence: redactPaneText(paneContent.split("\n").slice(-12).join("\n")),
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

  private writeLeanSeatManifests(seat: ReturnType<typeof agySeatPaths>): void {
    const cfgDir = this.options.operatorGeminiConfigDir;
    if (!cfgDir) return;
    const seatSkills = new Set(this.readDirNamesSafe(seat.skillsDir));
    this.fs.writeFile(
      seat.skillsManifestPath,
      buildAgyExcludeManifest(this.readDirNamesSafe(nodePath.join(cfgDir, "skills")), seatSkills),
    );
    this.fs.writeFile(
      seat.pluginsManifestPath,
      buildAgyExcludeManifest(this.readDirNamesSafe(nodePath.join(cfgDir, "plugins"))),
    );
    this.fs.writeFile(
      seat.rulesManifestPath,
      buildAgyExcludeManifest(this.readDirNamesSafe(nodePath.join(cfgDir, "rules"))),
    );
    this.fs.writeFile(
      seat.agentsManifestPath,
      buildAgyExcludeManifest(this.readDirNamesSafe(nodePath.join(cfgDir, "agents"))),
    );
    const ambientMcpPath = nodePath.join(cfgDir, "mcp_config.json");
    if (this.fs.exists(ambientMcpPath)) {
      const disabledMcp = buildAgyDisabledMcpConfig(this.readSafe(ambientMcpPath));
      if (disabledMcp) this.fs.writeFile(seat.mcpConfigPath, disabledMcp);
    }
  }

  private readSafe(path: string): string {
    try {
      return this.fs.readFile(path);
    } catch {
      return "";
    }
  }
}
