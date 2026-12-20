/**
 * Slice 51-02 (L2 test-system) — the forced-local scenario daemon lifecycle.
 *
 * The hermetic helper SPAWNS a real scenario-local daemon via the shipped `rig`
 * bin under the scrubbed scratch env, and the runner drives it with real
 * `rig … --json` subprocesses. This proves the env-discipline at a real process
 * boundary (a direct in-process method call would not be a transport proof) and
 * makes the assertions read exactly what a user/agent observes (product-is-truth).
 *
 * The `rig` bin is a SINGLE injectable seam (`rigBin`) so CI and test callers can
 * point it at an installed or stand-in `rig` without touching this host-mode
 * contract.
 */

import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assertNoForeignDaemon, type HermeticScaffold } from "./hermetic-env.js";
import { pathWithoutHerdrApp } from "./path-without-herdr-app.js";
import {
  hasEnvEntry, hasProcFs, identityOf, listenerPids, pidsWithEnv, reapWhenOwnerDies, startedWithin, stopOwnedTmuxServer, terminateIdentified,
  waitNotSame, type ProcessIdentity,
} from "./orphan-reaper.js";
import { claimTestPort } from "./test-ports.js";
import { STARTUP_CEILING_MS } from "../../../cli/src/daemon-startup-budgets.js";

export interface RigResult {
  stdout: string;
  stderr: string;
  code: number;
  /** True when the process was killed by its own timeout: a kill reads as `code: 1` with empty output, which looks like a failed command, not a bound that expired. */
  timedOut?: true;
}

/** A running scenario-local daemon + how to read it + how to tear it down. */
export interface ScenarioDaemon {
  /** The ephemeral port the daemon is listening on. */
  port: number;
  /** http://127.0.0.1:<port> */
  baseUrl: string;
  /**
   * Environment for shipped read/write subprocesses: the scaffold's scrubbed
   * scratch env with OPENRIG_URL pointed at THIS daemon (the helper's own — not a
   * foreign target).
   */
  readEnv: Record<string, string | undefined>;
  /**
   * SIGTERM the scenario-local daemon (the `daemon: {op: sigterm}` verb) — kills
   * it via the shipped `rig daemon stop`; the scaffold is KEPT so a restart can
   * re-spawn through the same guarantees. Idempotent.
   */
  sigterm: () => Promise<void>;
  /**
   * Restart the scenario-local daemon (the `daemon: {op: restart}` verb) — ensures
   * it is down, then RE-SPAWNS on the same port/db/scratch env, i.e. through the
   * SAME forced-local/scratch/fail-closed guarantees (single owner, no second
   * lifecycle path). Distinct from a seat-level restart, which never touches it.
   */
  restart: () => Promise<void>;
  /** Stop the daemon (via the shipped `rig daemon stop`) and remove the scaffold. */
  stop: () => Promise<void>;
}

export interface SpawnScenarioDaemonOptions {
  /** Path to the shipped `rig` bin (the single injectable invocation seam). */
  rigBin: string;
  /** Override the port (default: an ephemeral free port). */
  port?: number;
  /** Per-invocation timeout for `rig` subprocesses (ms). When absent, `rig daemon start` gets the CLI's own startup ceiling
   *  (scenarioDaemonStartTimeoutMs) and every other call runRig's default. */
  timeoutMs?: number;
  /** How long `stop()` waits for the daemon to exit after `rig daemon stop`, and again after each signal it then sends (ms). */
  stopGraceMs?: number;
  /** Test seam: per-command timeout (ms) when verifying the scaffold's tmux server is stopped. Default: `Math.max(5_000, 2 * stopGraceMs)`. */
  tmuxStopCommandTimeoutMs?: number;
}

/**
 * The bound on the helper's `rig daemon start`: the caller's `timeoutMs`, else the CLI's own startup ceiling (workspaces-5u0se).
 * The CLI waits up to STARTUP_CEILING_MS for its daemon and then fails with its own message; a shorter bound here killed it first
 * on a starved host (10% CPU: the start took 24-26 s of runRig's 30 s default), and a kill reads as exit 1 with no output.
 */
export function scenarioDaemonStartTimeoutMs(timeoutMs: number | undefined): number {
  return timeoutMs ?? STARTUP_CEILING_MS;
}

/** A free port on 127.0.0.1 for a scenario daemon to bind, claimed for this test process (test-ports.ts, workspaces-o9o.81). */
export function findFreePort(): Promise<number> {
  // workspaces-o9o.81: claimed for this test process, so another test process probing at the same moment is not handed it before the
  // scenario daemon binds it (o9o.33's suite: EADDRINUSE on such a port).
  return claimTestPort();
}

/** Invoke `node <rigBin> <args...>` with the given env. Never rejects — returns the exit code. */
export function runRig(
  args: string[],
  env: Record<string, string | undefined>,
  rigBin: string,
  timeoutMs = 30_000,
  /** The working directory (default: this process's). `rig up` resolves a member's relative cwd against it, and OpenRig writes
   *  the seat's AGENTS.md and stub state there (workspaces-caj: the TUI harness's fixture rig wrote them into the repo). */
  cwd?: string,
): Promise<RigResult> {
  // execFile replaces the environment wholesale — drop undefined values so a
  // scrubbed (deleted) var never leaks back in as the literal string "undefined".
  const cleanEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) cleanEnv[k] = v;
  return new Promise((resolve) => {
    execFile(
      "node",
      [rigBin, ...args],
      { env: cleanEnv, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, ...(cwd === undefined ? {} : { cwd }) },
      (err, stdout, stderr) => {
        const execText = (value: string | null | undefined): string => value ?? "";
        const errCode = err ? (err as NodeJS.ErrnoException & { code?: number | string }).code : undefined;
        const code = typeof errCode === "number" ? errCode : err ? 1 : 0;
        resolve({ stdout: execText(stdout), stderr: execText(stderr), code, ...(err && (err as NodeJS.ErrnoException & { killed?: boolean }).killed ? { timedOut: true as const } : {}) });
      },
    );
  });
}

/**
 * Spawn a real forced-local scenario daemon under the hermetic scaffold. The
 * shipped `rig daemon start` waits for its own /healthz before returning, so a
 * zero exit means the daemon is accepting requests. Throws (fail-closed) if the
 * scaffold env still carries a foreign daemon target, or if start fails.
 */
export async function spawnScenarioDaemon(
  scaffold: HermeticScaffold,
  opts: SpawnScenarioDaemonOptions,
): Promise<ScenarioDaemon> {
  const { rigBin, timeoutMs } = opts;
  const stopGraceMs = opts.stopGraceMs ?? 15_000;
  // `rigBin` is a node script run as `node <rigBin>`: when the CLI has not been built it is absent, and the
  // only symptom would be a node "Cannot find module" buried inside "scenario-local daemon failed to start".
  if (!existsSync(rigBin)) {
    throw new Error(
      `the rig CLI is not built: ${rigBin} does not exist. Build it first (npm run build -w packages/cli); the daemon scenario/integration tests spawn the real CLI.`,
    );
  }

  // Defense in depth: the scaffold env is already scrubbed, but never spawn
  // against a foreign target.
  assertNoForeignDaemon(scaffold.env);
  // Nor against the host's Herdr app: the daemon finds `herdr-app` on its PATH (`rig terminal open`, the names a relaunch puts back), and on a
  // host that runs the app that is the person's own window. Hidden here, once, for every scenario daemon and the CLI calls made with this env;
  // every other program stays found. A fake app a test put inside its scaffold stays on PATH. Not hidden from the private hc core or the
  // tmux wrapper: both are started with the PATH the scaffold was made with (hermetic-env.ts, startHcCore and the wrapper). Whether
  // anything they start can reach herdr-app is not checked here.
  scaffold.env["PATH"] = pathWithoutHerdrApp(scaffold.env["PATH"], scaffold.root, scaffold.root);

  // The seat host is hc, so the daemon needs a core: a private one of the scaffold's, started before the daemon and given to
  // it through the scaffold env (`HC_SESSION` plus the XDG paths that locate the socket). Never the host's default core.
  // The scaffold itself never carries an HC_SOCKET (it drops every inherited HC_ name), so one present here was put there by
  // the test, after `prepareHermeticEnv`, to point the daemon at a core the test started with hc-scratch.ts: that core is
  // the daemon's, and a second one is not started beside it.
  const hcCore = scaffold.env["HC_SOCKET"] ? null : scaffold.startHcCore();
  const port = opts.port ?? (await findFreePort());
  const db = join(scaffold.stateDir, "scenario.db");

  // Every `rig daemon start|stop` this helper runs is recorded as a time window: the daemon (or a replacement it brings up)
  // can only have been started inside one of them, so a process found later that started outside every window is not ours,
  // whatever daemon.json or the port says (a stale daemon.json naming a reused pid; another process on the port).
  const windows: { from: number; to: number }[] = [];
  const cli = async (args: string[], bound: number | undefined = timeoutMs): Promise<RigResult> => {
    const window = { from: Date.now(), to: Number.POSITIVE_INFINITY };
    windows.push(window);
    try { return await runRig(args, scaffold.env, rigBin, bound); } finally { window.to = Date.now(); }
  };
  // Listeners found on the port BEFORE a start are someone else's: refused and never signalled.
  const foreign: Set<number> = new Set();

  // The single start path — reused by initial spawn AND by restart, so a restart
  // re-spawns through EXACTLY the same forced-local/scratch/fail-closed guarantees.
  const startProc = async () => {
    const occupied = listenerPids(port);
    if (occupied.length > 0) {
      for (const pid of occupied) foreign.add(pid);
      throw new Error(
        `port ${String(port)} already has a listener this helper did not start (pid ${occupied.join(", ")}); refusing to start the scenario daemon there (that process is never signalled)`,
      );
    }
    const start = await cli(["daemon", "start", "--port", String(port), "--db", db, "--no-kernel"], scenarioDaemonStartTimeoutMs(timeoutMs));
    if (start.code !== 0) {
      throw new Error(
        `scenario-local daemon failed to start (exit ${String(start.code)}, timedOut ${String(start.timedOut === true)}) on port ${String(port)}: ${start.stderr || start.stdout}`,
      );
    }
  };
  // The daemon is detached by `rig daemon start`, so it outlives this runner. Everything that signals it goes through a
  // RECORDED identity (pid + start time + command, verified before every signal; see orphan-reaper.ts), never through a bare
  // pid from daemon.json and never through another process's environment (unreadable on macOS). The daemon is found by two
  // independent routes, the pid in this scaffold's private daemon.json and the listener on the port chosen for it, each kept
  // only if the process started inside one of this helper's own `rig daemon` calls (`windows`), was not on the port before
  // a start (`foreign`), and, when the port is its only witness, carries this scaffold's OPENRIG_HOME (Linux, where that can
  // be read). On Linux the watchdog is also armed BEFORE `rig daemon start` with the scaffold's private OPENRIG_HOME, so a
  // worker that dies mid-start still gets its daemon reaped; on macOS that window has no identity to go on yet, and a
  // process that binds the port during one of the helper's own calls is not told apart from the daemon (both reported, not
  // hidden).
  const homeEntry = `OPENRIG_HOME=${scaffold.openrigHome}`;
  // Bounds for stopping the scaffold's tmux server: each tmux command gets at least 5 s by default, so a loaded host is not read as a starved one.
  const tmuxStop = { commandTimeoutMs: opts.tmuxStopCommandTimeoutMs ?? Math.max(5_000, 2 * stopGraceMs), graceMs: stopGraceMs };
  // The start time comes from /proc where there is one, not from ps: ps's can be up to two seconds early on Linux (OF-219).
  const inWindow = (id: ProcessIdentity) => windows.some((w) => startedWithin(id, w.from, w.to));
  const discover = (envScan: boolean): ProcessIdentity[] => {
    const named: Set<number> = new Set(), carrying: Set<number> = new Set();
    try {
      const pid = (JSON.parse(readFileSync(join(scaffold.openrigHome, "daemon.json"), "utf8")) as { pid?: unknown }).pid;
      if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) named.add(pid);
    } catch { /* no state file (yet) */ }
    const listening = listenerPids(port);
    // Only on a failed start, when no seat or tmux server exists yet to carry the home too.
    if (envScan && hasProcFs()) for (const pid of pidsWithEnv(homeEntry)) carrying.add(pid);
    const found: ProcessIdentity[] = [];
    for (const pid of new Set([...named, ...listening, ...carrying])) {
      if (foreign.has(pid)) continue;
      // A port is the weakest witness: another process can bind the port the helper picked and released.
      if (!named.has(pid) && !carrying.has(pid) && hasProcFs() && !hasEnvEntry(pid, homeEntry)) continue;
      const id = identityOf(pid);
      if (id !== null && inWindow(id)) found.push(id);
    }
    return found;
  };
  let current: ProcessIdentity[] = [];
  const armWith = (identities: ProcessIdentity[]) => reapWhenOwnerDies({
    tmuxSockets: [scaffold.tmuxSocketPath], identities, environ: hasProcFs() ? [homeEntry] : [], label: "scenario-daemon",
  });
  let reaper = armWith([]);
  const rearm = (identities: ProcessIdentity[]) => { const old = reaper; reaper = armWith(identities); old.disarm(); };
  const startRecorded = async () => {
    try {
      await startProc();
      current = discover(false);
      hcCore?.refreshOrphanGuard();
      if (current.length === 0) throw new Error(`the daemon started on port ${String(port)} but cannot be identified (no live process in daemon.json or listening there); refusing to continue without a reapable identity`);
    } catch (error) {
      // The CLI may have detached the daemon before failing or timing out: stop whatever it left, then say so.
      let holders: ProcessIdentity[];
      try { holders = discover(true); } catch (discoveryError) {
        throw new Error(`${(error as Error).message}; and the leftover daemon could not be looked for: ${(discoveryError as Error).message}`, { cause: discoveryError });
      }
      const survivors = await terminateIdentified(holders, stopGraceMs);
      current = [];
      // The daemon starts the scaffold's tmux server at boot (an empty `tmux -D`), so a start that failed after that has
      // left one: stop it too. Disarm only when nothing survived and that server is verified gone; otherwise the watchdog
      // stays armed on the survivors and the socket.
      let tmuxLeft = "";
      try { await stopOwnedTmuxServer(scaffold.tmuxSocketPath, scaffold.tmuxEnv, tmuxStop); } catch (tmuxError) {
        tmuxLeft = `; and the scaffold's tmux server could not be verified stopped: ${(tmuxError as Error).message}`;
      }
      if (survivors.length === 0 && tmuxLeft === "") reaper.disarm(); else rearm(survivors);
      if (tmuxLeft !== "") throw new Error(`${(error as Error).message}${tmuxLeft}`, { cause: error });
      throw error;
    }
    rearm(current);
  };
  const killProc = async () => {
    // `rig daemon stop` reads daemon.json under the scratch OPENRIG_HOME and
    // SIGTERMs the daemon. Best-effort (already-down is fine), but the daemon must really be gone before the
    // scaffold (and the daemon.json that names it) can be deleted: a swallowed stop failure leaked it.
    const known = [...current];
    await cli(["daemon", "stop"]);
    await waitNotSame(known, stopGraceMs);
    await terminateIdentified(known, stopGraceMs);
  };

  await startRecorded();

  const baseUrl = `http://127.0.0.1:${String(port)}`;
  const readEnv: Record<string, string | undefined> = { ...scaffold.env, OPENRIG_URL: baseUrl };

  return {
    port,
    baseUrl,
    readEnv,
    sigterm: killProc,
    restart: async () => {
      await killProc();
      await startRecorded();
    },
    stop: async () => {
      await killProc();
      // Verify against what is found NOW (daemon.json and the port, not only what was recorded at start, but only processes
      // started inside one of this helper's own calls): a daemon that is still alive keeps the scaffold and the watchdog.
      const left = await terminateIdentified(discover(false), stopGraceMs);
      if (left.length > 0) {
        rearm(left);
        throw new Error(`the scenario daemon (pid ${left.map((l) => l.pid).join(", ")}) is still alive after stop; scaffold and watchdog kept`);
      }
      // The daemon's tmux server (seats, and the empty `tmux -D` it starts at boot) is verified gone BEFORE the watchdog is
      // disarmed: a server that cannot be verified stopped keeps the watchdog and the scaffold.
      await stopOwnedTmuxServer(scaffold.tmuxSocketPath, scaffold.tmuxEnv, tmuxStop);
      reaper.disarm();
      scaffold.cleanup();
    },
  };
}
