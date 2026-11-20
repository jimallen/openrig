/**
 * workspaces-caj: ONE harness that drives the real `rig tui` safely, for TUI tests and for survey seats. Three surveys built their own
 * drivers on 2026-11-20, and two of them loaded Jim's ~/.tmux.conf, so tmux-continuum restored his real shells into their servers and a
 * keystroke ran in one (incident workspaces-ve1).
 *
 * threat (the unit's bead): in scope, an honest test or survey seat misusing the harness (a wrong target, the account's HOME, config,
 * tmux or hc server, a desktop window, leftover processes); out of scope, an adversary with the same uid racing the private root, and a
 * hostile `rig tui` binary.
 *
 * What it starts, all private and all its own:
 * - a daemon: spawnScenarioDaemon (the shipped `rig daemon start` under its own hermetic scaffold: a scrubbed environment, a scratch HOME
 *   and OPENRIG_HOME, its own loopback port; `env` below has OPENRIG_URL pointing at it). An optional fixture topology is brought up
 *   with `rig up` against it.
 * - a terminal server: startHcScratch, a private hc core (the repo's own terminal backend, not tmux): a private HOME, XDG dirs, session
 *   and socket, refused when the caller names a foreign core, with an owner-death watchdog. A private core reads nothing of the
 *   account's: every path it is given is inside its root.
 * - the TUI: `rig tui` in one terminal of that core, through a launcher script the harness writes, which runs it under `env -i` with only
 *   the scaffold's variables (no DISPLAY or WAYLAND_DISPLAY, so it cannot open a real window), sized through an hc attachment held
 *   for the run.
 * Every key it sends first re-reads the terminal (`hc get`) and refuses unless it is exactly its own: the launcher as its whole argv, its
 * own label, and the creation time it had when it started. The screen is `hc read`. Waits on the screen are bounded by load and give up
 * with the last screen. stop() ends only what it started, and checks that no process still carries its roots.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { HcAttach, type HcAttachment } from "../../../daemon/src/adapters/hc-attach.js";
import { findHc, startHcScratch, type HcScratch } from "../../../daemon/test/helpers/hc-scratch.js";
import { prepareHermeticEnv } from "../../../daemon/test/helpers/hermetic-env.js";
import { runRig, spawnScenarioDaemon, type ScenarioDaemon } from "../../../daemon/test/helpers/scenario-daemon.js";
import { waitBound, waitTimedOut } from "../../../daemon/test/helpers/wait-timeout.js";

/** The shipped `rig` (the built CLI): what `rig tui` and the daemon run from. */
export const RIG_BIN = resolve(import.meta.dirname, "../../../cli/dist/bin-wrapper.js");
/** Whether this host can run the harness: the CLI is built and an hc binary is installed. */
export const canRunTuiHarness = (): boolean => existsSync(RIG_BIN) && findHc() !== null;

/** The harness label every terminal it starts carries, so a check can tell its own from any other. */
export const HARNESS_LABEL = "openrig.tui-harness";
/** Display and session variables the TUI must never see: with them it could open a real window or join the account's session. */
const NEVER_PASSED = /^(DISPLAY|WAYLAND_DISPLAY|DBUS_SESSION_BUS_ADDRESS|XAUTHORITY|TMUX|TMUX_PANE|HC_.*|SSH_AUTH_SOCK)$/;

export class TuiHarnessRefused extends Error {}

/** How long stop() waits for the last of its processes to exit (load-scaled; a caller's test timeout covers it x MAX_LOAD_SCALE). */
export const STOP_MS = 10_000;

interface TerminalInfo { address: string; argv: string[]; labels: Record<string, string>; created_ms: number; pid?: number | null }

export interface StartTuiHarnessOptions {
  cols: number;
  rows: number;
  /** A rig spec to bring up against the private daemon before the TUI opens (`rig up <topology> --json --yes`). */
  topology?: string;
}

export interface TuiHarness {
  /** The harness's own run id, carried in its terminal's label. */
  readonly id: string;
  /** The hc address of the TUI's terminal. */
  readonly terminal: string;
  /** The private daemon (its URL, and the scaffold environment the TUI runs under). */
  readonly daemon: ScenarioDaemon;
  /** The daemon scaffold's root: its HOME and OPENRIG_HOME are inside it. */
  readonly scaffoldRoot: string;
  /** Every private root the harness made or had made: the scaffold's, its seats' hc core's (the daemon's XDG dirs point there), and
   *  the TUI's core's. Every path the TUI or a core is given is inside one of them. */
  readonly privateRoots: readonly string[];
  /** The exact environment the launcher gives the TUI. */
  readonly tuiEnv: Readonly<Record<string, string>>;
  /** The private terminal server. */
  readonly core: HcScratch;
  /** The launcher the TUI's terminal runs: its whole argv is [launcher]. */
  readonly launcher: string;
  /** The TUI's process id, as hc reports it. */
  pid(): number | null;
  /** The screen as text. */
  screen(): string;
  /** Presses keys in the TUI's terminal (hc key names: enter, esc, up, ctrl+c, a, ...), after checking it is still exactly its own. */
  keys(...keys: string[]): void;
  /** Presses keys in `address`, refused (TuiHarnessRefused) unless that terminal is exactly the harness's own. */
  keysTo(address: string, keys: string[]): void;
  /** Waits until the screen matches, bounded by load (waitBound); gives up through waitTimedOut with the last screen. */
  waitForScreen(match: RegExp, baseMs: number, what: string): Promise<string>;
  /** Ends what it started (the terminal, the core, the daemon and its scaffold) and checks nothing of it is left. Idempotent. */
  stop(): Promise<void>;
}

/** `hc <sub> --json <rest>`, its answer unread: the flag goes right after the subcommand, never after a `--` that hands the rest
 *  to a program. */
function hcJson(core: HcScratch, [sub, ...rest]: [string, ...string[]]): unknown {
  const args = [sub, "--json", ...rest];
  const r = core.run(args);
  if (r.status !== 0) throw new Error(`hc ${args.join(" ")} failed (exit ${r.status}): ${(r.stderr || r.stdout).trim()}`);
  const parsed: unknown = JSON.parse(r.stdout);
  return parsed;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const field = (v: unknown, name: string, what: string): unknown => {
  if (!isRecord(v)) throw new Error(`hc ${what}: not an object`);
  return v[name];
};
const text = (v: unknown, name: string, what: string): string => {
  const f = field(v, name, what);
  if (typeof f !== "string") throw new Error(`hc ${what}: ${name} is not text`);
  return f;
};
/** The fields of `hc get --json` the guard reads, checked. */
function terminalInfo(v: unknown): TerminalInfo {
  const argvRaw = field(v, "argv", "get");
  const labelsRaw = field(v, "labels", "get");
  const created = field(v, "created_ms", "get");
  const pidRaw = field(v, "pid", "get");
  if (!Array.isArray(argvRaw) || !isRecord(labelsRaw) || typeof created !== "number") throw new Error("hc get: argv, labels or created_ms missing");
  const argv: string[] = [];
  for (const item of argvRaw) { const a: unknown = item; if (typeof a !== "string") throw new Error("hc get: argv holds a non-string"); argv.push(a); }
  const labels: Record<string, string> = {};
  for (const [k, value] of Object.entries(labelsRaw)) if (typeof value === "string") labels[k] = value;
  return { address: text(v, "address", "get"), argv, labels, created_ms: created, pid: typeof pidRaw === "number" ? pidRaw : null };
}

/** Starts `argv` in a background terminal of `core` (`hc run --bg`), with labels; returns its address. Rows use it for decoys. */
export function runInBackground(core: HcScratch, name: string, argv: string[], labels: Record<string, string> = {}): string {
  const labelArgs = Object.entries(labels).flatMap(([k, v]) => ["--label", `${k}=${v}`]);
  return text(hcJson(core, ["run", "--bg", "--cwd", core.root, "--name", name, ...labelArgs, "--", ...argv]), "address", "run");
}

/** The pids of this user's processes whose environment carries `needle` in any value (read from /proc; Linux only). */
export function processesCarrying(needle: string): number[] {
  if (!existsSync("/proc/self/environ")) return [];
  const out: number[] = [];
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d) || Number(d) === process.pid) continue;
    try {
      if (readFileSync(`/proc/${d}/environ`, "utf8").includes(needle)) out.push(Number(d));
    } catch { /* gone, or another user's */ }
  }
  return out;
}

export async function startTuiHarness(opts: StartTuiHarnessOptions): Promise<TuiHarness> {
  const id = randomBytes(6).toString("hex");
  // The scaffold's own environment starts from PATH alone; spawning the daemon also starts the scaffold's private hc core (its seats'),
  // and daemon.stop() takes both down with the scaffold. A daemon that fails to start leaves the scaffold to remove here.
  const scaffold = prepareHermeticEnv({ baseEnv: { PATH: process.env.PATH } });
  let daemon: ScenarioDaemon;
  try { daemon = await spawnScenarioDaemon(scaffold, { rigBin: RIG_BIN }); } catch (error) { scaffold.cleanup(); throw error; }
  let core: HcScratch | null = null;
  let attachment: HcAttachment | null = null;
  let stopped = false;
  const stopAll = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    const errors: unknown[] = [];
    if (attachment) await attachment.detach().catch((e: unknown) => errors.push(e));
    if (core) { try { core.cleanup(); } catch (e) { errors.push(e); } }
    await daemon.stop().catch((e: unknown) => errors.push(e));
    // Nothing of it may outlive it: no process may still carry any of its private roots (a core restarted under the seats' core's
    // identity outlived its watchdog in a mutant run, workspaces-caj battery C11). Waited for, bounded, and named if it stays.
    const roots = [scaffold.root, ...(scaffold.hcCore ? [scaffold.hcCore.root] : []), ...(core ? [core.root] : [])];
    const left = (): number[] => roots.flatMap(processesCarrying);
    const bound = waitBound(STOP_MS);
    while (left().length > 0) {
      if (bound.expired()) { errors.push(waitTimedOut("tui harness: processes still carry its private roots", bound, `pids ${left().join(",")}`)); break; }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (errors.length > 0) throw new AggregateError(errors, "tui harness: teardown failed");
  };
  try {
    if (opts.topology) {
      // From a folder of the scaffold's own: a member's relative cwd resolves against it, and the seats' files land there.
      const seats = join(scaffold.root, "seats");
      mkdirSync(seats, { mode: 0o700 });
      const up = await runRig(["up", opts.topology, "--json", "--yes"], daemon.readEnv, RIG_BIN, 120_000, seats);
      if (up.code !== 0) throw new Error(`tui harness: rig up ${opts.topology} failed (exit ${up.code}): ${(up.stderr || up.stdout).slice(0, 2000)}`);
    }
    core = startHcScratch();
    // The TUI's whole environment: the scaffold's (private HOME and OPENRIG_HOME, OPENRIG_URL at the private daemon), minus anything
    // that names a display, a session bus or another terminal server, plus a terminal type.
    const env: Record<string, string> = { TERM: "xterm-256color" };
    for (const [k, v] of Object.entries(daemon.readEnv)) if (v !== undefined && !NEVER_PASSED.test(k)) env[k] = v;
    const launcher = join(core.root, "tui-launcher.sh");
    const assigns = Object.entries(env).map(([k, v]) => `'${k}=${v.replace(/'/g, "'\\''")}'`).join(" ");
    writeFileSync(launcher, `#!/bin/sh\nexec env -i ${assigns} '${process.execPath}' '${RIG_BIN}' tui\n`, { mode: 0o700 });
    const terminal = runInBackground(core, `tui-${id}`, [launcher], { [HARNESS_LABEL]: id });
    const own = terminalInfo(hcJson(core, ["get", terminal]));
    if (own.argv.length !== 1 || own.argv[0] !== launcher) throw new Error(`tui harness: the terminal it started runs ${JSON.stringify(own.argv)}, not its launcher`);
    const createdMs = own.created_ms;
    attachment = await new HcAttach(core.socketPath).open({ terminal, cols: opts.cols, rows: opts.rows }, { onData: () => undefined, onEnd: () => undefined });
    const scratch = core;

    const guard = (address: string): void => {
      let info: TerminalInfo;
      try { info = terminalInfo(hcJson(scratch, ["get", address])); } catch (e) {
        throw new TuiHarnessRefused(`tui harness: refused, ${address} cannot be read: ${e instanceof Error ? e.message : String(e)}`);
      }
      const ownTerminal = info.address === terminal && info.argv.length === 1 && info.argv[0] === launcher
        && info.labels[HARNESS_LABEL] === id && info.created_ms === createdMs;
      if (!ownTerminal) throw new TuiHarnessRefused(`tui harness: refused, ${address} is not the harness's own terminal (argv ${JSON.stringify(info.argv)})`);
    };
    const keysTo = (address: string, keys: string[]): void => {
      guard(address);
      const r = scratch.run(["keys", address, ...keys]);
      if (r.status !== 0) throw new Error(`hc keys failed (exit ${r.status}): ${(r.stderr || r.stdout).trim()}`);
    };
    const screen = (): string => text(hcJson(scratch, ["read", terminal]), "text", "read");
    return {
      id, terminal, daemon, scaffoldRoot: scaffold.root, tuiEnv: env, core: scratch, launcher,
      privateRoots: [scaffold.root, ...(scaffold.hcCore ? [scaffold.hcCore.root] : []), scratch.root],
      pid: () => terminalInfo(hcJson(scratch, ["get", terminal])).pid ?? null,
      screen,
      keys: (...keys: string[]) => keysTo(terminal, keys),
      keysTo,
      waitForScreen: async (match, baseMs, what) => {
        const bound = waitBound(baseMs);
        let last = screen();
        while (!match.test(last)) {
          if (bound.expired()) throw waitTimedOut(`tui harness: timed out waiting for ${what}`, bound, last.trimEnd().split("\n").slice(-12).join("\n"));
          await new Promise((r) => setTimeout(r, 100));
          last = screen();
        }
        return last;
      },
      stop: stopAll,
    };
  } catch (error) {
    // A start that failed still tears down what it had started; a teardown that fails too is reported with it, never dropped.
    const teardown = await stopAll().then(() => null, (e: unknown) => e);
    if (teardown !== null) throw new AggregateError([error, teardown], "tui harness: the start failed, and so did its teardown", { cause: error });
    throw error;
  }
}
