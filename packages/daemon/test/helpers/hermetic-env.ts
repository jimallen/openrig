/**
 * Slice 51-02 (L2 test-system) — the SHARED hermetic env-discipline helper.
 *
 * The safety keystone of the scenario runner: it makes it impossible for a test
 * to silently run against a live or shared daemon. Built ONCE here, imported by
 * two consumers — the scenario runner and the D-class hermetic-harness hardening
 * intake.
 *
 * This module currently provides the FAIL-CLOSED guard (proof item 4). The
 * scratch HOME/OPENRIG_HOME scaffold + forced-local daemon spawn + injected-clock
 * plumb-through layer on top of this guard (added as subsequent units).
 *
 * Doctrine: a helper that silently falls back to an ambient daemon reproduces the
 * exact D-class hazard this slice exists to kill. Detection is pure, synchronous
 * env inspection — it sends ZERO traffic — and on a foreign target it REFUSES with
 * a hard error NAMING the target. Never a degrade, never a fabrication.
 */

import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { resolveHcSocket } from "../../src/adapters/hc-client.js";
import { startHcScratch, type HcScratch } from "./hc-scratch.js";
import { inheritedTestEnv, stateRoutingName } from "./daemon-entrypoint.js";
import { withoutSeatPath } from "../../../../scripts/seat-path.mjs";
import { hasProcFs, reapWhenOwnerDies, stopOwnedTmuxServerSync } from "./orphan-reaper.js";

/**
 * Inherited environment variables that redirect the CLI/daemon client at a
 * daemon TARGET the helper did not create. Presence of any of these in the
 * ambient environment is a foreign-daemon signal → hard refuse.
 *
 * Order is the detection order (first match wins), kept deterministic so the
 * refusal message is stable across runs.
 *
 * Provenance (verified at source, base 13e26355):
 * - OPENRIG_URL / RIGGED_URL   — client base URL (cli/src/client.ts:86, default http://127.0.0.1:7433)
 * - OPENRIG_HOST / RIGGED_HOST — client host override (cli/src/index.test.ts:24-31)
 * - OPENRIG_HOST_SELECTED      — host-selection env half; resolution order
 *     env OPENRIG_HOST_SELECTED > ~/.openrig/config.json (disk) > "local"
 *     (cli/src/host-selection.ts:7). The scratch-HOME layer covers the DISK half;
 *     this guard covers the ENV half — without it a persisted/env selection
 *     silently retargets a remote daemon BEFORE the scratch layer applies
 *     (the documented D-class third leak vector).
 * - OPENRIG_PORT / RIGGED_PORT — client port (cli/src/config-store.ts:343)
 */
export const DAEMON_TARGET_ENV_VARS = [
  "OPENRIG_URL",
  "RIGGED_URL",
  "OPENRIG_HOST",
  "RIGGED_HOST",
  "OPENRIG_HOST_SELECTED",
  "OPENRIG_PORT",
  "RIGGED_PORT",
] as const;

export type DaemonTargetEnvVar = (typeof DAEMON_TARGET_ENV_VARS)[number];

/** A detected foreign daemon target: the offending var name and its value. */
export interface ForeignDaemonTarget {
  name: DaemonTargetEnvVar;
  value: string;
}

/** Hard-refusal error thrown when the ambient env points at a foreign daemon. */
export class HermeticEnvError extends Error {
  readonly foreignTarget: ForeignDaemonTarget;
  constructor(target: ForeignDaemonTarget) {
    super(
      `hermetic env refused: ambient daemon target ${target.name}=${target.value} ` +
        `is present — the scenario runner will NOT run against a daemon it did not ` +
        `create (fail-closed; zero traffic sent). Unset ${target.name} or run under ` +
        `the hermetic scaffold, which spawns its own scenario-local daemon.`,
    );
    this.name = "HermeticEnvError";
    this.foreignTarget = target;
  }
}

type EnvLike = Record<string, string | undefined>;

/**
 * Inspect an environment for an inherited daemon-target var. Returns the FIRST
 * (in DAEMON_TARGET_ENV_VARS order) non-empty match, or null when clean.
 *
 * An exported-but-empty var (e.g. `OPENRIG_URL=`) does not point at a daemon and
 * is treated as absent. Pure and synchronous — no network, no side effects.
 */
export function detectForeignDaemonTarget(
  env: EnvLike = process.env,
): ForeignDaemonTarget | null {
  for (const name of DAEMON_TARGET_ENV_VARS) {
    const value = env[name];
    if (typeof value === "string" && value.length > 0) {
      return { name, value };
    }
  }
  return null;
}

/**
 * FAIL-CLOSED assertion: throw a named HermeticEnvError if the environment points
 * at a foreign daemon target. Call this BEFORE constructing/dialing any daemon —
 * it is the boundary the D-class census exists to enforce. Sends ZERO traffic.
 */
export function assertNoForeignDaemon(env: EnvLike = process.env): void {
  const foreign = detectForeignDaemonTarget(env);
  if (foreign) {
    throw new HermeticEnvError(foreign);
  }
}

/**
 * The A3-R3 injected-clock env var (OPR.0.5.1.1 items 6-8). The compaction-restore
 * bridge — a GENERAL production hook (real seats, real compactions) — reads it for a
 * deterministic timestamp, falling back to `new Date()` when ABSENT (absence = the
 * production state). A PRESENT clock var in a REAL seat silently FREEZES production
 * compaction-asset stamps: the temporal edition of the silent-retarget class this
 * slice's env-discipline exists to kill. So the hermetic guard hard-refuses an
 * ambient clock var it did NOT set itself (belt); the scaffold sets it ONLY via
 * `injectClockNow`. Named with TEST semantics on purpose — a `TEST` var visible in
 * production reads as obviously wrong.
 */
export const TEST_CLOCK_ENV_VARS = ["OPENRIG_TEST_CLOCK_NOW"] as const;

export type TestClockEnvVar = (typeof TEST_CLOCK_ENV_VARS)[number];

/** A detected ambient injected-clock var: the offending var name and its value. */
export interface AmbientClockHazard {
  name: TestClockEnvVar;
  value: string;
}

/** Hard-refusal error thrown when the ambient env carries an injected-clock var. */
export class AmbientClockHazardError extends Error {
  readonly hazard: AmbientClockHazard;
  constructor(hazard: AmbientClockHazard) {
    super(
      `hermetic env refused: ambient injected-clock ${hazard.name}=${hazard.value} is present — ` +
        `this var freezes compaction-asset timestamps and must NEVER leak into a real seat ` +
        `(temporal silent-retarget). The scaffold sets it only via injectClockNow; a pre-existing ` +
        `value is a leak. Fail-closed; zero traffic sent. Unset ${hazard.name}.`,
    );
    this.name = "AmbientClockHazardError";
    this.hazard = hazard;
  }
}

/**
 * Inspect an environment for an inherited injected-clock var. Returns the first
 * non-empty match, or null when clean. Empty (`OPENRIG_TEST_CLOCK_NOW=`) is absent.
 * Pure and synchronous — no network, no side effects.
 */
export function detectAmbientClockHazard(env: EnvLike = process.env): AmbientClockHazard | null {
  for (const name of TEST_CLOCK_ENV_VARS) {
    const value = env[name];
    if (typeof value === "string" && value.length > 0) {
      return { name, value };
    }
  }
  return null;
}

/**
 * FAIL-CLOSED assertion: throw AmbientClockHazardError if the environment already
 * carries an injected-clock var. The scaffold sets the clock ONLY via injectClockNow,
 * so a pre-existing value is a leak that would freeze production stamps. Sends ZERO
 * traffic.
 */
export function assertNoAmbientClock(env: EnvLike = process.env): void {
  const hazard = detectAmbientClockHazard(env);
  if (hazard) {
    throw new AmbientClockHazardError(hazard);
  }
}

/**
 * The tmux ATTACHMENT var (D5). A scenario `up` stands up REAL tmux seats; if the
 * scaffold does not own the server dir, those seats land on the OPERATOR's tmux
 * server — a live fleet-safety hazard (a kill-server from a seat reaps the whole
 * fleet, and a stray seat pollutes the operator's session list). `TMUX` present
 * means this process is INSIDE a tmux client: spawned children would inherit that
 * attachment and act on a server the helper did not create, which is the tmux
 * edition of the silent-retarget class. Its own hazard category so the refusal
 * message is accurate — distinct from a daemon target and from a clock leak.
 *
 * TMUX_TMPDIR is deliberately NOT a refusal trigger: it names a compatibility
 * directory rather than an active attachment. The scaffold replaces it and uses
 * an explicit private socket as the server identity.
 */
export const TMUX_ATTACHMENT_ENV_VARS = ["TMUX"] as const;

export type TmuxAttachmentEnvVar = (typeof TMUX_ATTACHMENT_ENV_VARS)[number];

/** A detected ambient tmux attachment: the offending var name and its value. */
export interface AmbientTmuxHazard {
  name: TmuxAttachmentEnvVar;
  value: string;
}

/** Hard-refusal error thrown when the ambient env is attached to a tmux server. */
export class AmbientTmuxHazardError extends Error {
  readonly hazard: AmbientTmuxHazard;
  constructor(hazard: AmbientTmuxHazard) {
    super(
      `hermetic env refused: ambient tmux attachment ${hazard.name}=${hazard.value} is present — ` +
        `scenario seats would land on a tmux SERVER the helper did not create (the operator's/fleet ` +
        `server), where a stray kill-server reaps live seats. The scaffold uses its own explicit ` +
        `private socket; an inherited attachment is a leak. Fail-closed; zero traffic sent, no ` +
        `scaffold created. Unset ${hazard.name} (run outside tmux, or via env -u ${hazard.name}).`,
    );
    this.name = "AmbientTmuxHazardError";
    this.hazard = hazard;
  }
}

/**
 * Inspect an environment for an inherited tmux attachment. Returns the first
 * non-empty match, or null when clean. Empty (`TMUX=`) is absent. Pure and
 * synchronous — no network, no side effects.
 */
export function detectAmbientTmuxHazard(env: EnvLike = process.env): AmbientTmuxHazard | null {
  for (const name of TMUX_ATTACHMENT_ENV_VARS) {
    const value = env[name];
    if (typeof value === "string" && value.length > 0) {
      return { name, value };
    }
  }
  return null;
}

/**
 * FAIL-CLOSED assertion: throw AmbientTmuxHazardError if the environment carries a
 * tmux attachment. Call before any scaffold/process side effect — scenario seats
 * must only ever reach a server the scaffold owns. Sends ZERO traffic.
 */
export function assertNoAmbientTmux(env: EnvLike = process.env): void {
  const hazard = detectAmbientTmuxHazard(env);
  if (hazard) {
    throw new AmbientTmuxHazardError(hazard);
  }
}

/** A per-run hermetic scaffold: scratch dirs + a clean child-process env + teardown. */
export interface HermeticScaffold {
  /** The scaffold root (a fresh temp dir); everything lives INSIDE it. */
  root: string;
  /** Scratch HOME (no real settings/policy/trust bleed in or out). */
  home: string;
  /** Scratch OPENRIG_HOME (operator state, incl. the host-selection config.json disk half). */
  openrigHome: string;
  /** Scratch state dir (the scenario-local daemon's db lives here). */
  stateDir: string;
  /**
   * A scaffold-owned compatibility directory exported as TMUX_TMPDIR. The
   * explicit tmuxSocketPath below is the server identity; this directory is not.
   */
  tmuxTmpDir: string;
  /** Explicit private tmux socket used by every scaffold child invocation. */
  tmuxSocketPath: string;
  /**
   * The environment for running the REAL tmux against `tmuxSocketPath` (the scaffold env with its original PATH, not the
   * `-S`-adding wrapper): what a verified stop of the scaffold's tmux server uses.
   */
  tmuxEnv: NodeJS.ProcessEnv;
  /**
   * A CLEAN environment for child processes (the scenario-local daemon + `rig`
   * CLI invocations): the caller's env with daemon-target + credential vars
   * scrubbed and the scratch paths set. A distinct object — never the caller's
   * env nor `process.env`.
   */
  env: Record<string, string | undefined>;
  /**
   * The scaffold's PRIVATE herdr-core, or null until `startHcCore()` is called. The seat host is `hc`: a daemon the scaffold
   * spawns must reach a core of the scaffold's own, never the host's default one (the one Jim's app shows).
   */
  readonly hcCore: HcScratch | null;
  /**
   * Start the scaffold's private core (helpers/hc-scratch.ts) and point `env` at it: `HC_SESSION` and the two XDG paths that
   * locate its socket (`XDG_RUNTIME_DIR` on Linux, `XDG_STATE_HOME` on macOS). Idempotent. FAIL-CLOSED: it refuses an ambient
   * `HC_SOCKET`, and throws (stopping the core it started) unless `resolveHcSocket(env)` is exactly the private core's
   * socket, so a daemon spawned with this env cannot reach any other core. `OPENRIG_HC_NO_START_CORE=1` is set: the core is
   * already up, and a daemon that finds it gone (a teardown stopping it, a test killing it) must not start another one with
   * this env, which nothing would stop. A test that relies on the daemon starting the core passes `daemonMayStartCore`.
   * `cleanup()` stops the core and verifies it gone, before the root is removed.
   */
  startHcCore(options?: { daemonMayStartCore?: boolean }): HcScratch;
  /**
   * Stop the scaffold's own tmux server (the scenario daemon starts one on `tmuxSocketPath`) and VERIFY it is gone, then
   * remove the scaffold root. Idempotent. Throws, keeping the root, when the server cannot be verified stopped.
   */
  cleanup(): void;
}

export interface PrepareHermeticEnvOptions {
  /** Base environment to derive the clean child env from. Defaults to process.env. */
  baseEnv?: EnvLike | undefined;
  /**
   * The A3-R3 injected clock. When set, the scaffold's child env carries
   * OPENRIG_TEST_CLOCK_NOW = this value (an ISO timestamp) so the compaction bridge
   * stamps deterministically; when omitted, the var stays UNSET and the bridge falls
   * back to real-time `new Date()` (production behavior). This is the ONLY sanctioned
   * way the var is set — a pre-existing one in baseEnv is refused as a leak.
   */
  injectClockNow?: string;
  /**
   * workspaces-o9o.66: names handed to the scenario's daemon, CLI, TUI and seats ON PURPOSE (a configuration a test checks reaches
   * a seat, the real-Codex opt-in's CODEX_HOME). The base env gives only its allow-listed names; these are added after them, and
   * the scaffold's own scratch paths still win. A name that routes state or picks a server (daemon-entrypoint.ts stateRoutingName:
   * HOME, XDG_*, TMUX*, HC_*, OPENRIG_*, RIGGED_*) is refused; CODEX_HOME and CLAUDE_CONFIG_DIR are allowed.
   */
  childEnv?: Record<string, string | undefined>;
  /**
   * Test seam: override the per-command timeout / grace used by `cleanup()` when stopping the scaffold's own tmux server.
   * Defaults to `{ commandTimeoutMs: 10_000, graceMs: 5_000 }`.
   */
  tmuxStopOptions?: { commandTimeoutMs?: number; graceMs?: number };
}

/** The routing names childEnv may still carry: a harness's configuration home, which a test or the real-Codex opt-in supplies on
 *  purpose (CODEX_HOME holds its auth). */
const CHILD_ENV_CONFIG_HOMES: readonly string[] = ["CODEX_HOME", "CLAUDE_CONFIG_DIR"];

/**
 * Build a per-run hermetic scaffold. FAILS CLOSED FIRST: if the base env points at
 * a foreign daemon target, throws HermeticEnvError before creating any scaffold
 * (zero traffic, zero filesystem side effects). Otherwise creates scratch
 * HOME/OPENRIG_HOME/state dirs and returns a CLEAN child-process env with the
 * daemon-target + credential vars scrubbed and the scratch paths set.
 *
 * Does NOT mutate the caller's env object or process.env — the runner process
 * stays as it is; only spawned children receive the scrubbed scratch env. State
 * lives INSIDE the scaffold (the hermeticity lesson).
 *
 * The scratch OPENRIG_HOME covers the DISK half of the host-selection leak vector
 * (~/.openrig/config.json); the fail-closed guard covers the ENV half
 * (OPENRIG_HOST_SELECTED). Together the scaffold cannot silently retarget.
 */
export function prepareHermeticEnv(opts: PrepareHermeticEnvOptions = {}): HermeticScaffold {
  const baseEnv = opts.baseEnv ?? process.env;

  // Fail-closed BEFORE any filesystem side effect: a foreign daemon target OR a
  // leaked injected-clock var (temporal silent-retarget) both hard-refuse here.
  assertNoForeignDaemon(baseEnv);
  assertNoAmbientClock(baseEnv);
  // D5: an inherited tmux ATTACHMENT would put real scenario seats on the
  // operator's server. Refuse before any filesystem effect, like the others.
  assertNoAmbientTmux(baseEnv);
  // childEnv may carry a harness's configuration home on purpose, never a name that routes state or picks a server (the same rule
  // daemon-entrypoint.ts applies to its opts.env): the scaffold's own paths, private core and tmux socket are its only ones.
  const routedChildEnv = Object.keys(opts.childEnv ?? {}).filter((name) => stateRoutingName(name) && !CHILD_ENV_CONFIG_HOMES.includes(name)).sort();
  if (routedChildEnv.length > 0) {
    throw new Error(`hermetic env refused: childEnv may not name ${routedChildEnv.join(", ")} (it routes state or picks a server; the scaffold's own are used)`);
  }

  const root = mkdtempSync(join(tmpdir(), "openrig-scenario-"));
  const home = join(root, "home");
  const openrigHome = join(root, "openrig-home");
  const stateDir = join(root, "state");
  // Keep both compatibility and explicit socket paths below sun_path's cap.
  const tmuxTmpDir = join(root, "tx");
  const tmuxSocketPath = join(root, "tmux.sock");
  const tmuxWrapperDir = join(root, "bin");
  const tmuxWrapperPath = join(tmuxWrapperDir, "tmux");
  // Setup that fails half-way removes what it made: nothing has started yet, so the directory is all there is.
  const removeRootOnFailure = (step: () => void) => {
    try { step(); } catch (error) { rmSync(root, { recursive: true, force: true }); throw error; }
  };
  removeRootOnFailure(() => {
    for (const dir of [home, openrigHome, stateDir, tmuxTmpDir, tmuxWrapperDir]) {
      mkdirSync(dir, { recursive: true });
    }
  });

  // Test-only command seam: every child `tmux` call gets one explicit private
  // socket. TMUX_TMPDIR remains for compatibility, but is never the selector.
  // workspaces-o9o.77: without a seat's PATH head (its git worktree shim, its own rig).
  const originalPath = withoutSeatPath(baseEnv["PATH"] ?? process.env["PATH"] ?? "") ?? "";
  removeRootOnFailure(() => { writeFileSync(
    tmuxWrapperPath,
    `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const socketPath = ${JSON.stringify(tmuxSocketPath)};
const originalPath = ${JSON.stringify(originalPath)};
const env = { ...process.env, PATH: originalPath };
const result = spawnSync("tmux", ["-S", socketPath, "-f", "/dev/null", ...process.argv.slice(2)], { env, stdio: "inherit" });
if (result.error) {
  console.error(result.error.message);
  process.exit(127);
}
process.exit(result.status ?? 1);
`,
    { mode: 0o755 },
  ); });

  // Clean child env (workspaces-o9o.66): the allow-listed names of the base (PATH, TERM, locale, TZ, TMPDIR, USER, LOGNAME:
  // daemon-entrypoint.ts inheritedTestEnv), then the scratch paths below. It was a copy with a deny-list removed (the daemon
  // target, credentials, the clock, HC_*, XDG_RUNTIME_DIR), which let every other name a seat carries through: where its
  // transcripts are written, its shared-docs tree, database, skills and workspace roots, CODEX_HOME, CLAUDE_CONFIG_DIR. Those
  // and a selector a later release adds are now withheld by construction. The refusals above still fail closed first; the
  // scaffold's own hc selectors come from `startHcCore()` and its clock only from injectClockNow.
  const env: Record<string, string | undefined> = { ...inheritedTestEnv(baseEnv), ...opts.childEnv };
  env["HOME"] = home;
  // Host-neutral shell: a login shell of zsh with no startup files in the scratch HOME runs
  // the zsh-newuser-install wizard, which eats the first keystroke typed into a seat pane
  // (the stub runner never reports ready). Never inherit the operator's SHELL.
  env["SHELL"] = "/bin/bash";
  // Ubuntu's /etc/bash.bashrc prints a sudo hint on stdout of interactive bash for a
  // sudo-group user whose HOME has no .hushlogin; seat panes run `bash -i`.
  removeRootOnFailure(() => { writeFileSync(join(home, ".hushlogin"), ""); });
  env["XDG_CONFIG_HOME"] = join(home, ".config");
  env["XDG_STATE_HOME"] = join(home, ".local", "state");
  env["XDG_DATA_HOME"] = join(home, ".local", "share");
  env["XDG_CACHE_HOME"] = join(home, ".cache");
  env["OPENRIG_HOME"] = openrigHome;
  // D5 compatibility half: replace inherited TMUX_TMPDIR. The wrapper's explicit
  // -S socket is the identity-bearing half, so a missing directory cannot make a
  // later invocation fall back to the operator's default server.
  env["TMUX_TMPDIR"] = tmuxTmpDir;
  env["PATH"] = `${tmuxWrapperDir}${delimiter}${originalPath}`;
  // Forced-local: never resolve/attach the shared fleet kernel.
  env["OPENRIG_NO_KERNEL"] = "1";
  // workspaces-xuy: a scenario daemon is a subprocess, outside the P37 fetch guard, so its plugin auto-fetch would be a real
  // request to GitHub. Set after the inherited env was copied, so an inherited value has no say.
  env["OPENRIG_NO_PLUGIN_FETCH"] = "1";
  // workspaces-goc1 (F3): a scenario daemon must not exercise host-wide kill authority over the test host.
  env["OPENRIG_HOST_MEMORY_WATCH_KILL"] = "0";
  // OF-232: a scenario daemon binds loopback only. With no pin the daemon takes its DEFAULT plan, the host's own Tailscale address,
  // which made every scenario daemon reachable on the tailnet and gave it an address to collide on. workspaces-06u5 (D2): the pin is the
  // loopback test listener, OPENRIG_TEST_LISTENER=loopback, which the daemon honours only off the default home (this scaffold's home is
  // private). Set here, after the inherited env was copied, so an ambient value has no say; an inherited OPENRIG_BIND_HOST is removed
  // (both set refuses start). The CLI passes the env through to the daemon it starts (daemon-lifecycle.ts buildDaemonEnv).
  delete env["OPENRIG_BIND_HOST"];
  env["OPENRIG_TEST_LISTENER"] = "loopback";
  // A3-R3 injected clock: the ONLY sanctioned way OPENRIG_TEST_CLOCK_NOW is set —
  // the scaffold's own value, never an inherited one. Omitted => unset => the bridge
  // stamps real-time (production behavior).
  if (opts.injectClockNow !== undefined) {
    env["OPENRIG_TEST_CLOCK_NOW"] = opts.injectClockNow;
  }

  // A worker that is killed or times out never reaches cleanup(): a watchdog armed now stops the scaffold's tmux server (and,
  // on Linux, every process carrying this scaffold's private OPENRIG_HOME) once this process dies. cleanup() disarms it only
  // after the server is verified stopped and the root removed.
  // Arming is a setup step too: a throw while arming removes the root like any other.
  let reaper: { disarm: () => void } = { disarm: () => { return; } };
  removeRootOnFailure(() => {
    reaper = reapWhenOwnerDies({
      tmuxSockets: [tmuxSocketPath], environ: hasProcFs() ? [`OPENRIG_HOME=${openrigHome}`] : [], label: "hermetic-scaffold",
    });
  });
  const tmuxEnv: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) if (value !== undefined) tmuxEnv[name] = value;
  tmuxEnv["PATH"] = originalPath;
  let hcCore: HcScratch | null = null;
  const startHcCore = (options: { daemonMayStartCore?: boolean } = {}): HcScratch => {
    if (hcCore) return hcCore;
    // Refuses an ambient HC_SOCKET before anything is created; the core's own env is BUILT (PATH only from the caller).
    const core = startHcScratch({ baseEnv });
    try {
      env["HC_SESSION"] = core.env["HC_SESSION"];
      env["XDG_RUNTIME_DIR"] = core.env["XDG_RUNTIME_DIR"];
      env["XDG_STATE_HOME"] = core.env["XDG_STATE_HOME"];
      if (options.daemonMayStartCore) delete env["OPENRIG_HC_NO_START_CORE"]; else env["OPENRIG_HC_NO_START_CORE"] = "1";
      const resolved = resolveHcSocket(env, home);
      if (resolved !== core.socketPath) {
        throw new Error(`hermetic env refused: the daemon env resolves the hc socket to ${resolved}, not the private core's ${core.socketPath}`);
      }
    } catch (error) {
      delete env["HC_SESSION"]; delete env["XDG_RUNTIME_DIR"]; delete env["OPENRIG_HC_NO_START_CORE"];
      env["XDG_STATE_HOME"] = join(home, ".local", "state");
      try { core.cleanup(); } catch { /* the original refusal is the one to report; the core's guard stays armed if it could not verify */ }
      throw error;
    }
    hcCore = core;
    return core;
  };
  const cleanup = () => {
    // The core goes first and is verified gone (it throws, keeping this root and its own, when it cannot be): seats are
    // processes of the core, and the daemon that owned them is stopped by its helper before this runs.
    if (hcCore) hcCore.cleanup();
    if (!existsSync(root)) { reaper.disarm(); return; }
    // The server the scaffold's daemon started here (its empty `tmux -D` at boot, then the seats) is stopped and VERIFIED
    // gone before the socket's directory goes; a failed `list-sessions` once read as "no server" deleted the directory
    // under a live server. A server that cannot be verified stopped throws and keeps the root.
    const tmuxStop = {
      commandTimeoutMs: opts.tmuxStopOptions?.commandTimeoutMs ?? 10_000,
      graceMs: opts.tmuxStopOptions?.graceMs ?? 5_000,
    };
    if (existsSync(tmuxSocketPath)) stopOwnedTmuxServerSync(tmuxSocketPath, tmuxEnv, tmuxStop);
    rmSync(root, { recursive: true, force: true });
    reaper.disarm();
  };

  return {
    root,
    home,
    openrigHome,
    stateDir,
    tmuxTmpDir,
    tmuxSocketPath,
    tmuxEnv,
    env,
    get hcCore() { return hcCore; },
    startHcCore,
    cleanup,
  };
}
