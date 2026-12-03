import { createHash } from "node:crypto";
import { UNAVAILABLE_HOME_RESOLVER, type ResolveHomeDirByPid } from "./codex-thread-id.js";
import { UNAVAILABLE_PROCESS_TABLE } from "./process-table.js";
import fs from "node:fs";
import { credentialFileOpsFrom, readCredentialFileWith, seatCredentialLinkPolicy } from "./credential-file.js";
import nodePath from "node:path";
import Database from "better-sqlite3";
import type BetterSqlite3 from "better-sqlite3";
import type { ArbitratedSeatState } from "./activity-taxonomy.js";
import type { EventBus } from "./event-bus.js";
import type { SessionRecords } from "./session-records.js";
import type { HarnessLaunchResult, NodeBinding } from "./runtime-adapter.js";
import type { PersistedEvent, RigEvent } from "./types.js";
import {
  codexCommandIsAppServer, codexCommandResumeToken, UNAVAILABLE_NATIVE_LISTER, listNativeProcessesBestEffort, ProcessTableUnavailableError, processArgv, verifyCodexPaneProcess,
  type NativeProcessLister, type NativeProcessRow,
} from "./native-process-lineage.js";
import { CodexThreadIdResolver, resolveCodexDbPaths } from "./codex-thread-id.js";
import { resolveSharedCodexHome } from "./shared-codex-home.js";
import { isShellForeground } from "./shell-classifier.js";
import { terminatePaneInPlace, type PaneCutoverTiming } from "./pane-cutover.js";
import { rebindAndVerifyPaneIdentity } from "./seat-attention-reconciler.js";
import { seatId } from "./seat/seat.js";
import type { SeatWriter } from "./seat/seat-writer.js";
import type { HostEnvironment } from "./host-environment.js";
import type { RunningCodexLaunch } from "./provider/codex/running-codex-launch.js";
import { emittedEffortFromArgv } from "./seat-effort.js";
import { CODEX_NETWORK_DEFAULT_OVERRIDE } from "./provider/codex/codex-network-default.js";
import { CODEX_APP_SERVER_THREAD_SOURCES, CODEX_SEAT_WRAPPER_NAME, codexServerWritableRoots, codexSocketRestartCauseFile, codexSocketServerLogFile,
  type CodexSocketRelaunch, type CodexSocketRestartCause } from "./provider/codex/codex-seat-socket-launch.js";
import { readSeatLastRestart, SEAT_RESTART_FINISHED_EVENT, type SeatRestartCause } from "./seat/seat-restart-result.js";
import { readStoredJsonObject } from "./stored-json.js";
import { getSeatCwdFault, seatCwdFaultReason, seatCwdFixAdvice, type SeatCwdFault } from "./cwd-resolution.js";
import { registeredPaneOf, registeredPaneSql } from "./binding-pane.js";
import { sameProcessIdentity } from "./process-start-clock.js";
import type { LogicalId } from "./logical-id.js";
import type { RigId } from "./rig-id.js";
import { isStagedSendScriptPath } from "./staged-send-script.js";
import { type SeatTerminalSurface } from "./seat-terminal.js";
import type { NodeId } from "./node-id.js";
import type { SessionName } from "./session-name.js";

/**
 * OPR.0.7.0.5 — restart ONE Codex seat in place so it reads its Codex home's current account: the same
 * conversation, resumed in the same pane, with the settings it is running with now, except reasoning effort,
 * which follows the seat's saved choice like every managed continuation (OPR.0.7.0.7). It never launches fresh,
 * forks, re-delivers startup context or retries; it never switches an account or reads token-bearing files.
 *
 * Reusable primitive: gates, the in-place resume for both pane shapes, and the per-seat report. Callers
 * (SeatLifecycleService) resolve the seat, hold its lifecycle lease and apply the shared refusals first.
 *
 * What it does NOT prove: that Codex saved its rollout before TERM/KILL, or that a stop part-way through
 * leaves history intact. Timing is not evidence of either; both are NOT VERIFIED until measured natively.
 */

export type InPlaceRestartTmux = Pick<SeatTerminalSurface,
  | "getPanePid" | "getPaneCommand" | "listPanes" | "getSessionEnv" | "signalPid" | "setRemainOnExit"
  | "signalPaneProcess" | "isPaneDead" | "respawnPane" | "getPaneLocalOption" | "restorePaneOption"
  | "capturePaneHistory">;

/** The Codex runtime adapter's resume surface this operation reuses. */
export interface InPlaceCodexLauncher {
  /** With a socket running launch (workspaces-kox5) the command runs the seat's wrapper again and `socket` names what it starts: the
   *  remote TUI's and the app-server's Codex words and the seat home the wrapper exports. `core` stays the paste resume, which resumes
   *  the conversation by hand. */
  buildResumeCommand(binding: NodeBinding, opts: { name: SessionName; resumeToken: string; running?: RunningCodexLaunch }):
    Promise<{ ok: true; command: string; core: string; socket?: CodexSocketRelaunch } | { ok: false; error: string }>;
  verifyResumeInPane(tmuxSession: SessionName, resumeToken: string): Promise<HarnessLaunchResult>;
  /** Types a built command into the pane's shell and verifies the resume, preparing nothing again. */
  sendResumeCommand(tmuxSession: SessionName, command: string, resumeToken: string): Promise<HarnessLaunchResult>;
  /** Config keys the launcher sets only for presentation (what the terminal shows), never for how Codex runs. A difference in
   *  one of them between the running Codex and the relaunch is not settings drift. None when not declared. */
  readonly presentationConfigKeys?: readonly string[];
}

/** What one process shows about itself, read without touching any credential: cwd, executable, and only
 *  the named environment values below. Other environment values are never kept. */
export interface ProcessFacts {
  cwd: string | null;
  exe: string | null;
  env: { CODEX_HOME?: string; HOME?: string };
  /** Names (never values) of API-key variables present. A name alone does not establish billing. */
  apiKeyEnvNames: string[];
}

/** kox5 F1 round 3: whether an earlier restart's cause record is gone before this restart's respawn. */
export type RestartCauseClear = { cleared: true } | { cleared: false; reason: string };
export type RestartCauseAttempt = { ok: true; id: string } | { ok: false; reason: string };

export interface InPlaceRestartIo {
  readProcess(pid: number): Promise<ProcessFacts | null>;
  /** The conversation a Codex process's own native logs name. `of`: a TUI (its own `cli` threads), or a socket seat's app-server, which
   *  logs its remote TUI's thread (workspaces-kox5, measured: the remote TUI logs none). */
  readThreadId(pid: number, startedAt: string, codexHome: string, of?: "tui" | "app_server"): Promise<string | undefined>;
  /** `cli_auth_credentials_store` from the home's config.toml: the value, null when unset, undefined when unreadable. */
  readCredentialStore(codexHome: string): string | null | undefined;
  /** stat (never read) of the home's auth.json. */
  statAuthFile(codexHome: string): { mtimeMs: number } | null;
  findRollout(codexHome: string, conversationId: string): string | null;
  readRolloutTail(path: string): string | null;
  /** What is wrong with the folder the relaunch would be handed (null when it is a directory). Never creates it. */
  seatCwdFault(cwd: string): SeatCwdFault | null;
  /** kox5 F1 re-review: remove the cause a socket seat's wrapper recorded in `seatHome` (codexSocketRestartCauseFile), before a respawn,
   *  so an earlier restart's record is never read as this one's. Absent is fine; a link is removed, never followed. Round 3: says when
   *  a record is still there because it could not be removed, and why; the restart then never reads it. */
  clearRestartCause(seatHome: string): RestartCauseClear;
  /** Create this attempt's private rendezvous after the previous state was cleared. */
  prepareRestartCause(seatHome: string): RestartCauseAttempt;
  /** The cause the wrapper recorded in `seatHome`, or null when there is none, it is not a regular file, or it names no known cause. */
  readRestartCause(seatHome: string, attempt: string): CodexSocketRestartCause | null;
}

export interface InPlaceRestartDeps {
  personaLaunchWriter?: import("./persona-release-drift.js").PersonaLaunchWriter;
  /** The host, for the home the thread-id read falls back to. */
  host: Pick<HostEnvironment, "homeDir" | "accountHomeDir" | "environment">;
  db: BetterSqlite3.Database;
  sessionRecords: SessionRecords;
  /** Where the replacement's identity check records what it observed (workspaces-pocg.10.5.6). */
  seatWriter: SeatWriter;
  eventBus: EventBus;
  tmux: InPlaceRestartTmux;
  codex: InPlaceCodexLauncher;
  activity?: { getSeatState(nodeId: NodeId): ArbitratedSeatState | null } | null;
  listProcesses?: NativeProcessLister;
  /** Reads a process's HOME (the node adapter's, wired from the composition root); none handed: no home is known. */
  resolveHomeDirByPid?: ResolveHomeDirByPid;
  io?: Partial<InPlaceRestartIo>;
  timing?: Partial<PaneCutoverTiming>;
  now?: () => Date;
  /** When this daemon process started. A started restart older than this can't still be running. */
  daemonStartedAt?: Date;
}

/** The seat as the caller resolved it, under its lifecycle lease. */
export interface InPlaceRestartTarget {
  seat: { rigId: RigId; rigName: string; logicalId: LogicalId; nodeId: NodeId };
  sessionId: string;
  sessionName: SessionName;
  /** Saved choices for the seat's next managed launch. The restart keeps EFFECTIVE settings, except effort,
   *  which the binding carries from the shared resolver (seat-effort.ts). */
  saved: { model: string | null; effort: string | null; codexConfigProfile: string | null;
    /** Where the saved effort comes from. Only an explicit seat choice may change effort in place. */
    effortSource?: "seat_choice" | "authored" | "runtime_default" };
  binding: NodeBinding;
}

export type InPlaceRestartRefusalCode =
  | "pane_unverified" | "pane_shape_unknown" | "resume_binding_unverified" | "settings_unverified"
  | "settings_drift" | "restart_in_progress" | "relaunch_unavailable" | "tmux_probe_failed" | "seat_cwd_unusable"
  /** workspaces-hfdb.3: the seat's Codex is a remote TUI on the seat's own app-server; an in-place restart does not handle that seat. */
  | "socket_seat"
  /** The process table could not be read (workspaces-o9o.72): the seat's Codex is unknown, not absent. */
  | "process_table_unavailable";

export interface InPlaceRestartRefusal { ok: false; code: InPlaceRestartRefusalCode; message: string; guidance?: string; detail?: unknown }

export type InPlaceRestartOutcome = "restarted_account_unverified" | "not_started" | "incomplete" | "native_unknown";

/** `script_backed` (OF-200, hc): the pane's root IS OpenRig's staged launch script (`/bin/sh <script>`, which replaced the login shell) and Codex is its
 *  child, so Codex's end is the terminal's end and there is no shell to type a resume into: the restart stops Codex, waits for the terminal to end,
 *  and respawns it with the resume command, as for `direct_native`. */
/** `socket_backed` (workspaces-kox5, hc): the seat's Codex is a remote TUI on the seat's own app-server, both children of OpenRig's socket
 *  wrapper, which is the pane root or the child of the staged launch script that is (measured, evidence q23v). The TUI's end ends the
 *  wrapper, which stops its server first, and so the terminal: the restart stops the TUI and respawns the terminal through the wrapper. */
type PaneShape = "shell_backed" | "direct_native" | "script_backed" | "socket_backed";

export interface EffectiveSettings {
  model: string | null; profile: string | null; sandbox: string | null; approval: string | null;
  bypass: boolean; config: string[];
}

export interface InPlaceRestartReport {
  ok: true;
  planOnly: boolean;
  outcome?: InPlaceRestartOutcome;
  message: string;
  seat: InPlaceRestartTarget["seat"];
  sessionName: SessionName;
  pane: string;
  paneShape: PaneShape;
  conversationId: string;
  conversationProof: "argv" | "native_logs";
  activity: { state: "working" | "needs_input" | "idle" | "unknown"; needsInput: number | null; detail: string };
  childProcesses: Array<{ pid: number; name: string }>;
  settings: {
    effective: EffectiveSettings; saved: InPlaceRestartTarget["saved"]; note: string;
    /** OPR.0.7.0.7: the effort flag the running Codex was launched with, and the one the relaunch sends. */
    effort: { running: string | null; relaunch: string | null; changes: boolean; source: "seat_choice" | "authored" | "runtime_default" };
  };
  codexHome: string;
  billingRoute: { state: "unknown"; detail: string; apiKeyEnvNames: string[] };
  account: AccountEvidence;
  peers: PeerReport[];
  oldProcess: { pid: number; startedAt: string | null };
  newProcess?: { pid: number; startedAt: string | null; sameExecutable: boolean | null };
  paneHeld?: { option: "remain-on-exit"; value: "on"; previous: string | null; detail: string };
  /** After a failed direct-native stop or respawn: the pane and the original process, as observed. */
  observedAfterStop?: { pane: "present" | "gone" | "unknown"; process: "running" | "exited" | "unknown"; detail: string };
  /** A restart of this seat that started under an earlier daemon run and never recorded a result. */
  staleRestart?: { startedAt: string; oldPid: number | null; pane: string | null; detail: string };
  /** The seat's latest recorded in-place restart result, if any, with its cause when one was recorded (kox5 F1 re-review). */
  lastRestart?: { outcome: string; finishedAt: string; cause?: { cause: SeatRestartCause; detail: string } };
  /** kox5 F1 re-review: why a socket seat's restart failed, as its wrapper recorded it. */
  restartCause?: { cause: SeatRestartCause; detail: string };
  remainingStep?: string;
  recoveryCommand?: string;
  couldNotSee?: string[];
  warnings: string[];
}

export interface AccountEvidence {
  verdict: "unverified";
  credentialStore: { value: string | null; state: "read" | "unset" | "unreadable"; detail: string };
  authFile: { changedBeforeRestart: boolean | null; detail: string };
  startupGate: string | null;
  notVerified: string[];
}

export interface PeerReport {
  logicalId: LogicalId;
  sessionName: SessionName | null;
  home: "same" | "different" | "unknown";
  effect: string;
}

export type InPlaceVerifyResult =
  | {
      ok: true;
      seat: InPlaceRestartTarget["seat"];
      outcome: "moved" | "restarted_account_unverified";
      message: string;
      toolTurn: { completed: number; errors: number; since: string; state: "observed" | "not_observed" | "unreadable" };
      accountEvidence: { state: "matched" | "not_matched" | "not_requested" | "not_observed"; detail: string };
    }
  | { ok: false; code: "no_restart_recorded" | "restart_not_completed" | "seat_restarted_since" | "process_table_unavailable"; message: string };

const RESTART_STARTED = "seat.restart_in_place_started" as const;
const RESTART_FINISHED = SEAT_RESTART_FINISHED_EVENT;
const API_KEY_NAMES = ["OPENAI_API_KEY", "CODEX_API_KEY"];
const NOT_VERIFIED = [
  "Which account the restarted Codex actually uses: only `--verify` with --expect-account and a completed tool turn can confirm it.",
  "Whether Codex saved the conversation before it exited (TERM, then KILL after the timeout).",
];

interface Observed {
  ok: true; report: InPlaceRestartReport; codexPid: number; codexStartedAt: string | null; panePid: number;
  relaunch: { command: string; core: string; socket?: CodexSocketRelaunch }; priorRemainOnExit: string | null;
  cwd: string; oldExe: string | null;
  /** A socket seat's app-server, which must be gone (its thread writer lock released) before the relaunch. */
  server: NativeProcessRow | null;
}

interface RestartProgress { stage: string; paneHeld: InPlaceRestartReport["paneHeld"] }

export class CodexInPlaceRestart {
  private readonly io: InPlaceRestartIo;
  private readonly timing: PaneCutoverTiming;
  private readonly listProcesses: NativeProcessLister;
  /** For observeCodex, which must tell an unreadable table from "no Codex" (workspaces-o9o.72). */
  private readonly listProcessesStrict: NativeProcessLister;
  private readonly now: () => Date;
  private readonly daemonStartedAt: Date;

  constructor(private readonly deps: InPlaceRestartDeps) {
    this.io = { ...defaultInPlaceRestartIo(deps.host, deps.resolveHomeDirByPid ?? UNAVAILABLE_HOME_RESOLVER), ...deps.io };
    this.timing = {
      pollMs: deps.timing?.pollMs ?? 100,
      timeoutMs: deps.timing?.timeoutMs ?? 3_000,
      sleep: deps.timing?.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    };
    // Best effort: every use here reads [] as unknown (a refusal before anything stops, or "unknown" after); an unreadable
    // table must not turn a refusal into a 500 (workspaces-o9o.67).
    this.listProcesses = deps.listProcesses ?? (() => listNativeProcessesBestEffort(UNAVAILABLE_PROCESS_TABLE));
    this.listProcessesStrict = deps.listProcesses ?? UNAVAILABLE_NATIVE_LISTER;
    this.now = deps.now ?? (() => new Date());
    this.daemonStartedAt = deps.daemonStartedAt ?? new Date(Date.now() - process.uptime() * 1000);
  }

  /** The newest started-event seq for a node; a request records it before waiting for the lifecycle lease. */
  latestStartedSeq(nodeId: NodeId): number {
    return this.deps.eventBus.eventLog.nodeEventsNewestFirst(nodeId, [RESTART_STARTED], 1)[0]?.seq ?? 0;
  }

  /** Every gate, read-only. Returns the report a restart would start from, or the refusal it would give. */
  async plan(target: InPlaceRestartTarget): Promise<InPlaceRestartReport | InPlaceRestartRefusal> {
    const observed = await this.observe(target, null);
    if (!observed.ok) return observed;
    return { ...observed.report, message: "Preview only: nothing was stopped or restarted." };
  }

  async execute(target: InPlaceRestartTarget, input: { reason: string; operator: string | null; seenStartedSeq: number }): Promise<InPlaceRestartReport | InPlaceRestartRefusal> {
    const observed = await this.observe(target, input.seenStartedSeq);
    if (!observed.ok) return observed;
    const { report } = observed;
    const { sessionName, seat } = target;
    this.persist({
      type: RESTART_STARTED, rigId: seat.rigId, nodeId: seat.nodeId, logicalId: seat.logicalId, sessionName,
      pane: report.pane, paneShape: report.paneShape, oldPid: observed.codexPid, oldStartedAt: observed.codexStartedAt,
      codexHome: report.codexHome, reason: input.reason.trim(), operator: input.operator,
    });
    // From here every exit records a result, including a throw: a started restart with no result would
    // otherwise refuse every later restart and preview of this seat.
    const progress: RestartProgress = { stage: "stop", paneHeld: undefined };
    let result: InPlaceRestartReport;
    try {
      result = await this.restart(target, observed, progress);
    } catch (error) {
      result = {
        ...report, outcome: "native_unknown", recoveryCommand: observed.relaunch.core,
        ...(progress.paneHeld ? { paneHeld: progress.paneHeld } : {}),
        couldNotSee: [`what happened after an error during ${progress.stage}: ${error instanceof Error ? error.message : String(error)}`],
        message: `The restart stopped with an error during ${progress.stage}; the seat's state was not observed afterwards.`,
      };
    }
    // The Account lines already in the pane when the restart finished. --verify counts only lines beyond
    // these, so text that was there before (anywhere in history or on screen) is never evidence.
    const accountLinesAtRestart = result.outcome === "restarted_account_unverified"
      ? accountLineCounts(await this.deps.tmux.capturePaneHistory(result.pane).catch(() => null))
      : null;
    this.persist({
      type: RESTART_FINISHED, rigId: seat.rigId, nodeId: seat.nodeId, logicalId: seat.logicalId, sessionName,
      outcome: result.outcome!, newPid: result.newProcess?.pid ?? null, newStartedAt: result.newProcess?.startedAt ?? null,
      codexHome: result.codexHome, paneHeld: result.paneHeld ? true : false, accountLinesAtRestart, finishedAt: this.now().toISOString(),
      cause: result.restartCause?.cause ?? null, causeDetail: result.restartCause?.detail ?? null,
    });
    return result;
  }

  /** The restart after its started event. Updates `progress` so a throw is reported at its stage. */
  private async restart(target: InPlaceRestartTarget, observed: Observed, progress: RestartProgress): Promise<InPlaceRestartReport> {
    const { report, codexPid, codexStartedAt, panePid, relaunch, priorRemainOnExit, cwd, oldExe } = observed;
    const { sessionName } = target;
    const pane = report.pane;
    // What resumes the original by hand: the exact relaunch command, without the seat environment wrapper.
    const recoveryCommand = relaunch.core;

    let launch: HarnessLaunchResult;
    if (report.paneShape === "script_backed" || report.paneShape === "socket_backed") {
      // Codex is the launch script's child and the script is the terminal's program (OF-200), so Codex ending ends the terminal: nothing is left to
      // type a resume into. Stop Codex (not the script: a signalled script would leave Codex running), wait for the terminal to end, then run the resume
      // command as the terminal's new program under the same name and labels (hc mints a new address; the identity check below rebinds it).
      const stopped = await this.stopUnderShell(pane, panePid, codexPid, codexStartedAt, "terminal_ends", observed.server);
      if (stopped === "running") {
        return { ...report, outcome: "not_started", recoveryCommand, message: "Codex did not exit after TERM and KILL; nothing was restarted and the original process is still running." };
      }
      if (stopped === "unknown") {
        return { ...report, outcome: "native_unknown", recoveryCommand, couldNotSee: ["whether the original Codex exited and the seat's terminal ended"],
          message: "Signals were sent, but the terminal could not be observed afterwards; no resume was attempted." };
      }
      progress.stage = "respawn";
      // kox5 F1 re-review: the cause file is this restart's from here on; a record an earlier failed restart left is removed first.
      const socketHome = report.paneShape === "socket_backed" ? relaunch.socket?.home ?? null : null;
      const causeClear = socketHome !== null ? this.io.clearRestartCause(socketHome) : null;
      const causeAttempt = socketHome !== null && causeClear?.cleared ? this.io.prepareRestartCause(socketHome) : null;
      // `exec`: the respawn runs the command under `/bin/sh -c`, and a sh that does not exec a lone command (dash) would stay the terminal's root with
      // Codex as its child, a pane the next restart cannot tell from a shell (measured on Sparky: the second restart stopped Codex and reported
      // it still running). The resume command is a simple command, so the replacement is the terminal's own process, the direct_native shape.
      const respawned = await this.deps.tmux.respawnPane(pane, `exec ${relaunch.command}`, { cwd });
      if (!respawned.ok) {
        return { ...report, outcome: "incomplete", recoveryCommand,
          remainingStep: "The original Codex exited and its terminal ended, but the resume could not be started. Resume the conversation for this seat with the recovery command; nothing was retried.",
          message: `The original Codex exited (observed), but the terminal could not be respawned: ${respawned.message}` };
      }
      if (respawned.warnings) report.warnings.push(...respawned.warnings);
      progress.stage = "resume";
      launch = await this.deps.codex.verifyResumeInPane(sessionName, report.conversationId);
      if (!launch.ok) {
        const unproven = this.incomplete(report, launch, recoveryCommand);
        // kox5 review F1: a socket seat's relaunch has no paste fallback; when its cd or its app-server fails, the wrapper ends and records
        // which (the F1 re-review), and the restart names it.
        return socketHome !== null ? this.socketRestartFailed(unproven, socketHome, cwd, causeClear, causeAttempt) : unproven;
      }
      progress.stage = "identity check";
      return this.verifyReplacement(target, report, oldExe);
    }
    if (report.paneShape === "shell_backed") {
      const stopped = await this.stopUnderShell(pane, panePid, codexPid, codexStartedAt);
      if (stopped === "running") {
        return { ...report, outcome: "not_started", recoveryCommand, message: "Codex did not exit after TERM and KILL; nothing was restarted and the original process is still running." };
      }
      if (stopped === "unknown") {
        return { ...report, outcome: "native_unknown", recoveryCommand, couldNotSee: ["whether the original Codex exited and the pane's shell is back in the foreground"],
          message: "Signals were sent, but the pane could not be observed afterwards; no resume was attempted." };
      }
      // The shell is back: type the exact resume command the checks ran on, built from the running Codex's
      // choices, and prove the resume. Preparing the launch again here would decide those choices afresh.
      progress.stage = "resume";
      launch = await this.deps.codex.sendResumeCommand(sessionName, relaunch.command, report.conversationId);
      if (!launch.ok) return this.incomplete(report, launch, recoveryCommand);
      progress.stage = "identity check";
      // workspaces-jx8: the resume above is proven from the pane, and this terminal still shows the stopped original's screen, so that
      // proof can come before the shell has started the replacement. Wait for it to show, as the stop waited for the original to go.
      await this.awaitReplacement(pane, report.conversationId);
      return this.verifyReplacement(target, report, oldExe);
    }

    // Hold the pane before any signal: without remain-on-exit, Codex exiting would destroy the pane and
    // there would be nothing to respawn into. The hold counts only once tmux reads it back as on.
    progress.stage = "pane hold";
    const set = await this.deps.tmux.setRemainOnExit(pane, true);
    const readBack = await this.deps.tmux.getPaneLocalOption(pane, "remain-on-exit");
    if (readBack !== "on") {
      const undo = readBack !== priorRemainOnExit ? await this.deps.tmux.restorePaneOption(pane, "remain-on-exit", priorRemainOnExit) : { ok: true as const };
      const why = !set.ok ? set.message : readBack === undefined ? "the setting could not be read back" : `it reads back as ${readBack ?? "unset"}`;
      return { ...report, outcome: "not_started", recoveryCommand,
        ...(undo.ok ? {} : { warnings: [...report.warnings, `remain-on-exit could not be put back to ${priorRemainOnExit ?? "unset"}: ${undo.message}`] }),
        message: `Nothing was stopped: the pane could not be held with remain-on-exit (${why}), so the original Codex was not signalled and is still running.` };
    }
    const held = { option: "remain-on-exit" as const, value: "on" as const, previous: priorRemainOnExit,
      detail: "Left on so the pane survives for recovery; restored only after a verified live replacement." };
    progress.paneHeld = held;
    progress.stage = "stop";
    const terminated = await terminatePaneInPlace(this.deps.tmux, pane, this.timing, "Codex");
    if (!terminated.ok) return this.afterFailedStop(target, report, observed, held, recoveryCommand, terminated.message, progress);
    // Respawn the dead pane WITHOUT -k (scrollback stays) with the resume command as its own command.
    progress.stage = "respawn";
    // `exec` for the reason given at the script-backed respawn: on a sh that does not exec a lone command (dash) the replacement would sit under a `sh -c`
    // root, and the restart after this one would take that pane for a shell with Codex under it (OF-200, review F4).
    const respawned = await this.deps.tmux.respawnPane(pane, `exec ${relaunch.command}`, { cwd });
    if (!respawned.ok) {
      return this.afterFailedStop(target, report, observed, held, recoveryCommand, `the pane could not be respawned: ${respawned.message}`, progress);
    }
    if (respawned.warnings) report.warnings.push(...respawned.warnings);
    progress.stage = "resume";
    launch = await this.deps.codex.verifyResumeInPane(sessionName, report.conversationId);
    if (!launch.ok) return this.incomplete(report, launch, recoveryCommand, held);
    progress.stage = "identity check";
    const verified = await this.verifyReplacement(target, report, oldExe);
    if (verified.outcome !== "restarted_account_unverified") return { ...verified, paneHeld: held };
    progress.stage = "restoring remain-on-exit";
    const restored = await this.deps.tmux.restorePaneOption(pane, "remain-on-exit", priorRemainOnExit);
    if (!restored.ok) {
      return { ...verified, paneHeld: { ...held, detail: `The replacement is verified, but remain-on-exit could not be restored: ${restored.message}` } };
    }
    progress.paneHeld = undefined;
    return verified;
  }

  /**
   * `--verify`: after the operator has had the restarted seat complete a real tool-using turn (and, for
   * account evidence, shown Codex's /status), read what Codex recorded. `moved` needs BOTH a completed
   * tool call in this conversation since the restart, with no error event, AND an account line on the
   * pane that names the expected account. Nothing is typed into the seat.
   */
  async verify(target: InPlaceRestartTarget, input: { expectAccount?: string | null }): Promise<InPlaceVerifyResult> {
    const rows = this.deps.eventBus.eventLog.nodeEventsNewestFirst(target.seat.nodeId, [RESTART_STARTED, RESTART_FINISHED], 1);
    const latest = rows[0];
    if (!latest) return { ok: false, code: "no_restart_recorded", message: "This seat has no recorded in-place restart to verify." };
    if (latest.type === RESTART_STARTED) return { ok: false, code: "restart_not_completed", message: "The latest in-place restart of this seat has not finished." };
    // OF-51: a damaged restart record cannot be verified against; say so rather than throw.
    const finished = readStoredJsonObject<{ outcome: string; newPid: number | null; newStartedAt: string | null; codexHome: string; finishedAt: string; accountLinesAtRestart?: Record<string, number> | null }>(latest.payload);
    if (!finished) return { ok: false, code: "restart_not_completed", message: "The latest in-place restart's saved record is damaged (not JSON), so there is nothing to verify." };
    if (finished.outcome !== "restarted_account_unverified") {
      return { ok: false, code: "restart_not_completed", message: `The latest in-place restart ended ${finished.outcome}; there is nothing to verify.` };
    }
    // The seat's registered pane: a tmux pane id, or the terminal address of an hc seat (`tmux_pane` is NULL on an hc row).
    const registeredPane = registeredPaneOf(target.binding);
    if (!registeredPane) return { ok: false, code: "seat_restarted_since", message: "The seat has no registered pane to verify against; verify the current occupant another way." };
    const current = await this.observeCodex(registeredPane, null);
    if (current === "unavailable") {
      return { ok: false, code: "process_table_unavailable", message: "The process table could not be read, so the seat's Codex could not be checked against the restart. Nothing is known yet; verify again." };
    }
    if (!current || !sameProcessIdentity(current.process, { pid: finished.newPid, startedAt: finished.newStartedAt })) {
      return { ok: false, code: "seat_restarted_since", message: "The seat's Codex is no longer the process the restart started; verify the current occupant another way." };
    }
    const conversationId = readResumeToken(this.deps.db, target.sessionId);
    const toolTurn = this.readToolTurn(finished.codexHome, conversationId, finished.finishedAt);
    const accountEvidence = await this.readAccountLine(registeredPane, finished.accountLinesAtRestart ?? null, input.expectAccount ?? null);
    const moved = toolTurn.state === "observed" && toolTurn.completed > 0 && toolTurn.errors === 0 && accountEvidence.state === "matched";
    return {
      ok: true, seat: target.seat, outcome: moved ? "moved" : "restarted_account_unverified", toolTurn, accountEvidence,
      message: moved
        ? "Moved: a tool turn completed in the same conversation since the restart, and Codex's status names the expected account."
        : "Account unverified: moved needs a completed tool turn since the restart AND Codex's status naming the expected account (--expect-account).",
    };
  }

  // -- observation (shared by plan and execute) --

  private async observe(target: InPlaceRestartTarget, seenStartedSeq: number | null): Promise<Observed | InPlaceRestartRefusal> {
    const { binding, sessionName, seat } = target;
    const history = this.restartHistory(seat.nodeId, seenStartedSeq);
    if ("code" in history) return history;

    const pane = registeredPaneOf(binding);
    let panes: Awaited<ReturnType<InPlaceRestartTmux["listPanes"]>>;
    try { panes = await this.deps.tmux.listPanes(sessionName); } catch (error) {
      return { ok: false, code: "tmux_probe_failed", message: `tmux pane lookup failed: ${(error as Error).message}; nothing was stopped.` };
    }
    if (!pane || panes.length !== 1 || panes[0]?.id !== pane) {
      return { ok: false, code: "pane_unverified", message: `Session "${sessionName}" must have exactly the seat's bound pane ${pane ?? "(none)"}; observed ${panes.map((p) => p.id).join(", ") || "no panes"}. Nothing was stopped.` };
    }

    const token = readResumeToken(this.deps.db, target.sessionId);
    if (!token) {
      return { ok: false, code: "resume_binding_unverified", message: "The seat's session has no stored Codex conversation id, so there is nothing to resume in place.",
        guidance: "Record the conversation with: rig seat set-resume-token" };
    }
    const codex = await this.observeCodex(pane, token);
    if (codex === "unavailable") {
      return { ok: false, code: "process_table_unavailable", message: "The process table could not be read, so the seat's Codex could not be tied to its stored conversation. Nothing was stopped." };
    }
    if (!codex) {
      return { ok: false, code: "resume_binding_unverified", message: "No single Codex process in the seat's pane could be tied to the stored conversation (a running Codex that names another conversation is refused too). Nothing was stopped." };
    }
    const { process, panePid, rows } = codex;
    // workspaces-hfdb.3: a socket seat's Codex is a remote TUI (`--remote unix://<socket>`) on the seat's own app-server, started by the
    // seat's wrapper. Stopping the TUI ends the wrapper, the server and the terminal, and the relaunch below would build a paste-mode
    // command, so it is refused here, before anything is stopped.
    // workspaces-kox5: it is restarted through that wrapper when the tree is the wrapper's; any other remote TUI is still refused.
    const socket = processArgv(process.command).includes("--remote") ? socketSeat(rows, process, panePid) : undefined;
    if (socket === null) {
      return { ok: false, code: "socket_seat", message: "This Codex is a remote TUI that is not under its seat's own socket wrapper in a shape an in-place restart handles. Nothing was stopped.",
        guidance: "Launch the seat fresh instead: its wrapper starts the seat's app-server again." };
    }
    if (socket && !socket.server) {
      return { ok: false, code: "settings_unverified", message: "The seat's own app-server was not found under its wrapper, so the settings it runs with could not be read. Nothing was stopped." };
    }
    const startedAt = process.startedAt ?? null;
    const facts = await this.io.readProcess(process.pid);
    if (!facts) return { ok: false, code: "settings_unverified", message: "The running Codex's working directory and Codex home could not be read (this observer reads /proc on Linux). Nothing was stopped." };
    const codexHome = facts.env.CODEX_HOME ?? (facts.env.HOME ? nodePath.join(facts.env.HOME, ".codex") : null);
    if (!codexHome) return { ok: false, code: "settings_unverified", message: "The running Codex's home could not be determined (no CODEX_HOME or HOME). Nothing was stopped." };

    // The conversation the PROCESS is on: argv for a resumed Codex, its own native logs for a fresh one.
    const argvToken = codexCommandResumeToken(process.command);
    let conversationProof: "argv" | "native_logs";
    if (argvToken === token) conversationProof = "argv";
    else if (argvToken === undefined && (await this.nativeThreadId(process, socket?.server ?? null, codexHome)) === token) conversationProof = "native_logs";
    else return { ok: false, code: "resume_binding_unverified", message: "The running Codex could not be proven to be on the seat's stored conversation (checked: its argv, then its native logs). Nothing was stopped." };

    // Pane shape: the pane's root is Codex itself, or a shell whose child chain is Codex.
    const chain = codexChain(rows, process, panePid);
    const top = chain.at(-1)!;
    const root = rows.find((row) => row.pid === panePid);
    let paneShape: PaneShape;
    // OpenRig types a Codex launch (and this restart's relaunch) as `/bin/sh <staged script>`, so a managed
    // Codex runs one sh below the pane's shell. Only that script is accepted between them.
    const between = rows.find((row) => row.pid === top.ppid);
    const viaLaunchScript = !!between && between.ppid === panePid && isStagedLaunchScript(between);
    if (socket) paneShape = "socket_backed";
    else if (top.pid === panePid) paneShape = "direct_native";
    // OF-200: an hc seat launched as its terminal's program has OpenRig's staged script as the pane root and Codex directly under it. Tested
    // before the shell shape, which a bare `sh` root also satisfies.
    else if (root && top.ppid === panePid && isStagedLaunchScript(root)) paneShape = "script_backed";
    else if (root && (top.ppid === panePid || viaLaunchScript) && isShellForeground(executableBase(root))) paneShape = "shell_backed";
    else return { ok: false, code: "pane_shape_unknown", message: "The pane is neither a shell running Codex (directly or through OpenRig's own launch script) nor Codex itself; nothing was stopped." };

    // Where the relaunched Codex would run, and with which home.
    let cwd: string;
    let shellFacts: ProcessFacts | null = null;
    if (socket) {
      // The wrapper changed into the seat's folder before it started either Codex.
      const wrapperFacts = await this.io.readProcess(socket.wrapper.pid);
      if (!wrapperFacts?.cwd) return { ok: false, code: "settings_unverified", message: "The seat wrapper's working directory could not be read. Nothing was stopped." };
      cwd = wrapperFacts.cwd;
    } else if (paneShape === "shell_backed" || paneShape === "script_backed") {
      shellFacts = await this.io.readProcess(panePid);
      if (!shellFacts?.cwd) return { ok: false, code: "settings_unverified", message: `The pane ${paneShape === "script_backed" ? "launch script" : "shell"}'s working directory could not be read. Nothing was stopped.` };
      cwd = shellFacts.cwd;
    } else {
      if (!facts.cwd) return { ok: false, code: "settings_unverified", message: "The running Codex's working directory could not be read. Nothing was stopped." };
      cwd = facts.cwd;
    }
    // OF-124: respawn-pane, like new-session, starts in $HOME when the folder it is handed is gone, so the relaunched Codex
    // would resume in the wrong place. Refused here, before anything is stopped, with the launcher's refusal code.
    // (Linux reports a deleted working directory as "<path> (deleted)"; the folder to judge and to hand tmux is <path>.)
    cwd = cwd.replace(/ \(deleted\)$/, "");
    const cwdFault = this.io.seatCwdFault(cwd);
    if (cwdFault) {
      return { ok: false, code: "seat_cwd_unusable",
        message: `${seat.logicalId} was not restarted: its cwd '${cwd}' ${seatCwdFaultReason(cwdFault)}. ${seatCwdFixAdvice(cwd, cwdFault)}, then restart it again. Nothing was stopped.` };
    }
    const relaunchBinding: NodeBinding = { ...binding, cwd };
    // The probed and prepared launch choices come from the running Codex, so the relaunch keeps them and no
    // Codex process is started to decide them again.
    const runningArgv = processArgv(process.command);
    let running = runningLaunch(runningArgv);
    if (socket?.server) {
      // A socket seat's TUI takes no posture flags: the server carries them (and the fallback paste flags are the wrapper's).
      const serverArgv = processArgv(socket.server.command);
      const roots = codexServerWritableRoots(serverArgv);
      if (!roots) return { ok: false, code: "settings_unverified", message: "The seat's app-server writable roots could not be read from its command line. Nothing was stopped." };
      running = { networkOverride: runningLaunch(serverArgv).networkOverride, daemonOptOut: processArgv(socket.wrapper.command).includes("--no-daemon"),
        addDirs: roots, transport: "socket" };
    }
    const relaunch = await this.deps.codex.buildResumeCommand(relaunchBinding, { name: sessionName, resumeToken: token, running });
    if (!relaunch.ok) return { ok: false, code: "relaunch_unavailable", message: `The resume command could not be built: ${relaunch.error}. Nothing was stopped.` };
    if (socket && !relaunch.socket) {
      return { ok: false, code: "relaunch_unavailable", message: "The resume command would not run the seat's socket wrapper, so the seat would come back on paste. Nothing was stopped." };
    }
    const relaunchHome = relaunch.socket ? relaunch.socket.home : envAssignment(relaunch.command, "CODEX_HOME")
      ?? (paneShape === "shell_backed"
        ? shellFacts!.env.CODEX_HOME ?? (shellFacts!.env.HOME ? nodePath.join(shellFacts!.env.HOME, ".codex") : null)
        : (await this.deps.tmux.getSessionEnv(sessionName, "CODEX_HOME")) ?? null);

    // A socket seat: the running TUI against the relaunch's TUI, and the running server against the relaunch's server.
    const relaunchWords = shellWords(relaunch.socket ? relaunch.socket.tui : relaunch.core);
    const effective = parseEffectiveSettings(runningArgv);
    const relaunched = parseEffectiveSettings(relaunchWords);
    const presentationOnly = new Set(this.deps.codex.presentationConfigKeys ?? []);
    const serverDrift = socket?.server && relaunch.socket
      ? settingsDrift(parseEffectiveSettings(processArgv(socket.server.command)), parseEffectiveSettings(shellWords(relaunch.socket.server)), presentationOnly)
      : [];
    // The relaunch sends the seat's resolved effort. Only an explicit saved seat choice may change effort
    // in place; with none (never set, or cleared) an effort difference is drift, as for any setting.
    const runningEffort = emittedEffortFromArgv("codex", runningArgv);
    const relaunchEffort = emittedEffortFromArgv("codex", relaunchWords);
    const effort = {
      running: runningEffort.flag === "present" ? runningEffort.value : null,
      relaunch: relaunchEffort.flag === "present" ? relaunchEffort.value : null,
      changes: false,
      source: target.saved.effortSource ?? (target.saved.effort ? "authored" as const : "runtime_default" as const),
    };
    effort.changes = effort.running !== effort.relaunch;
    const applyChoice = effort.changes && effort.source === "seat_choice";
    const drift = [
      ...settingsDrift(effective, relaunched, presentationOnly).filter((key) => key !== "effort" || !applyChoice),
      ...serverDrift.filter((key) => key !== "effort"),
      ...(facts.cwd && facts.cwd.replace(/ \(deleted\)$/, "") !== cwd ? ["cwd"] : []),
      ...(relaunchHome !== codexHome ? ["codex home"] : []),
    ];
    if (drift.length > 0) {
      return { ok: false, code: "settings_drift", detail: { differs: drift },
        message: `Relaunching now would change ${drift.join(", ")} from what the running Codex uses, so this account-only restart refuses. Nothing was stopped.`,
        guidance: drift.includes("effort")
          ? "This seat has no saved effort choice (never set, or cleared), so an account-only restart keeps the running effort and won't change it. Save one with rig seat set-effort to apply it here; otherwise the next ordinary managed launch or resume resolves effort. Run rig seat restart --plan to compare."
          : "A saved model/profile choice applies at a managed launch that is meant to change settings, not here. Run rig seat restart --plan to compare." };
    }

    let priorRemainOnExit: string | null = null;
    if (paneShape === "direct_native") {
      const prior = await this.deps.tmux.getPaneLocalOption(pane, "remain-on-exit");
      if (prior === undefined) return { ok: false, code: "tmux_probe_failed", message: "The pane's remain-on-exit setting could not be read, so it could not be put back; nothing was stopped." };
      priorRemainOnExit = prior;
    }

    const report: InPlaceRestartReport = {
      ok: true, planOnly: seenStartedSeq === null, message: "", seat, sessionName, pane, paneShape,
      conversationId: token, conversationProof,
      activity: this.activity(seat.nodeId),
      childProcesses: descendants(rows, process.pid, chain).map((row) => ({ pid: row.pid, name: executableBase(row) })),
      settings: { effective, saved: target.saved, effort,
        note: applyChoice
          ? `The restart keeps the settings the running Codex uses (effective), except effort: it sends the seat's saved effort choice ${effort.relaunch} in place of ${effort.running ?? "no flag"}. Other saved choices are shown, not applied.`
          : "The restart keeps the settings the running Codex uses (effective), effort included. Saved choices for the next managed launch are shown, not applied." },
      codexHome,
      billingRoute: { state: "unknown", apiKeyEnvNames: facts.apiKeyEnvNames,
        detail: "Which billing route Codex uses is not observable without reading credentials; API-key variable names alone don't establish it." },
      account: this.accountEvidence(codexHome, startedAt, null),
      peers: await this.peers(seat.nodeId, codexHome),
      oldProcess: { pid: process.pid, startedAt },
      ...history,
      warnings: [],
    };
    return { ok: true, report, codexPid: top.pid, codexStartedAt: top.startedAt ?? null, panePid, relaunch, priorRemainOnExit, cwd, oldExe: facts.exe,
      server: socket?.server ?? null };
  }

  /** Refuses while a restart of this seat is in flight under THIS daemon, or ran while the request waited.
   *  A started restart from before this daemon started can't still be running: it is reported, not refused. */
  private restartHistory(nodeId: NodeId, seenStartedSeq: number | null):
    | Pick<InPlaceRestartReport, "staleRestart" | "lastRestart"> | InPlaceRestartRefusal {
    const rows = this.deps.eventBus.eventLog.nodeEventsNewestFirst(nodeId, [RESTART_STARTED, RESTART_FINISHED], 2);
    const latest = rows[0];
    const lastFinished = rows.find((row) => row.type === RESTART_FINISHED);
    // OF-51: a damaged finished record reports no lastRestart.
    const finished = lastFinished ? readSeatLastRestart(lastFinished.payload) : null;
    const lastRestart = finished ? { lastRestart: { outcome: finished.outcome, finishedAt: finished.finishedAt,
      ...(finished.cause && finished.causeDetail !== null ? { cause: { cause: finished.cause, detail: finished.causeDetail } } : {}) } } : {};
    if (seenStartedSeq !== null && this.latestStartedSeq(nodeId) > seenStartedSeq) {
      return { ok: false, code: "restart_in_progress", message: "Another in-place restart of this seat ran while this request waited; not restarting again. Inspect its result first (--plan shows it as lastRestart)." };
    }
    if (latest?.type !== RESTART_STARTED) return lastRestart;
    const startedAt = new Date(`${latest.createdAt.replace(" ", "T")}Z`);
    const started = readStoredJsonObject<{ oldPid?: number; pane?: string }>(latest.payload) ?? {};
    if (!(startedAt.getTime() < this.daemonStartedAt.getTime())) {
      return { ok: false, code: "restart_in_progress", message: `An in-place restart of this seat started at ${startedAt.toISOString()} under this daemon and has not recorded a result yet; it is still running. --plan shows its result once it finishes.` };
    }
    return { ...lastRestart, staleRestart: {
      startedAt: startedAt.toISOString(), oldPid: started.oldPid ?? null, pane: started.pane ?? null,
      detail: `Started before this daemon did (${this.daemonStartedAt.toISOString()}) and never recorded a result, so it is not running. The seat's state above is observed now.`,
    } };
  }

  /** The seat's Codex in `pane`, null when none can be tied to it, "unavailable" when the process table could not be read. */
  /** The conversation the running Codex's own native logs name: a TUI's, or for a socket seat its app-server's (the remote TUI logs no
   *  thread; workspaces-kox5, measured). Gated on the logging process's start time, so a reused pid's rows never count. */
  private async nativeThreadId(tui: NativeProcessRow, server: NativeProcessRow | null, codexHome: string): Promise<string | undefined> {
    const logger = server ?? tui;
    if (!logger.startedAt) return undefined;
    return this.io.readThreadId(logger.pid, logger.startedAt, codexHome, server ? "app_server" : "tui");
  }

  private async observeCodex(pane: string, token: string | null) {
    let rows: NativeProcessRow[];
    try { rows = await this.listProcessesStrict(); } catch (err) {
      if (err instanceof ProcessTableUnavailableError) return "unavailable" as const;
      throw err;
    }
    const panePid = await this.deps.tmux.getPanePid(pane);
    if (!panePid) return null;
    const observation = await verifyCodexPaneProcess({ target: pane, tmux: { getPanePid: async () => panePid },
      listProcesses: () => rows, ...(token ? { expectedToken: token } : {}) });
    return observation && observation.panePid === panePid ? { process: observation.process, panePid, rows } : null;
  }

  /** Shell-backed, after the resume is typed: until a Codex on this conversation shows in the pane, within the stop's own timing (the
   *  stop already proved the original gone, so any such Codex is the replacement). Returns either way: the identity check that
   *  follows decides, and reports what it could not see. */
  private async awaitReplacement(pane: string, token: string | null): Promise<void> {
    const polls = Math.max(1, Math.ceil(this.timing.timeoutMs / this.timing.pollMs));
    for (let i = 0; i <= polls; i++) {
      const seen = await this.observeCodex(pane, token);
      if (seen && seen !== "unavailable") return;
      if (i < polls) await this.timing.sleep(this.timing.pollMs);
    }
  }

  /** Shell-backed: TERM the Codex chain's top process (not the pane's shell), KILL after the timeout, then
   *  require the original process gone AND the shell back in the foreground. */
  private async stopUnderShell(pane: string, panePid: number, pid: number, startedAt: string | null, until: "shell_back" | "terminal_ends" = "shell_back",
    server: NativeProcessRow | null = null): Promise<"stopped" | "running" | "unknown"> {
    const gone = async (): Promise<boolean | null> => {
      const rows = await this.listProcesses();
      if (rows.length === 0) return null;
      if (rows.some((row) => row.pid === pid && (row.startedAt ?? null) === startedAt)) return false;
      // The launch script is the terminal's program: it ends with Codex, and the terminal with it. Only a positive "ended" counts.
      // Codex is gone; if its terminal is still there the stop is not finished, and it is not "still running" either: that is not knowing yet.
      // A socket seat's wrapper stops its app-server before it exits; the server's own absence is checked too, since a server still holding
      // the thread's writer lock would refuse the resume.
      if (until === "terminal_ends") {
        const serverLeft = !!server && rows.some((row) => row.pid === server.pid && (row.startedAt ?? null) === (server.startedAt ?? null));
        return !serverLeft && (await this.deps.tmux.isPaneDead(pane)) ? true : null;
      }
      const command = await this.deps.tmux.getPaneCommand(pane);
      const root = rows.find((row) => row.pid === panePid);
      return command !== null && isShellForeground(command) && !!root;
    };
    const wait = async (): Promise<boolean | null> => {
      const polls = Math.max(1, Math.ceil(this.timing.timeoutMs / this.timing.pollMs));
      let last: boolean | null = null;
      for (let i = 0; i <= polls; i++) {
        last = await gone();
        if (last) return true;
        if (i < polls) await this.timing.sleep(this.timing.pollMs);
      }
      return last;
    };
    await this.deps.tmux.signalPid(pid, "TERM");
    if (await wait()) return "stopped";
    await this.deps.tmux.signalPid(pid, "KILL");
    const last = await wait();
    return last ? "stopped" : last === null ? "unknown" : "running";
  }

  private async verifyReplacement(target: InPlaceRestartTarget, report: InPlaceRestartReport, oldExe: string | null): Promise<InPlaceRestartReport> {
    const identity = await rebindAndVerifyPaneIdentity({
      db: this.deps.db, sessionRecords: this.deps.sessionRecords, seatWriter: this.deps.seatWriter, tmux: this.deps.tmux,
      seat: seatId(target.seat.rigId, target.seat.logicalId), nodeId: target.seat.nodeId, sessionName: target.sessionName, runtime: "codex",
      expectedResumeToken: report.conversationId, requireExactResumeLineage: true, listProcesses: this.listProcesses,
      ...(this.deps.personaLaunchWriter ? { personaLaunch: { writer: this.deps.personaLaunchWriter, sessionId: target.sessionId } } : {}),
    });
    // The pane as the identity check just observed it: a respawn on hc mints a new terminal address, and the check has already
    // rebound the seat's binding to it. Reading the retiree's address here would observe its finished terminal.
    const currentPane = identity.ok ? identity.pane : report.pane;
    const now = await this.observeCodex(currentPane, report.conversationId);
    if (!identity.ok || !now || now === "unavailable") {
      return { ...report, outcome: "native_unknown", couldNotSee: [`the replacement Codex's identity: ${!identity.ok ? identity.detail
        : now === "unavailable" ? "the process table could not be read" : "process not observed"}`],
        message: "Codex reported a resumed conversation, but the process in the pane could not be proven to be that conversation." };
    }
    const after = await this.io.readProcess(now.process.pid);
    const before = report.oldProcess;
    const startedAt = now.process.startedAt ?? null;
    return {
      ...report, pane: currentPane, outcome: "restarted_account_unverified",
      newProcess: { pid: now.process.pid, startedAt, sameExecutable: after?.exe && oldExe ? after.exe === oldExe : null },
      account: this.accountEvidence(report.codexHome, before.startedAt, startedAt),
      message: "Restarted in place on the same conversation and pane. The account is not verified: run --verify after a real tool-using turn.",
    };
  }

  /** A direct-native stop or respawn that failed: report what the pane and the original process are now,
   *  as observed, never an assumed state. A pane that is gone holds nothing. */
  private async afterFailedStop(target: InPlaceRestartTarget, report: InPlaceRestartReport, observed: Observed,
    held: NonNullable<InPlaceRestartReport["paneHeld"]>, recoveryCommand: string, failure: string, progress: RestartProgress): Promise<InPlaceRestartReport> {
    const seen = await this.observeAfterStop(target.sessionName, report.pane, observed.codexPid, observed.codexStartedAt);
    const observedAfterStop = { ...seen, detail: `pane ${seen.pane}, original Codex ${seen.process}` };
    const paneHeld = seen.pane === "gone" ? undefined : held;
    progress.paneHeld = paneHeld;
    const base = { ...report, recoveryCommand, observedAfterStop, ...(paneHeld ? { paneHeld } : {}) };
    if (seen.process === "running" && seen.pane === "present") {
      return { ...base, outcome: "not_started", message: `The original Codex is still running (observed): ${failure}` };
    }
    if (seen.process === "exited" && seen.pane === "gone") {
      return { ...base, outcome: "incomplete",
        remainingStep: "The seat's pane is gone and nothing replaced it. Resume the conversation in a new pane for this seat with the recovery command.",
        message: `The original Codex exited and its pane is gone (observed); nothing was resumed: ${failure}` };
    }
    if (seen.process === "exited") {
      return { ...base, outcome: "incomplete", remainingStep: "Resolve the pane, then resume with the recovery command. Nothing was retried.",
        message: `The original Codex exited (observed), but the resume was not started: ${failure}` };
    }
    return { ...base, outcome: "native_unknown", couldNotSee: [`the seat's state after the stop (${observedAfterStop.detail})`],
      message: `The stop did not complete as expected and the seat's state is not fully known: ${failure}` };
  }

  private async observeAfterStop(sessionName: SessionName, pane: string, pid: number, startedAt: string | null):
    Promise<{ pane: "present" | "gone" | "unknown"; process: "running" | "exited" | "unknown" }> {
    let paneState: "present" | "gone" | "unknown";
    try {
      paneState = (await this.deps.tmux.listPanes(sessionName)).some((candidate) => candidate.id === pane) ? "present" : "gone";
    } catch (error) {
      paneState = /can't find|not found|no such/i.test((error as Error).message) ? "gone" : "unknown";
    }
    const rows = await (async () => this.listProcesses())().catch(() => [] as NativeProcessRow[]);
    const processState = rows.length === 0 ? "unknown"
      : rows.some((row) => row.pid === pid && (row.startedAt ?? null) === startedAt) ? "running" : "exited";
    return { pane: paneState, process: processState };
  }

  /** kox5 F1 re-review: a socket seat's unproven resume, with the cause its wrapper recorded (or that it recorded none). */
  private socketRestartFailed(unproven: InPlaceRestartReport, seatHome: string, cwd: string, causeClear: RestartCauseClear | null, attempt: RestartCauseAttempt | null): InPlaceRestartReport {
    const rest = unproven.remainingStep ?? "";
    // Round 3 (verify-qa2): a record this restart could not clear may be an earlier restart's; it is never read as this one's.
    if (causeClear && !causeClear.cleared) {
      const detail = `the cause is unknown: an earlier restart's record ${codexSocketRestartCauseFile(seatHome)} could not be cleared (${causeClear.reason})`;
      return { ...unproven, restartCause: { cause: "unknown", detail },
        remainingStep: `The seat did not fall back to paste, and ${detail}. ${rest}`.trim(),
        message: `The original Codex exited, but the restart failed, and ${detail}.` };
    }
    if (!attempt?.ok) {
      const detail = `the cause is unknown: the restart attempt could not be prepared (${attempt?.reason ?? "unavailable"})`;
      return { ...unproven, restartCause: { cause: "unknown", detail },
        remainingStep: `The seat did not fall back to paste, and ${detail}. ${rest}`.trim(),
        message: `The original Codex exited, but the restart failed, and ${detail}.` };
    }
    const cause = this.io.readRestartCause(seatHome, attempt.id);
    if (cause === null) {
      const detail = `the cause is unknown: no matching wrapper record was found (${codexSocketRestartCauseFile(seatHome)})`;
      return { ...unproven, restartCause: { cause: "unknown", detail }, remainingStep: `The seat did not fall back to paste, and ${detail}. ${rest}`.trim() };
    }
    const detail = cause === "cwd_failed"
      ? `the seat's working directory ${cwd} could not be entered`
      : `the seat's Codex app-server did not start (its log: ${codexSocketServerLogFile(seatHome)})`;
    return { ...unproven, restartCause: { cause, detail },
      remainingStep: `The seat did not fall back to paste: ${detail}. ${rest}`.trim(),
      message: `The original Codex exited, but the restart failed: ${detail}.` };
  }

  private incomplete(report: InPlaceRestartReport, launch: Extract<HarnessLaunchResult, { ok: false }>, recoveryCommand: string | undefined,
    paneHeld?: InPlaceRestartReport["paneHeld"]): InPlaceRestartReport {
    const signIn = /sign in/i.test(launch.error);
    const missing = launch.recovery === "retry_fresh";
    return {
      ...report, outcome: "incomplete", recoveryCommand, ...(paneHeld ? { paneHeld } : {}),
      account: { ...report.account, startupGate: launch.recovery === "attention_required" ? launch.error : null },
      remainingStep: signIn
        ? `Whoever owns the sign-in signs in to Codex in ${report.codexHome}, then the conversation resumes with the recovery command.`
        : missing
          ? `Codex in ${report.codexHome} has no saved session for this conversation; no fresh session was started. Find where it was saved before resuming.`
          : "Resolve what Codex shows in the pane, then resume with the recovery command. Nothing was retried.",
      message: `The original Codex exited, but the resume was not proven: ${launch.error}`,
    };
  }

  private activity(nodeId: NodeId): InPlaceRestartReport["activity"] {
    const state = this.deps.activity?.getSeatState(nodeId) ?? null;
    if (!state) return { state: "unknown", needsInput: null, detail: "No activity evidence for this seat." };
    const decided = state.decidedBy ? ` (decided by ${state.decidedBy})` : "";
    if (state.needsInput.count > 0) return { state: "needs_input", needsInput: state.needsInput.count, detail: `${state.needsInput.reason ?? "Waiting for input"}${decided}.` };
    if (state.activity === "working") return { state: "working", needsInput: state.needsInput.count, detail: `Mid-turn${decided}: restarting interrupts the turn.` };
    if (state.activity === "idle-at-prompt") return { state: "idle", needsInput: state.needsInput.count, detail: `Idle at the prompt${decided}.` };
    return { state: "unknown", needsInput: state.needsInput.count, detail: `Activity is "${state.activity}"${decided}.` };
  }

  private accountEvidence(codexHome: string, oldStartedAt: string | null, newStartedAt: string | null): AccountEvidence {
    const store = this.io.readCredentialStore(codexHome);
    const auth = this.io.statAuthFile(codexHome);
    const oldStart = oldStartedAt ? Date.parse(oldStartedAt) : NaN;
    const newStart = newStartedAt ? Date.parse(newStartedAt) : NaN;
    return {
      verdict: "unverified",
      credentialStore: store === undefined
        ? { value: null, state: "unreadable", detail: "config.toml could not be read; the credential backend in effect is unknown." }
        : store === null
          ? { value: null, state: "unset", detail: "config.toml sets no cli_auth_credentials_store; Codex's default applies. Administrator requirements were not read." }
          : { value: store, state: "read", detail: store === "file" ? "File-backed: a switched auth.json is what Codex reads." : `Backend "${store}": a copied auth.json may not change the account in use.` },
      authFile: !auth
        ? { changedBeforeRestart: null, detail: "No auth.json to stat in this home." }
        : Number.isNaN(newStart)
          ? { changedBeforeRestart: Number.isNaN(oldStart) ? null : auth.mtimeMs > oldStart,
              detail: "Whether auth.json changed after the running Codex started (stat only; never read). A change is not proof of which account." }
          : { changedBeforeRestart: auth.mtimeMs < newStart, detail: "auth.json was last modified before the replacement started (stat only; never read)." },
      startupGate: null,
      notVerified: NOT_VERIFIED,
    };
  }

  private async peers(nodeId: NodeId, codexHome: string): Promise<PeerReport[]> {
    const rows = this.deps.db.prepare(`
      SELECT n.id, n.logical_id, b.tmux_session, ${registeredPaneSql(this.deps.db)} AS tmux_pane FROM nodes n
      LEFT JOIN bindings b ON b.node_id = n.id
      WHERE n.runtime = 'codex' AND n.id != ? ORDER BY n.logical_id`).all(nodeId) as
      Array<{ id: NodeId; logical_id: LogicalId; tmux_session: SessionName | null; tmux_pane: string | null }>;
    const reports: PeerReport[] = [];
    for (const row of rows) {
      let home: PeerReport["home"] = "unknown";
      if (row.tmux_pane && row.tmux_session) {
        const found = await this.observeCodex(row.tmux_pane, null).catch(() => null);
        const observed = found === "unavailable" ? null : found;
        const facts = observed ? await this.io.readProcess(observed.process.pid) : null;
        const peerHome = facts?.env.CODEX_HOME ?? (facts?.env.HOME ? nodePath.join(facts.env.HOME, ".codex") : null);
        if (peerHome) home = peerHome === codexHome ? "same" : "different";
      }
      reports.push({ logicalId: row.logical_id, sessionName: row.tmux_session, home,
        effect: home === "same"
          ? `Not restarted; account unverified. Shares home ${codexHome}, so it may take the new account at its next start or token refresh.`
          : home === "different" ? "Not restarted; uses a different Codex home." : "Not restarted; account unverified; its Codex home could not be observed." });
    }
    return reports;
  }

  private readToolTurn(codexHome: string, conversationId: string | null, since: string) {
    const unreadable = { completed: 0, errors: 0, since, state: "unreadable" as const };
    if (!conversationId) return unreadable;
    const path = this.io.findRollout(codexHome, conversationId);
    const text = path ? this.io.readRolloutTail(path) : null;
    if (text === null) return unreadable;
    const sinceMs = Date.parse(since);
    let completed = 0;
    let errors = 0;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let entry: { timestamp?: string; type?: string; payload?: { type?: string } };
      try { entry = JSON.parse(line); } catch { continue; }
      if (!entry.timestamp || !(Date.parse(entry.timestamp) > sinceMs)) continue;
      // Only the event kind and time are read; message and tool content are not.
      if (entry.type === "response_item" && /_call_output$/.test(entry.payload?.type ?? "")) completed += 1;
      if (entry.type === "event_msg" && entry.payload?.type === "error") errors += 1;
    }
    return { completed, errors, since, state: completed > 0 ? "observed" as const : "not_observed" as const };
  }

  /**
   * Account evidence counts only when the line was produced after the restart. A cursor position can't show
   * that (a TUI rewrites rows above and below the cursor), so this compares occurrences: every Account line
   * in the pane's whole text when the restart finished was counted, and a line is new only when the same
   * text now occurs more often than it did then. Text that moved, stayed or was redrawn never counts more
   * than once; anything that can't be compared is not observed.
   */
  private async readAccountLine(pane: string, atRestart: Record<string, number> | null, expectAccount: string | null): Promise<{ state: "matched" | "not_matched" | "not_requested" | "not_observed"; detail: string }> {
    if (!expectAccount?.trim()) return { state: "not_requested", detail: "No --expect-account given, so no account-specific evidence was checked." };
    if (atRestart === null) return { state: "not_observed", detail: "The pane's text at the restart was not recorded, so a line produced since can't be told apart from earlier text." };
    const text = await this.deps.tmux.capturePaneHistory(pane).catch(() => null);
    if (text === null) return { state: "not_observed", detail: "The pane's text could not be read." };
    const seen = new Map<string, number>();
    let newest: string | undefined;
    for (const line of accountLines(text)) {
      const key = accountLineKey(line);
      const count = (seen.get(key) ?? 0) + 1;
      seen.set(key, count);
      if (count > (atRestart[key] ?? 0)) newest = line;
    }
    if (!newest) return { state: "not_observed", detail: "No Codex status Account line was produced since the restart (lines already in the pane then don't count); show /status in the seat first." };
    return accountLineNames(newest, expectAccount)
      ? { state: "matched", detail: "An Account line produced since the restart names the expected account." }
      : { state: "not_matched", detail: "The newest Account line produced since the restart does not name the expected account (it may show only a plan)." };
  }

  private persist(event: RigEvent): void {
    let persisted: PersistedEvent | null = null;
    this.deps.db.transaction(() => {
      persisted = this.deps.eventBus.persistWithinTransaction(event);
    })();
    if (persisted) this.deps.eventBus.notifySubscribers(persisted);
  }
}

// -- helpers --

function readResumeToken(db: BetterSqlite3.Database, sessionId: string): string | null {
  const row = db.prepare("SELECT resume_token, resume_type FROM sessions WHERE id = ?").get(sessionId) as
    | { resume_token: string | null; resume_type: string | null } | undefined;
  const token = row?.resume_token?.trim();
  return token && (row?.resume_type == null || row.resume_type === "codex_id") ? token : null;
}

function executableBase(row: NativeProcessRow): string {
  const name = row.executableName ?? processArgv(row.command)[0] ?? "";
  return (name.split("/").pop() ?? name).replace(/^-/, "");
}

/** The shells `/bin/sh` can run as. macOS's /bin/sh is a shim that runs bash (or dash or zsh, if so
 *  configured), so the OS names the staged script's process after that shell, not sh. */
const SH_RUNS_AS = new Set(["sh", "bash", "dash", "zsh"]);

/** `/bin/sh <path>` running a launch script that OpenRig's tmux adapter staged, and nothing else. */
function isStagedLaunchScript(row: NativeProcessRow): boolean {
  const argv = processArgv(row.command);
  return SH_RUNS_AS.has(executableBase(row)) && argv.length === 2 && /^(?:\/bin\/)?sh$/.test(argv[0]!) && isStagedSendScriptPath(argv[1]!);
}

/** OpenRig's socket seat wrapper (codex-seat-socket-launch.ts): `/bin/sh -c <script> openrig-codex-seat <entry>`. ps shows the
 *  script's newlines as spaces, so its `$0` is a word of its own. */
function isSocketSeatWrapper(row: NativeProcessRow): boolean {
  const argv = processArgv(row.command);
  return SH_RUNS_AS.has(executableBase(row)) && /^(?:\/bin\/)?sh$/.test(argv[0] ?? "") && argv[1] === "-c" && argv.includes(CODEX_SEAT_WRAPPER_NAME);
}

/** workspaces-kox5: a remote TUI's seat wrapper and that wrapper's one app-server, when the wrapper is the pane root or the child of the staged
 *  launch script that is; null for any other tree. `server` is null when the wrapper does not hold exactly one app-server. */
function socketSeat(rows: NativeProcessRow[], tui: NativeProcessRow, panePid: number): { wrapper: NativeProcessRow; server: NativeProcessRow | null } | null {
  const wrapper = rows.find((row) => row.pid === tui.ppid);
  if (!wrapper || !isSocketSeatWrapper(wrapper)) return null;
  const root = rows.find((row) => row.pid === panePid);
  if (wrapper.pid !== panePid && !(wrapper.ppid === panePid && root && isStagedLaunchScript(root))) return null;
  const servers = rows.filter((row) => row.ppid === wrapper.pid && row.pid !== tui.pid && codexCommandIsAppServer(row.command));
  return { wrapper, server: servers.length === 1 ? servers[0]! : null };
}

/** The Codex process and its Codex launcher ancestors, deepest first, up to the pane root. */
function codexChain(rows: NativeProcessRow[], deepest: NativeProcessRow, panePid: number): NativeProcessRow[] {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const chain = [deepest];
  let current = deepest;
  while (current.pid !== panePid) {
    const parent = byPid.get(current.ppid);
    if (!parent) break;
    const name = executableBase(parent);
    // A Codex launcher above the native binary: codex itself, or node running Codex's launcher script.
    const launcher = /^codex/i.test(name) || (name === "node" && processArgv(parent.command).some((arg) => /codex/i.test(arg)));
    if (!launcher) break;
    chain.push(parent);
    current = parent;
  }
  return chain;
}

/** Processes under the Codex process, other than Codex itself. Reported, never refused. */
function descendants(rows: NativeProcessRow[], codexPid: number, chain: NativeProcessRow[]): NativeProcessRow[] {
  const own = new Set(chain.map((row) => row.pid));
  const byParent = new Map<number, NativeProcessRow[]>();
  for (const row of rows) {
    const siblings = byParent.get(row.ppid);
    if (siblings) siblings.push(row); else byParent.set(row.ppid, [row]);
  }
  const found: NativeProcessRow[] = [];
  const queue = [...(byParent.get(codexPid) ?? [])];
  const seen = new Set<number>();
  while (queue.length > 0) {
    const row = queue.shift()!;
    if (seen.has(row.pid)) continue;
    seen.add(row.pid);
    if (!own.has(row.pid)) found.push(row);
    queue.push(...(byParent.get(row.pid) ?? []));
  }
  return found;
}

const VALUE_OPTIONS: Record<string, keyof Omit<EffectiveSettings, "bypass" | "config"> | "config" | null> = {
  "-m": "model", "--model": "model", "-p": "profile", "--profile": "profile", "-s": "sandbox", "--sandbox": "sandbox",
  "-a": "approval", "--ask-for-approval": "approval", "-c": "config", "--config": "config",
  "-C": null, "--cd": null, "--add-dir": null, "-i": null, "--image": null,
};

/** The launch choices a running Codex's argv records, reused so the relaunch keeps them without probing. */
function runningLaunch(argv: string[]): RunningCodexLaunch {
  const addDirs: string[] = [];
  const configs: string[] = [];
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--add-dir" && argv[index + 1] !== undefined) addDirs.push(argv[++index]!);
    else if ((arg === "-c" || arg === "--config") && argv[index + 1] !== undefined) configs.push(argv[++index]!);
    else if (arg.startsWith("--config=")) configs.push(arg.slice("--config=".length));
  }
  return { networkOverride: configs.includes(CODEX_NETWORK_DEFAULT_OVERRIDE), daemonOptOut: argv.includes("--no-daemon"), addDirs };
}

/** The settings a Codex command line runs with. cwd, add-dirs, images and the resume target are not settings. */
export function parseEffectiveSettings(argv: string[]): EffectiveSettings {
  const settings: EffectiveSettings = { model: null, profile: null, sandbox: null, approval: null, bypass: false, config: [] };
  for (let index = 1; index < argv.length; index += 1) {
    let arg = argv[index]!;
    let value: string | undefined;
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    if (eq > 0) { value = arg.slice(eq + 1); arg = arg.slice(0, eq); }
    if (arg === "--dangerously-bypass-approvals-and-sandbox" || arg === "--yolo") { settings.bypass = true; continue; }
    if (arg === "--full-auto") { settings.sandbox ??= "workspace-write"; settings.approval ??= "on-request"; continue; }
    const key = Object.hasOwn(VALUE_OPTIONS, arg) ? VALUE_OPTIONS[arg] : undefined;
    if (key === undefined) continue;
    if (value === undefined) { value = argv[index + 1]; index += 1; }
    if (key === null || value === undefined) continue;
    if (key === "config") settings.config.push(value);
    else settings[key] = value;
  }
  settings.config.sort();
  return settings;
}

/** Which settings differ. Config overrides are named by key only; their values may be paths. A presentation-only key, as the
 *  launcher declares it, is not a setting. */
function settingsDrift(running: EffectiveSettings, relaunch: EffectiveSettings, presentationOnly: ReadonlySet<string>): string[] {
  const differs: string[] = [];
  for (const key of ["model", "profile", "sandbox", "approval"] as const) if (running[key] !== relaunch[key]) differs.push(key);
  if (running.bypass !== relaunch.bypass) differs.push("approval/sandbox bypass");
  const configKey = (entry: string) => entry.split("=")[0]!;
  const a = new Set(running.config);
  const b = new Set(relaunch.config);
  const keys = new Set([...running.config.filter((entry) => !b.has(entry)), ...relaunch.config.filter((entry) => !a.has(entry))].map(configKey));
  for (const key of [...keys].sort()) if (!presentationOnly.has(key)) differs.push(key === "model_reasoning_effort" ? "effort" : `config ${key}`);
  return differs;
}

/** Split a POSIX command line built with shellQuote (single quotes, double quotes, backslashes). */
export function shellWords(command: string): string[] {
  const words: string[] = [];
  let current = "";
  let has = false;
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i]!;
    if (char === "'") {
      const end = command.indexOf("'", i + 1);
      current += command.slice(i + 1, end < 0 ? command.length : end);
      i = end < 0 ? command.length : end;
      has = true;
    } else if (char === '"') {
      i += 1;
      while (i < command.length && command[i] !== '"') {
        if (command[i] === "\\" && i + 1 < command.length) i += 1;
        current += command[i];
        i += 1;
      }
      has = true;
    } else if (char === "\\" && i + 1 < command.length) {
      current += command[i + 1];
      i += 1;
      has = true;
    } else if (/\s/.test(char)) {
      if (has) words.push(current);
      current = "";
      has = false;
    } else {
      current += char;
      has = true;
    }
  }
  if (has) words.push(current);
  return words;
}

/** A NAME=value assignment in a launch wrapper (`env NAME=…` or `/usr/bin/env 'NAME=…'`), before the command. */
function envAssignment(command: string, name: string): string | null {
  for (const word of shellWords(command)) {
    if (word.startsWith(`${name}=`)) return word.slice(name.length + 1);
    if (/^codex$|\/codex$/.test(word)) break;
  }
  return null;
}

/** The pane's status `Account:` lines, trimmed of frame borders, in order. */
function accountLines(text: string): string[] {
  return text.split("\n").map((line) => line.replace(/^[\s│|]+|[\s│|]+$/g, "")).filter((line) => /^Account:\s*\S/i.test(line));
}

/** A line's key in the recorded counts: a digest, so the event log holds no account names. */
function accountLineKey(line: string): string {
  return createHash("sha256").update(line).digest("hex").slice(0, 16);
}

/** How often each Account line occurs in the pane's text; null when the text couldn't be read. */
function accountLineCounts(text: string | null): Record<string, number> | null {
  if (text === null) return null;
  const counts: Record<string, number> = {};
  for (const line of accountLines(text)) counts[accountLineKey(line)] = (counts[accountLineKey(line)] ?? 0) + 1;
  return counts;
}

/** Whether a status `Account:` line names `expected` as a whole value: `bob@corp.com` doesn't match
 *  `jimbob@corp.com` or `bob@corp.com.au`. Case-insensitive, as account names are. */
export function accountLineNames(line: string, expected: string): boolean {
  const want = expected.trim();
  if (!want) return false;
  const escaped = want.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9._%+@-])${escaped}($|[^A-Za-z0-9._%+@-])`, "i").test(line.replace(/^Account:\s*/i, " "));
}

const codexConfigOps = credentialFileOpsFrom(fs, () => (typeof process.getuid === "function" ? process.getuid() : -1));

export function defaultInPlaceRestartIo(host: Pick<HostEnvironment, "homeDir" | "accountHomeDir" | "environment">, resolveHomeDirByPid: ResolveHomeDirByPid): InPlaceRestartIo {
  return {
    async readProcess(pid) {
      try {
        const environ = fs.readFileSync(`/proc/${pid}/environ`);
        const env: ProcessFacts["env"] = {};
        const apiKeyEnvNames: string[] = [];
        for (const entry of environ.toString("utf8").split("\0")) {
          const eq = entry.indexOf("=");
          if (eq <= 0) continue;
          const key = entry.slice(0, eq);
          if (key === "CODEX_HOME" || key === "HOME") env[key] = entry.slice(eq + 1);
          else if (API_KEY_NAMES.includes(key) && eq < entry.length - 1) apiKeyEnvNames.push(key);
        }
        const read = (link: string) => { try { return fs.readlinkSync(`/proc/${pid}/${link}`); } catch { return null; } };
        return { cwd: read("cwd"), exe: read("exe"), env, apiKeyEnvNames: apiKeyEnvNames.sort() };
      } catch {
        return null;
      }
    },
    async readThreadId(pid, startedAt, codexHome, of = "tui") {
      return new CodexThreadIdResolver({ host, codexHome, resolveHomeDirByPid, ...(of === "app_server" ? { threadSources: CODEX_APP_SERVER_THREAD_SOURCES } : {}) })
        .resolve(pid, startedAt);
    },
    readCredentialStore(codexHome) {
      // workspaces-o9o.160: under the credential rule. A seat's config.toml may be OpenRig's link to the shared CODEX_HOME config
      // (SEAT_CREDENTIAL_LINKS codex-config, OF-183); any other link, another user's file, or one others can change is unreadable.
      const sharedHome = resolveSharedCodexHome(host.environment()["CODEX_HOME"], host.homeDir());
      const read = readCredentialFileWith(codexConfigOps, nodePath.join(codexHome, "config.toml"),
        seatCredentialLinkPolicy("codex-config", nodePath.join(sharedHome, "config.toml")));
      if (!read.ok) return read.problem === "missing" ? null : undefined;
      const text = read.content;
      for (const line of text.split("\n")) {
        if (/^\s*\[/.test(line)) break; // top-level keys only
        const match = line.match(/^\s*cli_auth_credentials_store\s*=\s*["']([^"']*)["']/);
        if (match) return match[1]!;
      }
      return null;
    },
    statAuthFile(codexHome) {
      try { return { mtimeMs: fs.statSync(nodePath.join(codexHome, "auth.json")).mtimeMs }; } catch { return null; }
    },
    findRollout(codexHome, conversationId) {
      for (const dbPath of resolveCodexDbPaths("", "state", undefined, codexHome)) {
        try {
          const db = new Database(dbPath, { readonly: true });
          try {
            const row = db.prepare("SELECT rollout_path FROM threads WHERE id = ?").get(conversationId) as { rollout_path: string | null } | undefined;
            if (row?.rollout_path) return row.rollout_path;
          } finally { db.close(); }
        } catch { /* no native state in this file */ }
      }
      return null;
    },
    seatCwdFault: (cwd) => getSeatCwdFault(cwd),
    // kox5 F1 re-review: the cause record is a socket seat's file, read and cleared by the socket-files adapter
    // (codexSocketRestartCauseIo), which the seat route wires in. Here, without it, there is no record.
    clearRestartCause: () => ({ cleared: true }),
    prepareRestartCause: () => ({ ok: false, reason: "adapter unavailable" }),
    readRestartCause: () => null,
    readRolloutTail(path) {
      const maxBytes = 4 * 1024 * 1024;
      try {
        const fd = fs.openSync(path, "r");
        try {
          const size = fs.fstatSync(fd).size;
          const start = Math.max(0, size - maxBytes);
          const buffer = Buffer.alloc(size - start);
          fs.readSync(fd, buffer, 0, buffer.length, start);
          const text = buffer.toString("utf8");
          return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
        } finally { fs.closeSync(fd); }
      } catch {
        return null;
      }
    },
  };
}
