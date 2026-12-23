// OPR.0.5.1.1 — the stub runtime adapter (A5 / ContextMonitor settlement).
//
// Promotes the claude-stub seed to a first-class `runtime: stub`. Pi-shaped:
// a node-script runner hosted in the seat's normal tmux pane (stub-runner.ts),
// launched via tmux, its readiness read from a runner-authored sidecar — never
// pane heuristics. The stub RUNS the runtime-agnostic lifecycle (real projection
// + startup-file delivery to cwd); it does NOT fabricate outputs (A5 binding:
// the stub TRIGGERS real seams, never FABRICATES).
//
// Step-4 scope (A5 first-production-RED order item 4): the four RuntimeAdapter
// verbs + the runner + registration, turning STEP2/STEP3/FACT2/FACT3 green (and
// FACT4 restore + FACT5a-d readiness). The A5 ContextMonitor GAP-1/GAP-2 edits
// (ctx% via ContextUsageStore) and the four seeded behaviors are later RED-first
// increments (A5 items 5-8) — deliberately NOT here.

import { createHash } from "node:crypto";
import { readPersonaStartupFile } from "./persona-startup-read.js";
import nodePath from "node:path";
import { randomUUID } from "node:crypto";
import type { TmuxAdapter } from "./tmux.js";
import { yoloEnabled, type ResolvedLaunchPosture } from "./yolo-mode.js";
import { runnerTerminalEnded } from "./runner-terminal-ended.js";
import type {
  RuntimeAdapter, NodeBinding, ResolvedStartupFile,
  InstalledResource, ProjectionResult, StartupDeliveryResult, ReadinessResult,
  HarnessLaunchResult, ForkSource,
  FreshLaunchPreflightResult,
} from "../domain/runtime-adapter.js";
import { NO_STARTUP_SEND, resolveConcreteHint } from "../domain/runtime-adapter.js";
import type { ProjectionPlan, ProjectionEntry } from "../domain/projection-planner.js";
import { mergeManagedBlock } from "../domain/managed-blocks.js";
import { nodeGeneratedFileHygieneFiles } from "./node-generated-file-hygiene-files.js";
import { nodeMonotonicClock } from "./node-monotonic-clock.js";
import {
  stubPreseedPath,
  stubSeatSidecarPath, buildStubRunnerCommand, parseStubRunnerState, STUB_RUNNER_EXIT_MARKER,
  type StubRunnerState,
} from "./stub-runner-protocol.js";
import { boundedRunnerExitCode, PANE_TAIL_NOT_STORED, paneTailQuote } from "../domain/launch-failure-report.js";
import { classifyLaunchFailurePane, formatLaunchFailureDiagnosis } from "../domain/launch-failure-classification.js";
import { captureLaunchOutput } from "../domain/terminal/launch-output.js";
import { captureExitedRunnerPane, waitForExitedRunnerTerminalEnd } from "./runner-exit-pane.js";
import type { SessionName } from "../domain/session-name.js";
import type { WorkspaceRepository } from "../domain/workspace-repository.js";

const SHELL_COMMANDS = new Set(["bash", "fish", "nu", "sh", "tmux", "zsh"]);

export interface StubAdapterFsOps {
  readFile(path: string): string;
  readPersonaRole?(path: string): { content: string; raw: Uint8Array; realPath: string };
  writeFile(path: string, content: string): void;
  exists(path: string): boolean;
  mkdirp(path: string): void;
  listFiles?(dirPath: string): string[];
}

export interface StubRuntimeAdapterDeps {
  /** The workspace repository the generated-file hygiene asks git through (startup.ts hands the node adapter). */
  workspaceRepository: WorkspaceRepository;
  tmux: TmuxAdapter;
  /** Real filesystem operations. Absent in minimal/hermetic test constructions —
   *  the adapter then falls back to an in-memory launch record for readiness and
   *  performs NO real filesystem writes (so a `cwd: "."` binding never pollutes
   *  the daemon's own working directory). Production always wires this. */
  fsOps?: StubAdapterFsOps;
  /** Runtime label. Defaults to "stub"; accepted as a dep so a test can name it. */
  runtime?: string;
  /** Absolute path to the compiled stub-runner entry in the daemon dist. When
   *  present, launchHarness spawns the real runner (with a MANDATORY existence
   *  fail-fast); when absent, launchHarness takes the hermetic in-memory path. */
  runnerEntryPath?: string;
  sleep?: (ms: number) => Promise<void>;
  /** Launch-attempt id minting (tests inject; defaults to randomUUID). */
  newLaunchId?: () => string;
  /** workspaces-o9o.136: the HOME the daemon gives every seat (startup.ts daemonHome, set as HOME in launchSessionEnv); the preseed record
   *  goes under it. ONE source: the caller passes it, and the adapter never reads HOME from the env itself (verify-qa review: with HOME
   *  unset the env has none while the seat is still given os.homedir()). Absent or empty: no record is written, and the runner reports
   *  the miss. */
  daemonHome?: string | undefined;
}

/** In-memory launch record: the readiness fallback for the hermetic path (no
 *  fsOps, no runner). Keyed by tmux session. */
interface StubLaunchRecord {
  ready: boolean;
  launchId: string;
  exited?: { code: number | null };
}

export class StubRuntimeAdapter implements RuntimeAdapter {
  readonly runtime: string;
  private tmux: TmuxAdapter;
  private fsOps: StubAdapterFsOps | undefined;
  private runnerEntryPath: string | undefined;
  private sleep: (ms: number) => Promise<void>;
  private newLaunchId: () => string;
  private readonly daemonHome: string | undefined;
  private readonly launchRecords: Map<string, StubLaunchRecord> = new Map();

  private readonly workspaceRepository: WorkspaceRepository;

  constructor(deps: StubRuntimeAdapterDeps) {
    this.workspaceRepository = deps.workspaceRepository;
    this.tmux = deps.tmux;
    this.fsOps = deps.fsOps;
    this.runtime = deps.runtime ?? "stub";
    this.runnerEntryPath = deps.runnerEntryPath;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.newLaunchId = deps.newLaunchId ?? (() => randomUUID());
    this.daemonHome = deps.daemonHome;
  }

  listInstalled(binding: NodeBinding): Promise<InstalledResource[]>;
  listInstalled(): Promise<InstalledResource[]> {
    // A fresh stub seat tracks nothing until projection runs; nothing durable to
    // enumerate at MVP (mirrors terminal/pi-with-no-skills). Honest empty.
    return Promise.resolve([]);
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
        if (this.projectEntry(entry, binding, warnings)) projected.push(entry.effectiveId);
        else skipped.push(entry.effectiveId);
      } catch (err) {
        failed.push({ effectiveId: entry.effectiveId, error: (err as Error).message });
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
        if (!this.fsOps) throw new Error("no fsOps configured — cannot read startup file content");
        const { content, raw, realPath } = readPersonaStartupFile(file, this.fsOps);
        const hint = file.deliveryHint === "auto" ? resolveConcreteHint(file.path, content) : file.deliveryHint;

        switch (hint) {
          case "guidance_merge": {
            const targetPath = nodePath.join(binding.cwd, "AGENTS.md");
            if (!this.mergeGuidance(targetPath, file.path, content, warnings)) continue; // rig-role skip
            break;
          }
          case "skill_install": {
            const targetDir = nodePath.join(binding.cwd, ".openrig", "stub", "skills", nodePath.basename(nodePath.dirname(file.absolutePath)));
            this.fsOps.mkdirp(targetDir);
            this.fsOps.writeFile(nodePath.join(targetDir, nodePath.basename(file.path)), content);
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
          if (raw && realPath) deliveredFiles.push({ absolutePath: file.absolutePath, realPath, digest: createHash("sha256").update(raw).digest("hex") });
        }
      } catch (err) {
        if (file.required) failed.push({ path: file.path, error: (err as Error).message });
      }
    }

    return { delivered, failed, deliveredRoleFiles, ...(deliveredFiles.length ? { deliveredFiles } : {}), ...(warnings.length ? { warnings } : {}) };
  }

  /** Read-only occupant-independent preflight checked BEFORE `rig seat launch --fresh --stop` stops a live occupant. */
  preflightFreshLaunch(): FreshLaunchPreflightResult {
    if (this.runnerEntryPath && (!this.fsOps?.exists(this.runnerEntryPath))) {
      return { ok: false, error: `stub-runner entry not found at ${this.runnerEntryPath} — the daemon package is incomplete` };
    }
    return { ok: true };
  }

  async launchHarness(
    binding: NodeBinding,
    opts: { name: SessionName; resumeToken?: string; forkSource?: ForkSource },
  ): Promise<HarnessLaunchResult> {
    if (!binding.tmuxSession) {
      return { ok: false, error: "No tmux session bound — cannot launch the stub harness" };
    }
    if (opts.resumeToken && opts.forkSource) {
      return { ok: false, error: "resumeToken and forkSource are mutually exclusive — pick one" };
    }
    if (opts.forkSource) {
      // The stub runtime has no native fork primitive (the seeded behaviors do not
      // include session fork); refuse clearly rather than guess (contract rule).
      return { ok: false, error: "stub runtime has no native fork primitive; remove session_source for stub members" };
    }

    const sessionName = binding.tmuxSession;
    const launchId = this.newLaunchId();

    if (this.runnerEntryPath) {
      // PRODUCTION path: spawn the real pane-hosted runner.
      // MANDATORY runner-existence fail-fast (A5 HIGH-6): a missing packaged runner
      // is a hard, immediate failure, never a silent hang.
      if (!this.fsOps?.exists(this.runnerEntryPath)) {
        return { ok: false, error: `stub-runner entry not found at ${this.runnerEntryPath} — the daemon package is incomplete` };
      }
      const posture: ResolvedLaunchPosture = yoloEnabled(process.env, binding.launchPosture) ? "full_bypass" : "floor";
      const cmd = buildStubRunnerCommand({
        runnerEntryPath: this.runnerEntryPath,
        sessionName,
        cwd: binding.cwd,
        launchId,
        posture,
        resumeToken: opts.resumeToken,
      });
      // workspaces-o9o.136: the preseed record for THIS launch, under the daemon's HOME, before the runner starts. A failed write is not a
      // launch failure: the runner then says on its pane that the preseed did not reach it, which is the visible outcome GAP-7 asks for.
      if (this.daemonHome) {
        try {
          const preseed = stubPreseedPath(this.daemonHome, sessionName);
          this.fsOps.mkdirp(nodePath.dirname(preseed));
          this.fsOps.writeFile(preseed, JSON.stringify({ launchId }));
        } catch { /* reported by the runner, on the pane */ }
      }
      // Staged: only `/bin/sh <path>` is typed into the pane shell, and the script execs the runner.
      const textResult = await this.tmux.sendShellCommand(sessionName, cmd, undefined, { execInScript: true, asTerminalProgram: true });
      if (!textResult.ok) return { ok: false, error: `Failed to send stub launch command: ${textResult.message}` };

      const ready = await this.waitForRunnerReady(binding, launchId);
      if (!ready.ok) return ready.failure;
      return { ok: true, resumeToken: opts.resumeToken, resumeType: opts.resumeToken ? "stub_session" : undefined };
    }

    // HERMETIC path (no runner configured): record the launch as the readiness
    // source and return. No real filesystem write — a `cwd: "."` binding never
    // pollutes the daemon's own working directory.
    this.launchRecords.set(sessionName, { ready: true, launchId });
    return { ok: true, resumeToken: opts.resumeToken, resumeType: opts.resumeToken ? "stub_session" : undefined };
  }

  async checkReady(binding: NodeBinding): Promise<ReadinessResult> {
    const sessionName = binding.tmuxSession;
    if (!sessionName) return { ready: false, reason: "No tmux session bound" };

    // Readiness EVIDENCE: the runner-authored sidecar when fsOps is wired
    // (production + FACT5), else the in-memory launch record (hermetic FACT3/FACT4).
    const state: StubRunnerState | StubLaunchRecord | null = this.fsOps
      ? this.readReadinessSidecar(binding.cwd)
      : this.launchRecords.get(sessionName) ?? null;

    if (!state) return { ready: false, reason: "stub seat has not reported readiness", code: "awaiting_runtime" };
    if (state.exited) {
      const code: unknown = state.exited.code;
      return { ready: false, reason: `stub-runner exited (code ${typeof code === "number" ? String(code) : "unknown"})`, code: "runner_exited" };
    }
    if (!state.ready) return { ready: false, reason: "stub-runner has not reported ready yet", code: "awaiting_runtime" };

    // Liveness cross-checks — ONLY where the tmux surface supports them (production
    // wires a full tmux; hermetic constructions pass a minimal/empty tmux, so the
    // in-memory record above is authoritative and tmux is never touched). A ready
    // sidecar/record does NOT prove current liveness on its own: a dead runner
    // leaves the pane at a shell, and a stale sidecar can outlive it.
    if (this.fsOps) {
      if (typeof this.tmux.hasSession === "function") {
        if (!(await this.tmux.hasSession(sessionName))) {
          if (await runnerTerminalEnded(this.tmux, sessionName)) return { ready: false, reason: "stub-runner exited: its terminal has ended", code: "runner_exited" };
          return { ready: false, reason: "tmux session not responsive" };
        }
      }
      if (typeof this.tmux.getPaneCommand === "function") {
        const paneCommand = (await this.tmux.getPaneCommand(sessionName)) ?? "";
        if (SHELL_COMMANDS.has(paneCommand)) {
          return { ready: false, reason: "stub readiness is stale; the pane is back at a shell", code: "runner_exited" };
        }
      }
    }

    return { ready: true };
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private readReadinessSidecar(cwd: string): StubRunnerState | null {
    if (!this.fsOps) return null;
    const sidecarPath = stubSeatSidecarPath(cwd);
    if (!this.fsOps.exists(sidecarPath)) return null;
    try {
      return parseStubRunnerState(this.fsOps.readFile(sidecarPath));
    } catch {
      return null;
    }
  }

  private async waitForRunnerReady(
    binding: NodeBinding,
    launchId: string,
  ): Promise<{ ok: true } | { ok: false; failure: HarnessLaunchResult }> {
    const pollMs = 250;
    const attempts = 60; // ~15s: runner boot + first sidecar write
    for (let attempt = 0; attempt < attempts; attempt++) {
      const state = this.readReadinessSidecar(binding.cwd);
      // Launch-attempt scoping (Pi precedent): only THIS attempt's sidecar counts,
      // so a durable artifact from a prior runner instance cannot false-green or
      // false-fail this launch.
      if (state?.launchId === launchId) {
        if (state.exited) {
          // Durable errors contain no pane text; only a fixed diagnosis code/guidance and bounded exit status enter.
          const sessionName = binding.tmuxSession;
          const paneContent = sessionName
            ? await captureExitedRunnerPane("stub", STUB_RUNNER_EXIT_MARKER, () => this.joinedPane(sessionName), this.sleep, attempts, pollMs)
            : "";
          if (sessionName) {
            await waitForExitedRunnerTerminalEnd(this.tmux, sessionName, this.sleep, attempts, pollMs);
          }
          const diagnosis = classifyLaunchFailurePane("stub", paneContent);
          const tail = paneTailQuote(paneContent);
          return {
            ok: false,
            failure: {
              ok: false,
              error: `stub launch failed: the runner exited (code ${boundedRunnerExitCode(state.exited.code)})${PANE_TAIL_NOT_STORED} [check=runner_exited]${formatLaunchFailureDiagnosis(diagnosis)}`,
              recovery: "attention_required",
              ...(tail ? { paneTail: tail } : {}),
            },
          };
        }
        if (state.ready) return { ok: true };
      }
      if (attempt < attempts - 1) await this.sleep(pollMs);
    }
    const paneContent = await this.joinedPane(binding.tmuxSession);
    const diagnosis = classifyLaunchFailurePane("stub", paneContent);
    const tail = paneTailQuote(paneContent);
    return {
      ok: false,
      failure: {
        ok: false,
        error: `stub launch: timed out waiting for the runner to report ready${PANE_TAIL_NOT_STORED} [check=runner_not_ready]${formatLaunchFailureDiagnosis(diagnosis)}`,
        recovery: "attention_required",
        ...(tail ? { paneTail: tail } : {}),
      },
    };
  }

  /** This launch's recent pane text with soft-wrapped lines joined (workspaces-o9o.3, workspaces-siv6.4, workspaces-iefen),
   *  so a token wider than the pane is redacted whole and an earlier launch's scrollback never classifies this launch; "" when unreadable. */
  private async joinedPane(sessionName: SessionName | null | undefined): Promise<string> {
    if (!sessionName) return "";
    try {
      return (await captureLaunchOutput(this.tmux, sessionName, 40, { joinWrappedLines: true })) ?? "";
    } catch {
      return "";
    }
  }

  private projectEntry(entry: ProjectionEntry, binding: NodeBinding, warnings: string[]): boolean {
    if (!this.fsOps) return false;
    if (entry.category === "guidance" && entry.mergeStrategy === "managed_block") {
      const targetPath = nodePath.join(binding.cwd, "AGENTS.md");
      return this.mergeGuidance(targetPath, entry.effectiveId, this.fsOps.readFile(entry.absolutePath), warnings);
    }
    if (entry.category === "skill") {
      const targetDir = nodePath.join(binding.cwd, ".openrig", "stub", "skills", entry.effectiveId);
      this.fsOps.mkdirp(targetDir);
      let isDir = false;
      if (this.fsOps.listFiles) {
        try {
          isDir = this.fsOps.listFiles(entry.absolutePath).length > 0;
        } catch {
          // File-shaped sources make the production listFiles (recursive
          // fs.readdirSync walk) throw ENOTDIR — treat the entry as file-shaped.
          isDir = false;
        }
      }
      if (isDir && this.fsOps.listFiles) {
        for (const file of this.fsOps.listFiles(entry.absolutePath)) {
          const dest = nodePath.join(targetDir, file);
          this.fsOps.mkdirp(nodePath.dirname(dest));
          this.fsOps.writeFile(dest, this.fsOps.readFile(nodePath.join(entry.absolutePath, file)));
        }
      } else {
        this.fsOps.writeFile(nodePath.join(targetDir, nodePath.basename(entry.absolutePath)), this.fsOps.readFile(entry.absolutePath));
      }
      return true;
    }
    // Plugins / subagents / runtime resources have no stub projection target at MVP.
    return false;
  }

  private mergeGuidance(targetPath: string, blockId: string, content: string, warnings: string[]): boolean {
    if (!this.fsOps) return false;
    // Per-seat rig-role content collides across pod-mates when merged into a shared
    // cwd file; it is delivered via send_text instead (mirrors the other adapters).
    if (blockId === "rig-role") return false;
    mergeManagedBlock(this.fsOps, targetPath, blockId, content, {
      warnings,
      replaceBlockIds: blockId === "openrig-start.md" ? ["using-openrig.md"] : [],
      repository: this.workspaceRepository,
      hygieneFiles: nodeGeneratedFileHygieneFiles,
      monotonicClock: nodeMonotonicClock,
    });
    return true;
  }
}
