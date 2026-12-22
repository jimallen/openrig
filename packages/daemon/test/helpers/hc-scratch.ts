/**
 * A PRIVATE herdr-core (`hc`) for a test, and the refusals that keep a test from ever reaching the host's own core.
 *
 * Why this exists. After the tmux cutover the seat host is `hc`, and the "real" suites that today start a private tmux
 * server (helpers/hermetic-env.ts `tmuxSocketPath`) need a private core instead. The hazard is the same silent-retarget
 * class hermetic-env.ts kills for daemons and tmux, and it is worse here: `hc server status`, `hc schema` and `hc --skill`
 * START a core when none runs, and the default core is the one Jim's app shows, so a test whose env lost its `HC_SESSION`
 * would start or stop terminals beside his own (design-hc-cutover §6, "Shared core").
 *
 * The rules, each with a named refusal:
 *  - The env a core and its clients see is BUILT, never copied: PATH and nothing else from the caller. Its HOME, its four
 *    XDG paths and `HC_SESSION` are inside one directory this module created, and `HC_SOCKET`, `HC_TERMINAL_SOCKET`,
 *    `HC_TERMINAL_ID` and `HC_SCOPE` are absent (a seat's env carries the last three; they are scrubbed by never being
 *    copied, so this runs inside a seat too).
 *  - An AMBIENT `HC_SOCKET` in the caller's env is refused outright, before anything is created: it is an explicit
 *    redirect at a core this module did not start (`HcForeignCoreError`, zero traffic, zero filesystem side effects).
 *  - Every `hc` this module spawns goes through `assertPrivateHcEnv`, which refuses an env whose resolved socket is not
 *    inside the scratch root, whose session is empty or `default`, or whose HOME/XDG paths leave the root
 *    (`HcNotPrivateError`). The check is on the env actually handed to the child, not on the options that built it.
 *  - The socket path is measured before `hc` is asked, by hc's own rule: hc refuses a session whose socket path plus 16 bytes
 *    is over the platform limit ("the socket path for session ... is too long here", usage error, exit 2; see
 *    `HC_SOCKET_PATH_RESERVE`), and the root is short (`/tmp/hcs-xxxxxx`) so a deep CI workdir cannot trip it. A too-long
 *    `baseDir` is `HcSocketTooLongError`.
 *
 * The root is registered for the end-of-run tripwire (hermetic-env.global.ts) the moment it is created: a root still on disk
 * when the run ends is a failure naming the test file that asked for it.
 *
 * Cleanup. `cleanup()` stops the core with `hc server stop`, then VERIFIES: the recorded core and holder processes are gone
 * (and, on Linux, no process anywhere still carries this scratch session's `HC_SESSION=` entry; terminal programs inherit
 * the core's env), killing only a process whose identity (pid, start time, command line) still matches. It removes the
 * root only after that; a core it cannot verify stopped keeps the root and throws. The orphan guard
 * (`reapWhenOwnerDies`, helpers/orphan-reaper.ts) is armed before the core starts and disarmed only after the verified
 * stop, so a worker that is killed or times out does not leave a core running after its temp home is deleted.
 *
 * macOS. With `XDG_RUNTIME_DIR` set (it always is here) hc 0.1.19 puts the socket in the runtime dir there too, as
 * `resolveHcSocket` says (measured on stu, 2026-11-13). With no /proc the guard covers recorded identities only: the core at
 * start, and holders and terminals after `refreshOrphanGuard()`.
 */

import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, relative, isAbsolute, sep } from "node:path";
import { registerHcScratchRoot } from "../../../../test/hc-scratch-tripwire.js";
import { HcClient, resolveHcSocket } from "../../src/adapters/hc-client.js";
import { withoutSeatPath } from "../../../../scripts/seat-path.mjs";
import {
  canSweepEnviron, identityOf, pidsWithEnv, reapWhenOwnerDies, sameProcess, type ProcessIdentity,
} from "./orphan-reaper.js";
import { isInsideOwnPrivateRoot, registerPrivateHcRoot, resolveThroughExistingAncestor } from "./private-hc-target.js";

type EnvLike = Record<string, string | undefined>;

/** Vars that name a core other than the one this module starts. Presence in the caller's env is a refusal. */
export const FOREIGN_HC_CORE_ENV_VARS = ["HC_SOCKET"] as const;
/**
 * The lower of the two platform limits on a unix socket path, in bytes: Linux allows 107 (measured through hc 0.1.15's own
 * refusal), macOS 103 (hc 0.1.19 says "this system allows 103"; sun_path is 104 with its NUL). One number for both so a
 * layout that passes here passes there.
 */
export const HC_SOCKET_PATH_LIMIT = 103;

/**
 * What hc counts beyond the socket it makes. hc 0.1.19 on macOS (stu, 2026-11-13, private cores, sessions of 1, 8 and 15
 * bytes, roots of 30 to 85 bytes) refuses a session when the socket path plus 16 bytes is over the limit, in both layouts:
 *  - XDG layout (`<root>/r/herdr-core/<session>.sock`, `<root>`+19+session): refused at `<root>`+35+session > 103. Root 60
 *    with session `s1234567` starts (socket 87 bytes); root 61 is "too long here (104 bytes; this system allows 103)".
 *  - HOME only, default session (`<home>/.local/state/herdr-core/default/default.sock`, `<home>`+45): refused at `<home>`+61
 *    > 103. Home 42 starts (socket 87 bytes); home 43 is refused at "104 bytes".
 * So the socket itself may be 87 bytes at most. Linux: unmeasured with 0.1.19; the same 16 under Linux's own 107 would allow
 * a socket of 91, so this rule, with the lower limit, refuses there first.
 */
export const HC_SOCKET_PATH_RESERVE = 16;

/** The bytes hc counts against `HC_SOCKET_PATH_LIMIT` for a core whose socket is `socketPath`. */
export function hcCountedSocketBytes(socketPath: string): number {
  return Buffer.byteLength(socketPath) + HC_SOCKET_PATH_RESERVE;
}

/** Would hc start a core whose socket is `socketPath`? False exactly where hc 0.1.19 refuses it as too long. */
export function hcSocketFits(socketPath: string): boolean {
  return hcCountedSocketBytes(socketPath) <= HC_SOCKET_PATH_LIMIT;
}

/** The env var a run sets to say where scratch cores are made (a run root, for a run that must contain everything it starts). */
export const HC_SCRATCH_ROOT_ENV = "OPENRIG_TEST_SCRATCH_ROOT";

export const PRIVATE_CORE_ENV_KEYS = ["PATH", "HOME", "HC_SESSION", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR"] as const;
export type PrivateCoreEnvKey = (typeof PRIVATE_CORE_ENV_KEYS)[number];
export const OVERLAY_KEYS: readonly [...typeof PRIVATE_CORE_ENV_KEYS, "HC_TERMINAL_ID"] = [...PRIVATE_CORE_ENV_KEYS, "HC_TERMINAL_ID"];
export type OverlayKey = (typeof OVERLAY_KEYS)[number];

/** Construct the private core environment without inheriting ambient HC selectors. */
export function privateCoreEnv(root: string, tag: string, suffix = ""): Record<PrivateCoreEnvKey, string | undefined> {
  return {
    PATH: process.env["PATH"],
    HOME: join(root, `h${suffix}`),
    HC_SESSION: `${tag}${String(process.pid)}`,
    XDG_CONFIG_HOME: join(root, `c${suffix}`),
    XDG_DATA_HOME: join(root, `d${suffix}`),
    XDG_STATE_HOME: join(root, `s${suffix}`),
    XDG_RUNTIME_DIR: join(root, `r${suffix}`),
  };
}

function clearOverlayKey(key: OverlayKey): void {
  switch (key) {
    case "PATH": delete process.env["PATH"]; break;
    case "HOME": delete process.env["HOME"]; break;
    case "HC_SESSION": delete process.env["HC_SESSION"]; break;
    case "XDG_CONFIG_HOME": delete process.env["XDG_CONFIG_HOME"]; break;
    case "XDG_DATA_HOME": delete process.env["XDG_DATA_HOME"]; break;
    case "XDG_STATE_HOME": delete process.env["XDG_STATE_HOME"]; break;
    case "XDG_RUNTIME_DIR": delete process.env["XDG_RUNTIME_DIR"]; break;
    case "HC_TERMINAL_ID": delete process.env["HC_TERMINAL_ID"]; break;
  }
}

/** Overlay only named keys on Node's native environment and return their exact prior values. */
export function overlayProcessEnv(values: Partial<Record<OverlayKey, string | undefined>>): {
  saved: ReadonlyMap<OverlayKey, string | undefined>;
  restore: () => void;
} {
  const saved: Map<OverlayKey, string | undefined> = new Map();
  for (const key of OVERLAY_KEYS) {
    if (!Object.hasOwn(values, key)) continue;
    saved.set(key, process.env[key]);
    const value = values[key];
    if (value === undefined) clearOverlayKey(key);
    else process.env[key] = value;
  }
  return {
    saved,
    restore: () => {
      for (const [key, value] of saved) {
        if (value === undefined) clearOverlayKey(key);
        else process.env[key] = value;
      }
    },
  };
}

/**
 * Where a scratch core's short root is made: the folder `OPENRIG_TEST_SCRATCH_ROOT` names when a run sets it (an absolute
 * path), else `fallback` (`/tmp`, as before). The socket is measured against the limit under whatever this returns, so a
 * run root that is too deep is refused (`HcSocketTooLongError`), never silently shortened.
 */
export function hcScratchBase(env: EnvLike = process.env, fallback = "/tmp"): string {
  const named = env[HC_SCRATCH_ROOT_ENV];
  return typeof named === "string" && isAbsolute(named) ? named : fallback;
}

/**
 * Where a scratch core goes when the run names no root: `tmp` (the host's temp folder) when it is short enough, else `/tmp`. hc refuses a
 * session whose sockets would pass the platform limit, and it measures more than the core's own socket: hc 0.1.19 on macOS counts
 * `<root>` + 35 + the session's length (111 bytes for a 69-byte root and a 7-byte session; exit 2, "the socket path ... is too long"),
 * 16 more than `<root>/r/herdr-core/<session>.sock` (`HC_SOCKET_PATH_RESERVE`). macOS's tmpdir() is 56 bytes resolved, so a core made
 * under it by the real-core suites cannot start. 40 leaves room for the longest root name (`/hc-hclg-xxxxxx`, 15), a pid session
 * (`hclg` + up to 7 digits) and that allowance: 40 + 15 + 35 + 11 = 101.
 */
export function hcScratchFallback(tmp: string): string {
  return Buffer.byteLength(tmp) <= 40 ? tmp : "/tmp";
}

/**
 * A fresh, empty directory for a test that starts or points hc at a core of its own (its HOME, XDG paths and socket inside it):
 * made where a scratch core's root goes (`hcScratchBase(process.env, hcScratchFallback(tmpdir()))`), so the socket fits hc's limit
 * whatever TMPDIR is. Under macOS's default TMPDIR (`/var/folders/.../T/`, 49 bytes) a root made with `mkdtempSync(join(tmpdir(), ...))`
 * put the socket over the limit: hc refused to start, `beforeAll` failed and vitest listed the file's tests as skipped. The caller
 * removes it, as it removed the tmpdir() root before.
 */
/**
 * workspaces-o9o.80: hc gives a new core 5 s to come up and then gives up, exit 5 with "core did not start within 5 s", leaving no
 * core running. On a loaded host that budget is missed now and then (measured on Sparky, hc 0.1.18: 1 restart in 15 to 25 with 40
 * busy processes on 20 cores), and a release full suite lost a private core to it. The terminals' holder outlives it, and
 * `hc server start` then brings the core back with them (measured: 19 ms, the terminal still live). So `server <verb>` that hc
 * refused for that reason, and only that one, is followed by `server start`, at most 3 times. Returns the last result, for the
 * caller to judge; every test that starts or restarts a private core itself goes through this (the census in
 * hc-private-core-start-budget-census.test.ts holds the tree to it).
 */
function spawnText(value: string | null | undefined): string {
  return value ?? "";
}

export function hcServerUntilUpResult(
  spawn: (args: string[]) => SpawnSyncReturns<string>, verb: "start" | "restart",
): { result: SpawnSyncReturns<string>; args: string[]; attempt: number } {
  for (let attempt = 1; ; attempt++) {
    const args = ["server", attempt === 1 ? verb : "start"];
    const result = spawn(args);
    if (result.status === 0) return { result, args, attempt };
    const said = `${spawnText(result.stderr)}${spawnText(result.stdout)}`;
    if (result.status !== 5 || !said.includes('did not start within') || attempt > 3) return { result, args, attempt };
  }
}

/** What every private core is configured with. herdr-core 0.1.22 holds a send for a person's unfinished draft for `draft_wait` seconds after
 *  the last key (default 60, hc --skill); 0.1.18 waited only for the ~3 s quiet pause after the last key. The real-hc tests drive a "person"
 *  that types and then stops, and expect a send to land a few seconds after, so each core keeps ONLY the quiet pause: the core's own
 *  `draft_wait = 0` (measured 2026-11-23, workspaces-xquh: with it the text reaches the program 3.0 s after the person stops; without it, not
 *  within the test's bound). A longer timeout would hide the hold, not set it; a test that wants the hold writes its own value over this. */
export const PRIVATE_CORE_CONFIG = "draft_wait = 0\n";

/** Give a private core its own config.toml, in ITS config home, unless it has one. Refuses, before anything is made, a config home that would reach
 *  the host's own: no HOME and no XDG_CONFIG_HOME, HOME the real home with no XDG_CONFIG_HOME, or a config home that IS the real home or lies
 *  under it (symlinks followed) and is not inside a root this process made as a private one. The live ~/.config/herdr-core is never written
 *  (workspaces-xquh, verify-screen2 N1: Sparky has no live config file today, so a caller reaching ~/.config would CREATE the live core's).
 *  `realHome` is the account's home; a test hands a stand-in so a mutant of this check can only ever write inside a temp dir. Returns the path. */
export function ensurePrivateCoreConfig(env: NodeJS.ProcessEnv, realHome: string = homedir()): string {
  const home = env["HOME"];
  const base = env["XDG_CONFIG_HOME"] ?? (home !== undefined ? join(home, ".config") : undefined);
  if (base === undefined || (env["XDG_CONFIG_HOME"] === undefined && home === realHome)) {
    throw new Error("a private hc core's config is only written under the core's own config home: XDG_CONFIG_HOME (or a private HOME) is not set, and the host's is never written");
  }
  const resolvedBase = resolveThroughExistingAncestor(base);
  const resolvedHome = resolveThroughExistingAncestor(realHome);
  const underRealHome = resolvedBase === resolvedHome || relative(resolvedHome, resolvedBase).split(sep)[0] !== "..";
  if (underRealHome && !isInsideOwnPrivateRoot(base)) {
    throw new Error(`a private hc core's config home ${base} is the real home or lies under it, outside any private root this run made: the host's config is never written`);
  }
  const dir = join(base, "herdr-core");
  const file = join(dir, "config.toml");
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, PRIVATE_CORE_CONFIG, { mode: 0o600 });
  }
  return file;
}

/** `hc server start|restart` with hcServerUntilUpResult's recovery; anything but success throws with hc's own message. */
export function hcServerUntilUp(hc: string, env: NodeJS.ProcessEnv, verb: "start" | "restart"): void {
  ensurePrivateCoreConfig(env);  // before the core reads its config: every private core starts through here
  const { result: r, args, attempt } = hcServerUntilUpResult((a) => spawnSync(hc, a, { env, encoding: "utf8" }), verb);
  if (r.status === 0) return;
  const said = `${spawnText(r.stderr)}${spawnText(r.stdout)}`.trim();
  const exit = r.status === null ? r.signal ?? "null" : String(r.status);
  const detail = (said.length > 0 ? said : undefined) ?? (r.error?.message !== undefined && r.error.message.length > 0 ? r.error.message : undefined) ?? "no output";
  throw new Error(`hc ${args.join(" ")} failed (exit ${exit}, attempt ${String(attempt)}): ${detail}`);
}

export function mkHcTestRoot(prefix: string): string {
  const root = mkdtempSync(join(hcScratchBase(process.env, hcScratchFallback(tmpdir())), prefix));
  registerPrivateHcRoot(root);
  return root;
}

/**
 * The env the run's scratch root is read from. The root belongs to the RUN, not to the env a caller hands the core: a caller (the
 * hermetic scaffold's `startHcCore`, with the narrow `baseEnv` its test built) that does not carry `OPENRIG_TEST_SCRATCH_ROOT` would
 * otherwise send its core to `/tmp`, outside the run root (macOS run at 99a9f7d6: /tmp/hcs-UQxEVs, /tmp/hcs-6iSiOM). A caller that
 * names a root of its own in `baseEnv` still wins.
 */
export function scratchRootEnv(baseEnv: EnvLike): EnvLike {
  return baseEnv[HC_SCRATCH_ROOT_ENV] !== undefined ? baseEnv : process.env;
}

export class HcForeignCoreError extends Error {
  readonly varName: string;
  readonly value: string;
  constructor(varName: string, value: string) {
    super(
      `hc scratch refused: ${varName}=${value} points at a core this helper did not start. A test must never run against ` +
        `the host's own core (fail-closed; zero traffic sent, nothing created). Unset ${varName}.`,
    );
    this.varName = varName;
    this.value = value;
    this.name = "HcForeignCoreError";
  }
}

export class HcNotPrivateError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`hc scratch refused: the env for this hc call is not private (${reason}). Fail-closed; no hc process was started.`);
    this.reason = reason;
    this.name = "HcNotPrivateError";
  }
}

export class HcSocketTooLongError extends Error {
  readonly path: string;
  readonly bytes: number;
  /** `bytes` is what hc counts: the socket path's own length plus `HC_SOCKET_PATH_RESERVE`. */
  constructor(path: string, bytes: number) {
    super(`hc scratch refused: the core socket ${path} counts ${String(bytes)} bytes as hc measures it (its ${String(bytes - HC_SOCKET_PATH_RESERVE)} plus ${String(HC_SOCKET_PATH_RESERVE)}); hc allows ${String(HC_SOCKET_PATH_LIMIT)}. Use a shorter baseDir.`);
    this.path = path;
    this.bytes = bytes;
    this.name = "HcSocketTooLongError";
  }
}

export class HcCleanupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HcCleanupError";
  }
}

/** The first foreign-core var set (non-empty) in `env`, or null. Pure; sends nothing. */
export function detectForeignHcCore(env: EnvLike = process.env): { name: string; value: string } | null {
  for (const name of FOREIGN_HC_CORE_ENV_VARS) {
    const value = env[name];
    if (typeof value === "string" && value.length > 0) return { name, value };
  }
  return null;
}

/** FAIL-CLOSED: throw `HcForeignCoreError` if the caller's env redirects hc at a core of its own. */
export function assertNoForeignHcCore(env: EnvLike = process.env): void {
  const foreign = detectForeignHcCore(env);
  if (foreign) throw new HcForeignCoreError(foreign.name, foreign.value);
}

const inside = (root: string, path: string | undefined): boolean => {
  if (!path || !isAbsolute(path)) return false;
  const rel = relative(root, path);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
};

/**
 * FAIL-CLOSED check on the env a child `hc` is about to get. It reads the env itself, not the options that built it, so a
 * later edit of the env object (the way `HC_SESSION` goes missing) is caught where it matters.
 */
export function assertPrivateHcEnv(env: EnvLike, root: string): void {
  for (const name of FOREIGN_HC_CORE_ENV_VARS) {
    const value = env[name];
    if (value && !inside(root, value)) throw new HcNotPrivateError(`${name} is set outside the scratch root`);
  }
  for (const name of ["HC_TERMINAL_SOCKET", "HC_TERMINAL_ID", "HC_SCOPE"]) {
    if (env[name]) throw new HcNotPrivateError(`${name} is set: the child would act as a terminal of another core`);
  }
  const session = env["HC_SESSION"];
  if (!session) throw new HcNotPrivateError("HC_SESSION is empty, which selects the default core");
  if (session === "default") throw new HcNotPrivateError("HC_SESSION is `default`, the host's own core");
  // TMUX_TMPDIR (workspaces-caj, verify-sec2 F1): a tmux a terminal program runs finds its default server under it; unset, that is
  // the account's /tmp/tmux-<uid>/default.
  for (const name of ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR", "TMUX_TMPDIR"]) {
    if (!inside(root, env[name])) throw new HcNotPrivateError(`${name} is not inside the scratch root`);
  }
  // The socket hc will actually use, resolved by the production resolver the daemon's client uses.
  const socket = resolveHcSocket(env, env["HOME"]);
  if (!inside(root, socket)) throw new HcNotPrivateError(`the resolved socket ${socket} is outside the scratch root`);
}

export interface HcScratch {
  /** The scratch root (short, owned by this module); everything lives inside it. */
  readonly root: string;
  readonly home: string;
  readonly session: string;
  /** The core's socket, as `resolveHcSocket` finds it with `env`. */
  readonly socketPath: string;
  /** The env a core and its clients get. A distinct object, never `process.env` or the caller's. */
  readonly env: NodeJS.ProcessEnv;
  readonly hcBin: string;
  /** Run the real `hc` CLI against the private core, after `assertPrivateHcEnv`. */
  run(args: string[], options?: { timeoutMs?: number; input?: string }): SpawnSyncReturns<string>;
  /** A client of the private core's socket (the production `HcClient`). */
  client(): HcClient;
  /** Re-record the core, holder and terminal processes now alive and re-arm the orphan guard with them (matters off Linux). */
  refreshOrphanGuard(): void;
  /** Stop the core, verify nothing of it remains, remove the root, disarm the guard. Idempotent. Throws, keeping the root, if it cannot verify. */
  cleanup(): void;
}

export interface StartHcScratchOptions {
  /** Where the short root is made. Default: `hcScratchBase()` (`OPENRIG_TEST_SCRATCH_ROOT` when set, else `/tmp`). */
  baseDir?: string;
  /** The `hc` binary. Default: `command -v hc`. */
  hcBin?: string;
  /** The caller's env: only `PATH` is read, and `HC_SOCKET` is refused. Default `process.env`. */
  baseEnv?: EnvLike;
  /** The process whose death triggers the orphan guard. Default: this process. A seam for the test that kills an owner. */
  ownerPid?: number;
}

/**
 * The test file that asked for the root, for the tripwire's report: the first `*.test.*` frame of the call stack, or undefined.
 * It reads the stack, not vitest's state, because this module is also loaded outside vitest (scripts/run-scenarios.mjs builds a
 * hermetic scaffold, which starts scratch cores), where importing vitest throws.
 */
function askingTestFile(): string | undefined {
  const frame = /\(?(?:file:\/\/)?(\/[^\s():]+\.test\.[cm]?[jt]s):\d+:\d+/.exec(new Error().stack ?? "");
  return frame?.[1];
}

/** The `hc` on PATH, or null (a suite skips on null). */
export function findHc(env: EnvLike = process.env): string | null {
  const out = spawnSync("sh", ["-c", "command -v hc"], { encoding: "utf8", env: { PATH: withoutSeatPath(env["PATH"] ?? process.env["PATH"] ?? "") } });
  const path = out.stdout.trim();
  return path.length > 0 ? path : null;
}

const sleepSync = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

function waitSync(done: () => boolean, withinMs: number): boolean {
  const until = Date.now() + withinMs;
  while (!done()) {
    if (Date.now() > until) return false;
    sleepSync(25);
  }
  return true;
}

/** Recorded pids from `hc server status --json`: the core and every holder. Null when the status cannot be read. */
function statusPids(run: HcScratch["run"]): number[] | null {
  const out = run(["server", "status", "--json"], { timeoutMs: 10_000 });
  if (out.status !== 0) return null;
  try {
    const parsed = JSON.parse(out.stdout) as { pid?: unknown; holders?: { pid?: unknown }[] };
    const pids = [parsed.pid, ...(parsed.holders ?? []).map((h) => h.pid)].filter((p): p is number => typeof p === "number");
    return pids;
  } catch {
    return null;
  }
}

/**
 * Start a private core and return its handle. Refuses, before creating anything, an ambient `HC_SOCKET` or a path that is
 * too long for a socket; refuses, after creating the root and before starting `hc`, an env that is not private or a
 * socket path that already exists. Setup that fails half-way stops what it started and removes the root.
 */
export function startHcScratch(options: StartHcScratchOptions = {}): HcScratch {
  const baseEnv = options.baseEnv ?? process.env;
  assertNoForeignHcCore(baseEnv);
  const hcBin = options.hcBin ?? findHc(baseEnv);
  if (!hcBin) throw new Error("hc scratch: no hc binary on PATH");

  const root = mkdtempSync(join(options.baseDir ?? hcScratchBase(scratchRootEnv(baseEnv)), "hcs-"));
  registerPrivateHcRoot(root);
  // On the run's list before anything else can fail: the end-of-run tripwire (test/hc-scratch-tripwire.ts) looks at exactly these roots.
  registerHcScratchRoot(root, askingTestFile());
  const session = `s${basename(root).slice(-6).toLowerCase().replace(/[^a-z0-9]/g, "0")}`;
  const fail = (error: unknown): never => { rmSync(root, { recursive: true, force: true }); throw error; };

  const dirs = { home: join(root, "h"), config: join(root, "c"), data: join(root, "d"), state: join(root, "s"), runtime: join(root, "r"), tmux: join(root, "x") };

  // BUILT, not copied: only PATH comes from the caller. A seat's HC_* names, DOCKER_HOST, credentials: none reaches the core.
  const env: NodeJS.ProcessEnv = {
    PATH: withoutSeatPath(baseEnv["PATH"] ?? process.env["PATH"] ?? ""), // workspaces-o9o.77: never a seat's PATH head
    HOME: dirs.home,
    HC_SESSION: session,
    XDG_CONFIG_HOME: dirs.config,
    XDG_DATA_HOME: dirs.data,
    XDG_STATE_HOME: dirs.state,
    XDG_RUNTIME_DIR: dirs.runtime,
    // workspaces-caj (verify-sec2 F1): a tmux that a terminal program of this core runs resolves its default server here, never the
    // account's /tmp/tmux-<uid>/default.
    TMUX_TMPDIR: dirs.tmux,
    TSX_DISABLE_CACHE: "1",
  };

  // The socket hc will use for this env (the runtime dir's, on Linux and macOS alike), measured as hc measures it, before a folder is made.
  const socketPath = resolveHcSocket(env, dirs.home);
  if (!hcSocketFits(socketPath)) fail(new HcSocketTooLongError(socketPath, hcCountedSocketBytes(socketPath)));
  try {
    for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (error) { fail(error); }
  try {
    assertPrivateHcEnv(env, root);
  } catch (error) { fail(error); }

  const run: HcScratch["run"] = (args, opts = {}) => {
    assertPrivateHcEnv(env, root);
    return spawnSync(hcBin, args, { env, encoding: "utf8", timeout: opts.timeoutMs ?? 30_000, input: opts.input, stdio: ["pipe", "pipe", "pipe"] });
  };

  // Armed BEFORE the core starts: the window in which a killed worker leaves a core behind begins at start.
  const sessionEntry = `HC_SESSION=${session}`;
  let identities: ProcessIdentity[] = [];
  let core: ProcessIdentity | null = null;
  let reaper: { disarm: () => void } = { disarm: () => { return; } };
  const arm = () => {
    reaper.disarm();
    // workspaces-1lk: the core is first stopped through its own `hc server stop` (its runtime dir and session): a core over the
    // watchdog's selection cap is otherwise left whole.
    // Only an hc that can run: one that cannot keeps the start's own error ("could not run ... ENOENT"), not the target check's.
    const hcRuns = isAbsolute(hcBin) && (() => { try { accessSync(hcBin, fsConstants.X_OK); return true; } catch { return false; } })();
    const hcCores = hcRuns ? [{ hc: hcBin, runtimeDir: dirs.runtime, session }] : [];
    reaper = reapWhenOwnerDies({ environ: canSweepEnviron() ? [sessionEntry] : [], identities, hcCores, label: "hc-scratch", ownerPid: options.ownerPid });
  };
  const record = (): void => {
    const pids = statusPids(run) ?? [];
    const corePid = pids[0];
    if (core === null && corePid !== undefined) core = identityOf(corePid);
    const found = pids.map((pid) => identityOf(pid)).filter((id): id is ProcessIdentity => id !== null);
    const known = new Map(identities.map((id) => [id.pid, id]));
    for (const id of found) known.set(id.pid, id);
    identities = [...known.values()];
  };

  let cleaned = false;
  const survivors = (): ProcessIdentity[] => identities.filter(sameProcess);
  const envHolders = (): number[] => (canSweepEnviron() ? pidsWithEnv(sessionEntry) : []);

  const cleanup = (): void => {
    if (cleaned || !existsSync(root)) { reaper.disarm(); cleaned = true; return; }
    // `status` and `stop` against a dead core can START one, so both wait for proof that the recorded core is still alive;
    // a dead core leaves only its holders and programs, which the identities and the session sweep below cover.
    if (core !== null && sameProcess(core)) {
      record();
      run(["server", "stop"], { timeoutMs: 20_000 });
    }
    waitSync(() => survivors().length === 0 && envHolders().length === 0, 8_000);
    // Anything left is killed only while it is still the recorded process (or still carries this session's unique entry).
    for (const sig of ["SIGTERM", "SIGKILL"] as const) {
      for (const id of survivors()) { try { process.kill(id.pid, sig); } catch { /* gone */ } }
      for (const pid of envHolders()) { try { process.kill(pid, sig); } catch { /* gone */ } }
      if (waitSync(() => survivors().length === 0 && envHolders().length === 0, 5_000)) break;
    }
    const left = [...survivors().map((id) => id.pid), ...envHolders()];
    if (left.length > 0) {
      throw new HcCleanupError(`hc scratch ${session}: could not verify the core stopped (pids ${[...new Set(left)].join(", ")}); root ${root} kept, orphan guard still armed`);
    }
    rmSync(root, { recursive: true, force: true });
    reaper.disarm();
    cleaned = true;
  };

  try {
    arm();
    const started = hcServerUntilUpResult((args) => run(args, { timeoutMs: 30_000 }), "start").result;
    // A binary that cannot be run at all (spawn error) has a null status and no stderr; say so instead of throwing on the missing text.
    if (started.status !== 0) {
      const what = started.error ? `could not run (${started.error.message})` : `exited ${started.status === null ? "null" : String(started.status)}`;
      throw new Error(`hc scratch: \`hc server start\` ${what}: ${spawnText(started.stderr).trim().slice(0, 300)}`);
    }
    if (!existsSync(socketPath)) throw new Error(`hc scratch: core started but ${socketPath} does not exist`);
    record();
    arm();
  } catch (error) {
    try { cleanup(); } catch { /* the original failure is the one to report; the guard stays armed if cleanup could not verify */ }
    throw error;
  }

  return {
    root, home: dirs.home, session, socketPath, env, hcBin,
    run,
    client: () => new HcClient(socketPath),
    refreshOrphanGuard: () => { record(); arm(); },
    cleanup,
  };
}
