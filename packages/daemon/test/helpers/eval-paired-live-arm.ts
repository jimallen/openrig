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
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { runFromDocument } from "../../src/domain/edg/ports.js";
import { codexSeatHomePath } from "../../src/domain/provider/ports.js";
import { testContextUsageStore } from "./context-usage-store.js";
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
  PiUsageLedger,
} from "./eval-ledger-pi.js";
import type { PairedGraphFacts } from "./eval-paired-report.js";
import type { LiveArmRunContext, LiveArmRunOutput } from "./eval-paired-rig-driver.js";
import type { PairedEvalRuntime } from "./eval-paired-schema.js";
import { fixedHostEnvironment } from "./host-environment.js";
import { waitBound, waitTimedOut } from "./wait-timeout.js";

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

export interface LiveArmDaemonHandle {
  readonly port: number;
  readonly baseUrl: string;
  readonly env: Readonly<Record<string, string | undefined>>;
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
  readonly startDaemon?: (
    openrigHome: string,
    opts: { readonly isolateUserHome: boolean; readonly runtime: PairedEvalRuntime },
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
}

/**
 * Builds the isolated environment for one private-instance paired arm.
 * Always pins `OPENRIG_TEST_LISTENER=loopback`, private `OPENRIG_HOME`, private `OPENRIG_DB`,
 * private `TMUX_TMPDIR`, and private `HC_SOCKET`, stripping any inherited seat/live routing vars.
 */
export function buildPrivateArmDaemonEnv(
  openrigHome: string,
  port: number,
  opts: {
    readonly isolateUserHome?: boolean;
    readonly parentEnv?: NodeJS.ProcessEnv;
  } = {},
): Record<string, string | undefined> {
  const parent = opts.parentEnv ?? process.env;
  const inherited = inheritedTestEnv(parent);
  const resolvedHome = path.resolve(openrigHome);
  // Keep any isolated HOME as a SIBLING of openrigHome (never inside it; workspaces-o9o.36).
  const isolatedHome = path.join(path.dirname(resolvedHome), "isolated-user-home");
  const userHome = opts.isolateUserHome ? isolatedHome : (parent["HOME"] ?? isolatedHome);

  return {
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
    TMUX_TMPDIR: path.join(resolvedHome, "tmux"),
    HC_SOCKET: path.join(resolvedHome, "hc.sock"),
    OPENRIG_HC_NO_START_CORE: "1",
    OPENRIG_NO_PLUGIN_FETCH: "1",
    OPENRIG_HOST_MEMORY_WATCH_KILL: "0",
    OPENRIG_NO_KERNEL: "1",
    OPENRIG_HOME: resolvedHome,
    OPENRIG_DB: path.join(resolvedHome, "openrig.sqlite"),
    OPENRIG_PORT: String(port),
    OPENRIG_URL: `http://${TEST_DAEMON_BIND_HOST}:${port}`,
    OPENRIG_BIND_HOST: "",
    OPENRIG_TEST_LISTENER: TEST_DAEMON_LISTENER,
  };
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
          const errCode = err ? (err as NodeJS.ErrnoException & { code?: number | string }).code : undefined;
          const code = typeof errCode === "number" ? errCode : err ? 1 : 0;
          const timedOut = Boolean(err && (err as NodeJS.ErrnoException & { killed?: boolean }).killed);
          resolve({
            code,
            stdout: stdout ?? "",
            stderr: stderr ?? "",
            ...(timedOut ? { timedOut: true } : {}),
          });
        },
      );
    });
  };
}

async function defaultStartPrivateDaemon(
  openrigHome: string,
  opts: { readonly isolateUserHome: boolean; readonly runtime: PairedEvalRuntime },
  execRig: LiveRigExecFn,
  rigBin: string,
): Promise<LiveArmDaemonHandle> {
  if (!existsSync(rigBin)) {
    throw new Error(`RigPairedArmDriver: rig CLI is not built at ${rigBin} — run 'npm run build -w packages/cli' first`);
  }
  mkdirSync(openrigHome, { recursive: true });
  mkdirSync(path.join(openrigHome, "tmux"), { recursive: true });

  // Enable Pi per-call cost facts on the private eval daemon so `pi_usage_entries` is populated.
  if (opts.runtime === "pi") {
    const settingsPath = path.join(openrigHome, "settings.json");
    writeFileSync(settingsPath, `${JSON.stringify({ usage: { pi_cost_facts: true } }, null, 2)}\n`, "utf8");
  }

  const port = await getFreeLoopbackPort();
  const env = buildPrivateArmDaemonEnv(openrigHome, port, { isolateUserHome: opts.isolateUserHome });
  if (opts.isolateUserHome && env["HOME"]) {
    mkdirSync(env["HOME"], { recursive: true });
  }

  // OPENRIG_TEST_LISTENER is pinned to "loopback" in buildPrivateArmDaemonEnv above.
  const startRes = await execRig(["daemon", "start", "--port", String(port)], env, openrigHome, 45_000);
  if (startRes.code !== 0) {
    throw new Error(
      `RigPairedArmDriver: private daemon failed to start on 127.0.0.1:${port} `
        + `(code=${startRes.code}): ${(startRes.stderr || startRes.stdout).trim().slice(0, 400)}`,
    );
  }

  const baseUrl = `http://${TEST_DAEMON_BIND_HOST}:${port}`;
  let stopped = false;
  return {
    port,
    baseUrl,
    env,
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      await execRig(["daemon", "stop"], env, openrigHome, 20_000).catch(() => {});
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
  readonly sessionName: string | null;
  readonly status: string | null;
}

function parseRigUpJson(stdout: string): ParsedUpOutput {
  const parsed = JSON.parse(stdout) as Record<string, unknown>;
  const rigId = typeof parsed["rigId"] === "string" && parsed["rigId"].length > 0 ? parsed["rigId"] : null;
  const status = typeof parsed["status"] === "string" ? parsed["status"] : null;
  const attach = typeof parsed["attachCommand"] === "string" ? parsed["attachCommand"] : "";
  const attachMatch = /-t\s+(\S+)/.exec(attach);
  if (attachMatch?.[1]) {
    return { rigId: rigId ?? attachMatch[1].split("@").pop() ?? null, sessionName: attachMatch[1], status };
  }
  const directSession = typeof parsed["sessionName"] === "string" && parsed["sessionName"].length > 0
    ? parsed["sessionName"]
    : null;
  return { rigId, sessionName: directSession, status };
}

function parseSeatActivityFromPs(stdout: string, sessionName: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const nodes = Array.isArray(parsed)
    ? parsed
    : (parsed !== null && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>)["nodes"])
        ? ((parsed as Record<string, unknown>)["nodes"] as unknown[])
        : []);
  for (const item of nodes) {
    if (item === null || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const name = rec["canonicalSessionName"] ?? rec["sessionName"] ?? rec["session"];
    if (name !== sessionName) continue;
    const act = rec["agentActivity"] ?? rec["activity"];
    if (typeof act === "string") return act;
  }
  return null;
}

function isIdleActivity(activity: string | null): boolean {
  return activity === "idle" || activity === "idle-at-prompt";
}

async function waitForSeatIdle(opts: {
  readonly execRig: LiveRigExecFn;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly rigId: string;
  readonly sessionName: string;
  readonly pollMs: number;
  readonly stableIdlePolls: number;
  readonly timeoutMs: number;
  readonly requireActivityOrGracePoll: boolean;
  readonly sleep: (ms: number) => Promise<void>;
  readonly phase: "boot" | "turn";
}): Promise<void> {
  const bound = waitBound(opts.timeoutMs);
  let consecutiveIdle = 0;
  let sawWork = !opts.requireActivityOrGracePoll;
  let polls = 0;

  while (!bound.expired()) {
    const ps = await opts.execRig(["ps", "--nodes", "--rig", opts.rigId, "--json"], opts.env, opts.cwd, 15_000);
    polls += 1;
    if (ps.code === 0) {
      const activity = parseSeatActivityFromPs(ps.stdout, opts.sessionName);
      if (activity === "working") {
        sawWork = true;
        consecutiveIdle = 0;
      } else if (isIdleActivity(activity)) {
        // After prompt delivery, either we observed working->idle OR we waited at least 1 grace poll
        // (for ultra-fast turns that complete between polls) before counting stable idle polls.
        if (sawWork || polls >= 2) {
          consecutiveIdle += 1;
          if (consecutiveIdle >= opts.stableIdlePolls) return;
        }
      } else {
        consecutiveIdle = 0;
      }
    }
    await opts.sleep(opts.pollMs);
  }
  throw waitTimedOut(
    `RigPairedArmDriver: seat '${opts.sessionName}' did not reach idle during ${opts.phase} within ${opts.timeoutMs}ms`,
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
    if (paths.piDbPath && existsSync(paths.piDbPath)) {
      const sqliteLedger = new PiUsageLedger({ kind: "sqlite", dbPath: paths.piDbPath });
      const res = await sqliteLedger.measure(seat, window);
      const hasFailClosed =
        res.warnings.length > 0
        || res.uncachedInputTokens === "unmeasured"
        || res.outputTokensIncludingReasoning === "unmeasured"
        || res.cacheReadTokens === "unmeasured"
        || res.cacheWriteTokens === "unmeasured";
      if (res.turns > 0 || hasFailClosed || !paths.piSessionJsonlPath) return res;
    }
    if (paths.piSessionJsonlPath) {
      const jsonlLedger = new PiUsageLedger({
        kind: "jsonl",
        resolveRecordPath: () => paths.piSessionJsonlPath,
      });
      return jsonlLedger.measure(seat, window);
    }
    return unmeasuredResult(PI_SESSION_LEDGER_SOURCE, ["pi_missing_record_path"]);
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
  const startDaemon = deps.startDaemon
    ?? ((home, opts) => defaultStartPrivateDaemon(home, opts, execRig, rigBin));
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
    let seatSessionName = `eval-builder@${ctx.request.caseId}`;
    let occupantGeneration: string | undefined;
    let startIso = now().toISOString();
    let endIso: string;
    let graphFacts: PairedGraphFacts | null = null;
    let armError: string | null = null;

    try {
      daemon = await startDaemon(ctx.openrigHome, { isolateUserHome, runtime: ctx.request.runtime });

      const upRes = await execRig(["up", ctx.rigSpecPath, "--json"], daemon.env, ctx.workspaceDir, commandTimeoutMs);
      if (upRes.code !== 0) {
        throw new Error(`rig up failed (code=${upRes.code}): ${(upRes.stderr || upRes.stdout).trim().slice(0, 400)}`);
      }
      const up = parseRigUpJson(upRes.stdout);
      spawnedRigId = up.rigId;
      if (up.status !== "completed" || !up.rigId || !up.sessionName) {
        throw new Error(`rig up did not launch a seat (status=${up.status ?? "?"}, rigId=${up.rigId ?? "?"}, session=${up.sessionName ?? "?"})`);
      }
      const activeRigId = up.rigId;
      seatSessionName = up.sessionName;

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

      // Wait for seat boot to settle to idle before opening the task token window.
      await waitForSeatIdle({
        execRig,
        env: daemon.env,
        cwd: ctx.workspaceDir,
        rigId: activeRigId,
        sessionName: seatSessionName,
        pollMs,
        stableIdlePolls: 1,
        timeoutMs: bootTimeoutMs,
        requireActivityOrGracePoll: false,
        sleep,
        phase: "boot",
      });

      startIso = now().toISOString();
      const sendRes = await execRig(
        ["send", "--raw", seatSessionName, ctx.request.prompt],
        daemon.env,
        ctx.workspaceDir,
        commandTimeoutMs,
      );
      if (sendRes.code !== 0) {
        throw new Error(`rig send failed (code=${sendRes.code}): ${(sendRes.stderr || sendRes.stdout).trim().slice(0, 400)}`);
      }

      await waitForSeatIdle({
        execRig,
        env: daemon.env,
        cwd: ctx.workspaceDir,
        rigId: activeRigId,
        sessionName: seatSessionName,
        pollMs,
        stableIdlePolls,
        timeoutMs: turnTimeoutMs,
        requireActivityOrGracePoll: true,
        sleep,
        phase: "turn",
      });
      endIso = now().toISOString();

      if (ctx.request.arm.includeEdgSkill) {
        graphFacts = collectEdgGraphFacts(ctx.openrigHome);
      }
    } catch (err) {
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
        await execRig(["down", spawnedRigId], daemon.env, ctx.workspaceDir, commandTimeoutMs).catch(() => {});
      }
      if (daemon) {
        await daemon.stop().catch(() => {});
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
    };
  };
}
