import path from "node:path";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import type { ChildProcess } from "node:child_process";
import { connectionErrorCode, DaemonClient, formatDaemonHostForUrl } from "./client.js";
import type { DaemonBindMode } from "./daemon-listening.js";
import { ownDaemonEndpoint, type DaemonEndpoint, type OwnDaemonEndpointInput } from "./own-daemon-endpoint.js";
import { blockedConnectionGuidance, isBlockedConnectionCode } from "./daemon-reachability.js";
import type { DaemonStartLock } from "./daemon-start-lock.js";
import { rebaseRelativePath, rebaseRelativePathEnv } from "@openrig/daemon/daemon-path-env";
import { isLoopbackAddress } from "@openrig/daemon/loopback-address";
import { DAEMON_STOP_WAIT_MS, DAEMON_SHUTDOWN_RECEIPT, type DaemonShutdownReceipt } from "@openrig/daemon/daemon-shutdown";
import { DAEMON_NOT_STARTED_DATABASE } from "@openrig/daemon/database-ownership";
import { displayHostUrl, redactHostUrlInText } from "@openrig/daemon/host-url-display";
import { boundedHealthBody, healthzAnswerOf } from "@openrig/daemon/healthz-answer";
import { homeBindRefusal, isLoopbackDaemonUrl, NO_HOME_BIND_ACTION, NO_HOME_DAEMON_ACTION, NO_HOME_DAEMON_URL, resolveHomeDaemon } from "./home-daemon-address.js";
import { readLocalOrigin } from "./local-origin.js";
import {
  formatHumanRefusal,
  GuidedHealthRefusalError,
  printHumanHealthRefusal,
  refusalHintLine,
  reportGuidedHealthRefusal,
  reportGuidedHealthRefusalError,
} from "./daemon-refusal.js";

import { STARTUP_CEILING_MS, STARTUP_HEALTHZ_PROBE_TIMEOUT_MS } from "./daemon-startup-budgets.js";

export { GuidedHealthRefusalError, reportGuidedHealthRefusal, reportGuidedHealthRefusalError, STARTUP_CEILING_MS, STARTUP_HEALTHZ_PROBE_TIMEOUT_MS };
import { daemonStartRefusal, seatDaemonControlRefusal } from "./seat-daemon-guard.js";
import { OPENRIG_HOME, LEGACY_RIGGED_HOME, getCompatibleOpenRigPath, readOpenRigEnv } from "./openrig-compat.js";
import { TRANSCRIPTS_FOLDER } from "@openrig/daemon/local-reading";
import {
  ensureDefaultWorkspace,
  ensureOpenRigInstance,
  formatInstanceInitializationConflicts,
  nodeInstancePrivacy,
  prepareInstanceHome,
  type InitializationFsOps,
  type InitWorkspaceResult,
  type ManagedPathKind,
} from "@openrig/daemon/instance-initialization";

export interface DaemonState {
  pid: number;
  port: number;
  host?: string;
  db: string;
  startedAt: string;
  launchCwd?: string;
  resolvedDb?: string;
  transcriptsRoot?: string;
}

/**
 * OPR.0.4.3.21 — event-loop wedge evidence read from the enriched `/healthz`
 * body. Present only when the daemon actually answered healthz with a monitor
 * wired; absent when healthz timed out (a wedged loop can't respond — the
 * evidence in that case is `reason: "unresponsive"`).
 */
export interface DaemonEventLoopEvidence {
  lagMeanMs: number;
  lagP99Ms: number;
  utilization: number;
  lastTickAgeMs: number;
  healthy: boolean;
}

/** workspaces-d3a7 — applied database schema version read from `/healthz`. */
export interface DaemonSchemaEvidence {
  version: string | null;
  appliedCount: number;
}

export interface DaemonStatus {
  /** RULING 1ae863d2 — C3 3-state semantics (canonical: daemon crash-cart-detect.ts, kept in
   *  lockstep): "stopped" requires POSITIVE evidence (connection refused); a probe TIMEOUT or
   *  other non-refusal failure is "unverified" — never a down assertion. */
  state: "running" | "stopped" | "stale" | "unverified";
  /** Home-resolution honesty: set when the resolved home lacks daemon state but a live sibling
   *  home (or a HOME-MOVED marker) exists — callers name BOTH paths, never assert down. */
  siblingHint?: { resolvedHome: string; siblingHome: string };
  port?: number;
  host?: string;
  pid?: number;
  healthy?: boolean;
  /** Guided refusal returned by a health probe, for the calling command. */
  healthRefusal?: Record<string, unknown>;
  /**
   * OPR.0.4.3.21 — why an alive+listening daemon is unhealthy. "unresponsive"
   * = the process is up but `/healthz` timed out (the honest wedged-loop
   * signal); "event-loop-starved" = healthz answered but the loop-lag /
   * last-tick evidence crossed the threshold. Absent when healthy.
   */
  reason?: "unresponsive" | "event-loop-starved" | undefined;
  /** OPR.0.4.3.21 — event-loop evidence when healthz answered with a monitor. */
  eventLoop?: DaemonEventLoopEvidence | undefined;
  /** workspaces-d3a7 — applied database schema version when healthz reports it. */
  schema?: DaemonSchemaEvidence;
  /** #275 — the OS code behind a failed health probe (e.g. EPERM when a sandbox blocked it). */
  probeErrorCode?: string;
  /** workspaces-o9o.181: why a non-default OPENRIG_HOME resolved no daemon (state "stopped"; nothing was probed). */
  noHomeDaemon?: string;
  /** workspaces-06u5 F2: what to do about it, when the reason is not a home that names no daemon (a loopback OPENRIG_URL the
   *  tailnet-only daemon does not answer). */
  noHomeDaemonAction?: string;
}

/** "unknown": the process may exist but this shell can neither signal nor inspect it. */
export type ProcessLiveness = "alive" | "dead" | "unknown";

export interface GetDaemonStatusOptions {
  /** Observers may disable cleanup; only a matching clean shutdown permits removal. */
  cleanupStaleState?: boolean | undefined;
}

/** Build the daemon HTTP URL from status: its persisted host and port (see DEFAULT_HOST / DEFAULT_PORT when omitted). */
export function getDaemonUrl(status: DaemonStatus): string {
  return `http://${formatDaemonHostForUrl(status.host ?? DEFAULT_HOST)}:${String(status.port ?? DEFAULT_PORT)}`;
}

/**
 * OPR.0.3.3.04.2 (AC-4): the ONE shared honest daemon-not-running error for the
 * daemon-dependent journey verbs (bootstrap / discover / workspace / workflow).
 * Mirrors the repo's 3-part fact / consequence / action convention
 * (commands/archive.ts, commands/queue.ts) so the daemon-dependency UX is
 * consistent across the new-operator journey instead of four divergent bare
 * dead-ends. Bounded to the daemon-not-running path - NOT a general
 * error-framework (that would be its own slice).
 */
export interface DaemonNotRunningError {
  fact: string;
  consequence: string;
  action: string;
  /** The OS code behind the failed probe, when known. */
  causeCode?: string;
}

export function daemonNotRunningError(): DaemonNotRunningError {
  return {
    fact: "Daemon not running.",
    consequence: "This command needs a running daemon.",
    action: "Run 'rig up' (it auto-starts the daemon), or 'rig daemon start'.",
  };
}

/**
 * Print the shared daemon-not-running error and set a failing exit code. Pass
 * `{ json: true }` for the agent-facing `{ error: { fact, consequence, action } }`
 * envelope (matching commands/queue.ts JSON output).
 */

/** B8-1b (shape 73ee4b25) — the epistemic-matched guard message: language derives from
 *  what the probe KNOWS. UNVERIFIED/unhealthy = "did not respond" (down ≠ busy);
 *  stopped/stale = the plain not-running truth. Pure so every surface shares it. */
export function statusGuardMessage(status: DaemonStatus): DaemonNotRunningError {
  if (status.noHomeDaemon && status.noHomeDaemonAction) {
    return { fact: status.noHomeDaemon, consequence: "Nothing was sent: this command needs a daemon.", action: status.noHomeDaemonAction };
  }
  if (status.noHomeDaemon) {
    return { fact: status.noHomeDaemon, consequence: "Nothing was sent: this command needs a daemon, and this home names none.", action: NO_HOME_DAEMON_ACTION };
  }
  if (status.state === "stopped" || status.state === "stale") {
    return daemonNotRunningError();
  }
  const causeCode = status.probeErrorCode ? { causeCode: status.probeErrorCode } : {};
  if (isBlockedConnectionCode(status.probeErrorCode)) {
    const blocked = blockedConnectionGuidance(status.probeErrorCode);
    return {
      fact: `Daemon could not be checked: the health probe was blocked (${status.probeErrorCode}).`,
      consequence: `This command needs a responsive daemon. ${blocked.consequence}`,
      action: blocked.action,
      ...causeCode,
    };
  }
  // unverified, or running-but-unhealthy: we do NOT know it is down.
  return {
    fact: "Daemon did not respond — it may be busy or stopped (state not confirmed).",
    consequence: "This command needs a responsive daemon; the outcome of proceeding would be indeterminate.",
    action: "Re-check with 'rig daemon status'. If it is confirmed stopped, run 'rig up' or 'rig daemon start'.",
    ...causeCode,
  };
}

/** B8-1b — THE precheck chokepoint: returns true when the daemon is running+healthy;
 *  otherwise prints the epistemic-matched 3-part (+ the wrong-home sibling hint when
 *  present), sets exit 1, returns false. Replaces the ~55 hand-rolled verbatim guards. */
export function daemonStatusGuard(status: DaemonStatus, opts?: { json?: boolean }): boolean {
  if (status.state === "running" && status.healthy !== false) return true;
  if (reportGuidedHealthRefusal(status, opts?.json)) {
    return false;
  }
  if (!opts?.json && printHumanHealthRefusal(status)) {
    if (status.siblingHint) {
      console.error(`  note: OPENRIG_HOME may be wrong — resolved ${status.siblingHint.resolvedHome}, live sibling ${status.siblingHint.siblingHome}`);
    }
    return false;
  }
  const err = statusGuardMessage(status);
  if (opts?.json) {
    console.log(JSON.stringify({ error: err }));
  } else {
    console.error(`Error: ${err.fact}`);
    console.error(`  ${err.consequence}`);
    console.error(`  ${err.action}`);
  }
  if (status.siblingHint) {
    console.error(`  note: OPENRIG_HOME may be wrong — resolved ${status.siblingHint.resolvedHome}, live sibling ${status.siblingHint.siblingHome}`);
  }
  process.exitCode = 1;
  return false;
}

export function printDaemonNotRunning(opts?: { json?: boolean }): void {
  const err = daemonNotRunningError();
  if (opts?.json) {
    console.log(JSON.stringify({ error: err }));
  } else {
    console.error(`Error: ${err.fact}`);
    console.error(`  ${err.consequence}`);
    console.error(`  ${err.action}`);
  }
  process.exitCode = 1;
}

export interface StartOptions {
  /** Refuse fallback if preflight observed a loaded supervisor which disappeared. */
  requireSupervisor?: boolean;
  /** Explicit one-shot flags to check against a loaded supervisor job. */
  supervisorOverrides?: { port?: number; host?: string; db?: string; skipKernelBoot?: boolean };
  /** Retain and observe the child for a platform supervisor; absent keeps the detached start path. */
  superviseChild?: ((child: ChildProcess) => void) | undefined;
  port?: number;
  /** workspaces-o9o.181: the port came from an explicit --port, not from the configuration (or its built-in default). */
  portExplicit?: boolean;
  host?: string | undefined;
  db?: string;
  transcriptsEnabled?: boolean;
  transcriptsPath?: string;
  /** When set, daemon startup idempotently ensures the default workspace exists. */
  workspaceRoot?: string;
  contextRoot?: string;
  skillsRoot?: string;
  topologyRoot?: string;
  // V1 pre-release CLI/daemon Item 1 — capture-pane rotation tunables.
  // Threaded through to the daemon process env so the rotation hook
  // picks up file-stored ConfigStore values, not just shell env.
  transcriptsLines?: number;
  transcriptsPollIntervalSeconds?: number;
  // V0.3.1 slice 05 kernel-rig-as-default — when true, daemon startup
  // skips the kernel auto-boot path (kernel rig is not materialized).
  // Exposed at the CLI as `rig daemon start --no-kernel`; projected
  // into the daemon process env as OPENRIG_NO_KERNEL.
  skipKernelBoot?: boolean;
}

/** Minimal health-probe response shape shared by realDeps() and unit test fakes. */
export interface HealthProbeResponse {
  ok: boolean;
  status?: number | undefined;
  body?: Response["body"];
  text?: () => Promise<string>;
  json?: () => Promise<unknown>;
  cancel?: () => void;
}

export interface LifecycleDeps {
  /** Read the loaded job for preflight; absent when no platform supervisor is installed. */
  readLoadedSupervisorJob?: () => { options: { port: number; host?: string | undefined } } | undefined;
  /** Start via an installed platform supervisor, or return null when none is installed. */
  startViaSupervisor?: (options: StartOptions) => Promise<DaemonState | null>;
  /** Required by startDaemon; read-only lifecycle consumers need no launch capability. */
  acquireStartLock?: () => DaemonStartLock;
  spawn: (cmd: string, args: string[], opts: {
    env: Record<string, string>;
    stdio: unknown;
    detached: boolean;
    /** OF-31: never inherit the caller's cwd; it may be deleted under the daemon. */
    cwd: string;
  }) => ChildProcess;
  // OPR.0.4.3.21 — optional body/text/json lets getDaemonStatus read the enriched
  // /healthz body (event-loop evidence and guided refusals). Optional so existing
  // mocks that return `{ ok }` are unchanged; production (realDeps) supplies them.
  fetch: (url: string) => Promise<HealthProbeResponse>;
  /** Only for the child just spawned under the start lock and its reported listeners. */
  fetchOwnedStartup?: (url: string) => Promise<{ ok: boolean; json?: () => Promise<unknown> }>;
  /** Unauthenticated reachability for a non-loopback listener, after loopback proved the child's identity. */
  fetchListenerHealth: (url: string) => Promise<{ ok: boolean }>;
  /** Exclusive bind check used only after a no-state health probe times out. */
  isPortOccupied?: ((host: string, port: number) => Promise<boolean>) | undefined;
  /** workspaces-06u5: where this home's daemon will listen (production: ownDaemonEndpoint, the daemon's own bind rule). */
  ownDaemonEndpoint?: (input: OwnDaemonEndpointInput) => DaemonEndpoint;
  kill: (pid: number, signal: string) => boolean;
  readFile: (path: string) => string | null;
  /** workspaces-o9o.160: daemon.json under the credential rule (production: realDeps). Optional so existing mocks keep their
   *  readFile fake; absent = readFile. */
  readStateFile?: (path: string) => string | null;
  fileSize?: (path: string) => number;
  readFileFrom?: (path: string, offset: number) => string | null;
  writeFile: (path: string, content: string) => void;
  removeFile: (path: string) => void;
  exists: (path: string) => boolean;
  mkdirp: (path: string) => void;
  /** Exact production path typing for additive initialization. Tests that do
   * not exercise collisions may omit it and use the legacy exists seam. */
  pathKind?: ((path: string) => ManagedPathKind) | undefined;
  openForAppend: (path: string) => number;
  closeFile?: (fd: number) => void;
  isProcessAlive: (pid: number) => boolean;
  /** #275 — three-state liveness for status reads (production: realDeps). Optional so existing
   *  mocks keep the boolean rule; absent = derived from isProcessAlive. */
  processLiveness?: (pid: number) => ProcessLiveness;
  // OPR.0.4.2.1 — optional injectable delay for the status-probe bounded settle/retry, and for
  // the pause between startDaemon's /healthz polls. Defaults to a real setTimeout in production
  // (realDeps supplies none); tests pass a no-op to stay fast. Optional so existing deps / mocks /
  // callers are untouched.
  sleep?: (ms: number) => Promise<void>;
  /** Monotonic time for the startup deadline; injectable for lifecycle tests. */
  startupNow?: () => number;
  // RULING 1ae863d2 — optional home-resolution honesty deps (optional so existing
  // mocks/callers are untouched): homeDir overrides the module-load OPENRIG_DIR for
  // the sibling-home scan; listDir lists a directory (production: fs.readdirSync).
  homeDir?: string;
  listDir?: (path: string) => string[];
}

export const OPENRIG_DIR: string = OPENRIG_HOME;
export const RIGGED_DIR: string = OPENRIG_DIR;
export const STATE_FILE: string = path.join(OPENRIG_DIR, "daemon.json");
export const LOG_FILE: string = path.join(OPENRIG_DIR, "daemon.log");
export const LEGACY_STATE_FILE: string = path.join(LEGACY_RIGGED_HOME, "daemon.json");
export const LEGACY_LOG_FILE: string = path.join(LEGACY_RIGGED_HOME, "daemon.log");

// The host of a daemon.json that names none. Every start has recorded its host since 2026-05-11 (f84161289), so only a state file
// written before then lacks one, and the daemon that wrote it listened on loopback. workspaces-06u5: a daemon started since never
// listens there (its state names its tailnet address), so this is the old daemon's address, never a default for a new one.
export const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 7433;
const DEFAULT_DB = "openrig.sqlite";
// Fresh Linux hosts can take longer than a warmed dev machine to load native
// modules, run startup reconciliation, and bind healthz. Keep the retry loop
// bounded, but do not kill a healthy daemon during first-boot slack.
// STARTUP_CEILING_MS (180_000) and STARTUP_HEALTHZ_PROBE_TIMEOUT_MS (5_000) are defined in ./daemon-startup-budgets.ts and re-exported above.
const HEALTHZ_DELAY_MS = 250;
// OPR.0.4.7 slice-05 item-4: the WHOLE status health probe stays within ONE normal
// CLI request window (~5s, matching DaemonClient's timeoutMs) — immediate connection
// errors may retry INSIDE this deadline, but it is NEVER re-allocated per retry. So a
// slow-but-answering /healthz (e.g. 400ms) is OBSERVED rather than falsely reported
// stopped; a genuine connection refusal still fails within the window -> stopped.
const STATUS_PROBE_DEADLINE_MS = 5000;
// OPR.0.4.2.1 — status-probe bounded settle: a single /healthz fetch loses to the post-restart
// listener bind window (process up, not yet accepting). getDaemonStatus retries a HARD-BOUNDED
// number of attempts with a short backoff so the status reflects the ACTUAL /healthz answer. This
// is status-probe-LOCAL (does NOT change start/stop/checkPid timing). Worst-case added latency for
// a genuine-down status check is bounded ((ATTEMPTS-1)*DELAY + per-attempt timeout) — never a hang.
const STATUS_PROBE_MAX_ATTEMPTS = 5;
const STATUS_PROBE_RETRY_DELAY_MS = 200;
// Per-probe /healthz timeout for the SINGLE-SHOT callers that are NOT the status
// settle path or post-spawn startup readiness probes — checkPid classification,
// pre-spawn no-state check, stopDaemon, and fetchSelfHostId.
const HEALTHZ_PROBE_TIMEOUT_MS = 250;

export type WorkspaceScaffoldResult = InitWorkspaceResult;

const INITIALIZATION_FILE_NAMES = new Set(["config.json", "SPEC.md", "project.yaml", "workspace.yaml", ".gitignore"]);

function lifecycleInitializationFs(deps: LifecycleDeps): InitializationFsOps {
  return {
    pathKind: deps.pathKind ?? ((candidate) => {
      if (!deps.exists(candidate)) return "missing";
      return INITIALIZATION_FILE_NAMES.has(path.basename(candidate)) ? "file" : "directory";
    }),
    mkdirp: deps.mkdirp,
    writeFile: deps.writeFile,
  };
}

export function ensureWorkspaceScaffold(root: string, deps: LifecycleDeps): WorkspaceScaffoldResult {
  return ensureDefaultWorkspace({ root, fs: lifecycleInitializationFs(deps) });
}

class HealthProbeTimeoutError extends Error {
  constructor(url: string) {
    super(`healthz probe timed out for ${displayHostUrl(url)}`);
    this.name = "HealthProbeTimeoutError";
  }
}

function summarizeDaemonStartFailure(healthzUrl: string, logContent: string | null): string {
  const generic = `Daemon failed to start: healthz at ${displayHostUrl(healthzUrl)} not responding`;
  const lines = (logContent ?? "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z /, "").trim())
    .filter(Boolean);
  if (lines.length === 0) return generic;

  const recentLines = lines.slice(-20);
  const lastLine = recentLines.at(-1);
  if (lastLine === undefined) return generic;
  const recentBlock = recentLines.join("\n");

  if (/ERR_DLOPEN_FAILED|NODE_MODULE_VERSION|compiled against a different Node\.js version/i.test(recentBlock)) {
    const moduleName = /better[-_]?sqlite3/i.test(recentBlock) ? "better-sqlite3" : "the daemon's native module";
    const detail = recentLines.find((line) => /ERR_DLOPEN_FAILED|NODE_MODULE_VERSION|compiled against a different Node\.js version/i.test(line))
      ?? lastLine;
    return redactHostUrlInText([
      `Daemon failed to start under Node ${process.version} (${process.execPath}).`,
      `${moduleName} could not load because its native binary does not match the active Node runtime.`,
      `Recent daemon log: ${detail}`,
      "Fix: switch back to the Node version used when @openrig/cli was installed, or reinstall @openrig/cli under the current node, then retry `rig daemon start`.",
    ].join(" "), healthzUrl);
  }

  const detail = [...recentLines].reverse().find((line) => /error|ERR_|failed|exception|cannot|disk full/i.test(line))
    ?? lastLine;
  return redactHostUrlInText(`${generic}. Recent daemon log: ${detail}`, healthzUrl);
}

export function resolveCliBaseDir(baseDir: string): string {
  return path.basename(baseDir) === "commands" ? path.resolve(baseDir, "..") : baseDir;
}

/**
 * Pure resolver: prefers monorepo source when present (dev checkout
 * where `packages/daemon/dist` is the source of truth), falls back to
 * the bundled/vendored copy at `packages/cli/daemon` (the npm-install
 * layout).
 *
 * Why this order: in a monorepo dev checkout BOTH paths exist:
 *   - packages/daemon/dist                ← refreshed by
 *                                            `npm run build --workspace
 *                                            @openrig/daemon` (frequent;
 *                                            source of truth)
 *   - packages/cli/daemon/dist            ← refreshed only by
 *                                            `scripts/build-package.sh`
 *                                            (rare; for npm publish)
 *
 * Picking the vendored copy first (the prior order) means devs run a
 * stale daemon through `rig daemon start` whenever they've rebuilt
 * `@openrig/daemon` but haven't rerun `build-package.sh`. That hid the
 * fact that QA on local main 55e01f2e was getting a daemon WITHOUT the
 * shipped slice-09 `/api/rig-mode/*` routes (qitem-20260518054224).
 *
 * In an npm-install layout `packages/daemon/dist` does not exist
 * (only the bundled `packages/cli/daemon` lives next to the cli);
 * the fallback handles that case unchanged.
 */
export function resolveDaemonPath(baseDir: string, exists: (p: string) => boolean): string {
  const cliBaseDir = resolveCliBaseDir(baseDir);
  const monorepo = path.resolve(cliBaseDir, "../../daemon");
  if (exists(path.join(monorepo, "dist/index.js"))) return monorepo;
  const bundled = path.resolve(cliBaseDir, "../daemon");
  if (exists(path.join(bundled, "dist/index.js"))) return bundled;
  // Last-resort: return the monorepo path so callers get a meaningful
  // error rather than crashing on undefined. The caller validates
  // existence elsewhere (doctor / start) and surfaces "daemon dist not
  // found at <path>".
  return monorepo;
}

export function getDaemonPath(): string {
  return resolveDaemonPath(import.meta.dirname, existsSync);
}

function readState(deps: LifecycleDeps): DaemonState | null {
  const stateFile = resolveLifecycleFile(deps, "daemon.json");
  if (!deps.exists(stateFile)) return null;
  const raw = (deps.readStateFile ?? deps.readFile)(stateFile);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as DaemonState;
  } catch {
    // Malformed daemon.json — treat as no state
    console.error("Warning: malformed daemon.json; target identity unavailable");
    return null;
  }
}

function resolveLifecycleFile(deps: LifecycleDeps, filename: "daemon.json" | "daemon.log"): string {
  const primary = filename === "daemon.json" ? STATE_FILE : LOG_FILE;
  if (deps.exists(primary)) return primary;

  const legacy = filename === "daemon.json" ? LEGACY_STATE_FILE : LEGACY_LOG_FILE;
  if (deps.exists(legacy)) return legacy;

  return primary;
}

/** Check if a PID is an OpenRig daemon. Returns:
 *  - "openrig" — healthz responded (ok or not) → this is our daemon
 *  - "not_openrig" — connection refused → PID is alive but not listening on our port
 *  - "unresponsive" — pid is alive but healthz probe timed out
 *  - "dead" — PID not alive */
async function checkPid(state: DaemonState, deps: LifecycleDeps): Promise<"openrig" | "not_openrig" | "unresponsive" | "dead"> {
  if (!deps.isProcessAlive(state.pid)) return "dead";
  const host = state.host ?? DEFAULT_HOST;
  const deadline = Date.now() + HEALTHZ_PROBE_TIMEOUT_MS;
  try {
    const res = await fetchDaemonProbe(deps, `http://${formatDaemonHostForUrl(host)}:${String(state.port)}/healthz`, HEALTHZ_PROBE_TIMEOUT_MS);
    const evidence = await readHealthEvidence(res, deadline);
    if (evidence.healthRefusal !== undefined) {
      const status = typeof res.status === "number" ? res.status : (res.ok ? 200 : 503);
      throw new GuidedHealthRefusalError(evidence.healthRefusal, formatHumanRefusal(evidence.healthRefusal, status));
    }
    // Any non-refusal response (ok or not) means something is listening on our port → OpenRig
    return "openrig";
  } catch (err) {
    if (err instanceof GuidedHealthRefusalError) throw err;
    if (err instanceof HealthProbeTimeoutError) return "unresponsive";
    // Connection refused → PID alive but not our daemon
    return "not_openrig";
  }
}

/**
 * workspaces-o9o.181: this home's configured daemon target, through the one resolver (home-daemon-address.ts), for callers
 * that have already handled an explicit OPENRIG_URL and this home's daemon.json. `none` carries why the home names no daemon;
 * the caller probes nothing then. An unreadable config keeps the default home's built-in fallback, as before.
 */
/** The endpoint a daemon.json records, as a URL. */
function recordedDaemonUrl(state: { host?: string; port: number } | null | undefined): string | undefined {
  return state ? `http://${formatDaemonHostForUrl(state.host ?? DEFAULT_HOST)}:${String(state.port)}` : undefined;
}

/** workspaces-06u5 F2: OPENRIG_URL (or RIGGED_URL) as this home means it, or undefined when unset. A loopback address the
 *  tailnet-only daemon does not answer throws with the cause; nothing has been sent. */
function explicitDaemonUrl(state: { host?: string; port: number } | null | undefined): string | undefined {
  const given = readOpenRigEnv("OPENRIG_URL", "RIGGED_URL");
  if (!given) return undefined;
  const home = resolveHomeDaemon({ explicitUrl: given, recordedUrl: recordedDaemonUrl(state) });
  if (home.kind === "none") throw new Error(`${home.reason} ${home.action ?? NO_HOME_DAEMON_ACTION}`);
  return home.kind === "configured" ? `http://${formatDaemonHostForUrl(home.host)}:${String(home.port)}` : home.url;
}

function resolveConfiguredDaemonTarget(): { host: string; port: number } | { none: string } {
  const home = resolveHomeDaemon({ explicitUrl: "", recordedUrl: undefined });
  if (home.kind === "none") return { none: home.reason };
  if (home.kind === "configured") return { host: home.host, port: home.port };
  return { host: DEFAULT_HOST, port: DEFAULT_PORT }; // unreachable: no explicit or recorded address was passed
}

/**
 * Scrub list: environment variable prefixes and exact names that should NOT
 * be forwarded from the operator shell into the daemon process. These are
 * terminal-emulator, GUI-session, and cmux-session variables that can break
 * adapter initialization when the daemon runs detached.
 */
const ENV_SCRUB_PREFIXES = ["CODEX_", "GHOSTTY_", "XPC_", "__CF"];
// S20 (OPR.0.5.5.20) — the ROUTING-OVERLOADED vars: client/endpoint state a managed
// environment may inject, byte-indistinguishable from operator opt-in. They are ALWAYS
// scrubbed from the daemon env; bind intent crosses ONLY via the dedicated
// OPENRIG_BIND_HOST (exported below when opts.host declares it). THE RULE FOR FUTURE
// PASSTHROUGH EDITS: any env var that doubles as client routing state must join this
// set — routing state silently becoming bind policy is the incident class
// (operator baton qitem-20260827070400: parent lost its Tailscale listener).
const ROUTING_ENV_SCRUB = new Set(["OPENRIG_HOST", "RIGGED_HOST"]);

const ENV_SCRUB_EXACT = new Set([
  "BEADS_ACTOR",
  "CMUX_SOCKET_PATH",
  "CMUX_SURFACE_ID",
  "CMUX_WORKSPACE",
  "COLORTERM",
  "COMMAND_MODE",
  "TERM_PROGRAM",
  "TERM_PROGRAM_VERSION",
  "TERMINFO",
  // workspaces-cn79 (upstream #2737): the hc terminal this command runs in. hc ends every process whose START environment
  // carries that terminal's HC_SCOPE when the terminal closes, so the daemon must never be started with it: closing the
  // terminal would end the daemon (measured on release-7). HC_SESSION and HC_SOCKET only pick the core, and stay. The
  // daemon's own list (HERDR_CORE_TERMINAL_ENV_KEYS, parent-session-env.ts) keeps the same names out of what it starts.
  "HC_SCOPE",
  "HC_TERMINAL_ID",
  "HC_TERMINAL_SOCKET",
]);

function callerCwdOrNull(): string | null {
  try { return process.cwd(); } catch { return null; }
}

export function buildDaemonEnv(
  baseEnv: Record<string, string>,
  opts: {
    port: number;
    /**
     * Operator-explicit bind host. When undefined the CLI is signaling
     * "no operator opt-in" so the daemon's index.ts can fall through to
     * the default bind (since workspaces-06u5: this host's tailnet
     * address). When defined, the daemon takes the explicit-host branch,
     * which accepts only one of this host's tailnet addresses (D1).
     * S20: when undefined, NO env fallback exists — inherited
     * OPENRIG_HOST/RIGGED_HOST are ROUTING state and are scrubbed by
     * ROUTING_ENV_SCRUB (the shell-level-opt-in premise died: injected
     * routing env is byte-indistinguishable from opt-in). The dedicated
     * OPENRIG_BIND_HOST is the only env opt-in and passes through.
     */
    host?: string | undefined;
    db: string;
    transcriptsEnabled?: boolean | undefined;
    transcriptsPath?: string | undefined;
    // V1 pre-release CLI/daemon Item 1 — projected from ConfigStore so
    // the rotation hook honors file-stored values, not just inherited
    // shell env.
    transcriptsLines?: number | undefined;
    transcriptsPollIntervalSeconds?: number | undefined;
    // V0.3.1 slice 05 — projected via OPENRIG_NO_KERNEL env var so
    // the daemon's startup.ts kernel-boot path honors the flag.
    skipKernelBoot?: boolean | undefined;
  },
): Record<string, string> {
  const env: Record<string, string> = {};

  for (const [key, value] of Object.entries(baseEnv)) {
    if (ENV_SCRUB_EXACT.has(key)) continue;
    if (ROUTING_ENV_SCRUB.has(key)) continue; // S20: routing env never crosses (see the set's contract)
    // CODEX_HOME is daemon topology/config-root state. Every other CODEX_*
    // value remains transient runtime/auth/session state and stays scrubbed.
    if (key !== "CODEX_HOME" && ENV_SCRUB_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    env[key] = value;
  }
  // OF-31: the daemon is spawned with cwd=$HOME; inherited relative path env keeps
  // meaning what it meant to the caller, exactly as the daemon's own anchor does.
  const callerCwd = callerCwdOrNull();
  if (callerCwd !== null) rebaseRelativePathEnv(env, callerCwd);

  // Explicit OPENRIG_* overrides — always win over inherited values
  env["OPENRIG_PORT"] = String(opts.port);
  if (opts.host !== undefined) {
    // S20 — DECLARED intent exports the dedicated bind surface plus a COHERENT routing
    // value (seats/consumers route where the daemon actually binds).
    env["OPENRIG_BIND_HOST"] = opts.host;
    env["OPENRIG_HOST"] = opts.host;
  }
  env["OPENRIG_DB"] = callerCwd === null ? opts.db : rebaseRelativePath(opts.db, callerCwd);
  if (opts.transcriptsEnabled !== undefined) {
    env["OPENRIG_TRANSCRIPTS_ENABLED"] = String(opts.transcriptsEnabled);
  }
  if (opts.transcriptsPath) {
    env["OPENRIG_TRANSCRIPTS_PATH"] = callerCwd === null ? opts.transcriptsPath : rebaseRelativePath(opts.transcriptsPath, callerCwd);
  }
  if (opts.transcriptsLines !== undefined) {
    env["OPENRIG_TRANSCRIPTS_LINES"] = String(opts.transcriptsLines);
  }
  if (opts.transcriptsPollIntervalSeconds !== undefined) {
    env["OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS"] = String(opts.transcriptsPollIntervalSeconds);
  }
  if (opts.skipKernelBoot) {
    env["OPENRIG_NO_KERNEL"] = "1";
  }

  return env;
}

// ── OPR.0.5.5.20 — bind-intent provenance + the listener adoption gate (S20 RED: unwired) ──

/** Resolve OPERATOR BIND INTENT from the dedicated surfaces ONLY: the --host flag, the
 *  daemon.host config key read from the FILE, or the dedicated OPENRIG_BIND_HOST env.
 *  A daemon.host value resolved from ENV is the overloaded routing channel
 *  (ENV_MAP maps daemon.host ← OPENRIG_HOST) and NEVER creates intent. */
export function resolveBindIntent(input: {
  flagHost: string | undefined;
  envBindHost: string | undefined;
  configSource: string;
  configHost: string;
}): { explicit: boolean; host: string | undefined } {
  if (input.flagHost !== undefined) return { explicit: true, host: input.flagHost };
  const trimmedBind = input.envBindHost?.trim();
  const envBind = trimmedBind !== undefined && trimmedBind.length > 0 ? trimmedBind : undefined;
  if (envBind) return { explicit: true, host: envBind };
  if (input.configSource === "file") return { explicit: true, host: input.configHost };
  // "env"-sourced daemon.host is the overloaded routing channel — never intent;
  // "default" is no declaration at all.
  return { explicit: false, host: undefined };
}

/** The restored adoption/upgrade gate: derive the REQUIRED listener set from the
 *  daemon's reported effective bind mode and prove each by probing its own /healthz — binding evidence, never config echo. A silently
 *  dropped listener (the 0.5.3-receipt regression shape) fails LOUDLY. workspaces-06u5: the daemon listens only on its tailnet address
 *  (a test home: the loopback test listener), so every mode requires exactly the hosts it reports, and a default bind that detected a
 *  tailnet address but reports no listener has dropped it. There is no loopback floor. */
export async function verifyRequiredListeners(input: {
  bind: { mode: DaemonBindMode; hosts: string[]; tailscaleDetected: boolean };
  port: number;
  /** TRI-STATE probe (r2 repair): "healthy" | "unhealthy" | "indeterminate".
   *  Refused/explicitly-unhealthy is POSITIVE bad-bind evidence; a transient probe
   *  exception is INDETERMINATE and never becomes missing-listener evidence. */
  probe: (url: string) => Promise<"healthy" | "unhealthy" | "indeterminate">;
}): Promise<
  | { ok: true; verified: string[] }
  | { ok: false; missing: string[]; reason: string }
  | { ok: "indeterminate"; reason: string }
> {
  if (input.bind.mode === "default" && input.bind.tailscaleDetected && input.bind.hosts.length === 0) {
    return {
      ok: false,
      missing: ["<tailscale interface>"],
      reason: "required listener missing: default bind mode with a tailscale interface detected must listen on it, but the daemon reports no listener — a silently dropped listener (the 0.5.3 receipt regression shape).",
    };
  }
  const required = new Set(input.bind.hosts);
  const missing: string[] = [];
  const verified: string[] = [];
  const indeterminate: string[] = [];
  for (const host of required) {
    // NO catch-collapse here (r2 finding): the probe classifies its own errors; an
    // exception reaching this point is a wiring bug and should surface, not convert.
    const outcome = await input.probe(`http://${formatDaemonHostForUrl(host)}:${String(input.port)}/healthz`);
    if (outcome === "healthy") verified.push(host);
    else if (outcome === "unhealthy") missing.push(host);
    else indeterminate.push(host);
  }
  if (indeterminate.length > 0) {
    // Indeterminate beats missing in precedence: with ANY listener unverifiable, the
    // gate has no complete evidence set and must not authorize a kill.
    return {
      ok: "indeterminate",
      reason: `listener state could not be checked for ${indeterminate.join(", ")} (transient probe failure) — the gate acts only on positive evidence and takes no action.`,
    };
  }
  if (missing.length > 0) {
    return {
      ok: false,
      missing,
      reason: `required listener(s) not answering /healthz: ${missing.join(", ")} — binding evidence beats config echo; a reported host must prove itself.`,
    };
  }
  return { ok: true, verified };
}

/** workspaces-s4jl review N2: the line a daemon logs when it refuses to start on a database another OpenRig process owns, from that
 *  text on (Node prefixes an uncaught error with "Error: "), or null. */
function databaseNotOursLine(startupLog: string): string | null {
  for (const line of startupLog.split("\n")) {
    const at = line.indexOf(DAEMON_NOT_STARTED_DATABASE);
    if (at >= 0) return line.slice(at).trim();
  }
  return null;
}

function occupiedPortGuidance(port: number): string {
  return `Address already in use (EADDRINUSE) on port ${String(port)}. Inspect the listener before stopping it, or run 'rig daemon start --port <unused-port>'.`;
}

class StartupIdentityError extends Error {}
class StartupChildPendingError extends Error {}

export async function startDaemon(opts: StartOptions, deps: LifecycleDeps): Promise<DaemonState> {
  // The one place a daemon is spawned: `rig daemon start`, `rig up`, `rig start` and `rig context add` all come through here. A seat starts
  // none, and none starts a core with no runtime location of its own (seat-daemon-guard.ts).
  const refusal = daemonStartRefusal();
  if (refusal !== null) throw new Error(refusal);
  // workspaces-o9o.181: a home other than ~/.openrig that names no port of its own never starts on, or probes, the default
  // port: refuse before the home is prepared, the start lock is taken, state is read or anything is probed (CoS ruling A).
  const bindRefusal = homeBindRefusal({ explicitPort: opts.portExplicit === true });
  if (bindRefusal !== null) throw new Error(`${bindRefusal} ${NO_HOME_BIND_ACTION}`);
  if (!deps.acquireStartLock) throw new Error("Daemon startup requires a local launch reservation");
  // workspaces-o9o.36 (verify-sec round 3): the start lock is the first write into the OpenRig home. Before it, a home that is the user's
  // home or above it is refused (read-only, on real paths), and a home its owner cannot enter (0600) is opened to 0700.
  const homeConflict = prepareInstanceHome(OPENRIG_DIR, nodeInstancePrivacy());
  if (homeConflict) {
    throw new Error(`OpenRig instance initialization blocked: ${formatInstanceInitializationConflicts({ conflicts: [homeConflict] })}`);
  }
  if (opts.superviseChild === undefined && deps.startViaSupervisor) {
    const bindEnv = process.env["OPENRIG_BIND_HOST"]?.trim();
    const envPort = readOpenRigEnv("OPENRIG_PORT", "RIGGED_PORT");
    const envDb = readOpenRigEnv("OPENRIG_DB", "RIGGED_DB");
    const overrides = {
      ...(envPort && /^\d+$/.test(envPort.trim()) && opts.port !== undefined && parseInt(envPort, 10) === opts.port ? { port: opts.port } : {}),
      ...(envDb && opts.db !== undefined && path.resolve(envDb) === path.resolve(opts.db) ? { db: opts.db } : {}),
      ...(bindEnv ? { host: bindEnv } : {}),
      ...(process.env["OPENRIG_NO_KERNEL"] === "1" ? { skipKernelBoot: true } : {}),
      ...opts.supervisorOverrides,
    };
    const supervised = await deps.startViaSupervisor({ ...opts, supervisorOverrides: overrides });
    if (supervised !== null) return supervised;
  }
  if (opts.requireSupervisor) throw new Error("The launchd supervisor is no longer loaded; retry startup after checking the job.");
  const lock = deps.acquireStartLock();
  let preserve = false;
  try {
    return await startOwnedDaemon(opts, deps, lock);
  } catch (error) {
    preserve = error instanceof StartupChildPendingError;
    throw error;
  } finally {
    lock.release(preserve);
  }
}

async function startOwnedDaemon(opts: StartOptions, deps: LifecycleDeps, lock: DaemonStartLock): Promise<DaemonState> {
  const port = opts.port ?? DEFAULT_PORT;
  const db = opts.db ?? DEFAULT_DB;
  // `opts.host` is undefined when the operator never opted in; then buildDaemonEnv exports no bind host and the daemon takes its
  // default bind. workspaces-06u5: the daemon listens only on this host's tailnet address (a test home: the loopback test listener),
  // so the probes go where the daemon's own bind plan puts the listener (ownDaemonEndpoint), and a plan with no listener (no tailnet
  // address, D6) or a refused bind (D1, D2) refuses here, before anything is started.
  const explicitHost = opts.host;
  const trimmedEnvBind = process.env["OPENRIG_BIND_HOST"]?.trim();
  const endpoint = (deps.ownDaemonEndpoint ?? ownDaemonEndpoint)({
    port,
    bindHost: explicitHost ?? (trimmedEnvBind !== undefined && trimmedEnvBind.length > 0 ? trimmedEnvBind : undefined),
  });
  if (endpoint.kind === "none") throw new Error(`${endpoint.reason} Nothing was started.`);
  const probeHost = endpoint.host;

  // Check if already running
  const existing = readState(deps);
  if (existing) {
    const pidState = await checkPid(existing, deps);
    if (pidState === "openrig") {
      // Our daemon is running (possibly unhealthy, but alive on our port)
      throw new Error(`Daemon already running (pid ${String(existing.pid)} on port ${String(existing.port)})`);
    }
    if (pidState === "unresponsive") {
      throw new Error(`Existing daemon process (pid ${String(existing.pid)} on port ${String(existing.port)}) is unresponsive — recover it before starting a new daemon.`);
    }
    // "dead" or "not_rigged" → stale state, safe to proceed
  } else {
    let recoveredRunning = false;
    const deadline = Date.now() + HEALTHZ_PROBE_TIMEOUT_MS;
    try {
      const res = await fetchDaemonProbe(deps, `http://${formatDaemonHostForUrl(probeHost)}:${String(port)}/healthz`, HEALTHZ_PROBE_TIMEOUT_MS);
      const evidence = await readHealthEvidence(res, deadline);
      if (evidence.healthRefusal !== undefined) {
        const status = typeof res.status === "number" ? res.status : (res.ok ? 200 : 503);
        throw new GuidedHealthRefusalError(evidence.healthRefusal, formatHumanRefusal(evidence.healthRefusal, status));
      }
      recoveredRunning = true;
    } catch (error) {
      if (error instanceof GuidedHealthRefusalError) throw error;
      // WSL2 can silently drop probes to an unused port. A slow live daemon can
      // also time out: do not run a second child's initialization against its DB.
      if (error instanceof HealthProbeTimeoutError && await deps.isPortOccupied?.(probeHost, port)) {
        throw new Error(occupiedPortGuidance(port), { cause: error });
      }
    }
    if (recoveredRunning) {
      throw new Error(`Daemon already running on port ${String(port)}, but daemon state is missing`);
    }
  }
  const daemonEntry = path.join(getDaemonPath(), "dist/index.js");

  // workspaces-o9o.36: this writes the layout before the daemon runs, so it keeps the instance private as the daemon does, with the
  // same privacy port: a home that is the user's home or above it is refused before anything is written, and a home its owner cannot
  // enter (0600) is opened to 0700 before the layout goes in.
  const initialization = ensureOpenRigInstance({
    home: OPENRIG_DIR,
    privacy: nodeInstancePrivacy(),
    workspaceRoot: opts.workspaceRoot,
    contextRoot: opts.contextRoot,
    skillsRoot: opts.skillsRoot,
    topologyRoot: opts.topologyRoot,
    fs: lifecycleInitializationFs(deps),
  });
  if (!initialization.ok) {
    throw new Error(`OpenRig instance initialization blocked: ${formatInstanceInitializationConflicts(initialization)}`);
  }

  const logOffset = deps.fileSize?.(LOG_FILE) ?? Buffer.byteLength(deps.readFile(LOG_FILE) ?? "");
  const launchCwd = callerCwdOrNull();
  const daemonEnv = buildDaemonEnv(process.env as Record<string, string>, {
      port,
      host: explicitHost,
      db,
      transcriptsEnabled: opts.transcriptsEnabled,
      transcriptsPath: opts.transcriptsPath,
      transcriptsLines: opts.transcriptsLines,
      transcriptsPollIntervalSeconds: opts.transcriptsPollIntervalSeconds,
      skipKernelBoot: opts.skipKernelBoot,
    });
  const nonEmpty = (v: string | undefined): string | undefined => (v !== undefined && v.length > 0 ? v : undefined);
  const transcriptsRoot = nonEmpty(daemonEnv["OPENRIG_TRANSCRIPTS_PATH"]) ?? nonEmpty(daemonEnv["RIGGED_TRANSCRIPTS_PATH"]) ?? getCompatibleOpenRigPath(TRANSCRIPTS_FOLDER);
  const logFd = deps.openForAppend(LOG_FILE);
  let child: ChildProcess;
  try {
    child = deps.spawn(process.execPath, [daemonEntry], {
    env: daemonEnv,
    stdio: ["ignore", logFd, logFd],
    detached: opts.superviseChild === undefined,
    cwd: homedir(),
    });
  } finally { deps.closeFile?.(logFd); }

  let childFailure: Error | undefined;
  let rejectExit!: (error: Error) => void;
  let resolveExit!: () => void;
  const exited: Promise<void> = new Promise((resolve) => { resolveExit = resolve; });
  const failed: Promise<never> = new Promise((_, reject) => { rejectExit = reject; });
  // An error can arrive during synchronous publication/cleanup, between awaits.
  void failed.catch(() => { /* rejection handled when awaited by caller */ });
  const onError = (error: Error): void => {
    childFailure = new Error(`Daemon child failed to spawn: ${error.message}`);
    rejectExit(childFailure);
  };
  const onExit = (code: number | null, signal: string | null): void => {
    const startupLog = deps.readFileFrom
      ? deps.readFileFrom(LOG_FILE, logOffset) ?? ""
      : Buffer.from(deps.readFile(LOG_FILE) ?? "").subarray(logOffset).toString();
    const notOurs = databaseNotOursLine(startupLog);
    const guidance = /\bEADDRINUSE\b/.test(startupLog)
      ? ` ${occupiedPortGuidance(port)}`
      : notOurs !== null ? ` ${notOurs} See ${LOG_FILE} for details.` : ` See ${LOG_FILE} for details.`;
    childFailure = new Error(`Daemon child ${String(child.pid ?? "unknown")} exited before startup completed (code ${code !== null ? String(code) : "none"}, signal ${signal ?? "none"}).${guidance}`);
    rejectExit(childFailure);
    resolveExit();
  };
  child.once("error", onError);
  child.once("exit", onExit);
  if (opts.superviseChild === undefined) child.unref();
  const pid = child.pid;
  const hasExited = (): boolean => child.exitCode != null || child.signalCode != null;
  const assertChild = (): number => {
    if (childFailure) throw childFailure;
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) throw new Error("Daemon spawn returned no valid child PID");
    if (hasExited()) throw new Error(`Daemon child ${String(pid)} exited before startup completed`);
    return pid;
  };
  const healthzUrl = `http://${formatDaemonHostForUrl(probeHost)}:${String(port)}/healthz`;
  const now = deps.startupNow ?? (() => performance.now());
  const deadline = now() + STARTUP_CEILING_MS;
  interface StartHealth { pid?: unknown; bind?: { mode: DaemonBindMode; hosts: string[]; tailscaleDetected: boolean } }
  const readOwnedHealth = async (url: string): Promise<StartHealth | null> => {
    const livePid = assertChild();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        failed,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => { reject(new HealthProbeTimeoutError(url)); }, Math.max(0, Math.min(STARTUP_HEALTHZ_PROBE_TIMEOUT_MS, deadline - now())));
        }),
        (async () => {
          const res = await (deps.fetchOwnedStartup ?? deps.fetch)(url);
          if (!res.ok) return null;
          let body: StartHealth | null;
          try { body = res.json ? await res.json() as StartHealth : null; }
          catch { throw new StartupIdentityError(`Daemon startup identity unavailable at ${displayHostUrl(url)}: expected child PID ${String(livePid)}; invalid health response`); }
          if (body?.pid !== livePid) {
            throw new StartupIdentityError(`Daemon startup identity mismatch at ${displayHostUrl(url)}: expected child PID ${String(livePid)}, observed ${String(typeof body?.pid === "number" ? body.pid : "unknown")}; state not published`);
          }
          assertChild();
          return body;
        })(),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  try {
    opts.superviseChild?.(child);
    const livePid = assertChild();
    lock.recordChild(livePid);
    let healthy = false;
    let lastProbe = "health endpoint not responding";
    // A reported listener that refuses (or answers unhealthy) while this child lives is a listener still binding, not a bad bind:
    // keep polling, and fail the adoption gate only at the ceiling (workspaces-06u5). A different PID on any listener still fails now.
    let lastMissing: string | null = null;
    while (now() < deadline) {
      try {
        const body = await readOwnedHealth(healthzUrl);
        if (now() >= deadline) break;
        if (body) {
          const bind = body.bind;
          if (!bind || !["explicit", "default", "test"].includes(bind.mode) || !Array.isArray(bind.hosts)
            || bind.hosts.length === 0 || !bind.hosts.every((host) => typeof host === "string" && host.length > 0)
            || typeof bind.tailscaleDetected !== "boolean") {
            throw new StartupIdentityError(`Daemon startup listener identity unavailable for child PID ${String(livePid)}; state not published`);
          }
          const hasLoopback = bind.hosts.some(isLoopbackAddress);
          const gate = await verifyRequiredListeners({ bind, port, probe: async (url) => {
            try {
              if (now() >= deadline) return "indeterminate";
              if (hasLoopback && !isLoopbackAddress(new URL(url).hostname)) {
                // The loopback probe proves the child; the other listener only needs to answer without a credential.
                assertChild();
                const response = await Promise.race([failed, fetchDaemonProbe({ ...deps, fetch: deps.fetchListenerHealth }, url, Math.min(STARTUP_HEALTHZ_PROBE_TIMEOUT_MS, Math.max(0, deadline - now())))]);
                assertChild();
                return response.ok ? "healthy" : "unhealthy";
              }
              return await readOwnedHealth(url) ? "healthy" : "unhealthy";
            } catch (error) {
              if (error instanceof StartupIdentityError || childFailure) throw error;
              const code = (error as { code?: string; cause?: { code?: string } }).code
                ?? (error as { cause?: { code?: string } }).cause?.code;
              return code === "ECONNREFUSED" ? "unhealthy" : "indeterminate";
            }
          } });
          if (gate.ok === true) { healthy = now() < deadline; break; }
          if (gate.ok === false) lastMissing = gate.reason;
          lastProbe = gate.reason;
        }
      } catch (error) {
        assertChild();
        if (error instanceof StartupIdentityError) throw error;
        lastProbe = error instanceof Error ? error.message : String(error);
      }
      // The child exit interrupts the sleep; neither a slow probe nor the final sleep resets the ceiling.
      const remaining = deadline - now();
      if (remaining > 0) await Promise.race([(deps.sleep ?? defaultSleep)(Math.min(HEALTHZ_DELAY_MS, remaining)), failed]);
    }
    if (!healthy && lastMissing !== null) {
      throw new StartupIdentityError(`Daemon child ${String(livePid)} FAILED the listener adoption gate within ${String(STARTUP_CEILING_MS / 1000)} s: ${lastMissing}`);
    }
    if (!healthy) {
      throw new Error(`${summarizeDaemonStartFailure(healthzUrl, deps.readFile(resolveLifecycleFile(deps, "daemon.log")))}. Last probe: ${redactHostUrlInText(lastProbe, healthzUrl)}`);
    }
    assertChild();
    if (!deps.isProcessAlive(livePid)) throw new Error(`Daemon child ${String(livePid)} liveness could not be confirmed; state not published`);
    const state: DaemonState = { pid: livePid, port, host: probeHost, db, startedAt: new Date().toISOString(),
      ...(launchCwd !== null ? { launchCwd } : {}),
      ...(path.isAbsolute(daemonEnv["OPENRIG_DB"] ?? "") ? { resolvedDb: daemonEnv["OPENRIG_DB"] } : {}),
      ...(path.isAbsolute(transcriptsRoot) ? { transcriptsRoot } : {}) };
    try {
      deps.writeFile(STATE_FILE, JSON.stringify(state, null, 2));
      assertChild();
      // A synchronous writer can outlast the process while exit events remain
      // undelivered. Recheck physical evidence on the other side of publication.
      if (!deps.isProcessAlive(livePid)) throw new Error(`Daemon child ${String(livePid)} liveness could not be confirmed at state publication; startup not accepted`);
    } catch (error) {
      removeMatchingState(deps, STATE_FILE, state);
      throw error;
    }
    return state;
  } catch (error) {
    // Only this launch's child may be cleaned up. A retained child also retains
    // the reservation so a retry cannot run another pre-bind initialization.
    // A failed ps is not exit evidence. This is our unreaped child: signal only
    // that PID, then release exclusion only after its own exit is observed.
    if (typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && !hasExited()) {
      try { deps.kill(pid, "SIGTERM"); } catch { /* confirm exit below */ }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const gone = await Promise.race([
          exited.then(() => true),
          new Promise<boolean>((resolve) => { timer = setTimeout(() => { resolve(false); }, DAEMON_STOP_WAIT_MS); }),
        ]);
        if (!gone) throw new StartupChildPendingError(`${error instanceof Error ? error.message : String(error)}. Child PID ${String(pid)} exit is unconfirmed; startup reservation retained. Inspect daemon-start.lock and daemon.log before recovery.`);
      } finally { if (timer) clearTimeout(timer); }
    }
    throw error;
  } finally {
    // A native spawn failure with no PID emits its error on the next turn.
    if (pid !== undefined || childFailure) child.off("error", onError);
    child.off("exit", onExit);
  }
}

function readShutdownReceipt(deps: LifecycleDeps, stateFile: string) {
  const receiptPath = path.join(path.dirname(stateFile), DAEMON_SHUTDOWN_RECEIPT);
  const raw = deps.readFile(receiptPath);
  let receipt: DaemonShutdownReceipt | undefined;
  try { receipt = (JSON.parse(raw ?? "null") as DaemonShutdownReceipt | null) ?? undefined; } catch { /* unavailable */ }
  if (receipt?.schema !== "openrig.daemon-shutdown/v1" || !Number.isSafeInteger(receipt.pid) || receipt.pid <= 0
    || !Number.isFinite(Date.parse(receipt.startedAt)) || !(Date.parse(receipt.completedAt) >= Date.parse(receipt.startedAt))
    || !(Date.parse(receipt.completedAt) <= Date.now()) || typeof receipt.phase !== "string"
    || !Array.isArray(receipt.failures) || !["clean", "failed", "timed-out"].includes(receipt.outcome)) receipt = undefined;
  return { receipt, present: raw !== null || deps.exists(receiptPath), receiptPath };
}

function receiptMatchesState(receipt: DaemonShutdownReceipt | undefined, state: DaemonState, notBefore = Date.parse(state.startedAt)): receipt is DaemonShutdownReceipt {
  if (receipt === undefined) return false;
  return receipt.pid === state.pid && Date.parse(receipt.startedAt) >= notBefore;
}

function isCleanShutdown(receipt: DaemonShutdownReceipt | undefined): boolean {
  return receipt?.outcome === "clean" && receipt.phase === "complete" && receipt.failures.length === 0;
}

function removeMatchingState(deps: LifecycleDeps, stateFile: string, state: DaemonState): void {
  // A concurrent start/rebind must not have its state removed by an old stop/status.
  const current = readState(deps);
  if (current?.pid === state.pid && current.startedAt === state.startedAt && current.port === state.port
    && current.host === state.host && current.db === state.db) deps.removeFile(stateFile);
}

/**
 * `endpoint`: workspaces-o9o.181 (verify-sec, third review): rig destroy passes the one endpoint it planned. Then OPENRIG_URL is
 * ignored (destroy works on local state only) and that endpoint is the only address checked; a recorded state at another
 * origin is refused with no signal. Without it (the daemon verb's own stop) nothing changes.
 */
export async function stopDaemon(deps: LifecycleDeps, opts: { endpoint?: string } = {}): Promise<"stopped" | "no-target"> {
  // Every stop path comes through here (the daemon verb `stop`, and `rig destroy`): a seat stops none (seat-daemon-guard.ts).
  const refusal = seatDaemonControlRefusal("stop");
  if (refusal !== null) throw new Error(refusal);
  const state = readState(deps);
  const planned = opts.endpoint?.replace(/\/+$/, "");
  const explicitUrl = planned ?? explicitDaemonUrl(state);
  // workspaces-o9o.181: a non-default home that names no daemon has nothing to stop; never probe the default address.
  const configured = resolveConfiguredDaemonTarget();
  if (!state && !explicitUrl && "none" in configured) return "no-target";
  const stateUrl = state ? `http://${formatDaemonHostForUrl(state.host ?? DEFAULT_HOST)}:${String(state.port)}` : undefined;
  const configuredUrl = "none" in configured ? undefined : `http://${formatDaemonHostForUrl(configured.host)}:${String(configured.port)}`;
  // A home that names no daemon has a state file or an explicit address here; it never reaches the configured target.
  const target = stateUrl ?? explicitUrl?.replace(/\/+$/, "") ?? configuredUrl ?? NO_HOME_DAEMON_URL;
  if (state && stateUrl && explicitUrl && new URL(explicitUrl).origin !== new URL(stateUrl).origin) {
    throw new Error(`Cannot stop safely: addressed ${explicitUrl}/healthz does not match local PID ${String(state.pid)} at ${stateUrl}/healthz; no signal sent.`);
  }
  const check = `${target}/healthz`;
  const listener = async (abortOnGuided = false): Promise<"responding" | "refused" | "unavailable"> => {
    const deadline = Date.now() + HEALTHZ_PROBE_TIMEOUT_MS;
    try {
      const res = await fetchDaemonProbe(deps, check, HEALTHZ_PROBE_TIMEOUT_MS);
      if (abortOnGuided) {
        const evidence = await readHealthEvidence(res, deadline);
        if (evidence.healthRefusal !== undefined) {
          const status = typeof res.status === "number" ? res.status : (res.ok ? 200 : 503);
          throw new GuidedHealthRefusalError(evidence.healthRefusal, formatHumanRefusal(evidence.healthRefusal, status));
        }
      }
      return "responding";
    } catch (error) {
      if (error instanceof GuidedHealthRefusalError) throw error;
      return isRefusedError(error) ? "refused" : "unavailable";
    }
  };
  if (!state) {
    const effect = await listener(true);
    const sibling = findSiblingHome(deps);
    if (effect !== "refused" || sibling) {
      throw new Error(`Daemon state is missing — cannot stop safely. Checked ${check}; listener ${effect}.` +
        (sibling ? ` Resolved home ${sibling.resolvedHome}; live sibling ${sibling.siblingHome}.` : ""));
    }
    const stateFile = resolveLifecycleFile(deps, "daemon.json");
    if (deps.exists(stateFile)) {
      throw new Error(`Daemon target state is unreadable; drain completion unverified. Checked ${check}; listener refused; no signal sent. Inspect ${stateFile}.`);
    }
    const prior = readShutdownReceipt(deps, stateFile);
    if (prior.present && !isCleanShutdown(prior.receipt)) {
      throw new Error(`Drain completion unverified: local shutdown evidence exists but no target state is recorded; cannot attribute it to ${target}. Checked ${check}; listener refused. Inspect ${prior.receiptPath}.`);
    }
    // No target is not a clean-drain verdict, including after an earlier clean stop.
    return "no-target";
  }
  const stateFile = resolveLifecycleFile(deps, "daemon.json");

  const pidState = await checkPid(state, deps);
  if (pidState === "not_openrig") {
    throw new Error(`Cannot stop safely: PID ${String(state.pid)} is present but identity is not confirmed at ${check}; no signal sent, state preserved.`);
  }

  let notBefore = Date.parse(state.startedAt);
  if (pidState !== "dead") {
    notBefore = Date.now();
    deps.kill(state.pid, "SIGTERM");
    // One signal. An already-exited target goes straight to the same judgment.
    const deadline = Date.now() + DAEMON_STOP_WAIT_MS;
    while (deps.isProcessAlive(state.pid) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  const present = deps.isProcessAlive(state.pid);
  const effect = await listener();
  const observation = `targeted ${target}; checked ${check}; PID ${String(state.pid)} ${present ? "present" : "absent"}; listener ${effect}`;
  if (present) {
    throw new Error(`Daemon did not exit after SIGTERM within ${String(DAEMON_STOP_WAIT_MS)}ms; ${observation}` +
      (effect === "responding" ? " (still listening)" : "") + "; state file preserved.");
  }
  if (effect !== "refused") throw new Error(`Daemon stop verification is unverified: ${observation}; state preserved.`);

  const { receipt, receiptPath } = readShutdownReceipt(deps, stateFile);
  if (!receiptMatchesState(receipt, state, notBefore)) {
    throw new Error(`Daemon process stopped; ${observation}; drain completion unverified (no matching shutdown receipt); state preserved. Inspect ${path.join(path.dirname(stateFile), "daemon.log")}.`);
  }
  if (!isCleanShutdown(receipt)) {
    throw new Error(`Daemon stopped with incomplete shutdown: ${receipt.outcome}; phase=${receipt.phase}; ${observation}. Pending effects are unverified; state preserved; inspect ${receiptPath}.`);
  }
  removeMatchingState(deps, stateFile, state);
  return "stopped";
}

/** RULING 1ae863d2 — positive-down evidence classifier (lockstep with the daemon's
 *  crash-cart-detect semantics): ONLY a connection refusal is strong down evidence;
 *  a timeout / abort / anything else never proves the daemon dead. */
function isRefusedError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const cause = (err as Error & { cause?: { code?: string } }).cause;
  const code = (err as Error & { code?: string }).code;
  return cause?.code === "ECONNREFUSED" || code === "ECONNREFUSED" || /refused/i.test(err.message);
}

/** RULING 1ae863d2 — best-effort wrong-home detection: a HOME-MOVED marker in the resolved
 *  home, else a live sibling `.openrig*` home (daemon.json with an alive pid) beside it.
 *  Never throws — a failed scan just yields no hint. */
function findSiblingHome(deps: LifecycleDeps): DaemonStatus["siblingHint"] {
  try {
    const home = deps.homeDir ?? OPENRIG_DIR;
    const marker = path.join(home, "HOME-MOVED");
    if (deps.exists(marker)) {
      const target = deps.readFile(marker)?.trim();
      if (target) return { resolvedHome: home, siblingHome: target };
    }
    if (!deps.listDir) return undefined;
    const parent = path.dirname(home);
    const self = path.basename(home);
    for (const entry of deps.listDir(parent)) {
      if (!entry.startsWith(".openrig") || entry === self) continue;
      const sibling = path.join(parent, entry);
      const stateFile = path.join(sibling, "daemon.json");
      if (!deps.exists(stateFile)) continue;
      // workspaces-o9o.160: a live sibling turns "stopped" into "unverified", so its daemon.json goes through the rule seam too.
      const raw = (deps.readStateFile ?? deps.readFile)(stateFile);
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as { pid?: number };
        if (typeof parsed.pid === "number" && deps.isProcessAlive(parsed.pid)) {
          return { resolvedHome: home, siblingHome: sibling };
        }
      } catch {
        continue;
      }
    }
  } catch {
    // best-effort only
  }
  return undefined;
}

export async function getDaemonStatus(
  deps: LifecycleDeps,
  options: GetDaemonStatusOptions = {},
): Promise<DaemonStatus> {
  // If OPENRIG_URL is set, bypass daemon.json and probe that URL directly (workspaces-06u5 F2: as this home means it; a
  // pre-upgrade seat's loopback address is this home's own daemon, and any other loopback address is refused, unprobed).
  const openrigEnv = readOpenRigEnv("OPENRIG_URL", "RIGGED_URL");
  if (openrigEnv) {
    // daemon.json is read only for a loopback address, whose meaning is this home's recorded endpoint; any other is probed as given.
    const recorded = isLoopbackDaemonUrl(openrigEnv) ? recordedDaemonUrl(readState(deps)) : undefined;
    const explicit = resolveHomeDaemon({ explicitUrl: openrigEnv, recordedUrl: recorded });
    if (explicit.kind === "none") return { state: "stopped", noHomeDaemon: explicit.reason, noHomeDaemonAction: explicit.action ?? NO_HOME_DAEMON_ACTION };
    const openrigUrl = explicit.kind === "configured" ? `http://${formatDaemonHostForUrl(explicit.host)}:${String(explicit.port)}` : explicit.url;
    try {
      const ev = await readStatusHealthEvidence(deps, `${openrigUrl}/healthz`);
      const url = new URL(openrigUrl);
      return { state: "running", port: Number(url.port) || DEFAULT_PORT, host: url.hostname || DEFAULT_HOST, healthy: ev.healthy, reason: ev.reason, eventLoop: ev.eventLoop, ...(ev.schema ? { schema: ev.schema } : {}), ...("healthRefusal" in ev ? { healthRefusal: ev.healthRefusal } : {}) };
    } catch (err) {
      // 1ae863d2: refusal = positive down; anything else (timeout/wedged/blocked) = unverified.
      return isRefusedError(err) ? { state: "stopped" } : { state: "unverified", ...probeErrorCodeOf(err) };
    }
  }

  const state = readState(deps);
  if (!state) {
    // workspaces-o9o.181: a non-default home with no daemon.json and no configured port or host names no daemon. Do not
    // probe the built-in default address, which on a seat's host is the live daemon.
    const configured = resolveConfiguredDaemonTarget();
    if ("none" in configured) {
      const noHomeDaemon = configured.none;
      // The wrong-home hint (1ae863d2) still applies, unprobed: a live sibling home or a HOME-MOVED marker keeps the status
      // "unverified" and names both paths, as before.
      const siblingHint = findSiblingHome(deps);
      return siblingHint ? { state: "unverified", siblingHint, noHomeDaemon } : { state: "stopped", noHomeDaemon };
    }
    try {
      const ev = await readStatusHealthEvidence(deps, `http://${formatDaemonHostForUrl(configured.host)}:${String(configured.port)}/healthz`);
      return {
        state: "running",
        port: configured.port,
        host: configured.host,
        healthy: ev.healthy,
        reason: ev.reason,
        eventLoop: ev.eventLoop,
        ...(ev.schema ? { schema: ev.schema } : {}),
        ...("healthRefusal" in ev ? { healthRefusal: ev.healthRefusal } : {}),
      };
    } catch (err) {
      // 1ae863d2: the resolved home has NO daemon state — before asserting anything,
      // look for a live sibling home / HOME-MOVED marker (the wrong-home class).
      const siblingHint = findSiblingHome(deps);
      if (siblingHint) return { state: "unverified", siblingHint, ...probeErrorCodeOf(err) };
      return isRefusedError(err) ? { state: "stopped" } : { state: "unverified", ...probeErrorCodeOf(err) };
    }
  }

  const liveness: ProcessLiveness = deps.processLiveness
    ? deps.processLiveness(state.pid)
    : deps.isProcessAlive(state.pid) ? "alive" : "dead";
  if (liveness === "dead") {
    // A status read must not erase the identity needed to judge a failed stop.
    const stateFile = resolveLifecycleFile(deps, "daemon.json");
    const { receipt } = readShutdownReceipt(deps, stateFile);
    if (options.cleanupStaleState !== false && receiptMatchesState(receipt, state) && isCleanShutdown(receipt)) {
      removeMatchingState(deps, stateFile, state);
    }
    return { state: "stale" };
  }

  const host = state.host ?? DEFAULT_HOST;
  if (liveness === "unknown") {
    // #275: this shell can neither signal nor inspect the recorded PID (a sandbox, or another
    // user's process). Never call that stale; let the daemon answer, and touch no state file.
    try {
      const ev = await readStatusHealthEvidence(deps, `http://${formatDaemonHostForUrl(host)}:${String(state.port)}/healthz`);
      return { state: "running", port: state.port, host, pid: state.pid, healthy: ev.healthy, reason: ev.reason, eventLoop: ev.eventLoop, ...(ev.schema ? { schema: ev.schema } : {}), ...("healthRefusal" in ev ? { healthRefusal: ev.healthRefusal } : {}) };
    } catch (err) {
      // 1ae863d2: refusal = positive down; anything else (timeout/wedged/blocked) = unverified.
      return isRefusedError(err) ? { state: "stopped" } : { state: "unverified", pid: state.pid, ...probeErrorCodeOf(err) };
    }
  }

  // Process alive — check healthz
  let healthy = false;
  let reason: DaemonStatus["reason"];
  let eventLoop: DaemonEventLoopEvidence | undefined;
  let schema: DaemonSchemaEvidence | undefined;
  let healthRefusal: DaemonStatus["healthRefusal"];
  let probeFailure: Pick<DaemonStatus, "probeErrorCode"> = {};
  try {
    const ev = await readStatusHealthEvidence(deps, `http://${formatDaemonHostForUrl(host)}:${String(state.port)}/healthz`);
    healthy = ev.healthy;
    reason = ev.reason;
    eventLoop = ev.eventLoop;
    schema = ev.schema;
    healthRefusal = ev.healthRefusal;
  } catch (err) {
    // OPR.0.4.3.21 — pid alive but healthz timed out: the honest wedged-loop
    // signal. Report process-present/unhealthy (NOT "stopped") with the
    // "unresponsive" reason so the operator knows it's the control plane.
    reason = "unresponsive";
    probeFailure = probeErrorCodeOf(err);
  }

  // pid alive = running (state file preserved either way)
  return { state: "running", port: state.port, host, pid: state.pid, healthy, reason, eventLoop, ...(schema ? { schema } : {}), ...(healthRefusal ? { healthRefusal } : {}), ...probeFailure };
}

/** #275 — keep the OS code of a failed health probe (absent for a timeout). */
function probeErrorCodeOf(err: unknown): Pick<DaemonStatus, "probeErrorCode"> {
  const code = connectionErrorCode(err);
  return code ? { probeErrorCode: code } : {};
}

export function readLogs(deps: LifecycleDeps): string | null {
  const logFile = resolveLifecycleFile(deps, "daemon.log");
  if (!deps.exists(logFile)) return null;
  return deps.readFile(logFile);
}

export function tailLogs(deps: LifecycleDeps, opts: { follow: boolean }): void {
  const logFile = resolveLifecycleFile(deps, "daemon.log");
  if (!deps.exists(logFile)) return;

  const args = opts.follow ? ["-f", logFile] : [logFile];
  const child = deps.spawn("tail", args, {
    env: process.env as Record<string, string>,
    stdio: "inherit",
    detached: false,
    cwd: homedir(),
  });
  child.unref();
}

function parseHealthJsonObject(bodyText: string | null): Record<string, unknown> | null {
  if (bodyText === null) return null;
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return Object.fromEntries(Object.entries(parsed));
  } catch {
    return null;
  }
}

function parseDaemonSchemaEvidence(raw: unknown): DaemonSchemaEvidence | undefined {
  if (typeof raw !== "object" || raw === null || !("version" in raw) || !("appliedCount" in raw)) {
    return undefined;
  }
  const { version, appliedCount } = raw;
  if (typeof appliedCount !== "number" || !Number.isSafeInteger(appliedCount) || appliedCount < 0) {
    return undefined;
  }
  if (appliedCount === 0) {
    return version === null ? { version: null, appliedCount: 0 } : undefined;
  }
  if (typeof version !== "string" || version.trim().length === 0) {
    return undefined;
  }
  return { version, appliedCount };
}

function readEventLoopEvidence(body: Record<string, unknown> | null): DaemonEventLoopEvidence | undefined {
  const raw = body?.["eventLoop"];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const el = Object.fromEntries(Object.entries(raw));
  if (typeof el["healthy"] !== "boolean" || typeof el["lagMeanMs"] !== "number") return undefined;
  return {
    lagMeanMs: el["lagMeanMs"],
    lagP99Ms: typeof el["lagP99Ms"] === "number" ? el["lagP99Ms"] : 0,
    utilization: typeof el["utilization"] === "number" ? el["utilization"] : 0,
    lastTickAgeMs: typeof el["lastTickAgeMs"] === "number" ? el["lastTickAgeMs"] : 0,
    healthy: el["healthy"],
  };
}

async function readBoundedHealthBodyText(res: HealthProbeResponse, deadline: number): Promise<string | null> {
  const remainingMs = Math.max(0, deadline - Date.now());
  if (res.body !== undefined) {
    if (res.body === null) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => { res.cancel?.(); controller.abort(); }, remainingMs);
    try {
      const text = await boundedHealthBody({ body: res.body }, controller.signal);
      if (text === null) res.cancel?.();
      return text;
    } finally {
      clearTimeout(timer);
    }
  }
  if (res.text) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const value = await Promise.race([
        res.text(),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => { res.cancel?.(); resolve(null); }, remainingMs);
        }),
      ]);
      return typeof value === "string" ? value : null;
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  if (res.json) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const value = await Promise.race([
        res.json(),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => { res.cancel?.(); resolve(undefined); }, remainingMs);
        }),
      ]);
      if (value === undefined) return null;
      return JSON.stringify(value);
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  return null;
}

/**
 * OPR.0.4.3.21 + workspaces-omdx + workspaces-d3a7 — read bounded healthz evidence using the
 * canonical crash-cart `healthzAnswerOf` rule: a guided body at any status carries `healthRefusal`
 * (and `healthy: false`), an unguided 2xx reads optional `eventLoop` and `schema` evidence, and an
 * unguided non-2xx reports `healthy: false`.
 */
async function readHealthEvidence(
  res: HealthProbeResponse,
  deadline: number,
): Promise<{ healthy: boolean; reason?: DaemonStatus["reason"]; eventLoop?: DaemonEventLoopEvidence; schema?: DaemonSchemaEvidence; healthRefusal?: Record<string, unknown> }> {
  const status = typeof res.status === "number" ? res.status : res.ok ? 200 : 503;
  const bodyText = await readBoundedHealthBodyText(res, deadline);
  const answer = healthzAnswerOf(status, bodyText);
  if (answer.result === "guided" && answer.guidance) {
    const parsed = parseHealthJsonObject(bodyText);
    return {
      healthy: false,
      healthRefusal: {
        ...parsed,
        error: answer.guidance.error,
        what_to_do: answer.guidance.whatToDo,
      },
    };
  }
  const parsedForHint = parseHealthJsonObject(bodyText);
  if (parsedForHint !== null && refusalHintLine(parsedForHint) !== null) {
    const errText = typeof parsedForHint["error"] === "string" && parsedForHint["error"].trim() !== ""
      ? parsedForHint["error"].trim()
      : `HTTP ${String(status)}`;
    return {
      healthy: false,
      healthRefusal: {
        ...parsedForHint,
        error: errText,
      },
    };
  }
  if (answer.result !== "answered") return { healthy: false };
  const parsed = parseHealthJsonObject(bodyText);
  const schema = parsed ? parseDaemonSchemaEvidence(parsed["schema"]) : undefined;
  const schemaField = schema ? { schema } : {};
  const eventLoop = readEventLoopEvidence(parsed);
  if (eventLoop) {
    return eventLoop.healthy
      ? { healthy: true, eventLoop, ...schemaField }
      : { healthy: false, reason: "event-loop-starved", eventLoop, ...schemaField };
  }
  return { healthy: true, ...schemaField };
}

async function fetchDaemonProbe(deps: LifecycleDeps, url: string, timeoutMs: number): Promise<HealthProbeResponse> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      deps.fetch(url),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { reject(new HealthProbeTimeoutError(url)); }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 51-09 increment 3 — best-effort read of the daemon's boot-reconciled self-host
 * id from `/healthz`, for the CLI-direct send edge (the `From:` triple + the
 * reply-hint self-strip). ONE identity source (rider b): the same `/healthz`
 * field the daemon exposes, fetched on the SAME resolved local-daemon `url` the
 * send already uses — no second resolution path. Bounded by the existing
 * `HEALTHZ_PROBE_TIMEOUT_MS` (one timeout convention, not a new knob). C1
 * fail-open: returns `undefined` on ANY error / timeout / missing field — never
 * throws, never a hard daemon dependency, no new failure mode on the plain send
 * path (the envelope simply renders today's two-part form).
 */
export async function fetchSelfHostId(deps: LifecycleDeps, url: string): Promise<string | undefined> {
  try {
    const base = url.replace(/\/+$/, "");
    const res = await fetchDaemonProbe(deps, `${base}/healthz`, HEALTHZ_PROBE_TIMEOUT_MS);
    if (!res.ok || !res.json) return undefined;
    const body = (await res.json()) as { selfHostId?: unknown } | null;
    const id = body?.selfHostId;
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * This host's own identity AND where it came from, for the surfaces that must make the state legible
 * before a cross-machine message fails. Same fail-open contract as `fetchSelfHostId`: unreachable
 * daemon yields undefined rather than a new failure mode.
 */
export async function fetchSelfHostIdentity(
  deps: LifecycleDeps,
  url: string,
): Promise<{ selfHostId: string; selfHostIdSource?: string } | undefined> {
  try {
    const base = url.replace(/\/+$/, "");
    const res = await fetchDaemonProbe(deps, `${base}/healthz`, HEALTHZ_PROBE_TIMEOUT_MS);
    if (!res.ok || !res.json) return undefined;
    const body = (await res.json()) as { selfHostId?: unknown; selfHostIdSource?: unknown } | null;
    const id = body?.selfHostId;
    if (typeof id !== "string" || id.length === 0) return undefined;
    const source = body?.selfHostIdSource;
    return {
      selfHostId: id,
      ...(typeof source === "string" && source.length > 0 ? { selfHostIdSource: source } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Resolve this instance's persisted identity even during an outage; never read it from the target. */
export function resolveOriginSelfHostId(deps: LifecycleDeps): Promise<string | undefined>;
export function resolveOriginSelfHostId(): Promise<string | undefined> {
  return Promise.resolve(readLocalOrigin());
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * OPR.0.4.2.1 — status-probe-LOCAL bounded settle/retry around fetchDaemonProbe. A single /healthz
 * fetch loses to the post-restart listener bind window (process up but not yet accepting), yielding
 * a false 'down'/'unhealthy'. Retry a HARD-BOUNDED number of attempts with a short backoff so the
 * status probe reflects the ACTUAL /healthz answer. Bounded by construction: a genuine-down answers
 * nothing, every attempt fails, the final error is rethrown (reported as stopped/unhealthy) — never
 * masked, never an unbounded wait. Used ONLY by getDaemonStatus; start/stop/checkPid keep their own
 * timing (start already has its own poll loop, whose 250 ms pause also goes through deps.sleep).
 */
async function readStatusHealthEvidence(deps: LifecycleDeps, url: string): ReturnType<typeof readHealthEvidence> {
  const deadline = Date.now() + STATUS_PROBE_DEADLINE_MS;
  const response = await probeHealthzWithSettle(deps, url, deadline);
  return readHealthEvidence(response, deadline);
}

async function probeHealthzWithSettle(deps: LifecycleDeps, url: string, deadline: number): Promise<HealthProbeResponse> {
  const sleep = deps.sleep ?? defaultSleep;
  // ONE ~5s deadline for the whole status probe. Each attempt gets the REMAINING
  // budget (never a fresh 5s), so a slow-but-answering /healthz is observed within
  // the window. A probe TIMEOUT means the deadline is spent -> stop (no re-allocation);
  // only IMMEDIATE connection errors (the post-restart bind window) retry, bounded by
  // BOTH the attempt cap and the deadline. Genuine connection-refusal exhausts the
  // bounded retries and is rethrown (reported stopped/unhealthy) — never masked.
  let lastErr: unknown;
  for (let attempt = 1; attempt <= STATUS_PROBE_MAX_ATTEMPTS; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      return await fetchDaemonProbe(deps, url, remaining);
    } catch (err) {
      lastErr = err;
      if (err instanceof HealthProbeTimeoutError) break; // deadline spent — do not re-allocate a new window
      if (attempt < STATUS_PROBE_MAX_ATTEMPTS && Date.now() + STATUS_PROBE_RETRY_DELAY_MS < deadline) {
        await sleep(STATUS_PROBE_RETRY_DELAY_MS);
      }
    }
  }
  throw lastErr;
}

// V0.3.1 slice 05 kernel-rig-as-default — forward-fix #3 architectural.
// Poll GET /api/kernel/status until kernel_state reaches ready or
// partial_ready (the two "operator can use the kernel" states) or the
// timeout elapses. Used by `rig daemon start --wait-for-kernel`.
//
// Returns { ok: true, ... } on success; { ok: false, ... } with the
// last observed kernelState + detail for the CLI's 3-part error.
export interface KernelReadyResult {
  ok: boolean;
  kernelState: string | null;
  variant: string | null;
  detail: string | null;
  refusalBody?: unknown;
}

export interface WaitForKernelReadyOptions {
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly requestTimeoutMs?: number;
}

export async function waitForKernelReady(
  baseUrl: string,
  timeoutMs: number,
  pollIntervalMs = 500,
  opts?: WaitForKernelReadyOptions,
): Promise<KernelReadyResult> {
  const now = opts?.now ?? Date.now;
  const sleep = opts?.sleep ?? ((ms: number) => new Promise<void>((r) => { setTimeout(r, ms); }));
  const deadline = now() + timeoutMs;
  let last: KernelReadyResult = { ok: false, kernelState: null, variant: null, detail: null };
  while (now() < deadline) {
    const remainingMs = Math.max(1, deadline - now());
    const requestAbortMs = opts?.requestTimeoutMs !== undefined
      ? Math.max(1, opts.requestTimeoutMs)
      : remainingMs;
    try {
      // workspaces-8m9u: through DaemonClient, the one chokepoint to this home's daemon (no token since workspaces-06u5).
      const res = await new DaemonClient(baseUrl).homeFetch()(`${baseUrl}/api/kernel/status`, {
        signal: AbortSignal.timeout(requestAbortMs),
      });
      const responseBody: unknown = await res.json();
      if (refusalHintLine(responseBody) !== null) return { ...last, refusalBody: responseBody };
      if (res.ok) {
        const body = responseBody as {
          kernel_state?: string;
          variant?: string | null;
          detail?: string | null;
        };
        last = {
          ok: body.kernel_state === "ready" || body.kernel_state === "partial_ready",
          kernelState: body.kernel_state ?? null,
          variant: body.variant ?? null,
          detail: body.detail ?? null,
        };
        if (last.ok) return last;
        // Terminal non-ready states: don't keep polling.
        if (
          body.kernel_state === "auth_blocked" ||
          body.kernel_state === "spec_missing" ||
          body.kernel_state === "bootstrap_failed" ||
          body.kernel_state === "degraded" ||
          body.kernel_state === "skipped"
        ) {
          return last;
        }
      }
    } catch {
      // Transient fetch failure; keep polling until the deadline.
    }
    const sleepMs = Math.min(pollIntervalMs, Math.max(0, deadline - now()));
    if (sleepMs <= 0) break;
    await sleep(sleepMs);
  }
  return last;
}
