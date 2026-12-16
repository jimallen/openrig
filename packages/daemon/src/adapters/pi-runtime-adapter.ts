// OPR.0.4.6.PI1 — the Pi runtime adapter (RPC-first, runner-in-a-pane).
//
// The adapter launches the OpenRig-owned pi-runner inside the seat's normal
// tmux pane; the runner hosts `pi --mode rpc` (headless JSONL — Pi's
// first-class integration surface). send/capture stay tmux-native and are NOT
// adapter methods (the runner forwards pane stdin to RPC prompt/steer and
// mirrors a legible transcript to pane stdout); activity + session identity
// come from Pi's typed RPC events + get_state via the runner's sidecar and
// bus emission — never pane scraping (BR-1). TUI-native Pi is a SEPARATE
// future contract, never a hidden mode here (BR-2).

import { readPersonaStartupFile } from "./persona-startup-read.js";
import nodePath from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { TmuxAdapter } from "./tmux.js";
import type { SeatLaunchEnvironment } from "../domain/seat-launch-environment.js";
import { piTrust } from "./yolo-mode.js";
import type {
  RuntimeAdapter, NodeBinding, ResolvedStartupFile,
  InstalledResource, ProjectionResult, StartupDeliveryResult, ReadinessResult,
  HarnessLaunchResult, ForkSource, RunnerReadinessTarget,
  FreshLaunchPreflightTarget, FreshLaunchPreflightResult,
} from "../domain/runtime-adapter.js";
import type { AgentActivity } from "../domain/agent-activity.js";
import { instantOf } from "../domain/time-values.js";
import type { PiSeatLiveIdentity } from "../domain/provider/pi/pi-seat-identity.js";
import { NO_STARTUP_SEND, resolveConcreteHint, RUNNER_PASTE_OPEN_REASON, RUNNER_PASTE_LEFTOVER_REASON, RUNNER_STARTING_REASON } from "../domain/runtime-adapter.js";
import type { ProjectionPlan, ProjectionEntry } from "../domain/projection-planner.js";
import { validateResumeToken } from "../domain/resume-token-validation.js";
import { mergeManagedBlock } from "../domain/managed-blocks.js";
import { nodeGeneratedFileHygieneFiles } from "./node-generated-file-hygiene-files.js";
import { prepareSeatHomeAgentsFile, writeSeatHomeAgentsAtomic, type SeatHomeAgentsFsOps } from "../domain/seat-home-agents.js";
import { nodeSeatHomeAgentsFsOps } from "./node-seat-home-files.js";
import { observePiResourceTrust } from "../domain/permission-drift.js";
import { boundedRunnerExitCode, PANE_TAIL_NOT_STORED, paneTailQuote } from "../domain/launch-failure-report.js";
import { classifyLaunchFailurePane, formatLaunchFailureDiagnosis } from "../domain/launch-failure-classification.js";
import { runnerTerminalEnded } from "./runner-terminal-ended.js";
import {
  piSeatPaths, parsePiRunnerState, buildPiRunnerCommand, buildPendingRunnerState, piLaunchPending,
  piSidecarAlive, PI_SIDECAR_ALIVE_WINDOW_MS, PI_RUNNER_EXIT_MARKER,
  type PiRunnerState, type PiModelErrorLoop, type RunnerRuntime,
  type PiModelOverrides, type PiSkillOverride,
} from "./pi-runner-protocol.js";
import {
  applyPiProjectSkillsSettings, applyPiSkillsSettings,
  preflightPiProjectSkillsSettings, preflightPiSkillsSettings,
  type PiSettingsFs,
} from "./pi-settings.js";
import type { PiLaunchMode } from "../domain/provider/pi/pi-launch-mode.js";
import { defaultPiTuiRunnerEntryPath } from "./pi-tui-launch.js";
import { shellQuote } from "./shell-quote.js";
import { renderPiSeatMcpConfig } from "../domain/seat/seat-mcp-render.js";
import type { PathJudgeIo, SeatMcpSelection } from "../domain/provider/codex/codex-mcp-servers.js";
import type { NodeId } from "../domain/node-id.js";
import type { SessionName } from "../domain/session-name.js";
import { UNAVAILABLE_WORKSPACE_REPOSITORY, type WorkspaceRepository } from "../domain/workspace-repository.js";
import { captureLaunchOutput } from "../domain/terminal/launch-output.js";
import { captureExitedRunnerPane } from "./runner-exit-pane.js";

const SHELL_COMMANDS = new Set(["bash", "fish", "nu", "sh", "tmux", "zsh"]);

export interface PiAdapterFsOps {
  readFile(path: string): string;
  readFileBytes?(path: string): Uint8Array;
  readPersonaRole?(path: string): { content: string; raw: Uint8Array; realPath: string };
  writeFile(path: string, content: string): void;
  exists(path: string): boolean;
  mkdirp(path: string): void;
  listFiles?(dirPath: string): string[];
  statMode?(path: string): number;
  chmod?(path: string, mode: number): void;
}

export interface PiRuntimeAdapterDeps {
  /** The workspace repository the generated-file hygiene asks git through (startup.ts hands the node adapter); none handed: unavailable, never "not a repository". */
  workspaceRepository?: WorkspaceRepository;
  tmux: TmuxAdapter;
  seatLaunchEnvironment?: SeatLaunchEnvironment | undefined;
  fsOps: PiAdapterFsOps;
  /** Root under which every Pi seat gets its isolated state dir (FR-7).
   *  Typically <OPENRIG_HOME>/state/pi. */
  stateRoot: string;
  /** Absolute path to the compiled pi-runner entry in the daemon dist. */
  runnerEntryPath: string;
  /** Trust posture for managed launches (BR-5 — always explicit; ambient
   *  `ask` silently skips in RPC mode). Default: "no-approve" (the
   *  conservative floor; seat-level guidance/skills live in the seat's
   *  managed agent dir, which needs no project trust). */
  trustPosture?: "approve" | "no-approve" | undefined;
  sleep?: (ms: number) => Promise<void>;
  /** Launch-attempt id minting (tests inject; defaults to randomUUID). */
  newLaunchId?: () => string;
  /** OPR.0.7.0.2: whether usage.pi_cost_facts is on, read at each launch (absent = off). */
  usageFactsEnabled?: () => boolean;
  /** OPR.0.7.0.2 K4: whether usage.pi_openrouter_charge is on, read at each launch (absent = off). */
  openRouterChargeEnabled?: () => boolean;
  /** The seat's extra environment names (spec `env_passthrough`), by session name; absent or [] = the baseline. */
  envPassthroughFor?: (sessionName: SessionName) => string[];
  /** OF-270: the seat's model overrides (spec `model_overrides`), by session name, read at each launch; absent or undefined = none. */
  modelOverridesFor?: (sessionName: SessionName) => PiModelOverrides | undefined;
  /** OF-279: the host's operator Pi login folder (`pi.operator_login_dir`), read at each launch; absent or undefined = no link. */
  operatorLoginDirFor?: () => string | undefined;
  /** OF-279: the seat's `pi.link_operator_models`, by session name, read at each launch; absent = false. */
  linkOperatorModelsFor?: (sessionName: SessionName) => boolean;
  /** workspaces-sgwi: the seat's `pi.skills` override list, by session name, read at provisioning and launch; absent = settings.json untouched. */
  piSkillsFor?: (sessionName: SessionName) => readonly PiSkillOverride[] | undefined;
  /** Test seam for settings.json reconciliation I/O (defaults to realPiSettingsFs). */
  piSettingsFs?: PiSettingsFs;
  /** The clock `sendReadiness` judges the sidecar's alive tick against (tests inject; defaults to the wall clock). */
  now?: () => Date;
  /** HarnessTax 3B-tui: "tui" launches interactive `pi` directly in the pane (with openrig-tui-bridge.mjs);
   *  "rpc" launches the legacy `pi-runner` wrapper. Live daemon wiring passes `resolvePiLaunchMode()` ("tui" default). */
  launchMode?: PiLaunchMode;
  /** Test seam for interactive TUI extension discovery. */
  tuiAssetsDir?: string;
  /** HarnessTax 3C: reads this seat's activated MCP servers (`nodes.seat_mcp_servers`). */
  readSeatMcpServers?: (nodeId: NodeId) => SeatMcpSelection;
  /** HarnessTax 3C: path-trust I/O port for verifying pinned MCP binaries & arg files. */
  mcpTrustIo?: PathJudgeIo;
}

export class PiRuntimeAdapter implements RuntimeAdapter {
  readonly runtime: RunnerRuntime = "pi";
  private tmux: TmuxAdapter;
  private seatLaunchEnvironment: SeatLaunchEnvironment | undefined;
  private fs: PiAdapterFsOps;
  protected stateRoot: string;
  private runnerEntryPath: string;
  private trustPosture: "approve" | "no-approve";
  private sleep: (ms: number) => Promise<void>;
  private newLaunchId: () => string;
  private usageFactsEnabled: () => boolean;
  private openRouterChargeEnabled: () => boolean;
  private envPassthroughFor: (sessionName: SessionName) => string[];
  private modelOverridesFor: (sessionName: SessionName) => PiModelOverrides | undefined;
  private operatorLoginDirFor: () => string | undefined;
  private linkOperatorModelsFor: (sessionName: SessionName) => boolean;
  private piSkillsFor: ((sessionName: SessionName) => readonly PiSkillOverride[] | undefined) | undefined;
  private piSettingsFs: PiSettingsFs | undefined;
  private now: () => Date;
  private launchMode: PiLaunchMode;
  private tuiAssetsDir: string | undefined;
  private readSeatMcpServers: ((nodeId: NodeId) => SeatMcpSelection) | undefined;
  private mcpTrustIo: PathJudgeIo | undefined;

  private readonly workspaceRepository: WorkspaceRepository;

  constructor(deps: PiRuntimeAdapterDeps) {
    this.workspaceRepository = deps.workspaceRepository ?? UNAVAILABLE_WORKSPACE_REPOSITORY;
    this.now = deps.now ?? (() => new Date());
    this.usageFactsEnabled = deps.usageFactsEnabled ?? (() => false);
    this.openRouterChargeEnabled = deps.openRouterChargeEnabled ?? (() => false);
    this.envPassthroughFor = deps.envPassthroughFor ?? (() => []);
    this.modelOverridesFor = deps.modelOverridesFor ?? (() => undefined);
    this.operatorLoginDirFor = deps.operatorLoginDirFor ?? (() => undefined);
    this.linkOperatorModelsFor = deps.linkOperatorModelsFor ?? (() => false);
    this.piSkillsFor = deps.piSkillsFor;
    this.piSettingsFs = deps.piSettingsFs;
    this.tmux = deps.tmux;
    this.seatLaunchEnvironment = deps.seatLaunchEnvironment;
    this.fs = deps.fsOps;
    this.stateRoot = deps.stateRoot;
    this.runnerEntryPath = deps.runnerEntryPath;
    this.trustPosture = deps.trustPosture ?? "no-approve";
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.newLaunchId = deps.newLaunchId ?? (() => randomUUID());
    this.launchMode = deps.launchMode ?? "rpc";
    this.tuiAssetsDir = deps.tuiAssetsDir;
    this.readSeatMcpServers = deps.readSeatMcpServers;
    this.mcpTrustIo = deps.mcpTrustIo;
  }

  /** The pi-runner sidecar reader shape resume-token-capture consumes
   *  (deriveResumeToken's piRunnerStateStore dep). */
  readSessionFile(sessionName: SessionName): { ok: true; sessionFile: string } | { ok: false; reason: string } {
    const state = this.readRunnerState(sessionName);
    if (state === null) {
      const { runnerStatePath } = piSeatPaths(this.stateRoot, sessionName);
      return this.fs.exists(runnerStatePath)
        ? { ok: false, reason: "parse_error" }
        : { ok: false, reason: "missing_sidecar" };
    }
    if (!state.sessionFile) return { ok: false, reason: "missing_sidecar" };
    return { ok: true, sessionFile: state.sessionFile };
  }

  listInstalled(binding: NodeBinding): Promise<InstalledResource[]> {
    const results: InstalledResource[] = [];
    const sessionName = binding.tmuxSession;
    if (!sessionName) return Promise.resolve(results);
    const { agentDir } = piSeatPaths(this.stateRoot, sessionName);
    const skillsDir = nodePath.join(agentDir, "skills");
    if (this.fs.exists(skillsDir) && this.fs.listFiles) {
      for (const file of this.fs.listFiles(skillsDir)) {
        results.push({ effectiveId: file, category: "skill", installedPath: nodePath.join(skillsDir, file) });
      }
    }
    return Promise.resolve(results);
  }

  /** Conflict detection must inspect this seat's copy, not a Claude sibling. */
  skillTargetPath(tmuxSession: SessionName | null, effectiveId: string): string | null {
    if (!tmuxSession) return null;
    return nodePath.join(piSeatPaths(this.stateRoot, tmuxSession).agentDir, "skills", effectiveId, "SKILL.md");
  }

  project(plan: ProjectionPlan, binding: NodeBinding): Promise<ProjectionResult> {
    const projected: string[] = [];
    const warnings: string[] = [];
    const skipped: string[] = [];
    const failed: { effectiveId: string; error: string }[] = [];

    for (const entry of plan.entries) {
      // The planner compares only SKILL.md for directory skills. Helpers can
      // change independently, so still copy the selected directory on reapply.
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

    // workspaces-sgwi: reconcile declared `pi.skills` into `<stateRoot>/<seat>/agent/settings.json`
    // and `<cwd>/.pi/settings.json` (projectOverrides.skills for cwd/ancestor `.agents/skills/`)
    // at Pi seat provisioning; when absent, neither settings.json is touched.
    if (this.runtime === "pi" && binding.tmuxSession) {
      const skills = this.piSkillsFor?.(binding.tmuxSession);
      if (skills !== undefined) {
        const { agentDir } = piSeatPaths(this.stateRoot, binding.tmuxSession);
        this.fs.mkdirp(agentDir);
        const applied = applyPiSkillsSettings({
          stateRoot: this.stateRoot,
          agentDir,
          skills,
          fsOps: this.piSettingsFs,
        });
        if (!applied.ok) {
          failed.push({ effectiveId: "pi.skills", error: applied.error });
        } else if (binding.cwd) {
          const projectApplied = applyPiProjectSkillsSettings({
            cwd: binding.cwd,
            skills,
            fsOps: this.piSettingsFs,
          });
          if (!projectApplied.ok) {
            failed.push({ effectiveId: "pi.skills", error: projectApplied.error });
          }
        }
      }
    }

    return Promise.resolve({ projected, skipped, failed, ...(warnings.length ? { warnings } : {}) });
  }

  async deliverStartup(files: ResolvedStartupFile[], binding: NodeBinding, sendInteractiveText?: (text: string, file: ResolvedStartupFile) => Promise<void>): Promise<StartupDeliveryResult> {
    const warnings: string[] = [];
    let delivered = 0;
    const failed: { path: string; error: string }[] = [];
    const deliveredFiles: NonNullable<StartupDeliveryResult["deliveredFiles"]> = [];
    const deliveredRoleFiles: string[] = [];

    for (const file of files) {
      try {
        const { content, raw, realPath } = readPersonaStartupFile(file, this.fs);
        const hint = file.deliveryHint === "auto" ? resolveConcreteHint(file.path, content) : file.deliveryHint;

        switch (hint) {
          case "guidance_merge": {
            // ADDITIVE context-file merge (never replace Pi's default system prompt).
            // #64: `seat_home` writes into PI_CODING_AGENT_DIR/AGENTS.md so tracked repo AGENTS.md stays clean.
            const target = this.resolvePiGuidanceTarget(binding);
            const merged = this.mergeGuidance(target.path, file.path, content, warnings, target.isSeatHome);
            if (!merged) continue; // rig-role skip: do not count as delivered
            break;
          }
          case "skill_install": {
            if (!binding.tmuxSession) throw new Error("No tmux session bound — cannot resolve the Pi seat state dir");
            const { agentDir } = piSeatPaths(this.stateRoot, binding.tmuxSession);
            const targetDir = nodePath.join(agentDir, "skills", nodePath.basename(nodePath.dirname(file.absolutePath)));
            this.fs.mkdirp(targetDir);
            this.fs.writeFile(nodePath.join(targetDir, nodePath.basename(file.path)), content);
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
    if (this.runtime === "pi" && this.readSeatMcpServers) {
      const rendered = renderPiSeatMcpConfig(this.readSeatMcpServers(target.nodeId), target.cwd, this.mcpTrustIo);
      if (!rendered.ok) return { ok: false, error: rendered.error };
    }
    const piSkills = this.runtime === "pi" ? this.piSkillsFor?.(opts.name) : undefined;
    if (piSkills !== undefined) {
      const paths = piSeatPaths(this.stateRoot, opts.name);
      const agentCheck = preflightPiSkillsSettings({
        stateRoot: this.stateRoot,
        agentDir: paths.agentDir,
        skills: piSkills,
        fsOps: this.piSettingsFs,
      });
      if (!agentCheck.ok) return { ok: false, error: `pi.skills: ${agentCheck.error}` };
      if (target.cwd) {
        const projectCheck = preflightPiProjectSkillsSettings({
          cwd: target.cwd,
          skills: piSkills,
          fsOps: this.piSettingsFs,
        });
        if (!projectCheck.ok) return { ok: false, error: `pi.skills: ${projectCheck.error}` };
      }
    }
    return { ok: true };
  }

  async launchHarness(
    binding: NodeBinding,
    opts: { name: SessionName; resumeToken?: string; forkSource?: ForkSource },
  ): Promise<HarnessLaunchResult> {
    if (!binding.tmuxSession) {
      return { ok: false, error: "No tmux session bound — cannot launch the Pi harness" };
    }
    if (opts.resumeToken && opts.forkSource) {
      return { ok: false, error: "resumeToken and forkSource are mutually exclusive — pick one" };
    }

    let forkRef: string | undefined;
    if (opts.forkSource) {
      if (opts.forkSource.kind !== "native_id") {
        return {
          ok: false,
          error: `${this.runtime} fork: ref.kind="${opts.forkSource.kind}" is not supported in v1; use ref.kind="native_id" with the parent session file path or session id`,
        };
      }
      forkRef = opts.forkSource.value?.trim();
      if (!forkRef) {
        return { ok: false, error: `${this.runtime} fork: forkSource.value is required (parent session file path or session id)` };
      }
    }

    if (opts.resumeToken) {
      // Validity floor before we type anything into the pane.
      const validation = validateResumeToken(this.runtime, opts.resumeToken);
      if (!validation.ok) {
        return { ok: false, error: `${this.runtime} resume: ${validation.error}` };
      }
      if (!this.fs.exists(opts.resumeToken)) {
        // Session file gone — the honest outcome is the caller's stop-and-ask
        // (awaiting-decision), never a silent fresh start (BR-6).
        return { ok: false, error: `${this.runtime} resume: the persisted session file no longer exists`, recovery: "retry_fresh", missingConversation: true };
      }
    }

    const sessionName = binding.tmuxSession;
    const paths = piSeatPaths(this.stateRoot, sessionName);
    this.fs.mkdirp(paths.agentDir);
    this.fs.mkdirp(paths.sessionsDir);

    // HarnessTax 3C + U8 F2: render activated Pi MCP servers into the seat's isolated
    // PI_CODING_AGENT_DIR/mcp.json with non-allowlisted tools hidden + project collision check.
    // When no server is active (`set-mcp off`), remove any stale seat-owned regular `mcp.json`
    // so disabled servers never keep running across relaunches.
    if (this.runtime === "pi" && this.readSeatMcpServers) {
      const rendered = renderPiSeatMcpConfig(this.readSeatMcpServers(binding.nodeId), binding.cwd, this.mcpTrustIo);
      if (!rendered.ok) return { ok: false, error: rendered.error };
      const mcpJsonPath = nodePath.join(paths.agentDir, "mcp.json");
      if (rendered.active) {
        this.fs.writeFile(mcpJsonPath, rendered.mcpJson);
        if (this.fs.chmod) try { this.fs.chmod(mcpJsonPath, 0o600); } catch { /* best-effort */ }
      } else if (this.seatHomeOps().lstat(mcpJsonPath) === "file") {
        this.seatHomeOps().removeFile(mcpJsonPath);
      }
    }

    // workspaces-sgwi: reconcile `pi.skills` into `<stateRoot>/<seat>/agent/settings.json`
    // and `<cwd>/.pi/settings.json` at launch as well as provisioning; when absent, neither is touched.
    const piSkills = this.runtime === "pi" ? this.piSkillsFor?.(sessionName) : undefined;
    if (piSkills !== undefined) {
      const applied = applyPiSkillsSettings({
        stateRoot: this.stateRoot,
        agentDir: paths.agentDir,
        skills: piSkills,
        fsOps: this.piSettingsFs,
      });
      if (!applied.ok) return { ok: false, error: `pi.skills: ${applied.error}` };
      if (binding.cwd) {
        const projectApplied = applyPiProjectSkillsSettings({
          cwd: binding.cwd,
          skills: piSkills,
          fsOps: this.piSettingsFs,
        });
        if (!projectApplied.ok) return { ok: false, error: `pi.skills: ${projectApplied.error}` };
      }
    }

    // Launch-attempt scoping (guard fold): overwrite any stale sidecar from a
    // prior runner instance with a pending record BEFORE the command is typed,
    // and only trust sidecar states stamped with THIS attempt's launchId.
    // The prior record is read FIRST so the durable catch-up cursor
    // (lastEntryId, FR-5) survives the reset.
    const useTui = this.launchMode === "tui";
    const launchId = this.newLaunchId();
    const prior = this.readRunnerState(sessionName);
    this.fs.writeFile(
      paths.runnerStatePath,
      JSON.stringify(buildPendingRunnerState(launchId, new Date().toISOString(), prior)),
    );

    const trust = piTrust(this.trustPosture, process.env, binding.launchPosture);
    const appliedLaunch = observePiResourceTrust(trust);
    const entryPath = useTui ? defaultPiTuiRunnerEntryPath(this.runnerEntryPath) : this.runnerEntryPath;
    let cmd = buildPiRunnerCommand({
      runtime: this.runtime,
      runnerEntryPath: entryPath,
      sessionName,
      stateRoot: this.stateRoot,
      cwd: binding.cwd,
      model: binding.model,
      // OPR.0.4.8.2: Pi RESOURCE TRUST (not a permission policy). YOLO forces `approve` on every
      // seat; otherwise the configured posture. Same decision used on the restore path (pi-resume).
      trust,
      sessionFile: opts.resumeToken,
      forkRef,
      launchId,
      usageFacts: this.runtime === "pi" && this.usageFactsEnabled(),
      openRouterCharge: this.runtime === "pi" && this.openRouterChargeEnabled(),
      envPassthrough: this.envPassthroughFor(sessionName),
      modelOverrides: this.runtime === "pi" ? this.modelOverridesFor(sessionName) : undefined,
      operatorLoginDir: this.runtime === "pi" ? this.operatorLoginDirFor() : undefined,
      linkOperatorModels: this.runtime === "pi" ? this.linkOperatorModelsFor(sessionName) : false,
      piSkills,
      codeMode: this.runtime === "pi" ? binding.codeMode === true : undefined,
    });
    if (useTui && this.tuiAssetsDir) {
      cmd = `${cmd} --assets-dir ${shellQuote(this.tuiAssetsDir)}`;
    }

    const command = this.runtime === "pi" && this.seatLaunchEnvironment
      ? await this.seatLaunchEnvironment.command(sessionName, cmd, { nodeId: binding.nodeId, generation: binding.launchGeneration, runtime: this.runtime })
      : cmd;
    // Stage long commands without leaving a shell above the live runner.
    let textResult = await this.tmux.sendShellCommand(sessionName, command, undefined, { stageIfLong: true, execInScript: true, asTerminalProgram: true });
    // This refusal precedes any input: retain the bare-command fallback when routing cannot fit.
    if (!textResult.ok && textResult.code === "launch_path_too_long" && command !== cmd) {
      // workspaces-f286 review: the retry keeps the git hook override when its line fits; the bare command is the last resort.
      const send = (line: string) => this.tmux.sendShellCommand(sessionName, line, undefined, { stageIfLong: true, execInScript: true, asTerminalProgram: true });
      const launchEnvironment = this.seatLaunchEnvironment;
      textResult = launchEnvironment ? await launchEnvironment.retryTooLongLaunch(sessionName, cmd, send) : await send(cmd);
    }
    if (!textResult.ok) {
      return { ok: false, error: `Failed to send launch command: ${textResult.message}` };
    }

    // The runner writes the sidecar after its first successful get_state;
    // that sidecar (not pane content) is the token source of truth (FR-5).
    const state = await this.waitForRunnerReady(sessionName, launchId);
    if (!state.ok) return state.failure;

    const sessionFile = state.value.sessionFile;
    if (!sessionFile) {
      return { ok: false, error: `${this.runtime} launch: the runner became ready but reported no session file` };
    }
    if (forkRef && sessionFile === forkRef) {
      // The adapter contract requires the NEW post-fork token, never the
      // parent's (runtime-adapter.ts fork rule).
      return { ok: false, error: `${this.runtime} fork: the runner reported the parent session file instead of the post-fork child` };
    }
    const validation = validateResumeToken(this.runtime, sessionFile);
    if (!validation.ok) {
      return { ok: false, error: `${this.runtime} launch: the runner reported a malformed session file (${validation.error})` };
    }

    return { ok: true, resumeToken: validation.token, resumeType: `${this.runtime}_session_file`, appliedLaunch };
  }

  async checkReady(binding: NodeBinding): Promise<ReadinessResult> {
    if (!binding.tmuxSession) {
      return { ready: false, reason: "No tmux session bound" };
    }
    const alive = await this.tmux.hasSession(binding.tmuxSession);
    if (!alive) {
      if (await runnerTerminalEnded(this.tmux, binding.tmuxSession)) return { ready: false, reason: `${this.runtime}-runner exited: its terminal has ended`, code: "runner_exited" };
      return { ready: false, reason: "tmux session not responsive" };
    }
    // Guard fold (stale artifacts): a sidecar or scrollback marker can outlive
    // the runner process, so a ready signal counts ONLY while the pane's
    // foreground process is not back at a shell (a dead runner leaves the
    // pane at the shell; READY scrollback and a stale ready sidecar do not
    // make a stopped seat ready).
    const paneCommand = (await this.tmux.getPaneCommand(binding.tmuxSession)) ?? "";
    const atShell = SHELL_COMMANDS.has(paneCommand);
    const state = this.readRunnerState(binding.tmuxSession);
    if (state?.exited) {
      const code: unknown = state.exited.code;
      return { ready: false, reason: `${this.runtime}-runner exited (code ${typeof code === "number" ? String(code) : "unknown"})`, code: "runner_exited" };
    }
    if (state?.ready) {
      // OF-129: the same alive window as sendReadiness. A ready sidecar whose alive tick stopped was
      // left by a runner that hung or was killed without an `exited` record; the pane can show another process, and the
      // READY line is still in scrollback, so neither makes the seat ready. A sidecar with no `aliveAt` is an older runner
      // and is believed as before (piSidecarAlive).
      if (!piSidecarAlive(state, this.now().getTime())) {
        return { ready: false, reason: `${this.runtime}-runner sidecar has had no alive tick for over ${String(PI_SIDECAR_ALIVE_WINDOW_MS / 1000)} s (the runner is gone or hung)`, code: "runner_stale" };
      }
      if (atShell) {
        return { ready: false, reason: `${this.runtime}-runner sidecar says ready but the pane is back at a shell (runner process gone)`, code: "runner_exited" };
      }
      return { ready: true };
    }
    // Runner-authored pane marker as the secondary signal (FR-2) — still the
    // runner's own output, never Pi TUI heuristics; same foreground guard.
    // workspaces-siv6.4: only this launch's output (when its line was staged); an earlier runner's ERROR line survives in a kept pane.
    const paneContent = (await captureLaunchOutput(this.tmux, binding.tmuxSession, 40)) ?? "";
    const marker = "[pi-runner]";
    if (paneContent.includes(`${marker} ERROR`)) {
      return { ready: false, reason: `${this.runtime}-runner reported an error in the pane`, code: "runner_error" };
    }
    if (paneContent.includes(`${marker} EXITED`)) {
      return { ready: false, reason: `${this.runtime}-runner exited`, code: "runner_exited" };
    }
    if (this.launchMode === "tui") {
      // Interactive Pi TUI owns the TTY and never prints a READY pane marker; readiness relies on runner-state.json.
      return { ready: false, reason: `${this.runtime}-tui-runner readiness relies on runner-state.json, which is not ready or unreadable`, code: "awaiting_runtime" };
    }
    if (paneContent.includes(`${marker} READY`)) {
      if (atShell) {
        return { ready: false, reason: "READY marker is stale scrollback; the pane is back at a shell", code: "runner_exited" };
      }
      return { ready: true };
    }
    return { ready: false, reason: `${this.runtime}-runner has not reported ready yet`, code: "awaiting_runtime" };
  }

  /** OF-88: the runner's answer for `rig send`, from its sidecar, so a runner pane is never read by the pane
   *  classifier (a reply ending in a question looked like a prompt). Null (never a throw) means "no runner answer"
   *  and send gating falls back to today's hook-and-pane logic: no sidecar, not ready, exited, a sidecar from a
   *  runner older than OF-88 (no `busy` field), or one whose alive tick (`aliveAt`, OF-119) has stopped: a runner
   *  that hung, or died without an `exited`. A sidecar with no `aliveAt` at all is a runner older than OF-119 and is
   *  believed as before. The transport also applies the shell-foreground clause at the seam, which retires a
   *  sidecar left by a killed runner whose pane went back to a shell. */
  sendReadiness(target: RunnerReadinessTarget): Promise<AgentActivity | null> {
    let state: PiRunnerState | null;
    try { state = this.readRunnerState(target.sessionName); } catch { return Promise.resolve(null); }
    const nowMs = this.now().getTime();
    const base = { evidenceSource: "runner_sidecar" as const, sampledAt: instantOf(new Date(nowMs)), evidence: null, runtime: this.runtime };
    // workspaces-d7l: the launch's own record, not yet replaced by its runner. Text typed now arrives before the runner reads its input,
    // split from its marker, so every direct send refuses (session-transport RUNNER_SEAM_FAILURES) until this launch's runner is ready.
    if (state && piLaunchPending(state)) return Promise.resolve({ ...base, state: "unknown", reason: RUNNER_STARTING_REASON });
    if (!state || !state.ready || state.exited || typeof state.busy !== "boolean") return Promise.resolve(null);
    if (!piSidecarAlive(state, nowMs)) return Promise.resolve(null);
    // Only idle or running, from `busy`. OMP attention (a model error, a cancelled approval) is display-only for send
    // gating: the runner cancels the approval itself, so no prompt waits in the pane, and its remedy is a new
    // instruction, which `rig send` must be able to deliver. The code stays visible through the Notification hook.
    // OF-148: an unclosed paste holds the pane input, so a send would be swallowed or torn. Believed only here, after the
    // alive window above: a hung or dead runner cannot hold a send refused forever. An older runner never writes it.
    if (state.pasteOpen === true) return Promise.resolve({ ...base, state: "needs_input", reason: RUNNER_PASTE_OPEN_REASON });
    // OF-153: a recovered lost paste still on the editor line; same alive-window belief as pasteOpen.
    if (state.pasteLeftover === true) return Promise.resolve({ ...base, state: "needs_input", reason: RUNNER_PASTE_LEFTOVER_REASON });
    if (state.busy) return Promise.resolve({ ...base, state: "running", reason: "run_active" });
    return Promise.resolve({ ...base, state: "idle", reason: "runner_idle" });
  }

  /** Roadmap #41: implements the domain PiSeatIdentityReader port by reading the seat's runner sidecar
   *  and checking liveness + on-disk session file existence. Returns null when no readable sidecar exists. */
  readLiveIdentity(sessionName: string): PiSeatLiveIdentity | null {
    let state: PiRunnerState | null;
    try { state = this.readRunnerState(sessionName); } catch { return null; }
    if (!state) return null;
    const sessionFile = typeof state.sessionFile === "string" && state.sessionFile.length > 0 ? state.sessionFile : null;
    const sessionFileExists = sessionFile !== null && this.fs.exists(sessionFile);
    return {
      ready: state.ready === true,
      alive: piSidecarAlive(state, this.now().getTime()),
      exited: state.exited !== undefined,
      sessionFile,
      sessionFileExists,
    };
  }

  /** OF-286: what the runner publishes of this seat's model errors. `observed` is false when the sidecar is no answer (missing, not ready,
   *  exited, or not live): the seat is then neither looping nor recovered as far as anyone can tell. A published flag this reader does not
   *  understand reads as no flag. Reads the sidecar only: nothing here gates a send or changes the seat's activity. */
  readModelErrorLoop(sessionName: string): { observed: boolean; loop: PiModelErrorLoop | null; launchId?: string } {
    let state: PiRunnerState | null;
    try { state = this.readRunnerState(sessionName); } catch { return { observed: false, loop: null }; }
    if (!state || !state.ready || state.exited || !piSidecarAlive(state, this.now().getTime())) return { observed: false, loop: null };
    const launchId = typeof state.launchId === "string" ? { launchId: state.launchId } : {};
    const l = state.modelErrorLoop as Partial<PiModelErrorLoop> | undefined;
    const isTime = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));
    const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1;
    if (!l || !isCount(l.count) || !isCount(l.total) || !isTime(l.since) || !isTime(l.lastAt) || typeof l.lastError !== "string"
      || (l.gaveUpAt !== undefined && !isTime(l.gaveUpAt))) return { observed: true, loop: null, ...launchId };
    // An unknown reason is dropped rather than refusing the whole flag: the seat is still flagged, only the reason is not understood.
    return { observed: true, loop: { count: l.count, total: l.total, since: l.since, lastAt: l.lastAt, lastError: l.lastError, ...(l.gaveUpAt !== undefined ? { gaveUpAt: l.gaveUpAt } : {}),
      ...(l.reason === "provider-rejected" ? { reason: l.reason } : {}) }, ...launchId };
  }

  /** OF-286: the flag, or null. */
  modelErrorLoop(sessionName: string): PiModelErrorLoop | null {
    return this.readModelErrorLoop(sessionName).loop;
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private readRunnerState(sessionName: string): PiRunnerState | null {
    const { runnerStatePath } = piSeatPaths(this.stateRoot, sessionName);
    if (!this.fs.exists(runnerStatePath)) return null;
    try {
      return parsePiRunnerState(this.fs.readFile(runnerStatePath));
    } catch {
      return null;
    }
  }

  private async waitForRunnerReady(
    sessionName: SessionName,
    launchId: string,
  ): Promise<{ ok: true; value: PiRunnerState } | { ok: false; failure: HarnessLaunchResult }> {
    const pollMs = 250;
    const attempts = 60; // ~15s: runner boot + pi spawn + first get_state
    for (let attempt = 0; attempt < attempts; attempt++) {
      const state = this.readRunnerState(sessionName);
      // Launch-attempt scoping: only THIS attempt's sidecar states count.
      // Stale ready/exited records from prior instances are ignored, and
      // stale pane markers in scrollback are never consulted here — the
      // launch-scoped sidecar is authoritative (the runner writes a pending
      // record immediately at startup and exited on death).
      if (state?.launchId === launchId) {
        if (state.exited) {
          const paneContent = await captureExitedRunnerPane(this.runtime, PI_RUNNER_EXIT_MARKER,
            () => this.joinedPane(sessionName), this.sleep, attempts, pollMs);
          // Durable errors contain no pane text; only a fixed diagnosis code/guidance and bounded exit status enter.
          const diagnosis = classifyLaunchFailurePane(this.runtime, paneContent);
          const tail = paneTailQuote(paneContent);
          return {
            ok: false,
            failure: {
              ok: false,
              error: `${this.runtime} launch failed: the runner exited (code ${boundedRunnerExitCode(state.exited.code)})${PANE_TAIL_NOT_STORED} [check=runner_exited]${formatLaunchFailureDiagnosis(diagnosis)}`,
              recovery: "attention_required",
              ...(tail ? { paneTail: tail } : {}),
            },
          };
        }
        if (state.ready) return { ok: true, value: state };
      }
      if (attempt < attempts - 1) await this.sleep(pollMs);
    }
    const paneContent = await this.joinedPane(sessionName);
    const diagnosis = classifyLaunchFailurePane(this.runtime, paneContent);
    const tail = paneTailQuote(paneContent);
    return {
      ok: false,
      failure: {
        ok: false,
        error: `${this.runtime} launch: timed out waiting for the runner to report ready${PANE_TAIL_NOT_STORED} [check=runner_not_ready]${formatLaunchFailureDiagnosis(diagnosis)}`,
        recovery: "attention_required",
        ...(tail ? { paneTail: tail } : {}),
      },
    };
  }

  /** This launch's recent pane text with soft-wrapped lines joined (workspaces-o9o.3, workspaces-siv6.4, workspaces-iefen),
   *  so a token wider than the pane reaches redaction whole and an earlier launch's scrollback never classifies this launch. */
  private async joinedPane(sessionName: SessionName): Promise<string> {
    return (await captureLaunchOutput(this.tmux, sessionName, 40, { joinWrappedLines: true })) ?? "";
  }

  private seatHomeOps(): SeatHomeAgentsFsOps {
    return nodeSeatHomeAgentsFsOps;
  }

  /** #64: resolve where Pi managed guidance blocks land (`<cwd>/AGENTS.md` or `<PI_CODING_AGENT_DIR>/AGENTS.md`).
   *  When `seat_home` is selected, refuses any symlinked ancestor directory and materializes any leaf symlink
   *  into a seat-owned regular file via atomic temp-file + rename so shared files are never mutated. */
  private resolvePiGuidanceTarget(binding: NodeBinding): { path: string; isSeatHome: boolean } {
    if (binding.piManagedBlockDestination === "seat_home" && binding.tmuxSession) {
      const seatAgents = nodePath.join(piSeatPaths(this.stateRoot, binding.tmuxSession).agentDir, "AGENTS.md");
      const prep = prepareSeatHomeAgentsFile(this.seatHomeOps(), seatAgents, this.stateRoot);
      if (!prep.ok) throw new Error(prep.error);
      return { path: seatAgents, isSeatHome: true };
    }
    return { path: nodePath.join(binding.cwd, "AGENTS.md"), isSeatHome: false };
  }

  private projectEntry(entry: ProjectionEntry, binding: NodeBinding, warnings: string[]): boolean {
    if (entry.category === "guidance" && entry.mergeStrategy === "managed_block") {
      const target = this.resolvePiGuidanceTarget(binding);
      const content = this.fs.readFile(entry.absolutePath);
      return this.mergeGuidance(target.path, entry.effectiveId, content, warnings, target.isSeatHome);
    }

    if (entry.category === "skill") {
      if (!binding.tmuxSession) return false;
      const { agentDir } = piSeatPaths(this.stateRoot, binding.tmuxSession);
      const targetDir = nodePath.join(agentDir, "skills", entry.effectiveId);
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
        for (const file of this.fs.listFiles(entry.absolutePath)) {
          const dest = nodePath.join(targetDir, file);
          this.fs.mkdirp(nodePath.dirname(dest));
          this.fs.writeFile(dest, this.fs.readFile(nodePath.join(entry.absolutePath, file)));
          this.preserveMode(nodePath.join(entry.absolutePath, file), dest);
        }
      } else {
        this.fs.writeFile(
          nodePath.join(targetDir, nodePath.basename(entry.absolutePath)),
          this.fs.readFile(entry.absolutePath),
        );
        this.preserveMode(entry.absolutePath, nodePath.join(targetDir, nodePath.basename(entry.absolutePath)));
      }
      return true;
    }

    // Plugins / subagents / runtime resources have no Pi projection target at
    // MVP (PRD §7 out-of-scope) — an honest skip, never a misdelivery.
    return false;
  }

  private preserveMode(source: string, target: string): void {
    if (this.fs.statMode && this.fs.chmod) this.fs.chmod(target, this.fs.statMode(source) & 0o777);
  }

  private mergeGuidance(targetPath: string, blockId: string, content: string, warnings: string[], isSeatHome = false): boolean {
    // Mirrors the Claude/Codex adapters: per-seat `rig-role` content collides
    // across pod-mates when merged into a shared cwd file; it is delivered via
    // send_text instead. See ADR-0006.
    if (blockId === "rig-role") {
      console.log(
        `[openrig] skip: effectiveId is rig-role, per-seat delivery via send_text path required (target=${targetPath})`
      );
      return false;
    }
    const mergeFs = isSeatHome
      ? {
          exists: (p: string) => this.seatHomeOps().lstat(p) !== "missing",
          readFile: (p: string) => this.seatHomeOps().readFile(p),
          mkdirp: (p: string) => { this.seatHomeOps().mkdirp(p); },
          writeFile: (p: string, next: string) => {
            const wrote = writeSeatHomeAgentsAtomic(this.seatHomeOps(), p, next, this.stateRoot);
            if (!wrote.ok) throw new Error(wrote.error);
          },
        }
      : this.fs;
    mergeManagedBlock(mergeFs, targetPath, blockId, content, {
      warnings,
      replaceBlockIds: blockId === "openrig-start.md" ? ["using-openrig.md"] : [],
      repository: this.workspaceRepository,
      hygieneFiles: nodeGeneratedFileHygieneFiles,
    });
    return true;
  }
}
