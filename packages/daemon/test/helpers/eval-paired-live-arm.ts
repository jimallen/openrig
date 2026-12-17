/**
 * workspaces-w1ejh (EDG U7f): Live private-instance arm runner behind `RigPairedArmDriver`
 * and `run-evals.mjs --paired --provider rig`.
 *
 * Isolates every arm inside a private loopback daemon (`OPENRIG_TEST_LISTENER=loopback`,
 * private `OPENRIG_HOME`, private `openrig.sqlite`, private `TMUX_TMPDIR`, private `HC_SOCKET` —
 * never touching a live daemon, live DB, or live seat), launches the validated v0.2 scratch rig,
 * delivers the natural prompt, waits to final idle, collects `edg_on` graph facts, records
 * authoritative private-instance ledger paths for U7b `TaskTokenLedger` measurement, and tears
 * down the scratch rig and private daemon in `finally`.
 *
 * Every process/time boundary (`startDaemon`, `execRig`, `now`, `sleep`) is injectable so tests
 * drive the REAL wiring against a fake runtime with zero model tokens spent.
 */

import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { resolveHcSocket } from "../../src/adapters/hc-client.js";
import { selfUpdateOffEnv } from "../../src/adapters/hc-runtime-requirements.js";
import { NodeSettingsFile, STDERR_DIAGNOSTIC_SINK } from "../../src/adapters/node-settings-file.js";
import { runFromDocument } from "../../src/domain/edg/ports.js";
import { codexSeatHomePath } from "../../src/domain/provider/ports.js";
import { SettingsStore } from "../../src/domain/user-settings/settings-store.js";
import { testContextUsageStore } from "./context-usage-store.js";
import { claudeIsolationReceipt } from "./eval-claude-home.js";
import { getFreeLoopbackPort, inheritedTestEnv, TEST_DAEMON_BIND_HOST, TEST_DAEMON_LISTENER } from "./daemon-entrypoint.js";
import {
  parseTaskTokenWindow,
  unmeasuredResult,
  type TaskTokenLedger,
  type TaskTokenMeasurement,
  type TaskTokenSeatRef,
  type TaskTokenWindow,
} from "./eval-ledger.js";
import {
  PI_SESSION_LEDGER_SOURCE,
  PI_SQLITE_LEDGER_SOURCE,
  PiUsageLedger,
} from "./eval-ledger-pi.js";
import type { PairedGraphFacts, PairedPromptDelivery } from "./eval-paired-report.js";
import type { LiveArmRunContext, LiveArmRunOutput } from "./eval-paired-rig-driver.js";
import type { PairedEvalRuntime } from "./eval-paired-schema.js";
import { PrivateCore } from "./hc-private-core.js";
import { fixedHostEnvironment } from "./host-environment.js";
import { waitBound, waitTimedOut } from "./wait-timeout.js";
import { claudeManagedSettingsDir, claudeSettingsGitRoots, preflightClaudeUpdateSettings } from "./claude-update-preflight.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_RIG_BIN = path.resolve(HERE, "../../../cli", "dist", "bin-wrapper.js");

export interface RigCommandOutput {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean;
}

export type LiveRigExecFn = (
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  timeoutMs?: number,
) => Promise<RigCommandOutput>;

/** Minimal private `hc` core handle owned by one paired arm (satisfied by `HcScratch` from `hc-scratch.ts`). */
export interface PrivateArmHcCore {
  readonly session: string;
  readonly socketPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  cleanup(): void;
}

export interface LiveArmDaemonHandle {
  readonly port: number;
  readonly baseUrl: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly hcSocketPath?: string;
  stop(): Promise<void>;
}

export interface PrivateArmLedgerPaths {
  readonly openrigHome: string;
  readonly claudeTranscriptPath: string | null;
  readonly codexRolloutPath: string | null;
  readonly piDbPath: string | null;
  readonly piSessionJsonlPath: string | null;
}

/** Per-run registry mapping seat sessionName -> private-instance ledger file paths (populated before teardown, read before dispose). */
export class PairedArmLedgerRegistry {
  private readonly entries: Map<string, PrivateArmLedgerPaths> = new Map();

  register(sessionName: string, paths: PrivateArmLedgerPaths): void {
    this.entries.set(sessionName, paths);
  }

  get(sessionName: string): PrivateArmLedgerPaths | undefined {
    return this.entries.get(sessionName);
  }
}

export interface LiveIsolatedRigArmDeps {
  readonly rigBin?: string;
  /** Optional seam for starting one arm's private `hc` core (default: `PrivateCore` maker). */
  readonly startHcCore?: (runtime: PairedEvalRuntime) => PrivateArmHcCore;
  readonly startDaemon?: (
    openrigHome: string,
    opts: {
      readonly isolateUserHome: boolean;
      readonly runtime: PairedEvalRuntime;
      readonly piOperatorLoginDir?: string;
    },
  ) => Promise<LiveArmDaemonHandle>;
  readonly execRig?: LiveRigExecFn;
  readonly ledgerLocator?: PairedArmLedgerRegistry;
  readonly resolveLedgerPaths?: (
    openrigHome: string,
    sessionName: string,
    runtime: PairedEvalRuntime,
  ) => PrivateArmLedgerPaths;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly pollMs?: number;
  readonly stableIdlePolls?: number;
  readonly bootTimeoutMs?: number;
  readonly turnTimeoutMs?: number;
  readonly commandTimeoutMs?: number;
  /** When true, points HOME/XDG_* to a sibling temp home beside openrigHome (used by hermetic fake-runtime tests). */
  readonly isolateUserHome?: boolean;
  /** Test seam for the system managed-settings directory. */
  readonly managedSettingsDir?: string;
  /**
   * Explicit operator Pi login folder (`pi.operator_login_dir`) to configure on the private Pi daemon.
   * Pass `null` or `""` to disable operator login linking explicitly; omit to inspect `OPENRIG_PI_OPERATOR_LOGIN_DIR`
   * or `~/.pi/agent` when `isolateUserHome` is false. Credentials stay symlink-only via `linkPiOperatorLogin`.
   */
  readonly piOperatorLoginDir?: string | null;
}

export interface PiOperatorLoginConfig {
  readonly operatorLoginDir: string | undefined;
  readonly linkOperatorModels: boolean;
}

function isRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolves the operator Pi login folder and whether `models.json` is present alongside `auth.json`
 * (using `stat` only — never opening, reading, or copying credentials).
 * Ensures `pi.link_operator_models: true` is only ever emitted when BOTH `pi.operator_login_dir`
 * is configured on the private daemon AND `<operatorDir>/models.json` exists as a regular file.
 */
export function resolvePiOperatorLoginConfig(opts: {
  readonly isolateUserHome: boolean;
  readonly explicitOperatorDir?: string | null;
  readonly parentEnv?: NodeJS.ProcessEnv;
  readonly hasFile?: (filePath: string) => boolean;
}): PiOperatorLoginConfig {
  const hasFile = opts.hasFile ?? isRegularFile;
  let candidate: string | undefined;
  if (opts.explicitOperatorDir !== undefined) {
    const trimmed = opts.explicitOperatorDir?.trim() ?? "";
    if (trimmed.length === 0) {
      return { operatorLoginDir: undefined, linkOperatorModels: false };
    }
    candidate = path.resolve(trimmed);
  } else {
    if (opts.isolateUserHome) {
      return { operatorLoginDir: undefined, linkOperatorModels: false };
    }
    const env = opts.parentEnv ?? process.env;
    const fromEnv = env["OPENRIG_PI_OPERATOR_LOGIN_DIR"]?.trim();
    if (fromEnv) {
      candidate = path.resolve(fromEnv);
    } else {
      const envHome = env["HOME"]?.trim();
      const home = envHome !== undefined && envHome.length > 0 ? envHome : os.homedir();
      candidate = path.join(home, ".pi", "agent");
    }
  }

  if (!hasFile(path.join(candidate, "auth.json"))) {
    return { operatorLoginDir: undefined, linkOperatorModels: false };
  }
  const linkOperatorModels = hasFile(path.join(candidate, "models.json"));
  return { operatorLoginDir: candidate, linkOperatorModels };
}

/**
 * Writes `<openrigHome>/config.json` through the real `SettingsStore` / `NodeSettingsFile` so the
 * private Pi daemon resolves `usage.pi_cost_facts = true` and (when available) `pi.operator_login_dir`
 * (symlink-only via `linkPiOperatorLogin`, never copying credentials).
 */
export function writePrivatePiDaemonConfig(
  openrigHome: string,
  operatorLoginDir?: string,
): string {
  mkdirSync(openrigHome, { recursive: true });
  const configPath = path.join(openrigHome, "config.json");
  const store = new SettingsStore(
    new NodeSettingsFile(configPath),
    openrigHome,
    {},
    STDERR_DIAGNOSTIC_SINK,
  );
  store.set("usage.pi_cost_facts", "true");
  if (operatorLoginDir) {
    store.set("pi.operator_login_dir", operatorLoginDir);
  }
  return configPath;
}

/**
 * Builds the isolated environment for one private-instance paired arm.
 * Always pins `OPENRIG_TEST_LISTENER=loopback`, private `OPENRIG_HOME`, private `OPENRIG_DB`,
 * private `TMUX_TMPDIR`, and private `hc` core routing (`HC_SESSION` + `XDG_RUNTIME_DIR` +
 * `XDG_STATE_HOME` verified against `hcCore.socketPath`, or fallback dead private `HC_SOCKET`
 * when called without a core), stripping any inherited seat/live routing vars.
 */
export function buildPrivateArmDaemonEnv(
  openrigHome: string,
  port: number,
  opts: {
    readonly isolateUserHome?: boolean;
    readonly parentEnv?: NodeJS.ProcessEnv;
    readonly hcCore?: PrivateArmHcCore;
    readonly runtime?: PairedEvalRuntime;
  } = {},
): Record<string, string | undefined> {
  const parent = opts.parentEnv ?? process.env;
  const inherited = inheritedTestEnv(parent);
  const resolvedHome = path.resolve(openrigHome);
  // Keep any isolated HOME as a SIBLING of openrigHome (never inside it; workspaces-o9o.36).
  const isolatedHome = path.join(path.dirname(resolvedHome), "isolated-user-home");
  const userHome = opts.isolateUserHome ? isolatedHome : (parent["HOME"] ?? isolatedHome);

  if (opts.hcCore) {
    const session = opts.hcCore.env["HC_SESSION"];
    if (!session || session === "default") {
      throw new Error(
        `buildPrivateArmDaemonEnv refused: private hc core session must be non-empty and never "default", got ${JSON.stringify(session)}`,
      );
    }
    if (!opts.hcCore.env["XDG_RUNTIME_DIR"] || !opts.hcCore.env["XDG_STATE_HOME"]) {
      throw new Error(
        "buildPrivateArmDaemonEnv refused: private hc core env must set both XDG_RUNTIME_DIR and XDG_STATE_HOME",
      );
    }
  }

  const env: Record<string, string | undefined> = {
    ...inherited,
    HOME: userHome,
    ...(opts.isolateUserHome
      ? {
          XDG_CONFIG_HOME: path.join(isolatedHome, ".config"),
          XDG_STATE_HOME: path.join(isolatedHome, ".local", "state"),
          XDG_DATA_HOME: path.join(isolatedHome, ".local", "share"),
          XDG_CACHE_HOME: path.join(isolatedHome, ".cache"),
        }
      : {}),
    ...selfUpdateOffEnv(opts.runtime ?? "claude-code"),
    TMUX_TMPDIR: path.join(resolvedHome, "tmux"),
    ...(opts.hcCore
      ? {
          HC_SESSION: opts.hcCore.env["HC_SESSION"],
          XDG_RUNTIME_DIR: opts.hcCore.env["XDG_RUNTIME_DIR"],
          XDG_STATE_HOME: opts.hcCore.env["XDG_STATE_HOME"],
        }
      : {
          HC_SOCKET: path.join(resolvedHome, "hc.sock"),
        }),
    OPENRIG_HC_NO_START_CORE: "1",
    OPENRIG_NO_PLUGIN_FETCH: "1",
    OPENRIG_HOST_MEMORY_WATCH_KILL: "0",
    OPENRIG_NO_KERNEL: "1",
    OPENRIG_HOME: resolvedHome,
    OPENRIG_DB: path.join(resolvedHome, "openrig.sqlite"),
    OPENRIG_PORT: String(port),
    OPENRIG_URL: `http://${TEST_DAEMON_BIND_HOST}:${String(port)}`,
    OPENRIG_BIND_HOST: "",
    OPENRIG_TEST_LISTENER: TEST_DAEMON_LISTENER,
  };

  if (opts.hcCore) {
    // Fail closed: verify the production socket resolver routes this daemon env ONLY to the private core's socket.
    const resolvedSocket = resolveHcSocket(env, userHome);
    if (resolvedSocket !== opts.hcCore.socketPath) {
      throw new Error(
        `buildPrivateArmDaemonEnv refused: resolved hc socket ${resolvedSocket} does not match private core socket ${opts.hcCore.socketPath}`,
      );
    }
  }

  return env;
}

export function defaultStartPrivateHcCore(makeCore: () => Pick<PrivateCore, "env" | "start" | "stop"> = () => new PrivateCore(), runtime: PairedEvalRuntime = "claude-code"): PrivateArmHcCore {
  // Route through OpenRig's canonical PrivateCore maker (hc-private-core.ts), which allocates its root
  // under hcScratchBase, checks the platform socket-length bound, arms PrivateCoreGuard, and cleans up on stop().
  const core = makeCore();
  applyPrivateArmCoreEnv(core.env, runtime);
  core.start();
  const socketPath = resolveHcSocket(core.env, core.env["HOME"]);
  const session = core.env["HC_SESSION"] ?? `p${String(process.pid)}`;
  return {
    session,
    socketPath,
    env: core.env,
    cleanup: () => { core.stop(); },
  };
}

/** The hc server passes its own environment to terminals it starts. */
export function applyPrivateArmCoreEnv(env: NodeJS.ProcessEnv, runtime: PairedEvalRuntime = "claude-code"): void {
  Object.assign(env, selfUpdateOffEnv(runtime));
}

function defaultExecRig(rigBin: string): LiveRigExecFn {
  return (args, env, cwd, timeoutMs = 60_000) => {
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) {
      if (v !== undefined) cleanEnv[k] = v;
    }
    return new Promise((resolve) => {
      execFile(
        process.execPath,
        [rigBin, ...args],
        { env: cleanEnv, cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" },
        (err, stdout, stderr) => {
          const execText = (value: string | null | undefined): string => value ?? "";
          const errCode = err ? (err as NodeJS.ErrnoException & { code?: number | string }).code : undefined;
          const code = typeof errCode === "number" ? errCode : err ? 1 : 0;
          const timedOut = Boolean(err && (err as NodeJS.ErrnoException & { killed?: boolean }).killed);
          resolve({
            code,
            stdout: execText(stdout),
            stderr: execText(stderr),
            ...(timedOut ? { timedOut: true } : {}),
          });
        },
      );
    });
  };
}

async function defaultStartPrivateDaemon(
  openrigHome: string,
  opts: {
    readonly isolateUserHome: boolean;
    readonly runtime: PairedEvalRuntime;
    readonly piOperatorLoginDir?: string;
  },
  execRig: LiveRigExecFn,
  rigBin: string,
  startHcCore: (runtime: PairedEvalRuntime) => PrivateArmHcCore,
): Promise<LiveArmDaemonHandle> {
  if (!existsSync(rigBin)) {
    throw new Error(`RigPairedArmDriver: rig CLI is not built at ${rigBin} — run 'npm run build -w packages/cli' first`);
  }
  mkdirSync(openrigHome, { recursive: true });
  mkdirSync(path.join(openrigHome, "tmux"), { recursive: true });

  // Configure Pi per-call cost facts and (when configured) operator login dir on the private daemon's config.json.
  // Credentials remain symlink-only via `linkPiOperatorLogin` at launch.
  if (opts.runtime === "pi") {
    writePrivatePiDaemonConfig(openrigHome, opts.piOperatorLoginDir);
  }

  // workspaces-90d91 (U7h): start a dedicated private `hc` core for this arm (never the host's live core),
  // and guarantee its verified teardown on both failed start and normal arm stop.
  const hcCore = startHcCore(opts.runtime);
  let env: Record<string, string | undefined>;
  let port: number;
  try {
    if (opts.runtime === "claude-code" && hcCore.env["DISABLE_UPDATES"] !== "1") {
      throw new Error("paired eval refused: private hc core must disable Claude updates before starting");
    }
    port = await getFreeLoopbackPort();
    env = buildPrivateArmDaemonEnv(openrigHome, port, { isolateUserHome: opts.isolateUserHome, hcCore, runtime: opts.runtime });
    if (opts.isolateUserHome && env["HOME"]) {
      mkdirSync(env["HOME"], { recursive: true });
    }

    // OPENRIG_TEST_LISTENER is pinned to "loopback" in buildPrivateArmDaemonEnv above.
    const startRes = await execRig(["daemon", "start", "--port", String(port)], env, openrigHome, 45_000);
    if (startRes.code !== 0) {
      throw new Error(
        `RigPairedArmDriver: private daemon failed to start on 127.0.0.1:${String(port)} `
          + `(code=${String(startRes.code)}): ${(startRes.stderr || startRes.stdout).trim().slice(0, 400)}`,
      );
    }
  } catch (err) {
    try {
      hcCore.cleanup();
    } catch (cleanupErr) {
      console.error("[eval-paired-live-arm] private hc core cleanup failed after start error:", cleanupErr);
    }
    throw err;
  }

  const baseUrl = `http://${TEST_DAEMON_BIND_HOST}:${String(port)}`;
  let stopped = false;
  return {
    port,
    baseUrl,
    env,
    hcSocketPath: hcCore.socketPath,
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      let cleanupFailure: Error | null = null;
      try {
        await execRig(["daemon", "stop"], env, openrigHome, 20_000).catch((err: unknown) => {
          console.error("[eval-paired-live-arm] private daemon stop failed:", err);
        });
      } finally {
        try {
          hcCore.cleanup();
        } catch (cleanupErr: unknown) {
          console.error("[eval-paired-live-arm] private hc core cleanup failed:", cleanupErr);
          cleanupFailure = cleanupErr instanceof Error ? cleanupErr : new Error(String(cleanupErr));
        }
      }
      if (cleanupFailure !== null) {
        throw cleanupFailure;
      }
    },
  };
}

function findNewestMatchingFile(rootDir: string, predicate: (name: string) => boolean): string | null {
  if (!existsSync(rootDir)) return null;
  let newestPath: string | null = null;
  let newestMtime = -1;
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      let lst;
      try {
        lst = lstatSync(full);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        walk(full);
      } else if (lst.isFile() && predicate(entry.name)) {
        const mtime = statSync(full).mtimeMs;
        if (mtime > newestMtime) {
          newestMtime = mtime;
          newestPath = full;
        }
      }
    }
  };
  walk(rootDir);
  return newestPath;
}

/** Resolves the authoritative private-instance usage record paths for one arm inside `openrigHome`. */
export function resolvePrivateArmLedgerPaths(
  openrigHome: string,
  sessionName: string,
  runtime: PairedEvalRuntime,
): PrivateArmLedgerPaths {
  let claudeTranscriptPath: string | null = null;
  if (runtime === "claude-code") {
    try {
      const db = new Database(":memory:");
      try {
        const store = testContextUsageStore(db, { host: fixedHostEnvironment(), stateDir: openrigHome });
        const usage = store.readAndNormalize(sessionName);
        if (usage.transcriptPath && existsSync(usage.transcriptPath)) {
          claudeTranscriptPath = usage.transcriptPath;
        }
      } finally {
        db.close();
      }
    } catch {
      claudeTranscriptPath = null;
    }
  }

  const codexRolloutPath = runtime === "codex"
    ? findNewestMatchingFile(
        path.join(codexSeatHomePath(openrigHome, sessionName), "sessions"),
        (name) => name.startsWith("rollout-") && name.endsWith(".jsonl"),
      )
    : null;

  const candidateDb = path.join(openrigHome, "openrig.sqlite");
  const piDbPath = runtime === "pi" && existsSync(candidateDb) ? candidateDb : null;
  const piSessionJsonlPath = runtime === "pi"
    ? findNewestMatchingFile(
        path.join(openrigHome, "state", "pi", sessionName, "sessions"),
        (name) => name.endsWith(".jsonl"),
      )
    : null;

  return { openrigHome, claudeTranscriptPath, codexRolloutPath, piDbPath, piSessionJsonlPath };
}

/** Reads EDG `run.json` receipts written under `<openrigHome>/graphs/*` for an `edg_on` arm. */
export function collectEdgGraphFacts(openrigHome: string): PairedGraphFacts {
  const graphsRoot = path.join(openrigHome, "graphs");
  if (!existsSync(graphsRoot)) {
    return { graphRuns: 0, certifiedBypasses: 0, guardMissHalts: 0, graphResumes: 0 };
  }
  let graphRuns = 0;
  let certifiedBypasses = 0;
  let guardMissHalts = 0;
  let graphResumes = 0;

  let entries;
  try {
    entries = readdirSync(graphsRoot, { withFileTypes: true });
  } catch {
    return { graphRuns: 0, certifiedBypasses: 0, guardMissHalts: 0, graphResumes: 0 };
  }

  for (const entry of entries) {
    const dirPath = path.join(graphsRoot, entry.name);
    let lst;
    try {
      lst = lstatSync(dirPath);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
    const runPath = path.join(dirPath, "run.json");
    if (!existsSync(runPath)) continue;
    try {
      if (lstatSync(runPath).isSymbolicLink()) continue;
      const run = runFromDocument(readFileSync(runPath, "utf8"));
      if (run === null) continue;
      graphRuns += 1;
      certifiedBypasses += run.certificates.length;
      if (run.halt?.kind === "guard_miss") {
        guardMissHalts += 1;
      }
      if (run.attempt > 1) {
        graphResumes += run.attempt - 1;
      }
    } catch {
      // Unreadable run.json is ignored here; acceptance + ledger still grade the arm truthfully.
    }
  }

  return { graphRuns, certifiedBypasses, guardMissHalts, graphResumes };
}

interface ParsedUpOutput {
  readonly rigId: string | null;
  readonly status: string | null;
}

/** Deterministic canonical session name for our v0.2 paired scratch rig (`pods[0].id="eval"`, `members[0].id="builder"`). */
export function canonicalPairedSeatSessionName(rigName: string): string {
  return `eval-builder@${rigName}`;
}

function parseRigUpJson(stdout: string): ParsedUpOutput {
  const parsed = JSON.parse(stdout) as Record<string, unknown>;
  const rigId = typeof parsed["rigId"] === "string" && parsed["rigId"].length > 0 ? parsed["rigId"] : null;
  const status = typeof parsed["status"] === "string" ? parsed["status"] : null;
  return { rigId, status };
}

/**
 * Extracts node rows from the real `rig ps --nodes --rig <rigName> --json` output
 * (`NodeEntry[]` top-level array by default, or `{ entries: NodeEntry[] }` when enveloped).
 */
function parsePsNodeEntries(stdout: string): Record<string, unknown>[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  const rawList = Array.isArray(parsed)
    ? parsed
    : (parsed !== null && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>)["entries"])
        ? ((parsed as Record<string, unknown>)["entries"] as unknown[])
        : []);
  const out: Record<string, unknown>[] = [];
  for (const item of rawList) {
    if (item !== null && typeof item === "object" && !Array.isArray(item)) {
      out.push(item as Record<string, unknown>);
    }
  }
  return out;
}

/** Resolves the seat's `canonicalSessionName` from `rig ps --nodes --rig <rigName> --json`. */
export function parseSeatSessionNameFromPs(stdout: string, rigName: string): string | null {
  const entries = parsePsNodeEntries(stdout);
  for (const rec of entries) {
    const entryRigName = rec["rigName"];
    const name = rec["canonicalSessionName"];
    if (typeof name !== "string" || name.length === 0) continue;
    if (entryRigName === rigName || name.endsWith(`@${rigName}`)) {
      return name;
    }
  }
  return null;
}

/**
 * Extracts the real `agentActivity.state` (`"running" | "needs_input" | "idle" | "unknown"`)
 * for `sessionName` from `rig ps --nodes --rig <rigName> --json` output.
 */
export function parseSeatActivityStateFromPs(stdout: string, sessionName: string): string | null {
  const entries = parsePsNodeEntries(stdout);
  for (const rec of entries) {
    if (rec["canonicalSessionName"] !== sessionName) continue;
    const act = rec["agentActivity"];
    if (act !== null && typeof act === "object" && !Array.isArray(act)) {
      const state = (act as Record<string, unknown>)["state"];
      if (typeof state === "string") return state;
    }
  }
  return null;
}

/** The seat's `agentActivity` as `rig ps --nodes --json` reports it: the state, the hook event behind it, and whether it is stale. */
export interface SeatActivityReading {
  readonly state: string;
  readonly rawEvent: string | null;
  readonly stale: boolean;
}

/** Extracts `sessionName`'s `agentActivity` (state, rawEvent, stale) from `rig ps --nodes --rig <rigName> --json` output. */
export function parseSeatActivityFromPs(stdout: string, sessionName: string): SeatActivityReading | null {
  for (const rec of parsePsNodeEntries(stdout)) {
    if (rec["canonicalSessionName"] !== sessionName) continue;
    const act = rec["agentActivity"];
    if (act === null || typeof act !== "object" || Array.isArray(act)) return null;
    const fields = act as Record<string, unknown>;
    const state = fields["state"];
    if (typeof state !== "string") return null;
    const rawEvent = fields["rawEvent"];
    return { state, rawEvent: typeof rawEvent === "string" ? rawEvent : null, stale: fields["stale"] === true };
  }
  return null;
}

/**
 * workspaces-q0ygw.1.8: the hook events that end a turn. Claude Code and Codex relay `Stop`; the Pi runner maps `agent_end` to
 * `Stop` (pi-runner). `SessionEnd` also reads idle but means the session ended, which is no startup turn's end.
 */
const TURN_END_HOOK_EVENTS: ReadonlySet<string> = new Set(["Stop", "stop"]);

/**
 * workspaces-q0ygw.1.8: the boot poll's `rig ps` argv. The default `--json` is the compact projection, which cuts `agentActivity` to
 * `{state}` (cli ps.ts); `--fields` carries the field whole, so the poll can see `rawEvent` and `stale`.
 */
export function startupTurnPsArgs(rigName: string): string[] {
  return ["ps", "--nodes", "--rig", rigName, "--json", "--fields", "rigName,canonicalSessionName,agentActivity"];
}

/** A boot poll is positive evidence that the startup turn has ended: the seat is idle and either a fresh turn-end hook says so, or
 *  `running` was seen earlier in this wait. A structural idle (no hook yet, `rawEvent` absent) with no running seen is not. */
function startupTurnEndSignal(reading: SeatActivityReading, sawRunning: boolean): "turn_end_hook" | "running_then_idle" | null {
  if (reading.state !== "idle") return null;
  // The store maps SessionEnd to idle (agent-activity-store.ts), but a session that ended is not a turn that ended: never positive.
  if (reading.rawEvent === "SessionEnd") return null;
  if (!reading.stale && reading.rawEvent !== null && TURN_END_HOOK_EVENTS.has(reading.rawEvent)) return "turn_end_hook";
  return sawRunning ? "running_then_idle" : null;
}

/**
 * workspaces-q0ygw.1.8: waits for the seat's startup turn (the session-identity paste every member gets after it is ready) to end,
 * by a positive signal held for `stableIdlePolls` consecutive polls; a poll that is not positive resets the count, so a second
 * startup turn is waited out too. Never settles on one idle poll and has no grace path: if the end is never seen within the bound,
 * the arm fails closed without sending, because a prompt sent into the startup turn would put that turn's calls in the window.
 */
async function waitForStartupTurnEnd(opts: {
  readonly execRig: LiveRigExecFn;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly rigName: string;
  readonly sessionName: string;
  readonly pollMs: number;
  readonly stableIdlePolls: number;
  readonly timeoutMs: number;
  readonly sleep: (ms: number) => Promise<void>;
}): Promise<"turn_end_hook" | "running_then_idle"> {
  const bound = waitBound(opts.timeoutMs);
  let sawRunning = false;
  let consecutive = 0;
  let lastReading: SeatActivityReading | null = null;

  while (!bound.expired()) {
    const ps = await opts.execRig(startupTurnPsArgs(opts.rigName), opts.env, opts.cwd, 15_000);
    const reading = ps.code === 0 ? parseSeatActivityFromPs(ps.stdout, opts.sessionName) : null;
    lastReading = reading;
    if (reading?.state === "running") sawRunning = true;
    const signal = reading === null ? null : startupTurnEndSignal(reading, sawRunning);
    if (signal === null) {
      consecutive = 0;
    } else {
      consecutive += 1;
      if (consecutive >= opts.stableIdlePolls) return signal;
    }
    await opts.sleep(opts.pollMs);
  }
  throw waitTimedOut(
    `RigPairedArmDriver: seat '${opts.sessionName}' startup turn end not observed within ${String(opts.timeoutMs)}ms`
      + ` (running seen: ${String(sawRunning)}); the prompt was not sent`,
    bound,
    `last activity ${describeActivity(lastReading)}`,
  );
}

function describeActivity(reading: SeatActivityReading | null): string {
  return reading === null ? "none" : `${reading.state}/${reading.rawEvent ?? "no-hook"}${reading.stale ? "/stale" : ""}`;
}

/** Waits for the task turn to end: `running` seen then `stableIdlePolls` idle polls, or 2 extra idle grace polls when no running was seen. */
async function waitForTaskTurnIdle(opts: {
  readonly execRig: LiveRigExecFn;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly rigName: string;
  readonly sessionName: string;
  readonly pollMs: number;
  readonly stableIdlePolls: number;
  readonly timeoutMs: number;
  readonly sleep: (ms: number) => Promise<void>;
}): Promise<void> {
  const bound = waitBound(opts.timeoutMs);
  let consecutiveIdle = 0;
  let sawWork = false;

  while (!bound.expired()) {
    const ps = await opts.execRig(["ps", "--nodes", "--rig", opts.rigName, "--json"], opts.env, opts.cwd, 15_000);
    if (ps.code === 0) {
      const activity = parseSeatActivityStateFromPs(ps.stdout, opts.sessionName);
      if (activity === "running") {
        sawWork = true;
        consecutiveIdle = 0;
      } else if (activity === "idle") {
        // After prompt delivery, observing `running` settles after `stableIdlePolls` consecutive idle
        // polls; if `running` was never observed (e.g. an ultra-fast turn or 1-poll ps snapshot lag),
        // require 2 extra consecutive idle grace polls before settling so we never exit early.
        consecutiveIdle += 1;
        const requiredIdlePolls = sawWork ? opts.stableIdlePolls : opts.stableIdlePolls + 2;
        if (consecutiveIdle >= requiredIdlePolls) return;
      } else {
        consecutiveIdle = 0;
      }
    }
    await opts.sleep(opts.pollMs);
  }
  throw waitTimedOut(
    `RigPairedArmDriver: seat '${opts.sessionName}' did not reach idle during turn within ${String(opts.timeoutMs)}ms`,
    bound,
  );
}

/**
 * Dynamic Pi ledger adapter for live `--provider rig` runs: resolves each arm's private
 * `openrig.sqlite` (`pi_usage_entries`, primary) or session JSONL (parity) from `PairedArmLedgerRegistry`.
 */
export class DynamicPrivatePiLedger implements TaskTokenLedger {
  private readonly registry: PairedArmLedgerRegistry;

  constructor(registry: PairedArmLedgerRegistry) {
    this.registry = registry;
  }

  async measure(seat: TaskTokenSeatRef, window: TaskTokenWindow): Promise<TaskTokenMeasurement> {
    parseTaskTokenWindow(window);
    const paths = this.registry.get(seat.sessionName);
    if (!paths) {
      return unmeasuredResult(PI_SESSION_LEDGER_SOURCE, ["pi_missing_arm_registration"]);
    }
    let sawSqlite = false;
    if (paths.piDbPath && existsSync(paths.piDbPath)) {
      sawSqlite = true;
      const sqliteLedger = new PiUsageLedger({ kind: "sqlite", dbPath: paths.piDbPath });
      const res = await sqliteLedger.measure(seat, window);
      const hasFailClosed =
        res.warnings.length > 0
        || res.uncachedInputTokens === "unmeasured"
        || res.outputTokensIncludingReasoning === "unmeasured"
        || res.cacheReadTokens === "unmeasured"
        || res.cacheWriteTokens === "unmeasured";
      if (res.turns > 0 || hasFailClosed) return res;
    }
    if (paths.piSessionJsonlPath) {
      const jsonlLedger = new PiUsageLedger({
        kind: "jsonl",
        resolveRecordPath: () => paths.piSessionJsonlPath,
      });
      const res = await jsonlLedger.measure(seat, window);
      const hasFailClosed =
        res.warnings.length > 0
        || res.uncachedInputTokens === "unmeasured"
        || res.outputTokensIncludingReasoning === "unmeasured"
        || res.cacheReadTokens === "unmeasured"
        || res.cacheWriteTokens === "unmeasured";
      if (res.turns > 0 || hasFailClosed) return res;
      return unmeasuredResult(PI_SESSION_LEDGER_SOURCE, ["pi_no_usage_recorded", ...res.warnings]);
    }
    // workspaces-90d91 (U7h): an arm that never launched/ran (0 usage rows in openrig.sqlite and no
    // Pi session JSONL) MUST report as unmeasured, never as "measured 0".
    return unmeasuredResult(
      sawSqlite ? PI_SQLITE_LEDGER_SOURCE : PI_SESSION_LEDGER_SOURCE,
      [sawSqlite ? "pi_no_usage_recorded" : "pi_missing_record_path"],
    );
  }
}

/**
 * Builds the default live private-instance arm runner (`runIsolatedRigArm`) for `RigPairedArmDriver`.
 * Every step uses the private daemon's isolated env (`OPENRIG_TEST_LISTENER=loopback`, private
 * `OPENRIG_HOME` & DB), tearing down both the scratch rig and private daemon in `finally`.
 */
export function createLiveIsolatedRigArmRunner(
  deps: LiveIsolatedRigArmDeps = {},
): (ctx: LiveArmRunContext) => Promise<LiveArmRunOutput> {
  const rigBin = deps.rigBin ?? DEFAULT_RIG_BIN;
  const execRig = deps.execRig ?? defaultExecRig(rigBin);
  const startHcCore = deps.startHcCore ?? ((runtime: PairedEvalRuntime) => defaultStartPrivateHcCore(undefined, runtime));
  const startDaemon = deps.startDaemon
    ?? ((home, opts) => defaultStartPrivateDaemon(home, opts, execRig, rigBin, startHcCore));
  const resolveLedger = deps.resolveLedgerPaths ?? resolvePrivateArmLedgerPaths;
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollMs = deps.pollMs ?? 2_000;
  const stableIdlePolls = deps.stableIdlePolls ?? 2;
  const bootTimeoutMs = deps.bootTimeoutMs ?? 120_000;
  const turnTimeoutMs = deps.turnTimeoutMs ?? 600_000;
  const commandTimeoutMs = deps.commandTimeoutMs ?? 60_000;
  const isolateUserHome = deps.isolateUserHome ?? false;

  return async (ctx: LiveArmRunContext): Promise<LiveArmRunOutput> => {
    const armStartedMs = now().getTime();
    let daemon: LiveArmDaemonHandle | null = null;
    let spawnedRigId: string | null = null;
    let seatSessionName = canonicalPairedSeatSessionName(ctx.rigName);
    let occupantGeneration: string | undefined;
    let startIso = now().toISOString();
    let endIso: string;
    let graphFacts: PairedGraphFacts | null = null;
    let armError: string | null = null;
    let delivery: PairedPromptDelivery = { mode: "unverified", reason: "arm_failed_before_send" };

    try {
      if (ctx.request.runtime === "claude-code") {
        const env = buildPrivateArmDaemonEnv(ctx.openrigHome, 1, { isolateUserHome, runtime: "claude-code" });
        const home = env["HOME"];
        if (!home) throw new Error("Claude update preflight cannot resolve the arm home");
        // workspaces-o0fxd: the claude member runs with claude_config_dir = the eval home, so its user settings are
        // <evalHome>/settings.json. That is the file the preflight must read; an arm with no eval home is refused.
        if (!ctx.claudeHome) throw new Error("Claude update preflight refused: a claude-code arm has no eval Claude home");
        preflightClaudeUpdateSettings({
          home, workspaceDir: ctx.workspaceDir, managedDir: deps.managedSettingsDir ?? claudeManagedSettingsDir(process.platform),
          configDir: ctx.claudeHome.evalHome,
          ...claudeSettingsGitRoots(ctx.workspaceDir),
        });
      }
      const piOperatorLoginDir = ctx.request.runtime === "pi"
        ? (ctx.piOperatorLoginDir
            ?? resolvePiOperatorLoginConfig({
                isolateUserHome,
                ...(deps.piOperatorLoginDir !== undefined ? { explicitOperatorDir: deps.piOperatorLoginDir } : {}),
              }).operatorLoginDir)
        : undefined;
      daemon = await startDaemon(ctx.openrigHome, {
        isolateUserHome,
        runtime: ctx.request.runtime,
        ...(piOperatorLoginDir !== undefined ? { piOperatorLoginDir } : {}),
      });

      const upRes = await execRig(["up", ctx.rigSpecPath, "--json"], daemon.env, ctx.workspaceDir, commandTimeoutMs);
      if (upRes.code !== 0) {
        // workspaces-keq00: the whole output; a 400-character cut ended r2's arm-2 report at `"reason":"`.
        throw new Error(`rig up failed (code=${String(upRes.code)}): ${(upRes.stderr || upRes.stdout).trim()}`);
      }
      const up = parseRigUpJson(upRes.stdout);
      spawnedRigId = up.rigId;
      if (up.status !== "completed" || !up.rigId) {
        throw new Error(`rig up did not launch a rig (status=${up.status ?? "?"}, rigId=${up.rigId ?? "?"})`);
      }

      // Derive the canonical seat session name from `rig ps --nodes --rig <rigName> --json`
      // (never regex-scraping `attachCommand`), falling back to the known v0.2 seat name `eval-builder@${ctx.rigName}`.
      const discoveryPs = await execRig(["ps", "--nodes", "--rig", ctx.rigName, "--json"], daemon.env, ctx.workspaceDir, 15_000);
      if (discoveryPs.code === 0) {
        const discovered = parseSeatSessionNameFromPs(discoveryPs.stdout, ctx.rigName);
        if (discovered) {
          seatSessionName = discovered;
        }
      }

      // Capture occupant generation identity via `rig whoami` when available.
      const whoRes = await execRig(["whoami", "--session", seatSessionName, "--json"], daemon.env, ctx.workspaceDir, commandTimeoutMs);
      if (whoRes.code === 0) {
        try {
          const who = JSON.parse(whoRes.stdout) as Record<string, unknown>;
          const identity = (who["identity"] ?? who) as Record<string, unknown>;
          const gen = identity["occupantGeneration"] ?? identity["occupant_generation"] ?? identity["generation"];
          if (typeof gen === "string" && gen.length > 0) occupantGeneration = gen;
        } catch {
          // Optional occupantGeneration; keep undefined when unreadable.
        }
      }

      // workspaces-q0ygw.1.8: the task token window opens only after the startup turn has ended, by a positive signal.
      let startupSignal: "turn_end_hook" | "running_then_idle";
      try {
        startupSignal = await waitForStartupTurnEnd({
          execRig,
          env: daemon.env,
          cwd: ctx.workspaceDir,
          rigName: ctx.rigName,
          sessionName: seatSessionName,
          pollMs,
          stableIdlePolls,
          timeoutMs: bootTimeoutMs,
          sleep,
        });
      } catch (bootErr) {
        // Whatever ended the boot wait (its bound, or a rig command that threw), the startup turn's end was not observed.
        delivery = { mode: "unverified", reason: "startup_turn_end_not_observed" };
        throw bootErr;
      }

      startIso = now().toISOString();
      const sendRes = await execRig(
        ["send", "--raw", "--", seatSessionName, ctx.request.prompt],
        daemon.env,
        ctx.workspaceDir,
        commandTimeoutMs,
      );
      if (sendRes.code !== 0) {
        delivery = { mode: "unverified", reason: "send_failed" };
        throw new Error(`rig send failed (code=${String(sendRes.code)}): ${(sendRes.stderr || sendRes.stdout).trim().slice(0, 400)}`);
      }
      delivery = { mode: "after_startup_turn", signal: startupSignal };

      await waitForTaskTurnIdle({
        execRig,
        env: daemon.env,
        cwd: ctx.workspaceDir,
        rigName: ctx.rigName,
        sessionName: seatSessionName,
        pollMs,
        stableIdlePolls,
        timeoutMs: turnTimeoutMs,
        sleep,
      });
      endIso = now().toISOString();

      // workspaces-o0fxd: a claude-code arm's Claude state must have gone to the eval home, never the operator's.
      if (ctx.request.runtime === "claude-code") {
        if (!ctx.claudeHome) throw new Error("claude_isolation_receipt: a claude-code arm ran without an eval Claude home");
        const receipt = claudeIsolationReceipt({
          evalHome: ctx.claudeHome.evalHome,
          operatorHomes: [ctx.claudeHome.operatorHome, ctx.claudeHome.accountHome, ...(daemon.env["HOME"] ? [daemon.env["HOME"]] : [])],
          workspaceDir: ctx.workspaceDir,
        });
        if (receipt !== null) throw new Error(receipt);
      }

      if (ctx.request.arm.includeEdgSkill) {
        graphFacts = collectEdgGraphFacts(ctx.openrigHome);
      }
    } catch (err) {
      console.error("[eval-paired-live-arm] arm failed:", err);
      endIso = now().toISOString();
      armError = err instanceof Error ? err.message : String(err);
    } finally {
      // Register authoritative private-instance ledger paths BEFORE tearing down daemon (and BEFORE dispose removes openrigHome).
      if (deps.ledgerLocator) {
        deps.ledgerLocator.register(
          seatSessionName,
          resolveLedger(ctx.openrigHome, seatSessionName, ctx.request.runtime),
        );
      }
      if (daemon && spawnedRigId) {
        await execRig(["down", spawnedRigId], daemon.env, ctx.workspaceDir, commandTimeoutMs).catch(() => { return; });
      }
      if (daemon) {
        try {
          await daemon.stop();
        } catch (stopErr: unknown) {
          const stopMsg = stopErr instanceof Error ? stopErr.message : String(stopErr);
          const detail = `daemon stop/cleanup failed: ${stopMsg}`;
          armError = armError === null ? detail : `${armError}; ${detail}`;
        }
      }
    }

    const wallClockMs = Math.max(0, now().getTime() - armStartedMs);
    return {
      seat: {
        runtime: ctx.request.runtime,
        sessionName: seatSessionName,
        ...(occupantGeneration !== undefined ? { occupantGeneration } : {}),
      },
      window: { startIso, endIso },
      wallClockMs,
      graphFacts,
      error: armError,
      delivery,
    };
  };
}
