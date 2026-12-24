import { codexTeamWorkspaceArg, type PrepareCodexTeamWorkspace } from "../domain/provider/codex/codex-team-workspace.js";
import { renderCodexNativeCodeModeArg } from "../domain/provider/code-mode.js";
import { operationalLaunchArg } from "./kernel-authority.js";
import { postureFor } from "../domain/permission-policy/ports.js";
import { setTimeout as sleep } from "node:timers/promises";
import type { TmuxAdapter } from "./tmux.js";
import type { SeatLaunchEnvironment } from "../domain/seat-launch-environment.js";
import type { ResumeResult } from "./claude-resume.js";
import type { CodexSeatResume } from "../domain/seat-resume-ports.js";
import { assessNativeResumeProbe, buildCodexResumeCore, classifyEndedResumeTerminal } from "../domain/native-resume-probe.js";
import { runnerTerminalEnded } from "../domain/runner-terminal-ended.js";
import { holdResumedPoll } from "../domain/resume-settle.js";
import { nodeMonotonicClock } from "./node-monotonic-clock.js";
import type { NativeProcessLister } from "../domain/native-process-lineage.js";
import { runSyncSite } from "../domain/sync-site-wrap.js";
import { shellQuote } from "./shell-quote.js";
import { prepareSeatMcpLaunchArgs, type PathJudgeIo, type SeatMcpSelection, type codexConfigServerNames } from "../domain/provider/codex/codex-mcp-servers.js";
import { codexPostureArg } from "./yolo-mode.js";
import { observeCodexSandbox } from "../domain/permission-drift.js";
import { unknownDaemonSupportMessage, type CodexDaemonSupportDetector } from "../domain/provider/codex/codex-daemon-support.js";
import { codexHcPreflight, type CodexVersionDetector } from "../domain/provider/codex/codex-hc-floor.js";
import { codexNetworkDefaultArg, type CodexNetworkDefaultReader } from "../domain/provider/codex/codex-network-default.js";
import { joinedPaneEvidence } from "../domain/terminal/pane-evidence.js";
import type { SessionName } from "../domain/session-name.js";
import { CODEX_HC_TITLE_ARG, codexHcTitleCommand } from "./codex-hc-title.js";
import { recordedLaunch, type SeatLaunchRecorder } from "./codex-launch-records.js";
import { captureLaunchOutput } from "../domain/terminal/launch-output.js";
import { isShellForeground } from "../domain/shell-classifier.js";

const CODEX_TYPES = new Set(["codex_id", "codex_last"]);

export type { ResumeResult };

interface CodexResumeOptions {
  prepareTeamWorkspace?: PrepareCodexTeamWorkspace;
  seatLaunchEnvironment?: SeatLaunchEnvironment;
  /** workspaces-hsx5w: has the launch shell record itself and its directory just before it starts Codex. Absent: no record. */
  launchRecords?: SeatLaunchRecorder;
  launchPath?: string | undefined;
  codexHome?: string | undefined;
  pollMs?: number;
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** OF-167: how long a resume the poll called resumed is given to exit before it is believed. */
  settleMs?: number;
  /** OF-167: the process lister behind the settle read's occupancy check; absent reads the host's `ps`. */
  listProcesses?: NativeProcessLister;
  exec?: (cmd: string) => Promise<string>;
  /** #69: whether the installed Codex supports --no-daemon; absent keeps the existing invocation. */
  detectDaemonSupport?: CodexDaemonSupportDetector | undefined;
  /** hc host only: the Codex version a seat would run, checked against the floor (hc-runtime-requirements.ts). */
  detectVersion?: CodexVersionDetector;
  /** #275: Codex's own answer on the plain floor's network default; absent keeps the existing invocation. */
  readNetworkDefault?: CodexNetworkDefaultReader;
  /** Server names other Codex config layers define for this launch; asked only for a seat with a switched-on server. */
  /** The MCP trust rule's file-system reads; production never sets it. */
  mcpTrustIo?: PathJudgeIo;
  existingMcpServerNames?: (launch: { cwd: string; sessionName: SessionName; profile: string | null }) => ReturnType<typeof codexConfigServerNames>;
  /** S2: settle the seat's seen store against its rollout, with the old process gone and before the resume is typed. */
  reconcileSeatGate?: (sessionName: SessionName, threadId: string | null) => Promise<void>;
}

export class CodexResumeAdapter implements CodexSeatResume {
  private tmux: TmuxAdapter;
  private options: CodexResumeOptions;
  constructor(
    tmux: TmuxAdapter,
    options: CodexResumeOptions = {}
  ) {
    this.tmux = tmux;
    this.options = options;
  }

  canResume(resumeType: string | null, resumeToken: string | null): boolean {
    if (!resumeType || !CODEX_TYPES.has(resumeType)) return false;
    // codex_last does not need a token
    if (resumeType === "codex_last") return true;
    // codex_id needs a token
    if (!resumeToken) return false;
    return true;
  }

  async resume(
    tmuxSessionName: SessionName,
    resumeType: string | null,
    resumeToken: string | null,
    cwd: string,
    codexConfigProfile?: string | null,
    // OPR.0.4.8.3 Seam B: persisted resolved posture threaded from restore.
    resolvedPosture?: "floor" | "full_bypass" | "auto",
    // 0.5.2-07: the seat's SPEC-pinned model. TRAILING param so existing positional callers that pass
    // resolvedPosture as the 6th arg stay correct; threaded so the legacy (non-pod-aware) restore boots
    // the resumed seat on its spec model, not the runtime default; absent → command byte-identical.
    model?: string | null,
    // #75: optional reasoning effort for the seat.
    effort?: string | null,
    nonInterruptive?: boolean,
    kernelAuthority?: boolean,
    teamPermissionDefault?: boolean,
    // The seat's switched-on Codex MCP servers (rig seat set-mcp). Restore passes it only for a seat that
    // has one, so every other call keeps its exact shape; absent renders nothing.
    mcpServers?: SeatMcpSelection,
    codeMode?: boolean,
  ): Promise<ResumeResult> {
    if (!this.canResume(resumeType, resumeToken)) {
      return { ok: false, code: "no_resume", message: "Codex resume not available" };
    }

    if (codexConfigProfile?.trim()) {
      const { verifyCodexProfileLoads } = await import("../domain/provider/codex/codex-profile-preflight.js");
      const { createNodeCodexProfileProbe } = await import("./node-codex-profile-probe.js");
      const execFn = this.options.exec ?? (async (cmd: string) => {
        const { execSync } = await import("node:child_process");
        return runSyncSite("codex.resume.profile_preflight", () =>
          execSync(cmd, { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"], timeout: 10_000,
            ...(this.options.codexHome ? { cwd, env: { ...process.env, CODEX_HOME: this.options.codexHome, ...(this.options.launchPath ? { PATH: this.options.launchPath } : {}) } } : {}),
          })
        );
      });
      const envCodexHome = process.env["CODEX_HOME"];
      const probeResult = await verifyCodexProfileLoads(
        codexConfigProfile,
        createNodeCodexProfileProbe(execFn),
        undefined,
        this.options.codexHome ?? (envCodexHome !== undefined && envCodexHome.length > 0 ? envCodexHome : "~/.codex"),
      );
      if (!probeResult.ok) {
        return {
          ok: false,
          code: "resume_failed",
          message: `Profile preflight failed: ${probeResult.error}${probeResult.migrationHint ? `\n  Fix: ${probeResult.migrationHint}` : ""}`,
        };
      }
    }

    // #69: detect for the Codex the restored pane runs (its cwd, the launch PATH).
    const daemonSupport = this.options.detectDaemonSupport ? await this.options.detectDaemonSupport(cwd) : undefined;
    // Under hc the version floor and the --no-daemon requirement are enforced (design section 15). On tmux nothing changes.
    if (this.tmux.hostKind === "hc") {
      const refusal = await codexHcPreflight(cwd, this.options.detectVersion, daemonSupport);
      if (refusal) return { ok: false, code: "resume_failed", message: refusal };
    }
    if (daemonSupport?.kind === "unknown") {
      return { ok: false, code: "resume_failed", message: unknownDaemonSupportMessage(daemonSupport.detail) };
    }

    const profileArg = codexConfigProfile ? ` -p ${shellQuote(codexConfigProfile)}` : "";
    const posture = codexPostureArg(profileArg, process.env, resolvedPosture);
    const appliedLaunch = observeCodexSandbox(posture);
    const postureArg = posture + operationalLaunchArg("codex", { kernelAuthority, teamPermissionDefault, nonInterruptive, launchPosture: resolvedPosture }) + (this.tmux.hostKind === "hc" ? CODEX_HC_TITLE_ARG : "");
    const networkArg = await codexNetworkDefaultArg(this.options.readNetworkDefault, appliedLaunch, cwd, tmuxSessionName);
    const existing = this.options.existingMcpServerNames;
    const mcp = prepareSeatMcpLaunchArgs(mcpServers, cwd, shellQuote, appliedLaunch.state === "observed" ? appliedLaunch.value : null,
      existing ? () => existing({ cwd, sessionName: tmuxSessionName, profile: posture.startsWith(" -p ") && codexConfigProfile?.trim() ? codexConfigProfile.trim() : null }) : undefined,
      this.options.mcpTrustIo);
    if (!mcp.ok) return { ok: false, code: "resume_failed", message: mcp.error };
    for (const warning of mcp.warnings) console.warn(`[openrig] ${tmuxSessionName}: ${warning}`);
    const permissionPosture = postureFor({
      runtime: "codex",
      env: process.env,
      launchPosture: resolvedPosture,
      kernelAuthority,
      teamPermissionDefault,
      nonInterruptive,
      codexProfile: codexConfigProfile !== null && codexConfigProfile !== undefined && codexConfigProfile.trim().length > 0 ? codexConfigProfile.trim() : null,
    });
    const workspaceArg = permissionPosture.codexWorkspaceRootsGrant
      ? codexTeamWorkspaceArg(this.options.prepareTeamWorkspace, tmuxSessionName)
      : "";
    // workspaces-vf4pb.4: Codex's native code mode, not the openrig_code_mode MCP server.
    const codeModeArg = renderCodexNativeCodeModeArg(codeMode);
    const cmd = buildCodexResumeCore(
      resumeToken ?? "",
      codexConfigProfile,
      resumeType === "codex_last",
      workspaceArg.trim() || undefined,
      resolvedPosture,
      model,
      `${postureArg}${networkArg}${mcp.arg}${codeModeArg}`,
      daemonSupport?.kind === "supported",
      effort,
    );

    try {
      await this.options.reconcileSeatGate?.(tmuxSessionName, resumeToken);
    } catch (err) {
      // Its records stay, and the next restart settles them.
      console.error(`[openrig] ${tmuxSessionName}: seat gate not reconciled: ${err instanceof Error ? err.message : String(err)}`);
    }
    const launchEnv = [this.options.launchPath ? `PATH=${shellQuote(this.options.launchPath)}` : "", this.options.codexHome ? `CODEX_HOME=${shellQuote(this.options.codexHome)}` : ""].filter(Boolean);
    const command = this.options.seatLaunchEnvironment
      ? await this.options.seatLaunchEnvironment.command(tmuxSessionName, cmd, { codexCwd: cwd, runtime: "codex" })
      : launchEnv.length ? `env ${launchEnv.join(" ")} ${cmd}` : cmd;
    const titled = this.tmux.hostKind === "hc" ? codexHcTitleCommand(tmuxSessionName, command) : command;
    const textResult = await this.tmux.sendShellCommand(tmuxSessionName, recordedLaunch(this.options.launchRecords, tmuxSessionName, titled), undefined, { asTerminalProgram: true });
    if (!textResult.ok) {
      return { ok: false, code: "resume_failed", message: textResult.message };
    }

    const result = await this.verifyResume(tmuxSessionName);
    if (!result.ok) return result;
    // OF-167: the poll's first "resumed" read can be taken while `codex resume` is still starting, before it prints
    // "No saved session found" and exits. Believe it only if Codex is still under the pane after the settle window.
    const held = await holdResumedPoll("codex", result, { session: tmuxSessionName, tmux: this.tmux,
      listProcesses: this.options.listProcesses, sleep: this.options.sleep ?? sleep, settleMs: this.options.settleMs, clock: nodeMonotonicClock });
    return held.ok ? { ...held, appliedLaunch } : held;
  }

  // Mirrors ClaudeResumeAdapter.verifyResume: poll the pane, run the native
  // probe, return resumed / retry_fresh / attention_required / resume_failed
  // based on observable runtime state. The `attention_required` outcome
  // (Codex auth refusal — stored OAuth token can no longer be refreshed)
  // closes the deferral recorded by the lifecycle scenario matrix slice.
  private async verifyResume(tmuxSessionName: SessionName): Promise<ResumeResult> {
    const pollMs = this.options.pollMs ?? 200;
    const maxWaitMs = this.options.maxWaitMs ?? 5_000;
    const sleepFn = this.options.sleep ?? sleep;
    const attempts = Math.max(1, Math.floor(maxWaitMs / Math.max(pollMs, 1)) + 1);

    for (let attempt = 0; attempt < attempts; attempt++) {
      if (await runnerTerminalEnded(this.tmux, tmuxSessionName)) {
        return this.classifyEndedTerminal(tmuxSessionName);
      }
      const paneCommand = await this.tmux.getPaneCommand(tmuxSessionName);
      // workspaces-siv6.4: only what this launch wrote; a kept pane still holds an earlier launch's refusal above it.
      const paneContent = (await captureLaunchOutput(this.tmux, tmuxSessionName, 40)) ?? "";
      const probe = assessNativeResumeProbe({
        runtime: "codex",
        paneCommand,
        paneContent,
      });

      if (probe.code === "no_saved_session") {
        return {
          ok: false,
          code: "retry_fresh",
          message: "Codex resume failed: no saved session found for the requested token",
        };
      }

      // Codex auth-refusal is alive-but-recoverable: the stored access token
      // can no longer be refreshed. Surface evidence (last 12 pane lines) so
      // the operator/UI can decide whether to `codex login` and continue, or
      // mark the seat permanently rebuilt. Mirror Claude's evidence shape.
      if (probe.status === "attention_required") {
        return {
          ok: false,
          code: "attention_required",
          message: probe.detail,
          evidence: await joinedPaneEvidence(this.tmux, tmuxSessionName),
        };
      }

      if (probe.status === "resumed") {
        if (await runnerTerminalEnded(this.tmux, tmuxSessionName)) {
          return this.classifyEndedTerminal(tmuxSessionName);
        }
        return { ok: true };
      }

      if (attempt < attempts - 1) {
        await sleepFn(pollMs);
      }
    }

    if (await runnerTerminalEnded(this.tmux, tmuxSessionName)) {
      return this.classifyEndedTerminal(tmuxSessionName);
    }

    const finalCommand = await this.tmux.getPaneCommand(tmuxSessionName);
    const finalContent = (await captureLaunchOutput(this.tmux, tmuxSessionName, 40)) ?? "";
    const finalProbe = assessNativeResumeProbe({
      runtime: "codex",
      paneCommand: finalCommand,
      paneContent: finalContent,
    });

    // The final native observation can carry the same positive evidence as a
    // loop observation. Preserve it before the generic shell/timeout fallback.
    if (finalProbe.code === "no_saved_session") {
      return {
        ok: false,
        code: "retry_fresh",
        message: "Codex resume failed: no saved session found for the requested token",
      };
    }

    if (finalProbe.status === "attention_required") {
      return {
        ok: false,
        code: "attention_required",
        message: finalProbe.detail,
        evidence: await joinedPaneEvidence(this.tmux, tmuxSessionName),
      };
    }

    if (finalProbe.status === "resumed") {
      if (await runnerTerminalEnded(this.tmux, tmuxSessionName)) {
        return this.classifyEndedTerminal(tmuxSessionName);
      }
      return { ok: true };
    }

    if (finalCommand && isShellForeground(finalCommand.trim().toLowerCase())) {
      return {
        ok: false,
        code: "retry_fresh",
        message: "Codex resume failed: pane returned to shell instead of entering Codex",
      };
    }

    return {
      ok: false,
      code: "resume_failed",
      message: "Codex resume failed: timed out waiting for Codex to become active",
    };
  }

  private async classifyEndedTerminal(tmuxSessionName: SessionName): Promise<ResumeResult> {
    const endedContent = (await captureLaunchOutput(this.tmux, tmuxSessionName, 40)) ?? "";
    const endedProbe = assessNativeResumeProbe({ runtime: "codex", paneCommand: null, paneContent: endedContent });
    const decision = classifyEndedResumeTerminal("codex", endedProbe);
    if (decision.legacyCode === "attention_required") {
      return {
        ok: false,
        code: "attention_required",
        message: decision.legacyMessage,
        evidence: await joinedPaneEvidence(this.tmux, tmuxSessionName),
      };
    }
    return {
      ok: false,
      code: decision.legacyCode,
      message: decision.legacyMessage,
    };
  }
}
