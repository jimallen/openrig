import fs from "node:fs";
import nodePath from "node:path";
import { operationalLaunchArgs, operationalLaunchArg } from "./kernel-authority.js";
import { renderClaudeSeatMcpConfig, resolveClaudeSeatMcpConfigPath } from "../domain/seat/seat-mcp-render.js";
import type { PathJudgeIo, SeatMcpSelection } from "../domain/provider/codex/codex-mcp-servers.js";
import { setTimeout as sleep } from "node:timers/promises";
import type { TmuxAdapter } from "./tmux.js";
import type { SeatLaunchEnvironment } from "../domain/seat-launch-environment.js";
import { shellQuote } from "./shell-quote.js";
import { claudeResumeLaunchEnv, claudeResumeLaunchPrefix } from "./claude-resume-launch.js";
import { claudeCodeModeEnv, claudeCodeModePrefix } from "../domain/provider/claude/claude-code-mode.js";
import type { NodeBinding } from "../domain/runtime-adapter.js";
import { claudeRemoteControlArg, claudeRemoteControlArgs, claudeRemoteControlNameMissing } from "./claude-remote-control.js";
import { claudePostureFlag, claudeClassicRendererEnvPrefix } from "./yolo-mode.js";
import { assessNativeResumeProbe, classifyEndedResumeTerminal, type NativeResumeProbeResult } from "../domain/native-resume-probe.js";
import { claudeChromeIntroductionRemedy } from "../domain/provider/claude/claude-chrome-introduction.js";
import { holdResumedPoll } from "../domain/resume-settle.js";
import { nodeMonotonicClock } from "./node-monotonic-clock.js";
import { launchedProcessOf, validateClaudeSingleTokenFlag, verifyClaudePaneProcess, watchProcessTable, type NativeProcessLister } from "../domain/native-process-lineage.js";
import { observeClaudePermission } from "../domain/permission-drift.js";
import { unresolvedClaudePermissionModes } from "../domain/native-permission-selection.js";
import { claudeRigBodyGuardRefusal } from "./claude-rig-body-guard.js";
import { nodeClaudeLspWrapperFsOps, prepareClaudeSeatLspWrapper, resolveClaudeSeatConfigDir, type ClaudeLspWrapperFsOps } from "./claude-lsp-wrapper.js";
import type { ClaudeManagedLaunch } from "../domain/provider/claude/claude-managed-launch.js";
import { joinedPaneEvidence } from "../domain/terminal/pane-evidence.js";
import { runnerTerminalEnded } from "../domain/runner-terminal-ended.js";
import { isShellForeground } from "../domain/shell-classifier.js";
import { programOfNative } from "../domain/runtime.js";
import type { NodeId } from "../domain/node-id.js";

import type { ClaudeSeatResume, ResumeResult } from "../domain/seat-resume-ports.js";
export type { ResumeResult };

import { isClaudeResumeType } from "../domain/provider/claude/claude-resume-type.js";
import type { SessionName } from "../domain/session-name.js";
import { captureLaunchOutput, launchOutputObserved } from "../domain/terminal/launch-output.js";
export { isClaudeResumeType };

interface ClaudeResumeOptions {
  seatLaunchEnvironment?: SeatLaunchEnvironment | undefined;
  /** Native comms step 3: `transport.native_claude`, read at each resume launch. */
  nativeInboxEnabled?: () => boolean;
  claudeManagedLaunch?: ClaudeManagedLaunch;
  listProcesses?: NativeProcessLister;
  pollMs?: number;
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** OF-167: how long a resume the poll called resumed is given to exit before it is believed. */
  settleMs?: number;
  /** OF-250: DI seam for the rig-body guard hook script path (default: the shipped asset). */
  rigBodyGuardScript?: string;
  /** workspaces-o9o.123: records Code Mode's one-time answer in the Claude home a code_mode seat's restore reads (the launch
   *  adapter's ensureCodeModeAccepted). Best effort: a failure is logged and the restore goes ahead. */
  /** workspaces-o9o.123: records Code Mode's one-time answer in the seat's own Claude home; returns what it did not do, as warnings. */
  prepareCodeMode?: (binding: { nodeId?: NodeId | undefined; cwd?: string | null; permissionMode?: NodeBinding["permissionMode"] }) => string[] | undefined;
  /** workspaces-vj3vg: seeds OpenRig's global skills into the seat's own Claude home (the launch adapter's ensureGlobalSkillSeeds); returns
   *  what it did not do, as warnings. Best effort: the restore goes ahead. */
  prepareGlobalSkills?: (binding: { nodeId?: NodeId | undefined }) => string[];
  /** HarnessTax 3C: reads this seat's activated MCP servers (`nodes.seat_mcp_servers`). */
  readSeatMcpServers?: (nodeId: NodeId) => SeatMcpSelection;
  /** HarnessTax 3C: path-trust I/O port for verifying pinned MCP binaries & arg files. */
  mcpTrustIo?: PathJudgeIo;
  /** HarnessTax 3C: directory where per-seat Claude `--mcp-config` files are written. */
  mcpConfigRoot?: string;
  /** HarnessTax U8 F1: compiled stdio MCP tool-filter proxy entrypoint. */
  mcpFilterProxyPath?: string;
  /** workspaces-pszz: directory where per-seat Claude LSP wrapper plugins are written. */
  lspWrapperRoot?: string;
  /** workspaces-pszz: explicit Claude config dir override (tests). */
  claudeConfigDir?: string;
  /** workspaces-pszz: DI filesystem ops for the LSP wrapper (tests). */
  lspFsOps?: ClaudeLspWrapperFsOps;
}

export class ClaudeResumeAdapter implements ClaudeSeatResume {
  private tmux: TmuxAdapter;
  private options: ClaudeResumeOptions;
  constructor(
    tmux: TmuxAdapter,
    options: ClaudeResumeOptions = {}
  ) {
    this.tmux = tmux;
    this.options = options;
  }

  canResume(resumeType: string | null, resumeToken: string | null): boolean {
    if (!isClaudeResumeType(resumeType)) return false;
    if (!resumeToken) return false;
    return true;
  }

  async resume(
    tmuxSessionName: SessionName,
    resumeType: string | null,
    resumeToken: string | null,
    cwd: string,
    // OPR.0.4.8.3 Seam B: the seat's PERSISTED resolved posture (restore re-derivation);
    // absent = the env decision (0.4.8.2), unchanged.
    resolvedPosture?: "floor" | "full_bypass" | "auto",
    // 0.5.2-07: the seat's SPEC-pinned model. TRAILING param so existing positional callers that pass
    // resolvedPosture as the 5th arg stay correct; threaded so the legacy (non-pod-aware) restore boots
    // the resumed seat on its spec model, not the runtime default; absent → command byte-identical.
    model?: string | null,
    selectedPermissionMode?: string,
    nodeId?: NodeId,
    effort?: string | null,
    nonInterruptive?: boolean,
    kernelAuthority?: boolean,
    teamPermissionDefault?: boolean,
    // The seat's declared `remote_control` (nodes.remote_control): restore must start Claude Code
    // Remote Control again, named by the seat's tmux session name. TRAILING for the same reason as the
    // params above; absent/false → the command is byte-identical.
    remoteControl?: boolean,
    // The seat's declared `ask_in_modal` (nodes.ask_in_modal): restore keeps the ask-in-modal Stop hook in the launch's
    // --settings. TRAILING like remoteControl; absent/false → the command is byte-identical.
    askInModal?: boolean,
    // workspaces-o9o.123: the seat's declared `code_mode` (nodes.code_mode): a Code Mode session resumes only with
    // CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1 (without it claude exits 1). TRAILING like askInModal; absent/false → byte-identical.
    codeMode?: boolean,
    chrome?: boolean,
  ): Promise<ResumeResult> {
    if (!this.canResume(resumeType, resumeToken) || resumeToken === null) {
      return { ok: false, code: "no_resume", message: "Claude resume not available" };
    }
    if (claudeRemoteControlNameMissing(remoteControl, tmuxSessionName)) {
      return { ok: false, code: "resume_failed", message: "claude-code remote_control: the seat has no session name to pass to --remote-control" };
    }

    // OF-250: a restore carries the rig-body guard in its one --settings (operationalLaunchArgs adds it) or does not happen.
    const guardRefusal = claudeRigBodyGuardRefusal(this.options.rigBodyGuardScript);
    if (guardRefusal) return { ok: false, code: "resume_failed", message: guardRefusal };

    // workspaces-t2u2: --model and --effort are CLAUDE_VALUE_FLAGS parsed by claudeSessionIdentity;
    // refuse whitespace or flag-like values fail-closed before preparing homes, writing files, or sending commands.
    const modelCheck = validateClaudeSingleTokenFlag("--model", model);
    if (!modelCheck.ok) return { ok: false, code: "resume_failed", message: modelCheck.error };
    const effortCheck = validateClaudeSingleTokenFlag("--effort", effort);
    if (!effortCheck.ok) return { ok: false, code: "resume_failed", message: effortCheck.error };
    model = modelCheck.value;
    effort = effortCheck.value;

    // OPR.0.4.8.2: the RESTORE path uses the SAME launch-posture decision as fresh launch (the
    // unconditional acceptEdits floor when OFF; the full bypass when YOLO is ON) — every seat.
    // 0.5.2-07: --model matches the fresh-launch adapter (claude-code-adapter), emitted after posture.
    const modelArg = model ? ` --model ${shellQuote(model)}` : "";
    const effortArg = effort ? ` --effort ${shellQuote(effort)}` : "";
    let managed: Awaited<ReturnType<ClaudeManagedLaunch["prepare"]>> | undefined;
    let managedPermissionMode = "";
    if (selectedPermissionMode !== undefined) {
      try {
        const managedLauncher = this.options.claudeManagedLaunch;
        if (!nodeId || !managedLauncher) {
          await unresolvedClaudePermissionModes();
          throw new Error("Claude managed launch unavailable for selected permission mode");
        }
        managed = await managedLauncher.prepare({ nodeId, cwd, session: tmuxSessionName }, selectedPermissionMode);
        managedPermissionMode = selectedPermissionMode;
      } catch (error) { return { ok: false, code: "permission_selection_refused", message: (error as Error).message }; }
    }
    const codeModeWarnings: string[] = [];
    if (codeMode === true) {
      try { codeModeWarnings.push(...(this.options.prepareCodeMode?.({ nodeId, cwd, permissionMode: selectedPermissionMode }) ?? [])); } catch (err) {
        codeModeWarnings.push(`code_mode: Code Mode's one-time answer was not checked: ${(err as Error).message}`);
      }
      for (const warning of codeModeWarnings) console.error(`[openrig] ${warning}`);
    }
    try {
      for (const warning of this.options.prepareGlobalSkills?.({ nodeId }) ?? []) console.error(`[openrig] ${warning}`);
    } catch (err) {
      console.error(`[openrig] global skills: not seeded: ${(err as Error).message}`);
    }
    // workspaces-pszz: root enabled marketplace LSP servers at <runDir> for seat workspaces (<runDir>/.workspaces/<seat>).
    // Fails open with a warning so LSP wrapper errors never block resuming a seat.
    const lspWarnings: string[] = [];
    let disabledLspPlugins: string[] | undefined;
    let lspArgv: string[] = [];
    let lspArg = "";
    if (this.options.lspWrapperRoot) {
      const lspFsOps = this.options.lspFsOps ?? nodeClaudeLspWrapperFsOps();
      const seatConfigDir = nodeId ? this.options.claudeManagedLaunch?.seatConfigDir(nodeId) ?? null : null;
      const claudeConfigDir = resolveClaudeSeatConfigDir({
        seatConfigDir,
        explicitConfigDir: this.options.claudeConfigDir,
        homedir: lspFsOps.homedir,
      });
      const lspWrapper = prepareClaudeSeatLspWrapper({
        cwd,
        sessionName: tmuxSessionName,
        lspWrapperRoot: this.options.lspWrapperRoot,
        claudeConfigDir,
        fsOps: lspFsOps,
      });
      if (lspWrapper.active) {
        disabledLspPlugins = lspWrapper.disabledPluginIds;
        lspArgv = ["--plugin-dir", lspWrapper.pluginDir];
        lspArg = ` --plugin-dir ${shellQuote(lspWrapper.pluginDir)}`;
      }
      const wrapperWarnings = lspWrapper.warnings ?? (!lspWrapper.active && lspWrapper.warning ? [lspWrapper.warning] : []);
      for (const warning of wrapperWarnings) {
        lspWarnings.push(warning);
        console.error(`[openrig] ${warning}`);
      }
    }
    const choice = { kernelAuthority, teamPermissionDefault, nonInterruptive, launchPosture: resolvedPosture, permissionMode: selectedPermissionMode, ...(askInModal ? { askInModal: true } : {}), ...(disabledLspPlugins ? { disabledPlugins: disabledLspPlugins } : {}), nativeInbox:this.options.nativeInboxEnabled?.() ?? false, rigBodyGuardScript: this.options.rigBodyGuardScript };
    const posture = claudePostureFlag(process.env, resolvedPosture, selectedPermissionMode);
    const appliedLaunch = observeClaudePermission(posture);
    const permissionMode = posture + operationalLaunchArg("claude-code", choice);
    let mcpArgv: string[] = [];
    let mcpArg = "";
    if (nodeId && this.options.readSeatMcpServers) {
      const proxyEntryPath = this.options.mcpFilterProxyPath ?? nodePath.resolve(import.meta.dirname, "mcp-tool-filter-proxy.js");
      const rendered = renderClaudeSeatMcpConfig(this.options.readSeatMcpServers(nodeId), cwd, this.options.mcpTrustIo, {
        proxyEntryPath,
        nodeExecPath: process.execPath,
      });
      if (!rendered.ok) return { ok: false, code: "resume_failed", message: rendered.error };
      if (rendered.active) {
        const resolvedConfig = resolveClaudeSeatMcpConfigPath(this.options.mcpConfigRoot, tmuxSessionName);
        if (!resolvedConfig.ok) return { ok: false, code: "resume_failed", message: resolvedConfig.error };
        const { configPath } = resolvedConfig;
        fs.mkdirSync(nodePath.dirname(configPath), { recursive: true });
        fs.writeFileSync(configPath, rendered.configJson, { encoding: "utf-8", mode: 0o600 });
        const allowed = rendered.allowedTools.join(",");
        mcpArgv = ["--mcp-config", configPath, "--strict-mcp-config", ...(allowed ? ["--allowedTools", allowed] : [])];
        mcpArg = ` --mcp-config ${shellQuote(configPath)} --strict-mcp-config${allowed ? ` --allowedTools ${shellQuote(allowed)}` : ""}`;
      }
    }
    const cmd = managed ? managed.command(["--permission-mode", managedPermissionMode, ...operationalLaunchArgs("claude-code", choice), ...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : []), ...claudeRemoteControlArgs(remoteControl, tmuxSessionName), ...(chrome ? ["--chrome"] : []), ...mcpArgv, ...lspArgv, "--resume", resumeToken], { ...claudeResumeLaunchEnv(resumeToken), ...claudeCodeModeEnv(codeMode) })
      : `${claudeResumeLaunchPrefix(resumeToken)}${claudeClassicRendererEnvPrefix(process.env)}${claudeCodeModePrefix(codeMode)}claude ${permissionMode}${modelArg}${effortArg}${claudeRemoteControlArg(remoteControl, tmuxSessionName)}${chrome ? " --chrome" : ""}${mcpArg}${lspArg} --resume ${shellQuote(resumeToken)}`;

    // Every branch stages the command: only the source line is typed into the pane shell, and
    // sendShellCommand owns the Enter and its C-c cleanup.
    const textResult = managed ? await this.tmux.sendShellCommand(tmuxSessionName, cmd, managed.assertCurrent, { asTerminalProgram: true })
      : await this.tmux.sendShellCommand(tmuxSessionName, this.options.seatLaunchEnvironment
        ? await this.options.seatLaunchEnvironment.command(tmuxSessionName, cmd, { runtime: "claude-code", nodeId })
        : cmd, undefined, { sourceInPane: true, asTerminalProgram: true });
    if (!textResult.ok) {
      return { ok: false, code: "resume_failed", message: textResult.message };
    }

    const result = await this.verifyResume(tmuxSessionName, resumeToken).catch((error: unknown): ResumeResult => ({
      ok: false,
      code: "attention_required",
      message: `Claude resume observation unavailable; launch retained: ${error instanceof Error ? error.message : String(error)}`,
    }));
    if (!result.ok) return result;
    // OF-167: the poll's first "resumed" read can be taken while `claude --resume` is still starting, before it prints
    // "No conversation found" and exits. Believe it only if Claude is still there after the settle window.
    const held = await holdResumedPoll("claude-code", result, { session: tmuxSessionName, tmux: this.tmux,
      listProcesses: this.options.listProcesses, sleep: this.options.sleep ?? sleep, settleMs: this.options.settleMs, clock: nodeMonotonicClock });
    if (!held.ok) return held;
    const warnings = [...codeModeWarnings, ...lspWarnings, ...(held.warnings ?? [])];
    return { ...held, appliedLaunch, ...(warnings.length > 0 ? { warnings } : {}) };
  }

  private async verifyResume(tmuxSessionName: SessionName, resumeToken: string): Promise<ResumeResult> {
    const pollMs = this.options.pollMs ?? 200;
    const maxWaitMs = this.options.maxWaitMs ?? 5_000;
    const sleepFn = this.options.sleep ?? sleep;
    const attempts = Math.max(1, Math.floor(maxWaitMs / Math.max(pollMs, 1)) + 1);
    let observedClaude = false;
    let shellReads = 0;

    for (let attempt = 0; attempt < attempts; attempt++) {
      const paneCommand = await this.tmux.getPaneCommand(tmuxSessionName);
      // workspaces-siv6.4: only what this launch wrote; a kept pane still holds an earlier launch's output above it.
      const paneContent = (await captureLaunchOutput(this.tmux, tmuxSessionName, 40)) ?? "";
      const probe = assessNativeResumeProbe({
        runtime: "claude-code",
        paneCommand,
        paneContent,
        launchOutputObserved: launchOutputObserved(this.tmux, tmuxSessionName, paneContent),
      });

      if (probe.code === "no_conversation_found") {
        return {
          ok: false,
          code: "retry_fresh",
          message: "Claude resume failed: no conversation found for the requested session",
        };
      }

      if (await runnerTerminalEnded(this.tmux, tmuxSessionName)) {
        return this.endedResumeResult(tmuxSessionName, probe);
      }

      // L3: Claude resume-selection prompt → attention_required (not failed).
      // The runtime is alive and recoverable but blocked on operator selection.
      // Decision 2 forbids auto-answering; surface evidence and let the
      // operator/UI act, then later reconciliation may upgrade to
      // operator_recovered when the pane reaches usable state.
      if (probe.status === "attention_required") {
        return {
          ok: false,
          code: "attention_required",
          message: probe.code === "claude_chrome_intro" ? `${probe.detail} ${claudeChromeIntroductionRemedy(tmuxSessionName)}` : probe.detail,
          evidence: await joinedPaneEvidence(this.tmux, tmuxSessionName),
        };
      }

      if (probe.status === "resumed") {
        if (await runnerTerminalEnded(this.tmux, tmuxSessionName)) {
          return this.endedResumeResult(tmuxSessionName, probe);
        }
        return { ok: true };
      }

      if (paneCommand === programOfNative("claude-code") || (paneCommand && !isShellForeground(paneCommand.trim().toLowerCase())
        && ["trust_gate", "mcp_gate", "login_required"].includes(probe.code))) observedClaude = true;
      shellReads = observedClaude && isShellForeground((paneCommand ?? "").trim().toLowerCase()) ? shellReads + 1 : 0;
      if (shellReads >= 2) {
        return { ok: false, code: "retry_fresh", message: "Claude resume failed: pane returned to shell instead of entering Claude" };
      }

      if (attempt < attempts - 1) {
        await sleepFn(pollMs);
      }
    }

    const finalCommand = await this.tmux.getPaneCommand(tmuxSessionName);
    const finalContent = (await captureLaunchOutput(this.tmux, tmuxSessionName, 40)) ?? "";
    const finalProbe = assessNativeResumeProbe({
      runtime: "claude-code",
      paneCommand: finalCommand,
      paneContent: finalContent,
      launchOutputObserved: launchOutputObserved(this.tmux, tmuxSessionName, finalContent),
    });

    if (await runnerTerminalEnded(this.tmux, tmuxSessionName)) {
      return this.endedResumeResult(tmuxSessionName, finalProbe);
    }

    if (finalProbe.code === "no_conversation_found") {
      return { ok: false, code: "retry_fresh", message: "Claude resume failed: no conversation found for the requested session" };
    }
    if (finalProbe.status === "attention_required") {
      return { ok: false, code: "attention_required", message: finalProbe.code === "claude_chrome_intro" ? `${finalProbe.detail} ${claudeChromeIntroductionRemedy(tmuxSessionName)}` : finalProbe.detail, evidence: await joinedPaneEvidence(this.tmux, tmuxSessionName) };
    }
    if (finalProbe.status === "resumed") {
      return { ok: true };
    }

    // The exact --resume identity is stronger evidence than a pane command or
    // a version/footer heuristic. Use it only with Claude's interactive prompt
    // visible, and after the untrusted screen classifiers have had their say.
    const mayBeWrappedComposer = finalProbe.status === "inconclusive"
      || finalProbe.code === "returned_to_shell";
    // workspaces-o9o.72: an unreadable process table leaves this proof unknown; it must not read as "not Claude".
    const table = watchProcessTable(this.options.listProcesses);
    if (/(^|\n)\s*❯/.test(finalContent) && mayBeWrappedComposer) {
      const identity = await verifyClaudePaneProcess({
        target: tmuxSessionName,
        tmux: this.tmux,
        listProcesses: table.list,
        expectedToken: resumeToken,
      });
      if (identity) {
        const verifiedProbe = assessNativeResumeProbe({
          runtime: "claude-code",
          paneCommand: finalCommand,
          paneContent: finalContent,
          launchOutputObserved: launchOutputObserved(this.tmux, tmuxSessionName, finalContent),
          claudeResumeIdentityVerified: true,
        });
        if (verifiedProbe.status === "resumed") {
          // The process this check proved is the launch's record of what it started; the caller
          // keeps it rather than reading the pane again.
          const launchedProcess = launchedProcessOf(identity.process);
          return { ok: true, ...(launchedProcess ? { launchedProcess } : {}) };
        }
      }
    }

    if (finalProbe.code === "returned_to_shell" && table.unavailable()) {
      return {
        ok: false,
        code: "attention_required",
        message: "Claude resume could not be verified: the process table could not be read, so Claude's prompt on screen may still be the resumed session; launch retained.",
        evidence: await joinedPaneEvidence(this.tmux, tmuxSessionName),
      };
    }
    if (finalProbe.code === "returned_to_shell") {
      return {
        ok: false,
        code: "attention_required",
        message: `Claude resume was not ready within ${String(maxWaitMs / 1000)} seconds; a shell is visible, but the launch may still start; launch retained.`,
        evidence: await joinedPaneEvidence(this.tmux, tmuxSessionName),
      };
    }

    return {
      ok: false,
      code: "attention_required",
      message: `Claude resume was not ready within ${String(maxWaitMs / 1000)} seconds; launch retained: ${finalProbe.detail}`,
      evidence: await joinedPaneEvidence(this.tmux, tmuxSessionName),
    };
  }

  private async endedResumeResult(tmuxSessionName: SessionName, endedProbe: NativeResumeProbeResult): Promise<ResumeResult> {
    const decision = classifyEndedResumeTerminal("claude-code", endedProbe);
    if (decision.legacyCode === "attention_required") {
      return {
        ok: false,
        code: "attention_required",
        message: endedProbe.code === "claude_chrome_intro" ? `${decision.legacyMessage} ${claudeChromeIntroductionRemedy(tmuxSessionName)}` : decision.legacyMessage,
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
