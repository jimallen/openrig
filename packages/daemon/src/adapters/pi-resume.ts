// OPR.0.4.6.PI1 FR-6 — Pi seat resume (mirrors codex-resume.ts).
//
// Resume is HONEST session-file continuation: relaunch the pi-runner with
// `--session <persisted sessionFile>` (exact file resume — NEVER `--resume`,
// which opens an interactive picker and is forbidden in managed paths). The
// seat never claims warm-process resume (BR-6 / architecture rule 15
// posture). A missing session file returns `retry_fresh`, which the restore
// orchestrator maps to the awaiting-decision stop-and-ask — never a silent
// fresh start.

import nodePath from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { renderPiSeatMcpConfig } from "../domain/seat/seat-mcp-render.js";
import type { PathJudgeIo, SeatMcpSelection } from "../domain/provider/codex/codex-mcp-servers.js";
import { randomUUID } from "node:crypto";
import type { TmuxAdapter } from "./tmux.js";
import type { SeatLaunchEnvironment } from "../domain/seat-launch-environment.js";
import type { ResumeResult } from "./claude-resume.js";
import type { PiSeatResume } from "../domain/seat-resume-ports.js";
import { piTrust } from "./yolo-mode.js";
import {
  piSeatPaths, parsePiRunnerState, buildPiRunnerCommand, buildPendingRunnerState, type RunnerRuntime,
  type PiModelOverrides,
  type PiSkillOverride,
} from "./pi-runner-protocol.js";
import { applyPiProjectSkillsSettings, applyPiSkillsSettings, type PiSettingsFs } from "./pi-settings.js";
import type { PiLaunchMode } from "../domain/provider/pi/pi-launch-mode.js";
import { defaultPiTuiRunnerEntryPath } from "./pi-tui-launch.js";
import { nodeSeatHomeAgentsFsOps } from "./node-seat-home-files.js";
import { shellQuote } from "./shell-quote.js";
import { observePiResourceTrust } from "../domain/permission-drift.js";
import { joinedPaneEvidence } from "../domain/terminal/pane-evidence.js";
import type { SessionName } from "../domain/session-name.js";

export type { ResumeResult };

export interface PiResumeFsOps {
  readFile(path: string): string;
  writeFile(path: string, content: string): void;
  exists(path: string): boolean;
  mkdirp(path: string): void;
}

interface PiResumeOptions {
  seatLaunchEnvironment?: SeatLaunchEnvironment | undefined;
  pollMs?: number;
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  trustPosture?: "approve" | "no-approve";
  /** Launch-attempt id minting (tests inject; defaults to randomUUID). */
  newLaunchId?: () => string;
  /** OPR.0.7.0.2: whether usage.pi_cost_facts is on, read at each resume (absent = off). */
  usageFactsEnabled?: () => boolean;
  /** OPR.0.7.0.2 K4: whether usage.pi_openrouter_charge is on, read at each resume (absent = off). */
  openRouterChargeEnabled?: () => boolean;
  /** The seat's extra environment names (spec `env_passthrough`), by session name; absent or [] = the baseline. */
  envPassthroughFor?: (sessionName: SessionName) => string[];
  /** OF-270: the seat's model overrides (spec `model_overrides`), by session name, read at each resume; absent or undefined = none. */
  modelOverridesFor?: (sessionName: SessionName) => PiModelOverrides | undefined;
  /** OF-279: the host's operator Pi login folder (`pi.operator_login_dir`), read at each resume; absent or undefined = no link. */
  operatorLoginDirFor?: () => string | undefined;
  /** OF-279: the seat's `pi.link_operator_models`, by session name, read at each resume; absent = false. */
  linkOperatorModelsFor?: (sessionName: SessionName) => boolean;
  /** workspaces-sgwi: the seat's `pi.skills`, by session name, read at each resume; absent = settings.json untouched. */
  piSkillsFor?: (sessionName: SessionName) => readonly PiSkillOverride[] | undefined;
  /** Test seam for settings.json reconciliation I/O. */
  piSettingsFs?: PiSettingsFs;
  /** HarnessTax 3B-tui: launch interactive Pi TUI on resume ("tui") or legacy runner ("rpc"). */
  launchMode?: PiLaunchMode;
  /** Test seam for interactive TUI extension discovery. */
  tuiAssetsDir?: string;
  /** HarnessTax 3C: reads this seat's activated MCP servers (`nodes.seat_mcp_servers`) by session name. */
  readSeatMcpServersFor?: (sessionName: SessionName) => SeatMcpSelection;
  /** HarnessTax 3C: path-trust I/O port for verifying pinned MCP binaries & arg files. */
  mcpTrustIo?: PathJudgeIo;
}

export class PiResumeAdapter implements PiSeatResume {
  private tmux: TmuxAdapter;
  private fs: PiResumeFsOps;
  private paths: { stateRoot: string; runnerEntryPath: string };
  private options: PiResumeOptions;
  protected readonly runtime: RunnerRuntime = "pi";
  /** Operator-facing name in resume messages; Pi keeps main's wording. */
  private readonly label: string = "Pi";
  constructor(
    tmux: TmuxAdapter,
    fs: PiResumeFsOps,
    paths: { stateRoot: string; runnerEntryPath: string },
    options: PiResumeOptions = {},
  ) {
    this.tmux = tmux;
    this.fs = fs;
    this.paths = paths;
    this.options = options;
  }

  canResume(resumeType: string | null, resumeToken: string | null): boolean {
    return resumeType === `${this.runtime}_session_file` && !!resumeToken;
  }

  async resume(
    tmuxSessionName: SessionName,
    resumeType: string | null,
    resumeToken: string | null,
    cwd: string,
    model?: string | null,
    // OPR.0.4.8.3 Seam B: persisted resolved posture (resource-trust wording for Pi).
    resolvedPosture?: "floor" | "full_bypass" | "auto",
    codeMode?: boolean,
  ): Promise<ResumeResult> {
    if (!this.canResume(resumeType, resumeToken) || !resumeToken) {
      return { ok: false, code: "no_resume", message: `${this.label} resume not available` };
    }
    const sessionFile = resumeToken;

    if (!this.fs.exists(sessionFile)) {
      // The honest zero-session outcome: the caller's retry_fresh mapping
      // realizes the awaiting-decision stop-and-ask (BR-6).
      return { ok: false, code: "retry_fresh", message: `${this.label} resume failed: the persisted session file no longer exists` };
    }

    const seat = piSeatPaths(this.paths.stateRoot, tmuxSessionName);
    this.fs.mkdirp(seat.agentDir);
    this.fs.mkdirp(seat.sessionsDir);

    if (this.runtime === "pi" && this.options.readSeatMcpServersFor) {
      const rendered = renderPiSeatMcpConfig(this.options.readSeatMcpServersFor(tmuxSessionName), cwd, this.options.mcpTrustIo);
      if (!rendered.ok) return { ok: false, code: "resume_failed", message: rendered.error };
      const mcpJsonPath = nodePath.join(seat.agentDir, "mcp.json");
      if (rendered.active) {
        this.fs.writeFile(mcpJsonPath, rendered.mcpJson);
      } else if (nodeSeatHomeAgentsFsOps.lstat(mcpJsonPath) === "file") {
        nodeSeatHomeAgentsFsOps.removeFile(mcpJsonPath);
      }
    }

    const piSkills = this.runtime === "pi" ? this.options.piSkillsFor?.(tmuxSessionName) : undefined;
    if (piSkills !== undefined) {
      const applied = applyPiSkillsSettings({
        stateRoot: this.paths.stateRoot,
        agentDir: seat.agentDir,
        skills: piSkills,
        fsOps: this.options.piSettingsFs,
      });
      if (!applied.ok) return { ok: false, code: "resume_failed", message: `pi.skills: ${applied.error}` };
      if (cwd) {
        const projectApplied = applyPiProjectSkillsSettings({
          cwd,
          skills: piSkills,
          fsOps: this.options.piSettingsFs,
        });
        if (!projectApplied.ok) return { ok: false, code: "resume_failed", message: `pi.skills: ${projectApplied.error}` };
      }
    }

    // Launch-attempt scoping (guard fold): overwrite any stale sidecar from a
    // prior runner instance BEFORE typing the command; verifyResume trusts
    // only states stamped with THIS attempt's launchId. The prior record is
    // read FIRST so the durable catch-up cursor (lastEntryId, FR-5) survives.
    const useTui = this.runtime === "pi" && this.options.launchMode === "tui";
    const launchId = (this.options.newLaunchId ?? (() => randomUUID()))();
    const prior = this.fs.exists(seat.runnerStatePath) ? parsePiRunnerState(this.readSafe(seat.runnerStatePath)) : null;
    this.fs.writeFile(
      seat.runnerStatePath,
      JSON.stringify(buildPendingRunnerState(launchId, new Date().toISOString(), prior)),
    );

    const trust = piTrust(this.options.trustPosture, process.env, resolvedPosture);
    const appliedLaunch = observePiResourceTrust(trust);
    const entryPath = useTui ? defaultPiTuiRunnerEntryPath(this.paths.runnerEntryPath) : this.paths.runnerEntryPath;
    let cmd = buildPiRunnerCommand({
      runtime: this.runtime,
      runnerEntryPath: entryPath,
      sessionName: tmuxSessionName,
      stateRoot: this.paths.stateRoot,
      cwd,
      // The model declaration must survive resume: the runner's provider-key
      // allowlist keys off the declared provider (VM leg finding).
      model: model ?? undefined,
      // OPR.0.4.8.2: Pi RESOURCE TRUST (not a permission policy). Same decision as the launch path:
      // YOLO forces `approve` on every restored seat; otherwise the configured posture.
      trust,
      sessionFile,
      launchId,
      usageFacts: this.runtime === "pi" && (this.options.usageFactsEnabled?.() ?? false),
      openRouterCharge: this.runtime === "pi" && (this.options.openRouterChargeEnabled?.() ?? false),
      envPassthrough: this.options.envPassthroughFor?.(tmuxSessionName) ?? [],
      modelOverrides: this.runtime === "pi" ? this.options.modelOverridesFor?.(tmuxSessionName) : undefined,
      operatorLoginDir: this.runtime === "pi" ? this.options.operatorLoginDirFor?.() : undefined,
      linkOperatorModels: this.runtime === "pi" ? (this.options.linkOperatorModelsFor?.(tmuxSessionName) ?? false) : false,
      piSkills,
      codeMode: this.runtime === "pi" ? codeMode === true : undefined,
    });
    if (useTui && this.options.tuiAssetsDir) {
      cmd = `${cmd} --assets-dir ${shellQuote(this.options.tuiAssetsDir)}`;
    }

    const command = this.runtime === "pi" && this.options.seatLaunchEnvironment
      ? await this.options.seatLaunchEnvironment.command(tmuxSessionName, cmd, { runtime: this.runtime })
      : cmd;
    // Short commands retain the direct path; long commands exec from a private script.
    let textResult = await this.tmux.sendShellCommand(tmuxSessionName, command, undefined, { stageIfLong: true, execInScript: true, asTerminalProgram: true });
    // This refusal precedes any input: retain the bare-command fallback when routing cannot fit.
    if (!textResult.ok && textResult.code === "launch_path_too_long" && command !== cmd) {
      // workspaces-f286 review: the retry keeps the git hook override when its line fits; the bare command is the last resort.
      const send = (line: string) => this.tmux.sendShellCommand(tmuxSessionName, line, undefined, { stageIfLong: true, execInScript: true, asTerminalProgram: true });
      const launchEnvironment = this.options.seatLaunchEnvironment;
      textResult = launchEnvironment ? await launchEnvironment.retryTooLongLaunch(tmuxSessionName, cmd, send) : await send(cmd);
    }
    if (!textResult.ok) {
      return { ok: false, code: "resume_failed", message: textResult.message };
    }
    const result = await this.verifyResume(tmuxSessionName, sessionFile, launchId);
    return result.ok ? { ...result, appliedLaunch } : result;
  }

  // Poll the runner's launch-scoped sidecar ONLY — never stale pane
  // scrollback (a prior instance's READY/ERROR markers survive in the pane,
  // and a prior resume of the SAME file would even match; guard fold,
  // code-review qitem-20260707011908). Resumed = THIS attempt's sidecar is
  // ready AND names exactly the requested session file.
  private async verifyResume(tmuxSessionName: SessionName, sessionFile: string, launchId: string): Promise<ResumeResult> {
    const pollMs = this.options.pollMs ?? 250;
    const maxWaitMs = this.options.maxWaitMs ?? 15_000;
    const sleepFn = this.options.sleep ?? sleep;
    const attempts = Math.max(1, Math.floor(maxWaitMs / Math.max(pollMs, 1)) + 1);

    for (let attempt = 0; attempt < attempts; attempt++) {
      const { runnerStatePath } = piSeatPaths(this.paths.stateRoot, tmuxSessionName);
      const state = this.fs.exists(runnerStatePath) ? parsePiRunnerState(this.readSafe(runnerStatePath)) : null;

      if (state?.launchId === launchId) {
        if (state.exited) {
          await this.tmux.capturePaneContent(tmuxSessionName, 40);
          const code: unknown = state.exited.code;
          return {
            ok: false,
            code: "resume_failed",
            message: `${this.label} resume failed: the runner exited (code ${typeof code === "number" ? String(code) : "unknown"})`,
            evidence: await joinedPaneEvidence(this.tmux, tmuxSessionName),
          } as ResumeResult;
        }
        if (state.ready) {
          if (state.sessionFile !== sessionFile) {
            return {
              ok: false,
              code: "resume_failed",
              message: `${this.label} resume failed: the runner is ready but does not report the requested session file`,
            };
          }
          return { ok: true };
        }
      }

      if (attempt < attempts - 1) {
        await sleepFn(pollMs);
      }
    }

    return {
      ok: false,
      code: "resume_failed",
      message: `${this.label} resume failed: timed out waiting for the runner to prove the requested session`,
    };
  }

  private readSafe(path: string): string {
    try {
      return this.fs.readFile(path);
    } catch {
      return "";
    }
  }
}
