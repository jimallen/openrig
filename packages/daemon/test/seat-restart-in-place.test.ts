import { systemClock } from "../src/adapters/system-clock.js";
import { instantOf, type Clock } from "../src/domain/time-values.js";
import { testLifecycleDeps } from "./helpers/seat-persistence.js";
import { seatPersistence } from "./helpers/seat-persistence.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
// OPR.0.7.0.5 — in-place restart of one Codex seat: every gate and every outcome, driven through the
// public SeatLifecycleService surface against a fake tmux, process table, Codex launcher and OS reads.
import { defaultTmuxFileOps, isStagedSendScriptPath } from "../src/adapters/tmux.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { stubOf } from "./helpers/tmux-stub.js";
import type { ActivityValue } from "../src/domain/activity-taxonomy.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { ProcessTableUnavailableError, type NativeProcessRow } from "../src/domain/native-process-lineage.js";
import type { HarnessLaunchResult, NodeBinding } from "../src/domain/runtime-adapter.js";
import type { ArbitratedSeatState } from "../src/domain/activity-taxonomy.js";
import type { PaneHoldReading } from "../src/domain/seat-terminal.js";
import type { SeatCwdFault } from "../src/domain/cwd-resolution.js";
import type { InPlaceRestartIo, ProcessFacts } from "../src/domain/seat-restart-in-place.js";
import { accountLineNames, CodexInPlaceRestart, parseEffectiveSettings, shellWords } from "../src/domain/seat-restart-in-place.js";
import { createSqliteInPlaceRestartStore, defaultInPlaceRestartIo } from "../src/adapters/node-in-place-restart-io.js";
import type { DarwinProcessFactsIo } from "../src/adapters/darwin-process-facts.js";
import { UNAVAILABLE_HOME_RESOLVER } from "../src/domain/codex-thread-id.js";
import { codexSocketRestartCauseIo } from "../src/adapters/codex-seat-socket-files.js";
import { execFileSync, spawnSync } from "node:child_process";
import { codexSocketWrapperScript } from "../src/adapters/codex-socket-supervisor-sh.js";
import { installProcessStartClock } from "../src/domain/process-start-clock.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const LSTART = "Mon Oct 12 21:00:00 2026";
const LATER = "Mon Oct 12 21:05:00 2026";
const TOKEN = "019a0000-0000-7000-8000-000000000001";
const SEAT = "dev-codex@r";
const HOME = "/home/u/.codex";

type Shape = "shell_backed" | "direct_native" | "script_backed" | "socket_backed";

interface WorldOptions {
  /** Leave listProcesses out, so the service runs on its production default (workspaces-o9o.67). */
  productionLister?: boolean;
  shape?: Shape;
  runningArgs?: string;
  savedModel?: string | null;
  /** nodes.effort (authored) and nodes.effort_choice (rig seat set-effort). */
  savedEffort?: { authored?: string; choice?: string };
  /** Model an adapter that omits an explicitly selected effort from its command. */
  omitRelaunchEffort?: boolean;
  /** Shell-backed only: the command line of a process between the pane shell and Codex (OpenRig's
   *  staged launch script, or something else). */
  between?: string;
  /** The OS's name for that process (ps ucomm); defaults to argv[0]'s basename. */
  betweenName?: string;
  activity?: ArbitratedSeatState | null;
  launch?: HarnessLaunchResult;
  codexIgnoresSignals?: boolean;
  /** The pane's own remain-on-exit value; "unreadable" makes the read fail. */
  remainOnExit?: string | null;
  threadId?: string;
  /** workspaces-kox5: the conversation a socket seat's app-server (pid 151) logs; its remote TUI logs none (measured, kox5/probe). */
  serverThreadId?: string;
  /** workspaces-kox5: the socket seat's app-server (pid 151) is still there after its terminal ended (a server holding the thread). */
  serverLingers?: boolean;
  facts?: Partial<Record<number, ProcessFacts | null>>;
  /** workspaces-dsco: every process is read through this reader (the production darwin one, on fixture output). */
  readProcess?: InPlaceRestartIo["readProcess"];
  /** workspaces-6a84: override CODEX_HOME emitted by the fake buildResumeCommand when testing spaced homes. */
  relaunchCodexHome?: string;
  identityFails?: boolean;
  rollout?: string | null | undefined;
  /** Printed in the pane after the restart (the operator's /status). */
  screen?: string | undefined;
  /** Already in the pane before the restart. */
  screenBefore?: string;
  throwAt?: "signalPid" | "sendResumeCommand" | "readProcessAfter" | "signalPaneProcess" | "respawnPane" | "verifyResumeInPane" | "restorePaneHold";
  daemonStartedAt?: Date;
  clock?: Clock;
  /** The pane hold fails: the remain-on-exit write errors, or it doesn't read back as on. */
  holdFails?: "write" | "readback";
  /** Script-backed: the terminal is still live for this many reads of `isPaneDead` after Codex is gone (`Infinity`: it never ends). */
  terminalLingers?: number;
  /** The pane disappears when its process is signalled, and tmux doesn't report it dead (review-r2's case). */
  paneVanishes?: boolean;
  /** workspaces-91qk: once the pane is gone, listing it throws `listThrows`, and the typed pane read answers `read`. */
  paneLookupAfterStop?: { listThrows: string; read: "absent" | "unknown" | "rejects" };
  /** workspaces-jx8: after the resume is sent, the replacement Codex shows in the process table only from this read of it on
   *  (`Infinity`: it never does). The default, 0: it is there at once. */
  replacementOnRead?: number;
  /** workspaces-hjy1: the process table becomes unreadable when Codex is TERMed (an osascript timeout under load), and Codex ignores the signal. */
  tableFailsAtTerm?: boolean;
  /** What the (fake) folder check says about the cwd the relaunch would be handed; default: a usable directory. */
  cwdFault?: (cwd: string) => SeatCwdFault | null;
  /** An hc seat: the binding registers the terminal's address (`t1`) and `tmux_pane` is NULL. A respawn mints a new address (`t2`),
   *  and an address that is not the live terminal's reads as no process, as hc's finished record does. `registered: null` is an hc
   *  row not yet launched. */
  hc?: { registered?: string | null };
  /** workspaces-fq2f F1: the production Codex adapter, on this world's tmux with this host kind, builds the relaunch and declares its
   *  presentation-only config keys in place of the fixture's launcher, so a real relaunch core meets the restart gate. */
  realCodex?: "hc" | "tmux";
  /** workspaces-iygn N3: what the launcher declares through the port (presentationConfigKeys) in place of the production adapter's own
   *  list, while the production adapter still builds the relaunch. Absent: the adapter's own list. */
  presentationKeys?: readonly string[];
  /** kox5 F1 re-review: what the socket seat's wrapper recorded as the cause of a failed restart (none by default). */
  restartCause?: "cwd_failed" | "app_server_failed";
  /** kox5 F1 round 3: the earlier record could not be cleared before the respawn, for this reason. */
  causeNotCleared?: string;
  causeAttemptFailure?: string;
  causeHome?: string;
  /** Deliberately impossible production combination used only to pin the cause gate. */
  syntheticSocketRelaunch?: boolean;
  onRespawn?: () => void;
}

const dbs: Database.Database[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

function shellRow(pid: number, tpgid: number): NativeProcessRow {
  return { pid, ppid: 1, pgid: pid, tpgid, executableName: "bash", command: "-bash", startedAt: LSTART };
}
/** OF-200: an hc seat launched as its terminal's program. OpenRig's staged launch script replaced the login shell, so it is the pane root. */
const STAGED = "/bin/sh /tmp/openrig-tmux-send-1128548-5b249a92-40d6-40c4-b424-57b3b6980529.txt";
function scriptRow(pid: number, command = STAGED): NativeProcessRow {
  return { pid, ppid: 1, pgid: pid, tpgid: pid, executableName: "sh", command, startedAt: LSTART };
}
/** workspaces-kox5: a socket seat (measured, evidence q23v/up-zsh.out): OpenRig's wrapper runs the seat's app-server and its remote TUI.
 *  ps shows the wrapper's script with its newlines as spaces, then `$0` (openrig-codex-seat) and the Codex entry. Its fallback carries the
 *  paste launch's flags, `--no-daemon` among them. */
const SOCK = "/seat/run/app.sock";
const SEAT_HOME = "/seat";
const WRAPPER = `/bin/sh -c CODEX_HOME='/seat'; export CODEX_HOME cd -- '/work' || exec "$@" --no-daemon -s workspace-write -C '/work' resume --add-dir '/q' '${TOKEN}' umask 077 sock='${SOCK}' "$@" -p openrig-seat --remote 'unix://${SOCK}' resume '${TOKEN}' openrig-codex-seat /usr/local/bin/codex`;
const SERVER_ARGS = `-c sandbox_mode="workspace-write" -c approval_policy="on-request" -c sandbox_workspace_write.writable_roots=["/q","/repo/.git"] -c sandbox_workspace_write.network_access=true app-server --listen unix://${SOCK}`;
const SOCKET_TUI_ARGS = `-p openrig-seat -c tui.terminal_title=[] -m gpt-5.5 --remote unix://${SOCK} resume ${TOKEN}`;
/** A seat's first launch: its remote TUI carries no resume word (measured, kox5/up.out). */
const FRESH_SOCKET_TUI_ARGS = `-p openrig-seat -c tui.terminal_title=[] -m gpt-5.5 --remote unix://${SOCK}`;
function socketRows(root: number, wrapper: number, server: number, tui: number, startedAt = LSTART, staged = true, tuiArgs = SOCKET_TUI_ARGS,
  wrapperCommand = WRAPPER): NativeProcessRow[] {
  const pgid = staged ? root : wrapper;
  const sh = (pid: number, ppid: number, command: string): NativeProcessRow => ({ pid, ppid, pgid, tpgid: pgid, executableName: "sh", command, startedAt });
  return [
    ...(staged ? [scriptRow(root)] : []),
    sh(wrapper, staged ? root : 1, wrapperCommand),
    codexRow(server, wrapper, SERVER_ARGS, startedAt, pgid),
    sh(wrapper + 2, wrapper, wrapperCommand),
    codexRow(tui, wrapper, tuiArgs, startedAt, pgid),
  ];
}
function codexRow(pid: number, ppid: number, args: string, startedAt = LSTART, pgid = pid): NativeProcessRow {
  return { pid, ppid, pgid, tpgid: pgid, executableName: "codex", command: `/usr/local/bin/codex ${args}`, startedAt };
}
function facts(over: Partial<ProcessFacts> = {}): ProcessFacts {
  return { cwd: "/work", exe: "/usr/local/bin/codex", env: { CODEX_HOME: HOME }, apiKeyEnvNames: [], ...over };
}

function world(options: WorldOptions = {}) {
  const shape = options.shape ?? "shell_backed";
  const db = createFullTestDb();
  dbs.push(db);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
  const eventBus = new EventBus(new SqliteRigEventLog(db));
  const rig = rigRepo.createRig("r");
  const node = rigRepo.addNode(rig.id, mintLogicalId("dev.codex"), { runtime: "codex", cwd: "/work", ...(options.savedModel !== null ? { model: options.savedModel ?? "gpt-5.5" } : {}) });
  if (options.savedEffort?.authored) new SqliteRigRepositoryRecords(db).setNodeEffort(node.id, options.savedEffort.authored);
  if (options.savedEffort?.choice) new SqliteRigRepositoryRecords(db).setNodeEffortChoice(node.id, options.savedEffort.choice);
  const session = sessionRegistry.registerSession(node.id, mintSessionName(SEAT));
  forceSessionStatus(sessionRegistry, session.id, "running");
  let livePane = options.hc ? "t1" : "%1";
  if (options.hc) {
    const registered = options.hc.registered === undefined ? "t1" : options.hc.registered;
    seedSeatBinding(sessionRegistry, node.id, { attachmentType: "hc", tmuxSession: SEAT, ...(registered ? { terminalAddress: registered } : {}) });
  } else {
    seedSeatBinding(sessionRegistry, node.id, { attachmentType: "tmux", tmuxSession: SEAT, tmuxPane: "%1" });
  }
  updateResumeToken(sessionRegistry, session.id, "codex_id", TOKEN, "scrape");
  const paneAsked: string[] = [];

  const runningArgs = options.runningArgs ?? `-m gpt-5.5 -s workspace-write resume ${TOKEN}`;
  let tableUnavailable = false; // workspaces-o9o.72: the process table becomes unreadable
  let rows: NativeProcessRow[] = shape === "shell_backed"
    ? options.between
      ? [shellRow(100, 150), { pid: 150, ppid: 100, pgid: 150, tpgid: 150, executableName: options.betweenName ?? must(must(options.between.split(" ")[0]).split("/").pop()), command: options.between, startedAt: LSTART },
        codexRow(200, 150, runningArgs, LSTART, 150)]
      : [shellRow(100, 200), codexRow(200, 100, runningArgs)]
    : shape === "script_backed"
      ? [scriptRow(100), codexRow(200, 100, runningArgs, LSTART, 100)]
      : shape === "socket_backed"
        ? socketRows(100, 150, 151, 200)
        : [codexRow(100, 1, runningArgs, LSTART, 100)];
  let rowsAfterRespawn = false;
  let lingering = options.terminalLingers ?? 0;
  const paneDeadReads: boolean[] = [];
  const terminalProgram = shape === "script_backed" || shape === "socket_backed";
  let paneCommand = terminalProgram ? "sh" : "codex";
  let dead = false;
  let paneGone = false;
  let remainOnExit: string | null = options.remainOnExit === "unreadable" ? null : options.remainOnExit ?? null;
  const calls: string[] = [];
  const respawnCwds: string[] = [];
  const paneLines: string[] = (options.screenBefore ?? "").split("\n").filter(Boolean);
  let relaunched = false;
  let replacementReadsLeft = 0;   // workspaces-jx8: process-table reads until the replacement shows
  let thrown = false;
  const maybeThrow = (at: WorldOptions["throwAt"]) => {
    if (options.throwAt === at && !thrown) { thrown = true; throw new Error(`injected failure at ${at ?? "undefined"}`); }
  };

  const relaunch = (startedAt = LATER) => {
    if (shape === "socket_backed") {
      // The respawn runs the wrapper as the terminal's program (exec), so it is the root: the m38 shape.
      rows = socketRows(0, 310, 311, 300, startedAt, false);
      rowsAfterRespawn = true; relaunched = true; paneCommand = "sh"; dead = false;
      return;
    }
    const replacement = shape === "shell_backed"
      ? codexRow(300, 100, runningArgs, startedAt)
      : codexRow(300, 1, runningArgs, startedAt, 300);
    rows = shape === "shell_backed" ? [shellRow(100, 300), replacement] : [replacement];
    if (shape === "script_backed") rowsAfterRespawn = true;
    relaunched = true;
    paneCommand = "codex";
    dead = false;
  };

  const tmux = stubOf<TmuxAdapter>({
    ...(options.realCodex ? { hostKind: options.realCodex } : {}),
    probeSession: () => Promise.resolve({ state: "present" as const }),
    listPanes: () => paneGone && options.paneLookupAfterStop ? Promise.reject(new Error(options.paneLookupAfterStop.listThrows))
      : Promise.resolve(paneGone ? [] : [{ id: livePane, index: 0, cwd: "/work", width: 80, height: 24, active: true }]),
    readPanes: () => paneGone && options.paneLookupAfterStop?.read === "rejects" ? Promise.reject(new Error(options.paneLookupAfterStop.listThrows))
      : Promise.resolve(paneGone && options.paneLookupAfterStop
      ? (options.paneLookupAfterStop.read === "absent" ? { state: "absent" as const } : { state: "unknown" as const, cause: options.paneLookupAfterStop.listThrows })
      : { state: "listed" as const, panes: paneGone ? [] : [{ id: livePane, index: 0, cwd: "/work", width: 80, height: 24, active: true }] }),
    getPanePid: (pane: string) => Promise.resolve().then(() => {
      paneAsked.push(pane);
      if (options.hc && pane !== livePane) return null;  // a finished terminal's address names no live process
      return shape === "shell_backed" || (terminalProgram && !rowsAfterRespawn) ? 100 : rows[0]?.pid ?? null;
    }),
    // A terminal that ended has no foreground command: hc answers null, as the real adapter does (a shell is never "back").
    getPaneCommand: () => Promise.resolve(terminalProgram && dead ? null : paneCommand),
    getSessionEnv: (_s: string, key: string) => Promise.resolve(key === "CODEX_HOME" ? HOME : undefined),
    signalPid: (pid: number, signal: string): Promise<TmuxResult> => {
      calls.push(`signalPid ${String(pid)} ${signal}`);
      maybeThrow("signalPid");
      if (options.tableFailsAtTerm) { tableUnavailable = true; return Promise.resolve({ ok: true }); }
      // The launch script ends with Codex, so its sh exits too.
      if (!options.codexIgnoresSignals) {
        const server = options.serverLingers ? rows.filter((row) => row.pid === 151) : [];
        rows = rows.filter((row) => row.executableName !== "codex" && row.pid !== 150 && !(shape === "script_backed" && row.pid === 100));
        paneCommand = "bash";
        // The launch script is the terminal's program: it ends with Codex and the terminal with it, so there is no shell to come back to.
        // Other processes keep running: an empty table would mean the process list couldn't be read.
        if (terminalProgram) {
          dead = true; rows = [{ ...shellRow(900, 900), command: "sshd" }, ...server];
        }
      }
      return Promise.resolve({ ok: true });
    },
    signalPaneProcess: (_pane: string, signal: string): Promise<TmuxResult> => {
      calls.push(`signalPaneProcess ${signal}`);
      maybeThrow("signalPaneProcess");
      if (!options.codexIgnoresSignals) {
        // Other processes keep running: an empty table would mean the process list couldn't be read.
        rows = options.paneVanishes ? [{ ...shellRow(900, 900), command: "sshd" }] : [];
        if (options.paneVanishes) paneGone = true; else dead = true;
      }
      return Promise.resolve({ ok: true });
    },
    isPaneDead: () => Promise.resolve().then(() => {
      paneDeadReads.push(dead && lingering === 0);
      if (!dead) return false;
      if (lingering > 0) { lingering -= 1; return false; }
      return true;
    }),
    holdPane: (): Promise<TmuxResult> => Promise.resolve().then(() => {
      calls.push("pane hold on");
      if (options.holdFails === "write") return { ok: false, code: "unknown", message: "injected write failure" };
      if (options.holdFails !== "readback") remainOnExit = "on";
      return { ok: true };
    }),
    readPaneHold: (): Promise<PaneHoldReading | undefined> => Promise.resolve(options.remainOnExit === "unreadable" ? undefined
      : remainOnExit === "on" ? { held: true, option: "remain-on-exit", setting: remainOnExit } : { held: false, option: "remain-on-exit", setting: remainOnExit }),
    restorePaneHold: (_pane: string, value: string | null): Promise<TmuxResult> => {
      calls.push(`restore remain-on-exit ${value ?? "null"}`); maybeThrow("restorePaneHold"); remainOnExit = value; return Promise.resolve({ ok: true });
    },
    respawnPane: (_pane: string, command?: string, respawnOptions?: { cwd?: string }): Promise<TmuxResult> => { calls.push(`respawn ${command ?? "undefined"}`); respawnCwds.push(respawnOptions?.cwd ?? "(none)"); maybeThrow("respawnPane"); options.onRespawn?.(); relaunch(); if (options.hc) livePane = "t2"; return Promise.resolve({ ok: true }); },
    capturePaneHistory: () => Promise.resolve().then(() => paneLines.join("\n")),
  });

  const launches: { command: string; resumeToken: string }[] = [];
  const builds: { running?: unknown }[] = [];
  const cores: string[] = [];
  const codex = {
    runtime: "codex",
    buildResumeCommand(binding: NodeBinding, opts: { resumeToken: string; running?: { networkOverride: boolean; daemonOptOut: boolean; addDirs: string[] } }) { return Promise.resolve().then(() => {
      builds.push({ running: opts.running });
      const running = opts.running;
      const core = `codex${running?.daemonOptOut ? " --no-daemon" : ""}${binding.model ? ` -m '${binding.model}'` : ""}`
        + `${binding.effort && !options.omitRelaunchEffort ? ` -c 'model_reasoning_effort="${binding.effort}"'` : ""} -s workspace-write`
        + `${running?.networkOverride ? " -c 'sandbox_workspace_write.network_access=true'" : ""} resume`
        + `${(running?.addDirs ?? []).map((dir) => ` --add-dir '${dir}'`).join("")} '${opts.resumeToken}'`;
      if (options.syntheticSocketRelaunch) {
        return { ok: true as const, core, command: `env CODEX_HOME='${HOME}' ${core}`, socket: { tui: core, server: core, home: HOME } };
      }
      if ((running as { transport?: string } | undefined)?.transport === "socket") {
        const roots = `[${(running?.addDirs ?? []).map((dir) => JSON.stringify(dir)).join(",")}]`;
        const tui = `codex -p openrig-seat -c 'tui.terminal_title=[]'${binding.model ? ` -m '${binding.model}'` : ""} --remote 'unix://${SOCK}' resume '${opts.resumeToken}'`;
        const server = `codex -c 'sandbox_mode="workspace-write"' -c 'approval_policy="on-request"' -c 'sandbox_workspace_write.writable_roots=${roots}'`
          + `${running?.networkOverride ? " -c 'sandbox_workspace_write.network_access=true'" : ""} app-server --listen 'unix://${SOCK}'`;
        return { ok: true as const, core, command: `/bin/sh -c 'wrapper' openrig-codex-seat /usr/local/bin/codex`, socket: { tui, server, home: SEAT_HOME } };
      }
      return { ok: true as const, core, command: `env CODEX_HOME='${options.relaunchCodexHome ?? HOME}' ${core}` };
    }); },
    sendResumeCommand(_session: string, command: string, resumeToken: string): Promise<HarnessLaunchResult> {
      launches.push({ command, resumeToken });
      maybeThrow("sendResumeCommand");
      const result = options.launch ?? { ok: true, resumeToken, resumeType: "codex_id" };
      if (result.ok && !options.identityFails) {
        if (options.replacementOnRead) replacementReadsLeft = options.replacementOnRead; else relaunch();
      }
      return Promise.resolve(result);
    },
    verifyResumeInPane(): Promise<HarnessLaunchResult> {
      calls.push("verifyResumeInPane");
      maybeThrow("verifyResumeInPane");
      return Promise.resolve(options.launch ?? { ok: true });
    },
  };

  const io: Partial<InPlaceRestartIo> = {
    readProcess: (pid) => Promise.resolve().then(() => {
      if (relaunched) maybeThrow("readProcessAfter");
      if (options.readProcess) return options.readProcess(pid);
      if (options.facts && pid in options.facts) return options.facts[pid] ?? null;
      // A socket seat's TUI runs with the seat's own home, which its wrapper exports.
      return shape === "socket_backed" && [200, 300, 400].includes(pid) ? facts({ env: { CODEX_HOME: SEAT_HOME } }) : facts();
    }),
    readThreadId: (pid, _startedAt, _home, of) => Promise.resolve(of === "app_server" ? (pid === 151 ? options.serverThreadId : undefined) : pid === 200 ? options.threadId : undefined),
    readCredentialStore: () => "file",
    statAuthFile: () => null,
    findRollout: () => (options.rollout === undefined ? null : "/rollout.jsonl"),
    readRolloutTail: () => options.rollout ?? null,
    seatCwdFault: (cwd) => options.cwdFault?.(cwd) ?? null, // "/work" is a fake path: the folder check is a fake, never the disk
    clearRestartCause: (home) => {
      calls.push(`clearRestartCause ${home}`);
      if (options.causeHome) return codexSocketRestartCauseIo.clearRestartCause(options.causeHome);
      return options.causeNotCleared ? { cleared: false, reason: options.causeNotCleared } : { cleared: true };
    },
    prepareRestartCause: () => options.causeHome ? codexSocketRestartCauseIo.prepareRestartCause(options.causeHome)
      : options.causeAttemptFailure ? ({ ok: false, reason: options.causeAttemptFailure }) : ({ ok: true, id: "fixture-attempt" }),
    readRestartCause: (home, id) => { calls.push(`readRestartCause ${home}`); return options.causeHome ? codexSocketRestartCauseIo.readRestartCause(options.causeHome, id) : options.restartCause ?? null; },
  };

  // The no-probe row below shows a build from the running choices asks none of the adapter's optional probes.
  const real = options.realCodex
    ? new CodexRuntimeAdapter({ tmux, fsOps: { readFile: () => "", writeFile: () => { return; }, exists: () => false, mkdirp: () => { return; } }, prepareTeamWorkspace: () => [] })
    : null;
  type InPlaceCodex = ConstructorParameters<typeof CodexInPlaceRestart>[0]["codex"];
  const runtimeCodex: RuntimeAdapter & InPlaceCodex = stubOf<RuntimeAdapter & InPlaceCodex>(real ? Object.assign(codex, {
      buildResumeCommand: async (binding: NodeBinding, opts: { name: ReturnType<typeof mintSessionName>; resumeToken: string; running?: { networkOverride: boolean; daemonOptOut: boolean; addDirs: string[] } }) => {
        builds.push({ running: opts.running });
        const built = await real.buildResumeCommand(binding, opts);
        if (built.ok) cores.push(built.core);
        return built;
      },
      presentationConfigKeys: options.presentationKeys ?? real.presentationConfigKeys,
    }) : codex);
  const service = new SeatLifecycleService(testLifecycleDeps({ ...seatPersistence(db), ...testSeatStartupPorts(db), clock: options.clock ?? systemClock, seatWriter: new SqliteSeatWriter(db, sessionRegistry), host: fixedHostEnvironment(),
    inventory: inventoryOver(db), rigRepo, sessionRecords: new SqliteSessionRecords(db), eventBus, tmuxAdapter: tmux,
    runtimeAdapters: { codex: runtimeCodex },
    ...(options.productionLister ? {} : { listProcesses: () => {
      if (tableUnavailable) throw new ProcessTableUnavailableError("fixture", new Error("ps exited 1"));
      if (replacementReadsLeft > 0 && --replacementReadsLeft === 0) relaunch();
      return options.identityFails && rows.some((row) => row.pid === 300) ? [] : rows;
    } }),
    activityOracle: { declareOccupantSwap: () => { return; }, getSeatState: () => options.activity ?? null },
    inPlaceRestartIo: io,
    inPlaceRestartTiming: { pollMs: 1, timeoutMs: 2, sleep: async () => { await Promise.resolve(); } },
    inPlaceRestartDaemonStartedAt: options.daemonStartedAt ?? new Date("2000-01-01T00:00:00Z"),
  }));
  const events = (): ({ type: string } & Record<string, unknown>)[] => (db.prepare("SELECT type, payload FROM events WHERE type LIKE 'seat.restart_in_place%' ORDER BY seq").all() as { type: string; payload: string }[])
    .map((row) => ({ type: row.type, ...JSON.parse(row.payload) as Record<string, unknown> }));
  const restarter = new CodexInPlaceRestart({ clock: options.clock ?? systemClock, daemonStartedAt: options.daemonStartedAt ?? new Date("2000-01-01T00:00:00Z"), host: fixedHostEnvironment(), store: createSqliteInPlaceRestartStore(db),
    baseIo: defaultInPlaceRestartIo(fixedHostEnvironment(), UNAVAILABLE_HOME_RESOLVER), sessionRecords: new SqliteSessionRecords(db),
    seatWriter: new SqliteSeatWriter(db, sessionRegistry), eventBus, tmux, codex: runtimeCodex });
  return { db, service, restarter, node, session, calls, paneDeadReads, respawnCwds, launches, builds, cores, events, sessionRegistry, paneAsked, realAdapter: real,
    setRows: (next: NativeProcessRow[]) => { rows = next; },
    failTable: () => { tableUnavailable = true; },
    print: (text: string) => { paneLines.push(...text.split("\n").filter(Boolean)); } };
}

describe("restart event selection", () => {
  it("rotates the launch nonce on a same-session restart, leaving persona evidence unknown", async () => {
    const w = world();
    w.db.prepare("UPDATE bindings SET launch_nonce = 'old-nonce', persona_session_id = ? WHERE node_id = ?").run(w.session.id, w.node.id);
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "nonce" });
    expect(result).toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
    const row = w.db.prepare("SELECT launch_nonce, persona_session_id FROM bindings WHERE node_id = ?").get(w.node.id) as { launch_nonce: string | null; persona_session_id: string | null };
    expect(row.launch_nonce).toMatch(/^[a-f0-9]{32}$/);
    expect(row.launch_nonce).not.toBe("old-nonce");
    expect(row.persona_session_id).toBe(w.session.id);
  });
  it("keeps the restart running and unknown when its nonce write fails", async () => {
    const w = world();
    w.db.prepare("UPDATE bindings SET launch_nonce = 'old-nonce', persona_session_id = ?, covered_started_seq = 0 WHERE node_id = ?").run(w.session.id, w.node.id);
    const generation = w.db.prepare("SELECT generation_uuid FROM occupant_tenures WHERE node_id = ? ORDER BY generation_ordinal DESC LIMIT 1").get(w.node.id) as { generation_uuid: string };
    w.db.prepare("INSERT INTO persona_launch_provenance (launch_nonce,node_id,occupant_generation,role_realpath,release_id,relative_path,digest) VALUES ('old-nonce', ?, ?, '/release/role', 'release', 'role', ?)").run(w.node.id, generation.generation_uuid, "sha256-bytes-v1:" + "a".repeat(64));
    const { SqliteLaunchedPersona } = await import("../src/adapters/sqlite-launched-persona.js");
    expect(new SqliteLaunchedPersona(w.db, new SqliteSessionRecords(w.db)).launchedPersonaOf(w.node.id)).toMatchObject({ kind: "known" });
    w.db.exec("CREATE TRIGGER refuse_new_persona_nonce BEFORE UPDATE OF launch_nonce ON bindings BEGIN SELECT RAISE(FAIL, 'no provenance'); END");
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "nonce failure" });
    expect(result).toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
    expect(new SqliteLaunchedPersona(w.db, new SqliteSessionRecords(w.db)).launchedPersonaOf(w.node.id)).toMatchObject({ kind: "unknown" });
  });
  it("records the newest started sequence rather than a newer finished event", () => {
    const w = world();
    const insert = w.db.prepare("INSERT INTO events (node_id, type, payload) VALUES (?, ?, ?)");
    insert.run(w.node.id, "seat.restart_in_place_started", "{}");
    const started = Number(insert.run(w.node.id, "seat.restart_in_place_started", "{}").lastInsertRowid);
    insert.run(w.node.id, "seat.restart_in_place_finished", "{}");
    expect(w.restarter.latestStartedSeq(w.node.id)).toBe(started);
  });
});

function state(activity: ActivityValue, needs = 0): ArbitratedSeatState {
  return { seatNodeId: mintNodeId("n"), activity, needsInput: { count: needs, reason: needs ? "approval prompt" : null },
    needsInputEvidence: null, decidedBy: "lifecycle-hooks", seq: 1, changedAt: LSTART, rungs: [], lastSwap: null };
}

describe("rig seat restart --keep-conversation: gates before any signal", () => {
  it("plan reports activity, child processes, billing and settings, and changes nothing", async () => {
    const w = world({ activity: state("working"), facts: { 200: facts({ apiKeyEnvNames: ["OPENAI_API_KEY"] }), 100: facts() } });
    w.setRows([shellRow(100, 200), codexRow(200, 100, `-m gpt-5.5 -s workspace-write resume ${TOKEN}`),
      { pid: 210, ppid: 200, pgid: 210, tpgid: 200, executableName: "node", command: "node mcp-server.js --token=x", startedAt: LSTART }]);
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan).toMatchObject({
      ok: true, planOnly: true, paneShape: "shell_backed", conversationId: TOKEN, conversationProof: "argv",
      activity: { state: "working" }, childProcesses: [{ pid: 210, name: "node" }],
      billingRoute: { state: "unknown", apiKeyEnvNames: ["OPENAI_API_KEY"] },
      settings: { effective: { model: "gpt-5.5", sandbox: "workspace-write" }, saved: { model: "gpt-5.5" } },
      codexHome: HOME,
    });
    expect(JSON.stringify(plan)).not.toContain("--token=x"); // argv of children is never reported
    expect(w.calls).toEqual([]);
    expect(w.events()).toEqual([]);
  });

  it("mid-turn and needs-input are reported, never refused", async () => {
    const working = await world({ activity: state("working") }).service.restartInPlace({ seatRef: SEAT, reason: "new account" });
    expect(working).toMatchObject({ ok: true, outcome: "restarted_account_unverified", activity: { state: "working" } });
    const waiting = await world({ activity: state("idle-at-prompt", 1) }).service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(waiting).toMatchObject({ ok: true, activity: { state: "needs_input", needsInput: 1 } });
    const unknown = await world({ activity: null }).service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(unknown).toMatchObject({ ok: true, activity: { state: "unknown" } });
  });

  it("refuses a pending set-model riding along: effective settings must equal the relaunch", async () => {
    const w = world({ savedModel: "gpt-5.6" });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "new account" });
    expect(result).toMatchObject({ ok: false, code: "settings_drift", detail: { differs: ["model"] } });
    expect(w.calls).toEqual([]);
  });

  it("applies the seat's saved effort as the one setting it changes (OPR.0.7.0.7)", async () => {
    const chosen = world({ savedEffort: { authored: "medium", choice: "high" }, runningArgs: `-m gpt-5.5 -c model_reasoning_effort="medium" -s workspace-write resume ${TOKEN}` });
    const plan = await chosen.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan).toMatchObject({ ok: true, settings: { saved: { effort: "high" }, effort: { running: "medium", relaunch: "high", changes: true } } });
    expect((plan as { settings: { note: string } }).settings.note).toContain("except effort");
    expect((plan as { settings: { note: string } }).settings.note).toBe("The restart keeps the settings the running Codex uses (effective), except effort: it sends the seat's saved effort choice high in place of medium. Other saved choices are shown, not applied.");
    const done = await chosen.service.restartInPlace({ seatRef: SEAT, reason: "new account" });
    expect(done).toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
    expect(must(chosen.launches[0]).command).toContain(`-c 'model_reasoning_effort="high"'`);
    expect((plan as { settings: { effort: { source: string } } }).settings.effort.source).toBe("seat_choice");
    const same = world({ savedEffort: { choice: "high" }, runningArgs: `-m gpt-5.5 -c model_reasoning_effort="high" -s workspace-write resume ${TOKEN}` });
    expect(await same.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, settings: { effort: { running: "high", relaunch: "high", changes: false } } });
  });

  it("reports an omitted relaunch effort without inventing a value", async () => {
    const w = world({ savedEffort: { choice: "high" }, omitRelaunchEffort: true, runningArgs: `-m gpt-5.5 -c model_reasoning_effort="medium" -s workspace-write resume ${TOKEN}` });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan).toMatchObject({ ok: true, settings: { effort: { running: "medium", relaunch: null, changes: true }, note: "The restart keeps the settings the running Codex uses (effective), except effort: it sends no effort flag in place of medium. Other saved choices are shown, not applied." } });
    expect(w.calls).toEqual([]);
  });

  it("with no saved effort choice (never set, or cleared), an effort difference still refuses as settings_drift", async () => {
    const running = `-m gpt-5.5 -c model_reasoning_effort="high" -s workspace-write resume ${TOKEN}`;
    // Never set, authored medium: relaunching would send medium in place of the running high.
    const authored = world({ savedEffort: { authored: "medium" }, runningArgs: running });
    const a = await authored.service.restartInPlace({ seatRef: SEAT, reason: "new account" });
    expect(a).toMatchObject({ ok: false, code: "settings_drift", detail: { differs: ["effort"] } });
    expect((a as { guidance: string }).guidance).toContain("no saved effort choice (never set, or cleared)");
    expect(authored.calls).toEqual([]);
    // Never set, no authored value: relaunching would send no flag in place of high.
    const none = world({ runningArgs: running });
    expect(await none.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: false, code: "settings_drift", detail: { differs: ["effort"] } });
    // Cleared after a choice: the same refusal; clearing doesn't apply anything in place.
    const cleared = world({ savedEffort: { authored: "medium", choice: "low" }, runningArgs: running });
    cleared.db.prepare("UPDATE nodes SET effort_choice = NULL WHERE id = ?").run(cleared.node.id);
    expect(await cleared.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: false, code: "settings_drift", detail: { differs: ["effort"] } });
    expect(cleared.calls).toEqual([]);
    // No difference without a choice: no refusal, and the note says effort is kept.
    const same = world({ savedEffort: { authored: "high" }, runningArgs: running });
    const kept = await same.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(kept).toMatchObject({ ok: true, settings: { effort: { running: "high", relaunch: "high", changes: false, source: "authored" } } });
    expect((kept as { settings: { note: string } }).settings.note).toContain("effort included");
  });

  it("refuses drift in home and cwd, naming each", async () => {
    const home = world({ facts: { 200: facts({ env: { CODEX_HOME: "/other/.codex" } }), 100: facts() } });
    expect(await home.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ code: "settings_drift", detail: { differs: ["codex home"] } });
    const cwd = world({ facts: { 200: facts(), 100: facts({ cwd: "/elsewhere" }) } });
    expect(await cwd.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ code: "settings_drift", detail: { differs: ["cwd"] } });
  });

  // OF-124: respawn-pane starts in $HOME when the folder it is handed is gone, so the restarted Codex would resume in the
  // wrong place. The restart must refuse, naming the folder, before it stops anything (no signal, no respawn, no event).
  describe("a seat whose folder is gone (OF-124)", () => {
    for (const shape of ["shell_backed", "direct_native"] as const) {
      it(`${shape}: execute refuses with seat_cwd_unusable, names the folder and the fix, and stops nothing`, async () => {
        const w = world({ shape, cwdFault: () => ({ kind: "missing" }) });
        const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "new account" });
        expect(result).toMatchObject({ ok: false, code: "seat_cwd_unusable" });
        expect((result as { message: string }).message).toBe(
          `dev.codex was not restarted: its cwd '/work' does not exist, and a seat launched there would silently start in $HOME. Create the folder /work, then restart it again. Nothing was stopped.`);
        expect(w.calls).toEqual([]);
        expect(w.respawnCwds).toEqual([]);
        expect(w.events()).toEqual([]);
      });
    }

    it("the preview refuses the same way, and a folder that is a file is told what is wrong rather than to create it", async () => {
      const w = world({ cwdFault: () => ({ kind: "not_directory", what: "is not a directory" }) });
      const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
      expect(plan).toMatchObject({ ok: false, code: "seat_cwd_unusable" });
      expect((plan as { message: string }).message).toContain("Fix /work: it is not a directory");
      expect((plan as { message: string }).message).not.toContain("Create the folder");
      expect(w.calls).toEqual([]);
    });

    it("workspaces-pocg.10.5.6: the replacement's pane identity is recorded under the seat through the writer, not dropped", async () => {
      const w = world({ shape: "direct_native" });
      const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "new account" });
      expect(result).toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
      expect(new SqliteSeatReader(w.db).identityForNode(w.node.id)).toMatchObject({ verdict: "verified" });
    });

    it("the folder judged is the one the relaunch is handed, with Linux's ' (deleted)' suffix removed", async () => {
      const judged: string[] = [];
      // direct_native is the shape where tmux respawn-pane is handed the folder (shell_backed resumes in the shell's own).
      const w = world({ shape: "direct_native", facts: { 100: facts({ cwd: "/work (deleted)" }) }, cwdFault: (cwd) => { judged.push(cwd); return null; } });
      const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "new account" });
      expect(result).toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
      expect(judged).toEqual(["/work"]);
      expect(w.respawnCwds).toEqual(["/work"]);
    });

    it("control: a usable folder restarts as before, and the pane is respawned in the folder that was judged", async () => {
      const judged: string[] = [];
      const w = world({ shape: "direct_native", cwdFault: (cwd) => { judged.push(cwd); return null; } });
      expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "new account" })).toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
      expect(judged).toEqual(["/work"]);
      expect(w.respawnCwds).toEqual(["/work"]);
    });
  });

  it("accepts a Codex launched through OpenRig's staged launch script, and only that script, between shell and Codex", async () => {
    const staged = "/bin/sh /tmp/openrig-tmux-send-1128548-5b249a92-40d6-40c4-b424-57b3b6980529.txt";
    const w = world({ between: staged });
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, paneShape: "shell_backed" });
    // macOS (measured on Build): /bin/sh is a shim that runs bash, so ps names the process bash.
    const mac = world({ between: "/bin/sh /var/folders/7x/abc123/T/openrig-tmux-send-4242-5b249a92-40d6-40c4-b424-57b3b6980529.txt", betweenName: "bash" });
    expect(await mac.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, paneShape: "shell_backed" });
    // The real generator's names are what the matcher accepts.
    const generated = defaultTmuxFileOps().tmpName();
    expect(isStagedSendScriptPath(generated), generated).toBe(true);
    const done = await w.service.restartInPlace({ seatRef: SEAT, reason: "new account" });
    expect(done).toMatchObject({ ok: true, outcome: "restarted_account_unverified", paneShape: "shell_backed" });
    expect(w.calls).toContain("signalPid 200 TERM");
    for (const other of [
      "/bin/sh /home/u/run-codex.sh",
      "/bin/sh /tmp/openrig-tmux-send-1.txt",
      "/bin/sh -c /tmp/openrig-tmux-send-1128548-5b249a92-40d6-40c4-b424-57b3b6980529.txt",
      "/usr/bin/script -q /tmp/openrig-tmux-send-1128548-5b249a92-40d6-40c4-b424-57b3b6980529.txt",
      "/bin/sh tmp/openrig-tmux-send-1128548-5b249a92-40d6-40c4-b424-57b3b6980529.txt",
      "/bin/sh /tmp/openrig-tmux-send-1128548-5b249a92-40d6-40c4-b424-57b3b6980529.txt extra",
      "/bin/bash /tmp/openrig-tmux-send-1128548-5b249a92-40d6-40c4-b424-57b3b6980529.txt",
    ]) {
      const refused = world({ between: other });
      expect(await refused.service.restartInPlace({ seatRef: SEAT, plan: true }), other).toMatchObject({ ok: false, code: "pane_shape_unknown" });
      expect(refused.calls, other).toEqual([]);
    }
  });

  it("refuses when the running Codex is on another conversation, or none can be proven", async () => {
    const other = world({ runningArgs: "-m gpt-5.5 -s workspace-write resume 019a-other" });
    expect(await other.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: false, code: "resume_binding_unverified" });
    const fresh = world({ runningArgs: "-m gpt-5.5 -s workspace-write -C /work" });
    expect(await fresh.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: false, code: "resume_binding_unverified" });
  });

  it("refuses with a structured, honest result, not an error, when the process table cannot be read (o9o.67, o9o.72)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "o9o67-restart-ps-"));
    fs.writeFileSync(path.join(dir, "ps"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const savedPath = process.env["PATH"];
    const warn = console.warn;
    process.env["PATH"] = dir; console.warn = () => { return; };
    try {
      const w = world({ productionLister: true });
      expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: false, code: "process_table_unavailable" });
      expect(w.calls).toEqual([]);
    } finally {
      process.env["PATH"] = savedPath; console.warn = warn;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("verify says the process table is unreadable, not that the seat restarted since, when it cannot read it (o9o.72)", async () => {
    const w = world();
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
    w.failTable();
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({ ok: false, code: "process_table_unavailable" });
  });

  it("proves a fresh-launched Codex by its own native logs", async () => {
    const w = world({ runningArgs: "-m gpt-5.5 -s workspace-write -C /work", threadId: TOKEN });
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, conversationProof: "native_logs" });
  });

  it("refuses a pane that is neither a shell running Codex nor Codex itself", async () => {
    const w = world();
    w.setRows([{ ...shellRow(100, 200), executableName: "python3", command: "python3 wrapper.py" }, codexRow(200, 100, `-m gpt-5.5 -s workspace-write resume ${TOKEN}`)]);
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: false, code: "pane_shape_unknown" });
  });

  it("workspaces-hfdb.3: refuses a socket seat (a remote TUI on the seat's own app-server) before anything is stopped", async () => {
    // The measured shape (evidence hfdb3/m38): the wrapper sh is the terminal's root; the server, its watcher and the TUI are its children.
    const sock = "unix:///seat/run/app.sock", wrapper = "/bin/sh -c CODEX_HOME='/seat'; export CODEX_HOME";
    const socketSeat = (): NativeProcessRow[] => [
      { pid: 100, ppid: 1, pgid: 100, tpgid: 100, executableName: "sh", command: wrapper, startedAt: LSTART },
      codexRow(201, 100, `-c sandbox_mode="workspace-write" app-server --listen ${sock}`, LSTART, 100),
      { pid: 202, ppid: 100, pgid: 100, tpgid: 100, executableName: "sh", command: wrapper, startedAt: LSTART },
      codexRow(200, 100, `-m gpt-5.5 -s workspace-write --remote ${sock} resume ${TOKEN}`, LSTART, 100),
    ];
    for (const hc of [undefined, {}]) {
      const w = world(hc ? { hc } : {});
      w.setRows(socketSeat());
      expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true }), `plan hc=${String(!!hc)}`).toMatchObject({ ok: false, code: "socket_seat" });
      expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "new account" }), `run hc=${String(!!hc)}`).toMatchObject({ ok: false, code: "socket_seat" });
      expect(w.calls, `hc=${String(!!hc)}`).toEqual([]);
    }
  });

  it("refuses while an earlier restart has no recorded result, and a request that waited behind another", async () => {
    const w = world();
    w.db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, 'seat.restart_in_place_started', '{}')").run("r", w.node.id);
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "again" })).toMatchObject({ ok: false, code: "restart_in_progress" });
  });

  it("refuses a direct-native pane whose remain-on-exit cannot be read (it could not be put back)", async () => {
    const w = world({ shape: "direct_native", remainOnExit: "unreadable" });
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: false, code: "terminal_probe_failed" });
  });

  it("names the shared seat refusals: reason, runtime, adopted session", async () => {
    const w = world();
    expect(await w.service.restartInPlace({ seatRef: SEAT })).toMatchObject({ ok: false, code: "missing_reason" });
    w.db.prepare("UPDATE nodes SET runtime = 'claude-code' WHERE id = ?").run(w.node.id);
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: false, code: "not_codex" });
    w.db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(w.node.id);
    w.db.prepare("UPDATE sessions SET origin = 'claimed' WHERE id = ?").run(w.session.id);
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: false, code: "claimed_session",
      guidance: "End the adopted session yourself; OpenRig does not stop a session it did not start" });
  });
});

describe("rig seat restart --keep-conversation: outcomes", () => {
  it("records the completion time from the injected wall clock", async () => {
    const now = vi.fn(() => instantOf(new Date("2001-02-03T04:05:06.000Z")));
    const w = world({ clock: { now } });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "clock proof" })).toMatchObject({ ok: true });
    expect(w.events().find((event) => event.type === "seat.restart_in_place_finished")).toMatchObject({ finishedAt: "2001-02-03T04:05:06.000Z" });
    expect(now).toHaveBeenCalled();
  });
  it("shell-backed: TERMs Codex (not the shell), resumes the same conversation once, records started and finished", async () => {
    const w = world();
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "take the home's account", operator: "op@r" });
    expect(result).toMatchObject({ ok: true, outcome: "restarted_account_unverified", paneShape: "shell_backed",
      oldProcess: { pid: 200 }, newProcess: { pid: 300, startedAt: LATER, sameExecutable: true } });
    expect(w.calls).toEqual(["signalPid 200 TERM"]);
    expect(w.launches).toHaveLength(1);
    expect(w.launches[0]).toEqual({ resumeToken: TOKEN, command: `env CODEX_HOME='${HOME}' codex -m 'gpt-5.5' -s workspace-write resume '${TOKEN}'` });
    expect(w.events().map((event) => [event.type, event["outcome"]])).toEqual([
      ["seat.restart_in_place_started", undefined], ["seat.restart_in_place_finished", "restarted_account_unverified"]]);
  });

  it("workspaces-jx8: shell-backed, a replacement that takes a moment to show is waited for, not reported unknown", async () => {
    // The resume is proven from the pane, but the stopped original's screen can still be there, so the identity check may run before
    // the shell has started the replacement. It is waited for within the restart's own stop timing (no new bound).
    const w = world({ replacementOnRead: 3 });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, outcome: "restarted_account_unverified", paneShape: "shell_backed", newProcess: { pid: 300 } });
  });

  it("workspaces-jx8: shell-backed, a replacement that never shows is still reported unknown, after the same wait", async () => {
    const w = world({ replacementOnRead: Infinity });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, outcome: "native_unknown" });
  });

  // workspaces-hjy1 (exec-cos 17:28Z): a table that cannot be read after TERM is unknown. Nothing throws, the report is kept, and no KILL goes
  // to a pid that cannot be confirmed to still be the same process (the pid may have been reused).
  it.each(["shell_backed", "script_backed"] as const)("%s: the table unreadable after TERM is native_unknown, with no KILL and nothing thrown", async (shape) => {
    vi.spyOn(console, "warn").mockImplementation(() => { return; });
    const w = world({ tableFailsAtTerm: true, ...(shape === "script_backed" ? { shape, hc: {} } : {}) });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, outcome: "native_unknown", paneShape: shape });
    expect(w.calls.filter((call) => call.startsWith("signalPid"))).toEqual(["signalPid 200 TERM"]);
    expect(w.launches).toHaveLength(0);
  });

  it("not_started when Codex survives TERM and KILL: no resume is attempted", async () => {
    const w = world({ codexIgnoresSignals: true });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, outcome: "not_started" });
    expect(w.calls).toEqual(["signalPid 200 TERM", "signalPid 200 KILL"]);
    expect(w.launches).toHaveLength(0);
  });

  it("incomplete with the sign-in step when Codex shows an auth gate; no fresh launch, no retry", async () => {
    const w = world({ launch: { ok: false, error: "Codex could not refresh the stored access token. Ask the operator to run `codex login` in the Codex home that supplies this seat on this host, then relaunch the seat. A saved auth snapshot or copied auth.json may contain a stale refresh token; do not recover by copying or switching one.", recovery: "attention_required" } });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, outcome: "incomplete", remainingStep: expect.stringContaining(`signs in to Codex in ${HOME}`) as unknown,
      recoveryCommand: `codex -m 'gpt-5.5' -s workspace-write resume '${TOKEN}'`, account: { startupGate: expect.stringContaining("codex login") as unknown } });
    expect(w.launches).toHaveLength(1);
  });

  it("incomplete, never fresh, when Codex has no saved session for the conversation", async () => {
    const w = world({ launch: { ok: false, error: "Codex resume failed: no saved session found", recovery: "retry_fresh" } });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ outcome: "incomplete", remainingStep: expect.stringContaining("no fresh session was started") as unknown });
    expect(w.launches).toHaveLength(1);
  });

  it("native_unknown when the resumed process cannot be proven to be the conversation", async () => {
    const w = world({ identityFails: true });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, outcome: "native_unknown", couldNotSee: [expect.stringContaining("identity")] });
  });

  it("direct-native: respawns without -k, restores remain-on-exit only after a verified live replacement", async () => {
    const w = world({ shape: "direct_native", remainOnExit: null });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, outcome: "restarted_account_unverified", paneShape: "direct_native" });
    expect(result).not.toHaveProperty("paneHeld");
    expect(w.calls).toEqual(["pane hold on", "pane hold on", "signalPaneProcess TERM", `respawn exec env CODEX_HOME='${HOME}' codex -m 'gpt-5.5' -s workspace-write resume '${TOKEN}'`,
      "verifyResumeInPane", "restore remain-on-exit null"]);
  });

  it("direct-native failure keeps the dead pane held and says so", async () => {
    const w = world({ shape: "direct_native", remainOnExit: "off", launch: { ok: false, error: "readiness timeout", recovery: "attention_required" } });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ outcome: "incomplete", paneHeld: { option: "remain-on-exit", value: "on", previous: "off" } });
    expect(w.calls.some((call) => call.startsWith("restore"))).toBe(false);
  });

  it("peers sharing the Codex home are reported, not restarted", async () => {
    const w = world();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(w.db));
    rigRepo.addNode(must(rigRepo.findRigsByName("r")[0]).id, mintLogicalId("dev.peer"), { runtime: "codex", cwd: "/work" });
    const result = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(result).toMatchObject({ peers: [{ logicalId: "dev.peer", home: "unknown", effect: expect.stringContaining("Not restarted; account unverified") as unknown }] });
  });
});

describe("hc cutover: the seat's pane is the terminal address its binding registers", () => {
  const bindingOf = (w: ReturnType<typeof world>) => w.sessionRegistry.getBindingForNode(w.node.id);

  it("shell-backed on hc: plans and restarts in the same terminal (tmux_pane is NULL on the row)", async () => {
    const w = world({ hc: {} });
    expect(bindingOf(w)).toMatchObject({ attachmentType: "hc", tmuxPane: null, terminalAddress: "t1" });
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, planOnly: true, pane: "t1", paneShape: "shell_backed" });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, outcome: "restarted_account_unverified", pane: "t1", paneShape: "shell_backed" });
    expect(bindingOf(w)).toMatchObject({ attachmentType: "hc", tmuxPane: null, terminalAddress: "t1" });
  });

  it("direct-native on hc: the replacement is observed at the NEW address, and the binding, the report and the verify follow it", async () => {
    const w = world({ shape: "direct_native", hc: {} });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, outcome: "restarted_account_unverified", paneShape: "direct_native", pane: "t2", newProcess: { pid: 300 } });
    // The retiree's address is only asked about before the respawn: after it, it names a finished terminal.
    const respawnedAt = w.calls.findIndex((call) => call.startsWith("respawn"));
    expect(respawnedAt).toBeGreaterThan(0);
    expect(w.paneAsked.slice(-3).every((pane) => pane === "t2"), JSON.stringify(w.paneAsked)).toBe(true);
    expect(bindingOf(w)).toMatchObject({ attachmentType: "hc", tmuxPane: null, terminalAddress: "t2" });
    const started = must(w.events()[0]);
    expect(started["pane"], "the started event names the address the restart began on").toBe("t1");
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
  });

  it("an hc row with no address registered is refused by the service gate as having no pane, and nothing is stopped", async () => {
    const w = world({ hc: { registered: null } });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: false, code: "session_not_live", message: expect.stringContaining("no bound tmux pane") as unknown });
    expect(w.calls).toEqual([]);
  });

  it("an address that is not the session's live terminal is refused, and nothing is stopped", async () => {
    const w = world({ hc: { registered: "t9" } });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: false, code: "pane_unverified", message: expect.stringContaining("t9") as unknown });
    expect(w.calls).toEqual([]);
  });
});

describe("OF-200: a Codex launched as its hc terminal's program (the staged launch script is the pane root)", () => {
  const bindingOf = (w: ReturnType<typeof world>) => w.sessionRegistry.getBindingForNode(w.node.id);

  it("plan names the shape script_backed, changes nothing, and does not mistake the script for a shell to type into", async () => {
    const w = world({ shape: "script_backed", hc: {} });
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, planOnly: true, paneShape: "script_backed", pane: "t1", conversationId: TOKEN });
    expect(w.calls).toEqual([]);
  });

  it("restart stops Codex itself (not the script, which would orphan it), waits for the terminal to end, and respawns with the resume command", async () => {
    const w = world({ shape: "script_backed", hc: {} });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, outcome: "restarted_account_unverified", paneShape: "script_backed", pane: "t2", newProcess: { pid: 300 } });
    expect(w.calls.filter((call) => call.startsWith("signalPid"))).toEqual(["signalPid 200 TERM"]);
    expect(w.calls.some((call) => call.startsWith("signalPaneProcess")), "the pane's own process is the script: signalling it would leave Codex running").toBe(false);
    expect(w.calls.filter((call) => call.startsWith("respawn"))).toEqual([expect.stringMatching(/^respawn exec env CODEX_HOME='.*' codex .* resume '019a0000-/)]);
    expect(w.launches, "no resume is typed: there is no shell").toEqual([]);
    expect(w.calls).toContain("verifyResumeInPane");
    expect(w.respawnCwds).toEqual(["/work"]);
    expect(bindingOf(w)).toMatchObject({ attachmentType: "hc", tmuxPane: null, terminalAddress: "t2" });
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
  });

  // The terminal ends a moment after Codex: the restart waits for that, reading the terminal until it reads ended, and respawns only then. A wait that
  // returned at once would respawn over a live terminal (hc would kill and re-run it anyway, so nothing visible breaks; the order is what is pinned).
  it("waits for the terminal to end: it is read until it reads ended, and the respawn comes after the last read", async () => {
    const w = world({ shape: "script_backed", hc: {}, terminalLingers: 1 });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ ok: true, outcome: "restarted_account_unverified", paneShape: "script_backed" });
    expect(w.paneDeadReads.slice(0, 2)).toEqual([false, true]);
    expect(w.calls.indexOf(must(w.calls.find((call) => call.startsWith("respawn"))))).toBeGreaterThan(w.calls.indexOf("signalPid 200 TERM"));
  });

  it("a terminal that never ends is reported unknown, and nothing is respawned over it", async () => {
    const w = world({ shape: "script_backed", hc: {}, terminalLingers: Infinity });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ ok: true, outcome: "native_unknown", message: expect.stringContaining("terminal could not be observed") as unknown });
    expect(w.calls.some((call) => call.startsWith("respawn"))).toBe(false);
  });

  it("a Codex that ignores TERM and KILL is reported still running, and nothing is respawned over it", async () => {
    const w = world({ shape: "script_backed", hc: {}, codexIgnoresSignals: true });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ ok: true, outcome: "not_started", message: expect.stringContaining("still running") as unknown });
    expect(w.calls.filter((call) => call.startsWith("signalPid"))).toEqual(["signalPid 200 TERM", "signalPid 200 KILL"]);
    expect(w.calls.some((call) => call.startsWith("respawn"))).toBe(false);
  });

  it("a respawn that fails after Codex ended is reported unknown, with the recovery command, never as a restart", async () => {
    const w = world({ shape: "script_backed", hc: {}, throwAt: "respawnPane" });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ ok: true, outcome: "native_unknown", recoveryCommand: expect.stringContaining("codex") as unknown });
    expect(w.calls.filter((call) => call.startsWith("respawn")), "the stop had finished, so the respawn was reached and is what failed").toHaveLength(1);
  });

  it("a script that is not OpenRig's staged launch script is still the shell shape it was (an arbitrary sh with Codex under it)", async () => {
    const w = world({ shape: "script_backed", hc: {} });
    w.setRows([scriptRow(100, "/bin/sh /home/u/run-codex.sh"), codexRow(200, 100, `-m gpt-5.5 -s workspace-write resume ${TOKEN}`, LSTART, 100)]);
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, paneShape: "shell_backed" });
  });
});

describe("workspaces-kox5: a socket seat restarts in place on its own app-server", () => {
  // The measured production tree (evidence q23v/up-zsh.out): the staged launch script is the terminal's program, the wrapper is its child,
  // and the seat's app-server and remote TUI are the wrapper's children. After this restart's respawn the wrapper is the root (m38).

  it("plan names the shape socket_backed, reads the running launch from the server, and changes nothing", async () => {
    const w = world({ shape: "socket_backed", hc: {} });
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, planOnly: true, paneShape: "socket_backed",
      conversationId: TOKEN, oldProcess: { pid: 200 } });
    expect(w.builds).toEqual([{ running: { transport: "socket", networkOverride: true, daemonOptOut: true, addDirs: ["/q", "/repo/.git"] } }]);
    expect(w.calls).toEqual([]);
  });

  it("stops the TUI (never the server or the wrapper), waits for the terminal to end, and resumes the same thread through the wrapper", async () => {
    const w = world({ shape: "socket_backed", hc: {} });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "new account" });
    expect(result).toMatchObject({ ok: true, outcome: "restarted_account_unverified", paneShape: "socket_backed", pane: "t2",
      conversationId: TOKEN, newProcess: { pid: 300 } });
    // kox5 F1 re-review: a cause left by an earlier failed restart is cleared before the respawn, and a proven resume reads none.
    expect(w.calls).toEqual(["signalPid 200 TERM", "clearRestartCause /seat", "respawn exec /bin/sh -c 'wrapper' openrig-codex-seat /usr/local/bin/codex",
      "verifyResumeInPane"]);
    expect(w.respawnCwds).toEqual(["/work"]);
    expect(w.launches).toEqual([]);
  });

  // kox5 review F1: the relaunched wrapper has no paste fallback, so a server that does not start ends the terminal and the resume is
  // not proven. The restart says so, and that the seat is not on paste.
  it("a relaunch whose app-server does not start is incomplete, and says the seat did not fall back to paste", async () => {
    const w = world({ shape: "socket_backed", hc: {}, restartCause: "app_server_failed",
      launch: { ok: false, error: "the pane ended before Codex was ready", recovery: "attention_required" } });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    const step = (r: object): string => ("remainingStep" in r && typeof r.remainingStep === "string" ? r.remainingStep : "");
    expect(result).toMatchObject({ ok: true, outcome: "incomplete", paneShape: "socket_backed" });
    expect(step(result)).toContain("did not fall back to paste");
    expect(step(result)).toContain("run/app-server.log");
    // Control: the paste-shaped script seat's incomplete step carries no socket wording.
    const paste = await world({ shape: "script_backed", hc: {}, launch: { ok: false, error: "the pane ended before Codex was ready", recovery: "attention_required" } })
      .service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(paste).toMatchObject({ outcome: "incomplete" });
    expect(step(paste)).not.toBe("");
    expect(step(paste)).not.toContain("paste");
  });

  // kox5 F1 re-review (verify-qa2; CoS 04:13Z): the restart names the cause its wrapper recorded, the finished event stores it, and
  // --plan's lastRestart carries it.
  describe("kox5 F1 re-review: a failed socket restart names its cause", () => {
    const FAILED = { ok: false as const, error: "the pane ended before Codex was ready", recovery: "attention_required" as const };
    const step = (r: object): string => ("remainingStep" in r && typeof r.remainingStep === "string" ? r.remainingStep : "");
    const message = (r: object): string => ("message" in r && typeof r.message === "string" ? r.message : "");
    const finished = (w: ReturnType<typeof world>): Record<string, unknown> | undefined =>
      (w.events() as Record<string, unknown>[]).find((e) => e["type"] === "seat.restart_in_place_finished");

    it("a working directory that could not be entered is named as that, never as the app-server", async () => {
      const w = world({ shape: "socket_backed", hc: {}, restartCause: "cwd_failed", launch: FAILED });
      const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
      expect(result).toMatchObject({ ok: true, outcome: "incomplete",
        restartCause: { cause: "cwd_failed", detail: "the seat's working directory /work could not be entered" } });
      expect(step(result)).toContain("working directory /work could not be entered");
      expect(step(result)).not.toContain("app-server");
      expect(message(result)).toContain("working directory /work could not be entered");
      expect(finished(w)).toMatchObject({ outcome: "incomplete", cause: "cwd_failed", causeDetail: "the seat's working directory /work could not be entered" });
      expect(w.calls.indexOf("readRestartCause /seat")).toBeGreaterThan(w.calls.indexOf("verifyResumeInPane"));
    });

    it("an app-server that did not start is named, with its log", async () => {
      const w = world({ shape: "socket_backed", hc: {}, restartCause: "app_server_failed", launch: FAILED });
      const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
      const detail = "the seat's Codex app-server did not start (its log: /seat/run/app-server.log)";
      expect(result).toMatchObject({ ok: true, outcome: "incomplete", restartCause: { cause: "app_server_failed", detail } });
      expect(step(result)).toContain(detail);
      expect(message(result)).toContain(detail);
      expect(finished(w)).toMatchObject({ cause: "app_server_failed", causeDetail: detail });
    });

    it("no recorded cause: reported unknown", async () => {
      const w = world({ shape: "socket_backed", hc: {}, launch: FAILED });
      const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
      expect(result).toMatchObject({ restartCause: { cause: "unknown" } });
      expect(step(result)).toContain("no matching wrapper record");
      expect(step(result)).not.toContain("app-server did not start");
      expect(finished(w)).toMatchObject({ cause: "unknown" });
    });

    it("an attempt file that cannot be prepared stays unknown and reads no cause", async () => {
      const w = world({ shape: "socket_backed", hc: {}, causeAttemptFailure: "EACCES", launch: FAILED });
      const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
      expect(result).toMatchObject({ restartCause: { cause: "unknown" } });
      expect(step(result)).toContain("EACCES");
      expect(w.calls.filter((c) => c.startsWith("readRestartCause"))).toEqual([]);
      expect(finished(w)).toMatchObject({ cause: "unknown" });
    });

    it("--plan's lastRestart carries the cause the failed restart stored", async () => {
      // The failed restart above leaves no Codex in the fake pane, so --plan there refuses; its stored event is replayed on a live seat.
      const failed = world({ shape: "socket_backed", hc: {}, restartCause: "cwd_failed", launch: FAILED });
      await failed.service.restartInPlace({ seatRef: SEAT, reason: "x" });
      const stored = failed.db.prepare("SELECT payload FROM events WHERE type = 'seat.restart_in_place_finished'").get() as { payload: string };
      const w = world({ shape: "socket_backed", hc: {} });
      const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
      expect(plan).toMatchObject({ ok: true }); // control: before the record, no lastRestart
      expect(plan).not.toHaveProperty("lastRestart");
      w.db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, 'seat.restart_in_place_finished', ?, '2026-12-03 05:00:00')")
        .run("r", w.node.id, stored.payload);
      expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true,
        lastRestart: { outcome: "incomplete", cause: { cause: "cwd_failed", detail: "the seat's working directory /work could not be entered" } } });
    });

    it("a successful restart's event and lastRestart carry no cause", async () => {
      const w = world({ shape: "socket_backed", hc: {}, restartCause: "cwd_failed" });
      await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
      expect(finished(w)).toMatchObject({ outcome: "restarted_account_unverified", cause: null });
      const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
      expect(plan).toMatchObject({ lastRestart: { outcome: "restarted_account_unverified" } });
      expect(plan).not.toHaveProperty("lastRestart.cause");
    });

    // kox5 F1 round 3 (verify-qa2, CoS 07:15Z): a record this restart could not clear may be an earlier restart's. The cause is unknown,
    // with the reason, and the record is never read: an earlier app_server_failed is never reported for this restart.
    it("round 3: an earlier record that could not be cleared makes the cause unknown, with the reason, and is never read", async () => {
      const detail = "the cause is unknown: an earlier restart's record /seat/run/restart-cause could not be cleared (EACCES)";
      const w = world({ shape: "socket_backed", hc: {}, restartCause: "app_server_failed", causeNotCleared: "EACCES", launch: FAILED });
      const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
      expect(result).toMatchObject({ ok: true, outcome: "incomplete", restartCause: { cause: "unknown", detail } });
      expect(step(result)).toContain(detail);
      expect(message(result)).toContain(detail);
      for (const text of [step(result), message(result)]) expect(text).not.toContain("app-server did not start");
      expect(w.calls.filter((c) => c.startsWith("readRestartCause"))).toEqual([]);
      expect(finished(w)).toMatchObject({ outcome: "incomplete", cause: "unknown", causeDetail: detail });
      // --plan's lastRestart replays the stored event with the same cause.
      const stored = w.db.prepare("SELECT payload FROM events WHERE type = 'seat.restart_in_place_finished'").get() as { payload: string };
      const live = world({ shape: "socket_backed", hc: {} });
      live.db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, 'seat.restart_in_place_finished', ?, '2026-12-03 05:00:00')")
        .run("r", live.node.id, stored.payload);
      expect(await live.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true,
        lastRestart: { outcome: "incomplete", cause: { cause: "unknown", detail } } });
      // Control: the same record, cleared, is this restart's and is read.
      const cleared = world({ shape: "socket_backed", hc: {}, restartCause: "app_server_failed", launch: FAILED });
      expect(await cleared.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ restartCause: { cause: "app_server_failed" } });
      expect(cleared.calls).toContain("readRestartCause /seat");
    });

    it("R7: a script pane with a synthetic socket relaunch does not consume a socket cause", async () => {
      // The production adapter never returns this combination: this intentionally impossible fake tests the branch itself.
      const w = world({ shape: "script_backed", hc: {}, syntheticSocketRelaunch: true, restartCause: "cwd_failed", launch: FAILED });
      const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
      expect(result).toMatchObject({ ok: true, paneShape: "script_backed", outcome: "incomplete" });
      expect(result).not.toHaveProperty("restartCause");
      expect(w.calls.filter((c) => c.includes("RestartCause"))).toEqual([]);
      expect(w.builds).toEqual([{ running: { networkOverride: false, daemonOptOut: false, addDirs: [] } }]);
      // Control: a real socket-shaped fixture does consume and report its wrapper's cause.
      const socket = world({ shape: "socket_backed", hc: {}, restartCause: "cwd_failed", launch: FAILED });
      expect(await socket.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ restartCause: { cause: "cwd_failed" } });
      expect(socket.calls).toContain("clearRestartCause /seat");
      expect(socket.calls).toContain("readRestartCause /seat");
    });

    it("a paste-shaped (script) seat never clears or reads a socket cause", async () => {
      const w = world({ shape: "script_backed", hc: {}, restartCause: "cwd_failed", launch: FAILED });
      const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
      expect(result).not.toHaveProperty("restartCause");
      expect(w.calls.filter((c) => c.includes("RestartCause"))).toEqual([]);
    });
  });

  // Measured on a real first launch (kox5/probe, Codex 0.166.0): the thread is logged by the seat's app-server, under the source
  // `vscode`; the remote TUI logs no thread at all. So a fresh socket seat is proven by its server's logs, and never by its TUI's.
  it("a freshly launched socket seat is proven on its conversation by its app-server's logs", async () => {
    const w = world({ shape: "socket_backed", hc: {}, serverThreadId: TOKEN });
    w.setRows(socketRows(100, 150, 151, 200, LSTART, true, FRESH_SOCKET_TUI_ARGS));
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, planOnly: true, paneShape: "socket_backed",
      conversationId: TOKEN, oldProcess: { pid: 200 } });
    expect(w.calls).toEqual([]);
  });

  it("a fresh socket seat is not proven by its TUI's logs: they hold no thread in a real seat", async () => {
    const w = world({ shape: "socket_backed", hc: {}, threadId: TOKEN });
    w.setRows(socketRows(100, 150, 151, 200, LSTART, true, FRESH_SOCKET_TUI_ARGS));
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: false, code: "resume_binding_unverified" });
    expect(w.calls).toEqual([]);
  });

  it("a wrapper under a pane root that is not the staged launch script is refused, before anything is stopped", async () => {
    const w = world({ shape: "socket_backed", hc: {} });
    w.setRows(socketRows(100, 150, 151, 200).map((row) => (row.pid === 100 ? { ...row, executableName: "zsh", command: "-zsh" } : row)));
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ ok: false, code: "socket_seat" });
    expect(w.calls).toEqual([]);
  });

  it("does not respawn while the seat's app-server outlives its terminal (it holds the thread's writer lock)", async () => {
    const w = world({ shape: "socket_backed", hc: {}, serverLingers: true });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).not.toMatchObject({ outcome: "restarted_account_unverified" });
    expect(w.calls.filter((call) => call.startsWith("respawn"))).toEqual([]);
  });

  it("reads --no-daemon from the wrapper: a wrapper without it relaunches without it", async () => {
    const w = world({ shape: "socket_backed", hc: {} });
    w.setRows(socketRows(100, 150, 151, 200, LSTART, true, SOCKET_TUI_ARGS, WRAPPER.replace(" --no-daemon", "")));
    await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(w.builds).toEqual([{ running: { transport: "socket", networkOverride: true, daemonOptOut: false, addDirs: ["/q", "/repo/.git"] } }]);
  });

  it("restarts the wrapper-root seat a respawn leaves behind, too", async () => {
    const w = world({ shape: "socket_backed", hc: {} });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "first" })).toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
    w.setRows(socketRows(0, 410, 411, 400, LSTART, false));
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "second" })).toMatchObject({ ok: true, outcome: "restarted_account_unverified",
      paneShape: "socket_backed", oldProcess: { pid: 400 } });
    expect(w.calls.filter((call) => call.startsWith("signalPid"))).toEqual(["signalPid 200 TERM", "signalPid 400 TERM"]);
  });

  it("refuses drift between the running server and the relaunch's, before anything is stopped", async () => {
    const w = world({ shape: "socket_backed", hc: {} });
    w.setRows(socketRows(100, 150, 151, 200).map((row) => row.pid === 151 ? { ...row, command: row.command.replace('approval_policy="on-request"', 'approval_policy="never"') } : row));
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ ok: false, code: "settings_drift", detail: { differs: ["config approval_policy"] } });
    expect(w.calls).toEqual([]);
  });

  // workspaces-3akt: a socket seat's MCP servers ride its app-server, so set-mcp's promise (an in-place restart reports the change as drift,
  // config mcp_servers.<name>) holds on the server side: a running server with a server the relaunch no longer carries is refused.
  it("refuses an MCP server switched off since the running server started, naming config mcp_servers.<name>", async () => {
    const w = world({ shape: "socket_backed", hc: {} });
    w.setRows(socketRows(100, 150, 151, 200).map((row) => row.pid === 151
      ? { ...row, command: row.command.replace(" app-server --listen", ' -c mcp_servers.akt={command="/x/akt",args=[]} app-server --listen') } : row));
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ ok: false, code: "settings_drift", detail: { differs: ["config mcp_servers.akt"] } });
    expect(w.calls).toEqual([]);
  });

  it("refuses when the seat's app-server is not in the tree, before anything is stopped", async () => {
    const w = world({ shape: "socket_backed", hc: {} });
    w.setRows(socketRows(100, 150, 151, 200).filter((row) => row.pid !== 151));
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ ok: false, code: "settings_unverified" });
    expect(w.calls).toEqual([]);
  });
});

describe("rig seat restart --keep-conversation --verify", () => {
  const turn = (type: string, payload: string, at = "2099-01-01T00:00:00Z") => JSON.stringify({ timestamp: at, type, payload: { type: payload } });

  async function restarted(options: WorldOptions) {
    const w = world({ ...options, screen: undefined });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ outcome: "restarted_account_unverified" });
    if (options.screen) w.print(options.screen);
    return w;
  }

  it("moved needs a completed tool turn AND the expected account on Codex's status", async () => {
    const w = await restarted({ rollout: turn("response_item", "function_call_output"), screen: "  Account:  me@example.com (Pro)\n" });
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT, expectAccount: "me@example.com" })).toMatchObject({ ok: true, outcome: "moved" });
  });

  it("stays unverified with a tool turn but no account-specific evidence (plan-only status, or none asked)", async () => {
    const w = await restarted({ rollout: turn("response_item", "function_call_output"), screen: "  Account:  Pro plan\n" });
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT, expectAccount: "me@example.com" })).toMatchObject({ outcome: "restarted_account_unverified", accountEvidence: { state: "not_matched" } });
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({ outcome: "restarted_account_unverified", accountEvidence: { state: "not_requested" } });
  });

  it("stays unverified with the account but no tool turn, or with an error event", async () => {
    const screen = "Account: me@example.com\n";
    const none = await restarted({ rollout: turn("response_item", "message"), screen });
    expect(await none.service.verifyRestartInPlace({ seatRef: SEAT, expectAccount: "me@example.com" })).toMatchObject({ outcome: "restarted_account_unverified", toolTurn: { state: "not_observed" } });
    const errored = await restarted({ rollout: [turn("response_item", "function_call_output"), turn("event_msg", "error")].join("\n"), screen });
    expect(await errored.service.verifyRestartInPlace({ seatRef: SEAT, expectAccount: "me@example.com" })).toMatchObject({ outcome: "restarted_account_unverified", toolTurn: { errors: 1 } });
    const old = await restarted({ rollout: turn("response_item", "function_call_output", "2000-01-01T00:00:00Z"), screen });
    expect(await old.service.verifyRestartInPlace({ seatRef: SEAT, expectAccount: "me@example.com" })).toMatchObject({ toolTurn: { completed: 0 } });
  });

  it("refuses when nothing was restarted, or the seat changed since", async () => {
    const w = world();
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({ ok: false, code: "no_restart_recorded" });
    const done = await restarted({});
    done.setRows([shellRow(100, 400), codexRow(400, 100, `-s workspace-write resume ${TOKEN}`, "Mon Oct 12 22:00:00 2026")]);
    expect(await done.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({ ok: false, code: "seat_restarted_since" });
  });
});

// OF-230: the restart record stores the new Codex's start second. A daemon that dates processes by another clock (the old `ps`
// one, or a boot instant a few ms different) names the same process one second apart; that is the same process, and a
// different process on that pid, or a pid 2 s apart, is not.
describe("rig seat restart --verify: a stored start tolerates one second for the same pid", () => {
  const LATER_PLUS_1S = "Mon Oct 12 21:05:01 2026";
  async function verifyWith(rowsFor: (pid: number) => NativeProcessRow[]) {
    installProcessStartClock({ startedAtMs: () => Promise.resolve().then(() => new Map()) });
    try {
      const w = world({ rollout: undefined, screen: undefined });
      expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ outcome: "restarted_account_unverified" });
      const finished = must(w.events().find((e) => e.type === "seat.restart_in_place_finished"));
      if (typeof finished["newPid"] !== "number") throw new Error("restart event has no pid");
      w.setRows(rowsFor(finished["newPid"]));
      expect(finished["newStartedAt"]).toBe(LATER); // the record the rows below are one and two seconds from
      return await w.service.verifyRestartInPlace({ seatRef: SEAT });
    } finally { installProcessStartClock(null); }
  }
  const at = (pid: number, startedAt: string) => [shellRow(100, pid), codexRow(pid, 100, `-s workspace-write resume ${TOKEN}`, startedAt)];

  it("accepts the same pid one second later or earlier", async () => {
    expect(await verifyWith((pid) => at(pid, LATER_PLUS_1S))).toMatchObject({ ok: true });
    expect(await verifyWith((pid) => at(pid, "Mon Oct 12 21:04:59 2026"))).toMatchObject({ ok: true });
  });
  it("refuses the same pid two seconds apart, and another pid at the same second", async () => {
    expect(await verifyWith((pid) => at(pid, "Mon Oct 12 21:05:02 2026"))).toMatchObject({ ok: false, code: "seat_restarted_since" });
    expect(await verifyWith((pid) => at(pid + 1, LATER))).toMatchObject({ ok: false, code: "seat_restarted_since" });
  });
  it("keeps the exact comparison where no boot clock is installed (macOS)", async () => {
    const w = world({ rollout: undefined, screen: undefined });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ outcome: "restarted_account_unverified" });
    const finished = must(w.events().find((e) => e.type === "seat.restart_in_place_finished"));
    if (typeof finished["newPid"] !== "number") throw new Error("restart event has no pid");
    w.setRows(at(finished["newPid"], LATER_PLUS_1S));
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({ ok: false, code: "seat_restarted_since" });
  });
});

describe("effective settings parsing", () => {
  it("preserves double-quoted and escaped characters in shell words", () => {
    expect(shellWords('cmd "a b" "x\\"y" outside\\ value')).toEqual(["cmd", "a b", 'x"y', "outside value"]);
  });
  it("splits shellQuote output and reads codex flags, ignoring cwd, add-dirs and the resume target", () => {
    expect(shellWords(`codex --no-daemon -m 'gpt 5' -c 'model_reasoning_effort="high"' resume --add-dir '/a b' 'tok'`))
      .toEqual(["codex", "--no-daemon", "-m", "gpt 5", "-c", 'model_reasoning_effort="high"', "resume", "--add-dir", "/a b", "tok"]);
    expect(parseEffectiveSettings(["codex", "--model=x", "-p", "prof", "-a", "never", "--sandbox", "read-only", "-C", "/w", "--add-dir", "/d", "-c", "b=2", "-c", "a=1", "resume", "t"]))
      .toEqual({ model: "x", profile: "prof", sandbox: "read-only", approval: "never", bypass: false, config: ["a=1", "b=2"] });
    expect(parseEffectiveSettings(["codex", "--dangerously-bypass-approvals-and-sandbox", "constructor", "toString"]).bypass).toBe(true);
  });
});

describe("#1196 round 1: every exit after started records a result; stale starts don't lock the seat", () => {
  it.each([
    ["shell_backed", "signalPid", "stop", false],
    ["shell_backed", "sendResumeCommand", "resume", false],
    ["shell_backed", "readProcessAfter", "identity check", false],
    ["direct_native", "signalPaneProcess", "stop", true],
    ["direct_native", "respawnPane", "respawn", true],
    ["direct_native", "verifyResumeInPane", "resume", true],
    ["direct_native", "readProcessAfter", "identity check", true],
    ["direct_native", "restorePaneHold", "restoring pane hold", true],
  ] as const)("%s: a throw at %s finishes as native_unknown (stage %s), and the seat can be previewed again", async (shape, throwAt, stage, held) => {
    const w = world({ shape, throwAt, remainOnExit: null });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, outcome: "native_unknown", couldNotSee: [expect.stringContaining(`during ${stage}: injected failure at ${throwAt}`)] });
    expect((result as { paneHeld?: unknown }).paneHeld !== undefined).toBe(held);
    expect(w.events().map((event) => [event.type, event["outcome"], event["paneHeld"]])).toEqual([
      ["seat.restart_in_place_started", undefined, undefined], ["seat.restart_in_place_finished", "native_unknown", held]]);
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan).not.toMatchObject({ code: "restart_in_progress" });
  });

  function startedAt(w: ReturnType<typeof world>, createdAt: string) {
    w.db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, 'seat.restart_in_place_started', ?, ?)")
      .run("r", w.node.id, JSON.stringify({ oldPid: 77, pane: "%1" }), createdAt);
  }

  it("a started restart from before this daemon started is reported as stale, in --plan and execute, not refused", async () => {
    const w = world({ daemonStartedAt: new Date("2026-10-12T21:00:00Z") });
    startedAt(w, "2026-10-12 20:59:59");
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan).toMatchObject({ ok: true, staleRestart: { startedAt: "2026-10-12T20:59:59.000Z", oldPid: 77, pane: "%1" } });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, outcome: "restarted_account_unverified", staleRestart: { oldPid: 77 } });
  });

  it("a started restart under this daemon is still in flight: --plan and execute refuse", async () => {
    const w = world({ daemonStartedAt: new Date("2026-10-12T21:00:00Z") });
    startedAt(w, "2026-10-12 21:00:05");
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: false, code: "restart_in_progress" });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ ok: false, code: "restart_in_progress" });
    expect(w.calls).toEqual([]);
  });

  // OF-117 (review-u06 unpinned guards): the restart record is the daemon's own event row. A damaged payload (not JSON, or
  // JSON that is not an object) used to throw out of these three readers; each now says it cannot read the record. Each
  // row damages ONE reader's input and nothing else, so each guard can fail on its own.
  describe("a damaged restart record is named, never a throw", () => {
    const NOT_JSON = "{not json";
    function record(w: ReturnType<typeof world>, type: string, payload: string, createdAt: string) {
      w.db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)").run("r", w.node.id, type, payload, createdAt);
    }

    it.each([["not JSON", NOT_JSON], ["JSON but not an object", "[1]"]])("--plan with a damaged finished record (%s): ok, and it reports no lastRestart", async (_name, payload) => {
      const w = world();
      record(w, "seat.restart_in_place_finished", payload, "2026-10-12 20:00:00");
      const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
      expect(plan).toMatchObject({ ok: true });
      expect(plan).not.toHaveProperty("lastRestart");
    });

    it("--plan with a good finished record shows lastRestart (control: the row above is damage, not absence)", async () => {
      const w = world();
      record(w, "seat.restart_in_place_finished", JSON.stringify({ outcome: "restarted_account_unverified", finishedAt: "2026-10-12T20:00:00Z" }), "2026-10-12 20:00:00");
      expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, lastRestart: { outcome: "restarted_account_unverified", finishedAt: "2026-10-12T20:00:00Z" } });
    });

    it("a stale started record (before this daemon) with a damaged payload is still reported stale, naming no old pid or pane", async () => {
      const w = world({ daemonStartedAt: new Date("2026-10-12T21:00:00Z") });
      record(w, "seat.restart_in_place_started", NOT_JSON, "2026-10-12 20:59:59");
      expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, staleRestart: { startedAt: "2026-10-12T20:59:59.000Z", oldPid: null, pane: null } });
    });

    it("a stale started record with non-numeric oldPid or non-string pane normalizes both to null (oi4t.23.98)", async () => {
      const w = world({ daemonStartedAt: new Date("2026-10-12T21:00:00Z") });
      record(w, "seat.restart_in_place_started", JSON.stringify({ oldPid: "not-a-pid", pane: 42 }), "2026-10-12 20:59:59");
      expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, staleRestart: { startedAt: "2026-10-12T20:59:59.000Z", oldPid: null, pane: null } });
    });

    it("verify with a damaged finished record says there is nothing to verify (restart_not_completed), not a throw", async () => {
      const w = world();
      record(w, "seat.restart_in_place_finished", NOT_JSON, "2026-10-12 20:00:00");
      expect(await w.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({
        ok: false, code: "restart_not_completed",
        message: "The latest in-place restart's saved record is damaged (not JSON), so there is nothing to verify.",
      });
    });

    it("verify with a structurally malformed finished record refuses as damaged (restart_not_completed) (oi4t.23.98)", async () => {
      const w = world();
      record(w, "seat.restart_in_place_finished", JSON.stringify({ outcome: 123, newPid: "bad" }), "2026-10-12 20:00:00");
      expect(await w.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({
        ok: false, code: "restart_not_completed",
        message: "The latest in-place restart's saved record is damaged (not JSON), so there is nothing to verify.",
      });
    });
  });

  it("--plan shows the last recorded result", async () => {
    const w = world();
    await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, lastRestart: { outcome: "restarted_account_unverified" } });
  });
});

describe("#1196 round 1: launch choices come from the running Codex (LOW-1); verify reads only post-restart output (LOW-2)", () => {
  it("passes the running argv's network override, --no-daemon and add-dirs to the relaunch", async () => {
    const w = world({ runningArgs: `--no-daemon -m gpt-5.5 -s workspace-write -c sandbox_workspace_write.network_access=true resume --add-dir /shared/state ${TOKEN}` });
    await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(w.builds).toEqual([{ running: { networkOverride: true, daemonOptOut: true, addDirs: ["/shared/state"] } }]);
  });

  it("the production adapter builds from the running choices without starting any probe", async () => {
    const { CodexRuntimeAdapter } = await import("../src/adapters/codex-runtime-adapter.js");
    const probes: string[] = [];
    const adapter = new CodexRuntimeAdapter({
      tmux: stubOf<TmuxAdapter>({ getPaneCommand: () => Promise.resolve("codex") }),
      fsOps: { readFile: () => "", writeFile: () => { return; }, exists: () => false, mkdirp: () => { return; } },
      detectDaemonSupport: () => { probes.push("daemon-support"); return Promise.resolve({ kind: "supported" as const }); },
      readNetworkDefault: () => { probes.push("network"); return Promise.resolve(stubOf<Awaited<ReturnType<NonNullable<ConstructorParameters<typeof CodexRuntimeAdapter>[0]["readNetworkDefault"]>>>>({ apply: true, elapsedMs: 1 })); },
      verifyProfilePreflight: () => { probes.push("profile"); return Promise.resolve(stubOf<Awaited<ReturnType<NonNullable<ConstructorParameters<typeof CodexRuntimeAdapter>[0]["verifyProfilePreflight"]>>>>({ ok: true })); },
      prepareTeamWorkspace: () => { probes.push("team-workspace"); return []; },
    });
    const binding = { id: "", nodeId: "n", attachmentType: "tmux", tmuxSession: SEAT, tmuxWindow: null, tmuxPane: "%1",
      updatedAt: "", cwd: "/work", codexConfigProfile: "prof", teamPermissionDefault: true } as NodeBinding;
    const built = await adapter.buildResumeCommand(binding, { name: mintSessionName(SEAT), resumeToken: TOKEN, running: { networkOverride: false, daemonOptOut: true, addDirs: ["/a b"] } });
    expect(probes).toEqual([]);
    expect(built).toMatchObject({ ok: true, core: expect.stringContaining("--no-daemon") as unknown });
    if (built.ok) {
      expect(built.core).toContain("--add-dir '/a b'");
      expect(built.core).not.toContain("network_access");
    }
  });

  it("an Account line from before the restart is not evidence", async () => {
    const w = world({ screenBefore: "  Account:  me@example.com (Pro)", rollout: JSON.stringify({ timestamp: "2099-01-01T00:00:00Z", type: "response_item", payload: { type: "function_call_output" } }) });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ outcome: "restarted_account_unverified" });
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT, expectAccount: "me@example.com" }))
      .toMatchObject({ outcome: "restarted_account_unverified", accountEvidence: { state: "not_observed" } });
    w.print("  Account:  Pro plan");
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT, expectAccount: "me@example.com" }))
      .toMatchObject({ outcome: "restarted_account_unverified", accountEvidence: { state: "not_matched" } });
    w.print("  Account:  me@example.com (Pro)");
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT, expectAccount: "me@example.com" })).toMatchObject({ outcome: "moved" });
  });
});

describe("--expect-account matches the account as a whole value (CodeRabbit on #1196)", () => {
  it("names the account exactly, not as part of a longer one", () => {
    expect(accountLineNames("Account: bob@corp.com (Plus)", "bob@corp.com")).toBe(true);
    expect(accountLineNames("Account: BOB@corp.com", "bob@corp.com")).toBe(true);
    expect(accountLineNames("Account: jimbob@corp.com", "bob@corp.com")).toBe(false);
    expect(accountLineNames("Account: bob@corp.com.au", "bob@corp.com")).toBe(false);
    expect(accountLineNames("Account: bob@corpXcom", "bob@corp.com")).toBe(false);
    expect(accountLineNames("Account: bob@corp.com", "  ")).toBe(false);
  });
});

describe("#1196 round 2: the shell branch keeps the running settings (F1)", () => {
  it("types the exact command built from the old argv: --no-daemon, the network override and every --add-dir survive", async () => {
    const w = world({ runningArgs: `--no-daemon -m gpt-5.5 -s workspace-write -c sandbox_workspace_write.network_access=true resume --add-dir /shared/one --add-dir /shared/two ${TOKEN}` });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, outcome: "restarted_account_unverified", paneShape: "shell_backed" });
    // Built once, before anything stopped; nothing is prepared again after Codex exits.
    expect(w.builds).toEqual([{ running: { networkOverride: true, daemonOptOut: true, addDirs: ["/shared/one", "/shared/two"] } }]);
    expect(w.launches).toHaveLength(1);
    const typed = shellWords(must(w.launches[0]).command);
    expect(typed).toContain("--no-daemon");
    expect(typed).toContain("sandbox_workspace_write.network_access=true");
    expect(typed.filter((_, index) => typed[index - 1] === "--add-dir")).toEqual(["/shared/one", "/shared/two"]);
  });

  it("the production adapter types the given command as is and verifies the resume", async () => {
    const { CodexRuntimeAdapter } = await import("../src/adapters/codex-runtime-adapter.js");
    const sent: string[] = [];
    const adapter = new CodexRuntimeAdapter({
      tmux: stubOf<TmuxAdapter>({ sendShellCommand: (_s: string, text: string) => { sent.push(text); return Promise.resolve({ ok: true as const }); } }),
      fsOps: { readFile: () => "", writeFile: () => { return; }, exists: () => false, mkdirp: () => { return; } },
    });
    const verified: string[] = [];
    adapter.verifyResumeInPane =
      (_s, token) => { verified.push(token); return Promise.resolve({ ok: true, resumeToken: token, resumeType: "codex_id" }); };
    const command = `env CODEX_HOME='${HOME}' codex --no-daemon resume --add-dir '/a b' '${TOKEN}'`;
    expect(await adapter.sendResumeCommand(mintSessionName(SEAT), command, TOKEN)).toMatchObject({ ok: true });
    expect(sent).toEqual([command]);
    expect(verified).toEqual([TOKEN]);
  });
});

describe("#1196 round 2: the pane hold comes first and the report says what is observed (F2)", () => {
  it.each(["write", "readback"] as const)("a hold that fails (%s) signals nothing and ends not_started, with no pane held", async (holdFails) => {
    const w = world({ shape: "direct_native", remainOnExit: "off", holdFails });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, outcome: "not_started", message: expect.stringContaining("could not be held") as unknown });
    expect(result).not.toHaveProperty("paneHeld");
    expect(w.calls.some((call) => call.startsWith("signal"))).toBe(false);
    expect(w.calls.some((call) => call.startsWith("respawn"))).toBe(false);
    expect(w.events().at(-1)).toMatchObject({ type: "seat.restart_in_place_finished", outcome: "not_started", paneHeld: false });
  });

  it("a pane that disappears is reported as gone, with the original exited, never as still running or held", async () => {
    const w = world({ shape: "direct_native", remainOnExit: null, paneVanishes: true });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, outcome: "incomplete", observedAfterStop: { pane: "gone", process: "exited" },
      message: expect.stringContaining("pane is gone") as unknown, remainingStep: expect.stringContaining("new pane") as unknown });
    expect(result).not.toHaveProperty("paneHeld");
    expect(JSON.stringify(result)).not.toContain("still running");
    expect(w.events().at(-1)).toMatchObject({ outcome: "incomplete", paneHeld: false });
  });

  // workspaces-91qk: whether the pane is gone is the terminal port's typed answer, never the wording of an error the domain reads.
  it("a pane the terminal reports absent is gone, whatever words its listing failure used", async () => {
    const w = world({ shape: "direct_native", remainOnExit: null, paneVanishes: true,
      paneLookupAfterStop: { listThrows: "the seat's terminal ended", read: "absent" } });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, outcome: "incomplete", observedAfterStop: { pane: "gone", process: "exited" } });
  });

  it("tmux's not-found wording without the typed absence leaves the pane unknown", async () => {
    const w = world({ shape: "direct_native", remainOnExit: null, paneVanishes: true,
      paneLookupAfterStop: { listThrows: "can't find session: dev-impl@test-rig", read: "unknown" } });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, observedAfterStop: { pane: "unknown", process: "exited" } });
  });

  it("a pane read that fails outright leaves the pane unknown, never gone", async () => {
    const w = world({ shape: "direct_native", remainOnExit: null, paneVanishes: true,
      paneLookupAfterStop: { listThrows: "can't find session: dev-impl@test-rig", read: "rejects" } });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, observedAfterStop: { pane: "unknown", process: "exited" } });
  });

  it("a Codex that survives TERM and KILL in a direct pane is observed running, and the pane stays held", async () => {
    const w = world({ shape: "direct_native", remainOnExit: null, codexIgnoresSignals: true });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ outcome: "not_started", observedAfterStop: { pane: "present", process: "running" }, paneHeld: { value: "on" } });
  });
});

describe("#1196 round 2: account evidence only from lines produced after the restart (F3)", () => {
  const rollout = JSON.stringify({ timestamp: "2099-01-01T00:00:00Z", type: "response_item", payload: { type: "function_call_output" } });

  it("review-r2's case: an old Account line that stays in the frame across the restart never gives moved", async () => {
    // Rows above and below the cursor, unchanged across the restart: nothing about the cursor matters now.
    const w = world({ screenBefore: "header\n\n\n\n\n\n\n\n\n  Account:  me@example.com (Pro)\nfooter", rollout });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ outcome: "restarted_account_unverified" });
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT, expectAccount: "me@example.com" }))
      .toMatchObject({ outcome: "restarted_account_unverified", accountEvidence: { state: "not_observed" } });
  });

  it("an old matching line plus a new plan-only line is not_matched, not moved", async () => {
    const w = world({ screenBefore: "Account: me@example.com", rollout });
    await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    w.print("Account: Pro plan");
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT, expectAccount: "me@example.com" }))
      .toMatchObject({ outcome: "restarted_account_unverified", accountEvidence: { state: "not_matched" } });
  });

  it("no record of the pane's text at the restart means not_observed", async () => {
    const w = world({ rollout });
    await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    w.db.prepare("UPDATE events SET payload = json_set(payload, '$.accountLinesAtRestart', NULL) WHERE type = 'seat.restart_in_place_finished'").run();
    w.print("Account: me@example.com");
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT, expectAccount: "me@example.com" }))
      .toMatchObject({ outcome: "restarted_account_unverified", accountEvidence: { state: "not_observed" } });
  });

  it("the event log keeps digests, not account names", async () => {
    const w = world({ screenBefore: "Account: me@example.com" });
    await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    const finished = must(w.events().at(-1));
    if (typeof finished["accountLinesAtRestart"] !== "object" || finished["accountLinesAtRestart"] === null) throw new Error("restart event has no account lines");
    expect(Object.values(finished["accountLinesAtRestart"])).toEqual([1]);
    expect(JSON.stringify(finished)).not.toContain("example.com");
  });
});

describe("workspaces-fq2f F1: an in-place restart of an hc Codex seat launched before the title override is not settings drift", () => {
  /** The relaunch core the service itself builds through the adapter for this seat, as the arguments after the executable, and the
   *  same with the title override's two words taken out: the argv of a seat launched before the adapter added the override. */
  async function relaunchArgs(host: "hc" | "tmux"): Promise<{ withTitle: string[]; without: string[] }> {
    const w = world({ ...(host === "hc" ? { hc: {} } : {}), runningArgs: `--no-daemon -m gpt-5.5 -s workspace-write resume ${TOKEN}`, realCodex: host });
    await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(w.cores).toHaveLength(1);
    const words = shellWords(must(w.cores[0])).slice(1);
    const at = words.indexOf("tui.terminal_title=[]");
    return { withTitle: words, without: at > 0 && words[at - 1] === "-c" ? [...words.slice(0, at - 1), ...words.slice(at + 1)] : words };
  }
  // ps -o args= prints kernel argv tokens without shell quoting; shellWords() already unquoted the relaunch core.
  const quoted = (words: string[]) => words.join(" ");

  it("the relaunch core from the production hc adapter carries the override, and a running argv without it plans the restart", async () => {
    const args = await relaunchArgs("hc");
    expect(args.withTitle).toContain("tui.terminal_title=[]");
    expect(args.without).not.toContain("tui.terminal_title=[]");
    const w = world({ hc: {}, runningArgs: quoted(args.without), realCodex: "hc" });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan, JSON.stringify(plan.ok ? { ok: true } : { code: plan.code, detail: (plan as { detail?: unknown }).detail })).toMatchObject({ ok: true, planOnly: true });
  });

  it("control: another config difference between the running argv and the same relaunch is still drift", async () => {
    const args = await relaunchArgs("hc");
    const w = world({ hc: {}, runningArgs: quoted([...args.without.slice(0, -2), "-c", "features.other=true", ...args.without.slice(-2)]), realCodex: "hc" });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan).toMatchObject({ ok: false, code: "settings_drift", detail: { differs: ["config features.other"] } });
  });

  it("workspaces-iygn N3: the domain exempts only what the launcher declares through the port: declaring none leaves the title key as drift", async () => {
    const args = await relaunchArgs("hc");
    const w = world({ hc: {}, runningArgs: quoted(args.without), realCodex: "hc", presentationKeys: [] });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan).toMatchObject({ ok: false, code: "settings_drift", detail: { differs: ["config tui.terminal_title"] } });
  });

  it("workspaces-iygn N3: a key the launcher declares is exempt and the undeclared title key is not, so the set comes from the port", async () => {
    const args = await relaunchArgs("hc");
    const w = world({ hc: {}, runningArgs: quoted([...args.without.slice(0, -2), "-c", "features.other=true", ...args.without.slice(-2)]),
      realCodex: "hc", presentationKeys: ["features.other"] });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan).toMatchObject({ ok: false, code: "settings_drift", detail: { differs: ["config tui.terminal_title"] } });
  });

  it("workspaces-iygn N4: the production Codex adapter declares exactly the title key as presentation-only, nothing that changes how Codex runs", () => {
    const w = world({ hc: {}, realCodex: "hc" });
    expect(w.realAdapter?.presentationConfigKeys).toEqual(["tui.terminal_title"]);
  });

  it("control: off hc the adapter adds no override, so the same running argv plans with nothing exempted", async () => {
    const args = await relaunchArgs("tmux");
    expect(args.withTitle).not.toContain("tui.terminal_title=[]");
    const w = world({ runningArgs: quoted(args.withTitle), realCodex: "tmux" });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan, JSON.stringify(plan.ok ? { ok: true } : { code: plan.code, detail: (plan as { detail?: unknown }).detail, message: plan.message })).toMatchObject({ ok: true, planOnly: true });
  });
});

// kox5 F1 re-review: the cause file is read and cleared by the socket-files adapter without following a link or blocking on a
// non-file; the domain default does no I/O for it.
describe("kox5 F1 re-review: the socket-files adapter reads and clears the wrapper's cause record", () => {
  const io = () => codexSocketRestartCauseIo;

  it("the domain default io has no record: it reads none and clears nothing", () => {
    const h = home();
    fs.writeFileSync(record(h), "cwd_failed\n");
    const domain = defaultInPlaceRestartIo(fixedHostEnvironment(), UNAVAILABLE_HOME_RESOLVER);
    expect(domain.readRestartCause(h, "attempt")).toBeNull();
    expect(domain.clearRestartCause(h)).toEqual({ cleared: true });
    expect(fs.readFileSync(record(h), "utf8")).toBe("cwd_failed\n");
  });
  const homes: string[] = [];
  afterEach(() => { for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true }); });
  const home = () => { const h = fs.mkdtempSync(path.join(os.tmpdir(), "kox5-cause-")); homes.push(h); fs.mkdirSync(path.join(h, "run")); return h; };
  const record = (h: string) => path.join(h, "run", "restart-cause");

  it("a foreign record after the clear is unknown, while this wrapper's own cause is accepted", async () => {
    const h = home();
    let foreign = true;
    const runWrapper = () => {
      const script = codexSocketWrapperScript({ seatHome: h, sock: path.join(h, "run/app.sock"), log: path.join(h, "run/app.log"),
        cwd: path.join(h, "missing"), serverArgs: " app-server", tuiArgs: "", fallbackArgs: null });
      const child = spawnSync("/bin/sh", ["-c", script, "openrig-codex-seat", "/bin/true"], { encoding: "utf8" });
      expect(child.status).toBe(70);
      if (foreign) fs.writeFileSync(record(h), "app_server_failed\n");
    };
    const failed = { ok: false as const, error: "pane ended", recovery: "attention_required" as const };
    const w = world({ shape: "socket_backed", hc: {}, causeHome: h, onRespawn: runWrapper, launch: failed });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "foreign cause" });
    expect(result).toMatchObject({ restartCause: { cause: "unknown" } });
    expect(w.events().find((e) => e.type === "seat.restart_in_place_finished")).toMatchObject({ cause: "unknown" });
    const attempt = fs.readFileSync(path.join(h, "run", "restart-attempt"), "utf8").trim();
    expect(attempt).not.toBe("");
    expect(JSON.stringify({ result, events: w.events(), calls: w.calls })).not.toContain(attempt);
    foreign = false;
    const control = world({ shape: "socket_backed", hc: {}, causeHome: h, onRespawn: runWrapper, launch: failed });
    expect(await control.service.restartInPlace({ seatRef: SEAT, reason: "own cause" })).toMatchObject({ restartCause: { cause: "cwd_failed" } });
  });

  it("reads each known cause, and nothing for an absent record or an unknown word", () => {
    const h = home();
    expect(io().readRestartCause(h, "attempt")).toBeNull();
    fs.writeFileSync(record(h), "attempt cwd_failed\n");
    expect(io().readRestartCause(h, "attempt")).toBe("cwd_failed");
    fs.writeFileSync(record(h), "attempt app_server_failed\n");
    expect(io().readRestartCause(h, "attempt")).toBe("app_server_failed");
    expect(io().readRestartCause(h, "another-attempt")).toBeNull();
    fs.writeFileSync(record(h), "app_server_failed\n");
    expect(io().readRestartCause(h, "attempt")).toBeNull();
    fs.writeFileSync(record(h), "something_else\n");
    expect(io().readRestartCause(h, "attempt")).toBeNull();
  });

  it("creates a private fresh attempt and clears both files before the next", () => {
    const h = home();
    const first = io().prepareRestartCause(h);
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("attempt preparation failed");
    const attemptFile = path.join(h, "run", "restart-attempt");
    expect(fs.statSync(attemptFile).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(attemptFile, "utf8")).toBe(`${first.id}\n`);
    expect(io().prepareRestartCause(h)).toMatchObject({ ok: false });
    fs.writeFileSync(record(h), `${first.id} cwd_failed\n`);
    expect(io().clearRestartCause(h)).toEqual({ cleared: true });
    expect(fs.existsSync(attemptFile)).toBe(false);
    expect(fs.existsSync(record(h))).toBe(false);
    const next = io().prepareRestartCause(h);
    expect(next.ok).toBe(true);
    if (!next.ok) throw new Error("attempt preparation failed");
    expect(next.id).not.toBe(first.id);
    fs.writeFileSync(record(h), `${first.id} app_server_failed\n`);
    expect(io().readRestartCause(h, next.id)).toBeNull();
  });

  it("does not follow a linked record, and does not block on a FIFO", () => {
    const h = home();
    const target = path.join(h, "elsewhere");
    fs.writeFileSync(target, "cwd_failed\n");
    fs.symlinkSync(target, record(h));
    expect(io().readRestartCause(h, "attempt")).toBeNull();
    fs.unlinkSync(record(h));
    execFileSync("mkfifo", [record(h)]);
    expect(io().readRestartCause(h, "attempt")).toBeNull();
  });

  it("clears the record, removes a link without touching its target, and is quiet when there is none", () => {
    const h = home();
    expect(io().clearRestartCause(h)).toEqual({ cleared: true });
    fs.writeFileSync(record(h), "cwd_failed\n");
    expect(io().clearRestartCause(h)).toEqual({ cleared: true });
    expect(fs.existsSync(record(h))).toBe(false);
    const target = path.join(h, "elsewhere");
    fs.writeFileSync(target, "keep\n");
    fs.symlinkSync(target, record(h));
    expect(io().clearRestartCause(h)).toEqual({ cleared: true });
    expect(fs.lstatSync(record(h), { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.readFileSync(target, "utf8")).toBe("keep\n");
  });
});

// workspaces-6a84 (replaces workspaces-dsco's ps -E parse): on macOS the restart reads a running Codex through KERN_PROCARGS2,
// proc_pidinfo(PROC_PIDTBSDINFO), lsof, and proc_pidpath (darwin-process-facts.ts), behind the same readProcess port.
describe("workspaces-6a84: a macOS Codex seat restarts in place through KERN_PROCARGS2 and lsof", () => {
  function encodeArgs2(execPath: string, argv: readonly string[], env: readonly string[]): Buffer {
    const header = Buffer.alloc(4);
    header.writeInt32LE(argv.length, 0);
    return Buffer.concat([
      header,
      Buffer.from(`${execPath}\0\0\0`, "utf8"),
      ...argv.map((arg) => Buffer.from(`${arg}\0`, "utf8")),
      ...env.map((entry) => Buffer.from(`${entry}\0`, "utf8")),
      Buffer.from("\0\0\0\0executable_file=0x1\0", "utf8"),
    ]);
  }
  const DEFAULT_PROCARGS2: Record<number, Buffer> = {
    100: encodeArgs2("/bin/zsh", ["-zsh"], ["HOME=/Users/u", "SHELL=/bin/zsh"]),
    200: encodeArgs2("/usr/local/bin/codex", ["/usr/local/bin/codex", "-m", "gpt-5.5", "-s", "workspace-write", "resume", TOKEN], [
      "HOME=/Users/u",
      `CODEX_HOME=${HOME}`,
      "OPENAI_API_KEY=sk-x",
    ]),
  };
  interface DarwinRestartFixture {
    procArgs2?: Partial<Record<number, Buffer | null>>;
    identities?: Partial<Record<number, readonly (string | null)[]>>;
  }
  function darwin(fixture: DarwinRestartFixture = {}): InPlaceRestartIo["readProcess"] {
    const identityIndex: Map<number, number> = new Map();
    const run: DarwinProcessFactsIo["run"] = (_command, args) => {
      const pid = Number(args[2]);
      return Promise.resolve(DEFAULT_PROCARGS2[pid] === undefined
        ? { code: 1, stdout: "", stderr: "", error: null }
        : { code: 0, stdout: `p${String(pid)}\nfcwd\nn/work\n`, stderr: "", error: null });
    };
    const procArgs2: DarwinProcessFactsIo["procArgs2"] = (pid) => {
      if (fixture.procArgs2 && pid in fixture.procArgs2) return Promise.resolve(fixture.procArgs2[pid] ?? null);
      return Promise.resolve(DEFAULT_PROCARGS2[pid] ?? null);
    };
    const processIdentity: DarwinProcessFactsIo["processIdentity"] = (pid) => {
      const seq = fixture.identities?.[pid] ?? [`${String(pid)}:501:1797265180:100`, `${String(pid)}:501:1797265180:100`];
      const idx = identityIndex.get(pid) ?? 0;
      identityIndex.set(pid, idx + 1);
      return Promise.resolve(seq[Math.min(idx, seq.length - 1)] ?? null);
    };
    const restart = defaultInPlaceRestartIo(fixedHostEnvironment(), UNAVAILABLE_HOME_RESOLVER, {
      platform: "darwin",
      darwin: { run, procArgs2, processIdentity, executablePath: () => Promise.resolve("/usr/local/bin/codex") },
    });
    return (pid) => restart.readProcess(pid);
  }

  it("the Darwin process fixture reports an unknown pid as absent", async () => {
    const read = darwin();
    expect(await read(999)).toBeNull();
    expect(await read(100)).not.toBeNull();
  });

  it("plans the restart from the cwd lsof names and the Codex home KERN_PROCARGS2 shows", async () => {
    const w = world({ readProcess: darwin() });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan, JSON.stringify(plan.ok ? { ok: true } : { code: plan.code, message: plan.message })).toMatchObject({
      ok: true, planOnly: true, paneShape: "shell_backed", conversationId: TOKEN, codexHome: HOME,
      billingRoute: { state: "unknown", apiKeyEnvNames: ["OPENAI_API_KEY"] },
    });
    expect(w.calls).toEqual([]);
  });

  it("reads CODEX_HOME and HOME containing spaces and NAME=-shaped words verbatim (resolving workspaces-dsco ps -E residuals)", async () => {
    const spacedCodexHome = "/Users/Jim Allen/Codex Seats X=1/impl";
    const spacedHome = "/Users/Jim Allen X=1";
    const w = world({
      readProcess: darwin({
        procArgs2: {
          100: encodeArgs2("/bin/zsh", ["-zsh"], [`HOME=${spacedHome}`, `CODEX_HOME=${spacedCodexHome}`]),
          200: encodeArgs2("/usr/local/bin/codex", ["/usr/local/bin/codex", "-m", "gpt-5.5", "-s", "workspace-write", "resume", TOKEN], [
            `HOME=${spacedHome}`,
            "__CFBundleIdentifier=com.apple.Terminal",
            `CODEX_HOME=${spacedCodexHome}`,
            "OTHER=prefix CODEX_HOME=/fake OPENAI_API_KEY=bad",
          ]),
        },
      }),
      relaunchCodexHome: spacedCodexHome,
    });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan, JSON.stringify(plan.ok ? { ok: true } : { code: plan.code, message: plan.message })).toMatchObject({
      ok: true, planOnly: true, paneShape: "shell_backed", conversationId: TOKEN, codexHome: spacedCodexHome,
      billingRoute: { state: "unknown", apiKeyEnvNames: [] },
    });
    expect(w.calls).toEqual([]);
  });

  it("derives codexHome from HOME holding spaces and NAME=-shaped words when CODEX_HOME is unset", async () => {
    const spacedHome = "/Users/Jim Allen X=1";
    const w = world({
      readProcess: darwin({
        procArgs2: {
          100: encodeArgs2("/bin/zsh", ["-zsh"], [`HOME=${spacedHome}`]),
          200: encodeArgs2("/usr/local/bin/codex", ["/usr/local/bin/codex", "-m", "gpt-5.5", "-s", "workspace-write", "resume", TOKEN], [
            `HOME=${spacedHome}`,
            "__CFBundleIdentifier=com.apple.Terminal",
          ]),
        },
      }),
      relaunchCodexHome: `${spacedHome}/.codex`,
    });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan, JSON.stringify(plan.ok ? { ok: true } : { code: plan.code, message: plan.message })).toMatchObject({
      ok: true, planOnly: true, paneShape: "shell_backed", conversationId: TOKEN, codexHome: `${spacedHome}/.codex`,
      billingRoute: { state: "unknown", apiKeyEnvNames: [] },
    });
    expect(w.calls).toEqual([]);
  });

  it.each<[string, DarwinRestartFixture]>([
    ["KERN_PROCARGS2 is unreadable (another uid's Codex)", { procArgs2: { 200: null } }],
    ["KERN_PROCARGS2 is truncated", { procArgs2: { 200: Buffer.from([1, 0, 0, 0, 0x2f]) } }],
    ["the pane shell's environment has a duplicate key", { procArgs2: { 100: encodeArgs2("/bin/zsh", ["-zsh"], ["HOME=/Users/u", "HOME=/Users/v"]) } }],
    ["the Codex PID is reused mid-read (identity changes between before and after)", { identities: { 200: ["200:501:1797265180:100", "200:501:1797265181:200"] } }],
  ])("refuses with settings_unverified, stopping nothing, when %s", async (_what, fixture) => {
    const w = world({ readProcess: darwin(fixture) });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan).toMatchObject({ ok: false, code: "settings_unverified" });
    expect(w.calls).toEqual([]);
  });
});
