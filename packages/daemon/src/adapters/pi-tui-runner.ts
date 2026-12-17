// HarnessTax U7b: pane-hosted wrapper for opt-in full interactive Pi TUI seats.
//
// Why this thin wrapper exists (verify-sec U7b requirements):
// 1. Deny-by-default child env: filters process.env through `buildPiChildEnv` so the
//    interactive `pi` child NEVER inherits the ambient pane environment.
// 2. Zero secret exposure on command lines/argv: provider keys stay in the daemon/tmux
//    session environment and are read strictly inside this wrapper (never interpolated
//    into argv, shell lines, or staged scripts).
// 3. Seat gate parity: opens and reconciles `seat-gate.log` on startup before spawning
//    `pi`, and stamps `seatGate: SEAT_GATE_VERSION` on every sidecar write.
// 4. Usage facts parity: when `--usage-facts` is enabled, extracts persisted Pi session
//    JSONL usage entries via `extractPiUsageFacts` and POSTs them to `/api/activity/pi-usage`.
// 5. Sanitized pane writes: every diagnostic line written by this wrapper passes through
//    `sanitizeForPane` (enforced by AST census).
//
// Interactive `pi` runs directly attached to the pane TTY (`stdio: "inherit"`), giving
// operators the full native Pi TUI with zero read-only mirror overhead.

import fs from "node:fs";
import nodePath from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { sanitizeForPane } from "./runner-pane-guard.js";
import { resolveActivityEndpoint } from "./runner-pane-io.js";
import { safeCredentialFetch } from "./verified-credential-fetch.js";
import { SEAT_GATE_VERSION } from "./seat-gate-marker.js";
import { SeatGateStore, seatGateLogPath } from "./seat-gate-store.js";
import {
  buildPendingRunnerState,
  normalizePiModelOverrides,
  parsePiRunnerState,
  PI_ENV_PASSTHROUGH_MAX,
  PI_RUNNER_ERROR_MARKER,
  PI_RUNNER_EXIT_MARKER,
  piEnvPassthroughRefusal,
  piModelOverridesErrors,
  piSeatPaths,
  type PiModelOverrides,
  type PiRunnerState,
} from "./pi-runner-protocol.js";
import { piSeatMetadataReader } from "./pi-operator-login.js";
import {
  credentialTaint,
  judgeChargeProvenance,
  piCredentialEvidence,
  piCredentialLaunchGate,
  piCredentialSource,
  piVersionNumber,
  type PiCredentialEvidence,
} from "./pi-readiness.js";
import { OpenRouterChargeLookup, openRouterGenerationFetcher, type ChargeProvenance } from "./pi-openrouter-charge.js";
import { interpretChargesReply, interpretUsageFactsReply } from "./pi-runner.js";
import { buildPiTuiChildPlan, preparePiTuiSeatAgentDir } from "./pi-tui-launch.js";
import { normalizePiSkills, piSkillsErrors, type PiSkillOverride } from "../domain/provider/pi/pi-skills.js";
import { extractPiUsageFacts, parsePiSessionHeader, type PiSessionBoundary, type PiUsageFact } from "../domain/provider/pi/pi-usage-facts.js";
import { chunkUsagePost } from "../domain/usage-post-limits.js";
import { systemClock } from "./system-clock.js";
import type { Clock } from "../domain/time-values.js";

export interface PiTuiRunnerArgs {
  sessionName: string;
  stateRoot: string;
  cwd: string;
  launchId: string;
  trust: "approve" | "no-approve";
  model?: string;
  sessionFile?: string;
  forkRef?: string;
  usageFacts?: boolean;
  openRouterCharge?: boolean;
  envPassthrough?: string[];
  modelOverrides?: PiModelOverrides;
  operatorLoginDir?: string;
  linkOperatorModels?: boolean;
  piSkills?: readonly PiSkillOverride[];
  codeMode?: boolean;
  assetsDir?: string;
}

export function parsePiTuiRunnerArgs(argv: string[]): PiTuiRunnerArgs {
  const args: Partial<PiTuiRunnerArgs> = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === undefined) throw new Error(`missing argument at index ${String(i)}`);
    const next = (): string => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${flag} requires a value`);
      return value;
    };
    switch (flag) {
      case "--session-name": args.sessionName = next(); break;
      case "--state-root": args.stateRoot = next(); break;
      case "--cwd": args.cwd = next(); break;
      case "--launch-id": args.launchId = next(); break;
      case "--model": args.model = next(); break;
      case "--session": args.sessionFile = next(); break;
      case "--fork": args.forkRef = next(); break;
      case "--approve": args.trust = "approve"; break;
      case "--no-approve": args.trust = "no-approve"; break;
      case "--usage-facts": args.usageFacts = true; break;
      case "--openrouter-charge": args.openRouterCharge = true; break;
      case "--assets-dir": args.assetsDir = next(); break;
      case "--operator-login-dir": args.operatorLoginDir = next(); break;
      case "--link-operator-models": args.linkOperatorModels = true; break;
      case "--code-mode": args.codeMode = true; break;
      case "--skills": {
        let parsed: unknown;
        try { parsed = JSON.parse(next()); } catch { throw new Error("--skills must be valid JSON"); }
        const errs = piSkillsErrors(parsed);
        if (errs.length > 0) throw new Error(`--skills: ${errs.join("; ")}`);
        const normalized = normalizePiSkills(parsed);
        if (normalized) args.piSkills = normalized;
        break;
      }
      case "--env-pass": {
        const names = next().split(",").map((s) => s.trim()).filter(Boolean);
        if (names.length > PI_ENV_PASSTHROUGH_MAX) throw new Error(`--env-pass exceeds ${String(PI_ENV_PASSTHROUGH_MAX)} entries`);
        for (const name of names) {
          const refusal = piEnvPassthroughRefusal(name);
          if (refusal) throw new Error(`--env-pass "${name}": ${refusal}`);
        }
        args.envPassthrough = names;
        break;
      }
      case "--model-overrides": {
        let parsed: unknown;
        try { parsed = JSON.parse(next()); } catch { throw new Error("--model-overrides must be valid JSON"); }
        const errs = piModelOverridesErrors(parsed);
        if (errs.length > 0) throw new Error(`--model-overrides: ${errs.join("; ")}`);
        const normalized = normalizePiModelOverrides(parsed);
        if (normalized) args.modelOverrides = normalized;
        break;
      }
      case "--runtime": {
        const rt = next();
        if (rt !== "pi") throw new Error(`unsupported runtime "${rt}" for pi-tui-runner`);
        break;
      }
      default:
        throw new Error(`unknown argument: ${flag}`);
    }
  }
  if (!args.sessionName) throw new Error("--session-name is required");
  if (!args.stateRoot) throw new Error("--state-root is required");
  if (!args.cwd) throw new Error("--cwd is required");
  if (!args.launchId) throw new Error("--launch-id is required");
  if (!args.trust) throw new Error("--approve or --no-approve is required");
  return args as PiTuiRunnerArgs;
}

function writeSidecarAtomic(sidecarPath: string, state: PiRunnerState): void {
  fs.mkdirSync(nodePath.dirname(sidecarPath), { recursive: true });
  const tmp = `${sidecarPath}.tmp.${String(process.pid)}`;
  fs.writeFileSync(tmp, JSON.stringify(state), "utf8");
  fs.renameSync(tmp, sidecarPath);
}

function writeExitedSidecar(sidecarPath: string, launchId: string, code: number | null): void {
  const at = systemClock.now();
  try {
    const prior = fs.existsSync(sidecarPath) ? parsePiRunnerState(fs.readFileSync(sidecarPath, "utf8")) : null;
    const exitedState: PiRunnerState = {
      ready: false,
      launchId,
      lastEntryId: prior?.lastEntryId,
      sessionFile: prior?.sessionFile,
      sessionId: prior?.sessionId,
      updatedAt: at,
      seatGate: SEAT_GATE_VERSION,
      exited: { code, at },
    };
    writeSidecarAtomic(sidecarPath, exitedState);
  } catch { /* best-effort */ }
}

export const PI_TUI_ACTIVITY_LOG_FILENAME = "tui-activity.jsonl";

const ALLOWED_PI_TUI_ACTIVITY_EVENTS: ReadonlySet<string> = new Set([
  "SessionStart",
  "active",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
  "Notification",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function piTuiActivityLogPath(seatRoot: string): string {
  return nodePath.join(seatRoot, PI_TUI_ACTIVITY_LOG_FILENAME);
}

export const PI_TUI_ACTIVITY_READ_WINDOW_BYTES: number = 256 * 1024;
const MAX_PI_TUI_ACTIVITY_SYNC_BYTES = 4 * 1024 * 1024;

export interface PiTuiActivitySyncState {
  byteOffset: number;
  discardingOversizedLine: boolean;
  droppedOversizedLines: number;
}

export function createPiTuiActivitySyncState(): PiTuiActivitySyncState {
  return { byteOffset: 0, discardingOversizedLine: false, droppedOversizedLines: 0 };
}

function resetPiTuiActivityLog(logPath: string): void {
  try {
    fs.mkdirSync(nodePath.dirname(logPath), { recursive: true });
    const st = fs.lstatSync(logPath, { throwIfNoEntry: false });
    if (st) fs.unlinkSync(logPath);
    const fd = fs.openSync(logPath, "wx", 0o600);
    fs.closeSync(fd);
  } catch { /* best-effort */ }
}

async function defaultPostPiTuiActivity(postUrl: string, payload: Record<string, unknown>): Promise<boolean> {
  if (typeof fetch !== "function") return false;
  const controller = new AbortController();
  const timeout = setTimeout(() => { controller.abort(); }, 1500);
  try {
    const res = await safeCredentialFetch()(postUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Tail newly appended launchId-bound activity records written by `openrig-tui-bridge.mjs`
 * and POST them to `/api/activity/hooks` stamped strictly with the wrapper's own launch
 * identity (`sessionName`, `nodeId`, `generation`, `runtime: "pi"`). Never trusts any
 * identity or generation field inside the JSONL file.
 */
export async function syncPiTuiActivityLog(opts: {
  activityLogPath: string;
  launchId: string;
  sessionName: string;
  nodeId?: string | undefined;
  generation?: string | undefined;
  syncState: PiTuiActivitySyncState;
  postUrl?: string;
  postActivity?: (payload: Record<string, unknown>) => Promise<boolean>;
  clock: Clock;
}): Promise<number> {
  const postUrl = opts.postUrl;
  const post = opts.postActivity ?? (postUrl ? ((payload: Record<string, unknown>) => defaultPostPiTuiActivity(postUrl, payload)) : null);
  if (!post) return 0;
  let size: number;
  try {
    const st = fs.lstatSync(opts.activityLogPath);
    if (!st.isFile()) return 0;
    size = st.size;
  } catch {
    return 0;
  }
  if (size < opts.syncState.byteOffset) {
    // Log was truncated or replaced; reset cursor.
    opts.syncState.byteOffset = 0;
    opts.syncState.discardingOversizedLine = false;
  }
  if (size === opts.syncState.byteOffset) return 0;

  const linesToProcess: string[] = [];
  let scannedBytes = 0;
  let fd: number;
  try {
    fd = fs.openSync(opts.activityLogPath, "r");
  } catch {
    return 0;
  }
  try {
    const buf = Buffer.allocUnsafe(PI_TUI_ACTIVITY_READ_WINDOW_BYTES);
    while (opts.syncState.byteOffset < size && scannedBytes < MAX_PI_TUI_ACTIVITY_SYNC_BYTES) {
      const toRead = Math.min(size - opts.syncState.byteOffset, PI_TUI_ACTIVITY_READ_WINDOW_BYTES);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, opts.syncState.byteOffset);
      if (bytesRead <= 0) break;
      scannedBytes += bytesRead;
      const slice = buf.subarray(0, bytesRead);

      if (opts.syncState.discardingOversizedLine) {
        const nl = slice.indexOf(0x0a);
        if (nl < 0) {
          opts.syncState.byteOffset += bytesRead;
          continue;
        }
        opts.syncState.byteOffset += nl + 1;
        opts.syncState.discardingOversizedLine = false;
        continue;
      }

      const lastNewline = slice.lastIndexOf(0x0a);
      if (lastNewline < 0) {
        if (bytesRead >= PI_TUI_ACTIVITY_READ_WINDOW_BYTES) {
          // A full 256 KiB read window held no newline: drop this oversized line and skip to its next newline.
          opts.syncState.discardingOversizedLine = true;
          opts.syncState.droppedOversizedLines += 1;
          opts.syncState.byteOffset += bytesRead;
          continue;
        }
        // Partial normal line (< 256 KiB) still being written at EOF: wait for newline.
        break;
      }

      const complete = slice.subarray(0, lastNewline).toString("utf8");
      opts.syncState.byteOffset += lastNewline + 1;
      for (const rawLine of complete.split("\n")) {
        const line = rawLine.trim();
        if (line) linesToProcess.push(line);
      }
    }
  } catch {
    // Best-effort read; still process any complete lines extracted before the error.
  } finally {
    fs.closeSync(fd);
  }

  let posted = 0;
  for (const line of linesToProcess) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isPlainRecord(parsed)) continue;
    if (parsed["launchId"] !== opts.launchId) continue;
    const hookEvent = parsed["hookEvent"];
    if (typeof hookEvent !== "string" || !ALLOWED_PI_TUI_ACTIVITY_EVENTS.has(hookEvent)) continue;
    const subtype = typeof parsed["subtype"] === "string" ? parsed["subtype"] : null;
    const toolCallId = typeof parsed["toolCallId"] === "string" && parsed["toolCallId"].length > 0 ? parsed["toolCallId"] : undefined;
    const occurredAt = typeof parsed["occurredAt"] === "string" && parsed["occurredAt"].length > 0 ? parsed["occurredAt"] : opts.clock.now();
    const payload: Record<string, unknown> = {
      runtime: "pi",
      sessionName: opts.sessionName,
      nodeId: opts.nodeId,
      generation: opts.generation,
      hookEvent,
      subtype,
      ...(toolCallId ? { toolCallId } : {}),
      occurredAt,
    };
    await post(payload);
    posted += 1;
  }
  return posted;
}

export interface PiTuiActivityWatcher {
  close(): void;
  unref?: () => void;
}

export interface PiTuiActivityRelayHandle {
  enqueue: () => Promise<void>;
  stop: () => Promise<void>;
}

/**
 * Start watching `seatRoot/tui-activity.jsonl` (resets the file before Pi spawns) and
 * relaying launchId-matching records to `/api/activity/hooks` stamped with this wrapper's
 * launch identity. `stop()` closes the watcher, clears the fallback timer, drains any
 * final records, and posts `Stop`/`pi_exited`.
 */
export function startPiTuiActivityRelay(opts: {
  seatRoot: string;
  launchId: string;
  sessionName: string;
  nodeId?: string | undefined;
  generation?: string | undefined;
  postUrl?: string | null;
  postActivity?: (payload: Record<string, unknown>) => Promise<boolean>;
  watchDir?: (dir: string, listener: (eventType: string, filename: string | Buffer | null) => void) => PiTuiActivityWatcher;
  pollIntervalMs?: number;
}): PiTuiActivityRelayHandle {
  const activityLogPath = piTuiActivityLogPath(opts.seatRoot);
  resetPiTuiActivityLog(activityLogPath);
  const syncState = createPiTuiActivitySyncState();
  const postUrl = opts.postUrl ?? null;
  const active = Boolean(opts.postActivity) || Boolean(postUrl);
  let drainChain: Promise<void> = Promise.resolve();

  const enqueue = (): Promise<void> => {
    if (!active) return Promise.resolve();
    drainChain = drainChain
      .then(() => syncPiTuiActivityLog({
        activityLogPath,
        launchId: opts.launchId,
        sessionName: opts.sessionName,
        nodeId: opts.nodeId,
        generation: opts.generation,
        syncState,
        clock: systemClock,
        ...(postUrl ? { postUrl } : {}),
        ...(opts.postActivity ? { postActivity: opts.postActivity } : {}),
      }).then(() => undefined))
      .catch(() => { /* best-effort — never disrupts interactive Pi */ });
    return drainChain;
  };

  let watcher: PiTuiActivityWatcher | null = null;
  if (active) {
    const watchFn = opts.watchDir ?? ((dir, listener) => fs.watch(dir, listener));
    try {
      watcher = watchFn(opts.seatRoot, (_eventType, filename) => {
        const name = typeof filename === "string" ? filename : filename?.toString("utf8") ?? null;
        if (!name || name === PI_TUI_ACTIVITY_LOG_FILENAME) {
          void enqueue();
        }
      });
      watcher.unref?.();
    } catch { /* fallback timer still drains */ }
  }

  const timer = active
    ? setInterval(() => {
      enqueue().catch(() => { /* best-effort */ });
    }, opts.pollIntervalMs ?? 1_000)
    : null;
  timer?.unref();

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    if (watcher) {
      try { watcher.close(); } catch { /* ignore */ }
      watcher = null;
    }
    if (timer) clearInterval(timer);
    await enqueue();
    if (active) {
      const exitPayload: Record<string, unknown> = {
        runtime: "pi",
        sessionName: opts.sessionName,
        nodeId: opts.nodeId,
        generation: opts.generation,
        hookEvent: "Stop",
        subtype: "pi_exited",
        occurredAt: systemClock.now(),
      };
      if (opts.postActivity) {
        await opts.postActivity(exitPayload).catch(() => false);
      } else if (postUrl) {
        await defaultPostPiTuiActivity(postUrl, exitPayload);
      }
    }
  };

  return { enqueue, stop };
}

export interface PiTuiUsageSyncState {
  postedIds: Set<string>;
  lastReportedMalformed: number;
  loggedUnsafeCountEntryIds: Set<string>;
  lastCredentialEvidence?: PiCredentialEvidence | undefined;
  credentialTainted: string | null;
  chargeProvenance: Map<string, ChargeProvenance>;
}

export function createPiTuiUsageSyncState(initialCredentialEvidence?: PiCredentialEvidence): PiTuiUsageSyncState {
  const tainted = initialCredentialEvidence ? (credentialTaint(initialCredentialEvidence)?.sticky ?? null) : null;
  return {
    postedIds: new Set<string>(),
    lastReportedMalformed: 0,
    loggedUnsafeCountEntryIds: new Set<string>(),
    lastCredentialEvidence: initialCredentialEvidence,
    credentialTainted: tainted,
    chargeProvenance: new Map<string, ChargeProvenance>(),
  };
}

/**
 * Read persisted Pi session JSONL entries from `sessionFile`, extract usage facts with
 * `extractPiUsageFacts`, and POST unseen facts to `/api/activity/pi-usage` with full
 * `pi-runner.ts` parity:
 * - includes `generation`, `sessionCreatedAt`, `forked`, `malformed`, and `wantCharged`
 * - re-sends facts whose `origin === "unknown"` until their origin settles
 * - gives up on HTTP 413 chunks (never retries forever) and logs the refusal code
 * - reports malformed counts even when there are no new valid facts
 * - computes OpenRouter charge provenance and enqueues lookups when `openRouterCharge` is enabled
 */
export async function syncPiTuiUsageFacts(opts: {
  sessionFile: string;
  sessionName: string;
  nodeId?: string | undefined;
  generation?: string | undefined;
  piSessionId: string;
  postedIds?: Set<string>;
  syncState?: PiTuiUsageSyncState;
  openRouterCharge?: boolean;
  credentialEvidence?: () => PiCredentialEvidence;
  enqueueChargeLookups?: (
    piSessionId: string,
    items: { fact: PiUsageFact; provenance: ChargeProvenance }[],
    charged: ReadonlySet<string>,
  ) => void;
  postUrl: string;
  fetchFn?: typeof fetch;
  logLine?: (line: string) => void;
}): Promise<number> {
  if (!fs.existsSync(opts.sessionFile)) return 0;
  let raw: string;
  try { raw = fs.readFileSync(opts.sessionFile, "utf8"); } catch { return 0; }
  const lines = raw.split("\n").filter((l) => l.trim().length > 0);
  const firstLine = lines[0];
  if (firstLine === undefined) return 0;
  const header = parsePiSessionHeader(firstLine);
  const boundary: PiSessionBoundary | null = header ? { createdAt: header.createdAt, parentSession: header.parentSession } : null;
  const entries: unknown[] = [];
  let unparseableLines = 0;
  for (const line of lines.slice(1)) {
    try { entries.push(JSON.parse(line)); } catch { unparseableLines += 1; }
  }
  const state = opts.syncState ?? {
    postedIds: opts.postedIds ?? new Set<string>(),
    lastReportedMalformed: 0,
    loggedUnsafeCountEntryIds: new Set<string>(),
    credentialTainted: null,
    chargeProvenance: new Map<string, ChargeProvenance>(),
  };
  const log = opts.logLine ?? ((line: string) => { process.stdout.write(`${sanitizeForPane(line)}\n`); });
  const { facts, malformed: extractedMalformed, unsafeCountEntryIds } = extractPiUsageFacts(entries, boundary);
  const malformed = extractedMalformed + unparseableLines;
  for (const entryId of unsafeCountEntryIds) {
    if (state.loggedUnsafeCountEntryIds.has(entryId)) continue;
    state.loggedUnsafeCountEntryIds.add(entryId);
    log(`[pi-tui-runner] usage fact skipped: code=usage_count_not_safe_integer entry=${entryId}`);
  }
  if (opts.openRouterCharge && opts.credentialEvidence) {
    const now = opts.credentialEvidence();
    state.credentialTainted ??= credentialTaint(now)?.sticky ?? null;
    for (const fact of facts) {
      if (!state.chargeProvenance.has(fact.entryId)) {
        state.chargeProvenance.set(
          fact.entryId,
          state.credentialTainted
            ? { ok: false, reason: state.credentialTainted }
            : judgeChargeProvenance(state.lastCredentialEvidence ?? null, now, fact.entryTimestamp),
        );
      }
    }
    state.lastCredentialEvidence = now;
  }

  const fresh = facts.filter((f) => !state.postedIds.has(f.entryId));
  const reportMalformed = malformed > state.lastReportedMalformed;
  if (fresh.length === 0 && !reportMalformed) return 0;

  const doFetch = opts.fetchFn ?? safeCredentialFetch();
  const chunks = fresh.length > 0 ? chunkUsagePost(fresh) : [[] as PiUsageFact[]];
  let posted = 0;
  for (const [index, chunk] of chunks.entries()) {
    const controller = new AbortController();
    const timeout = setTimeout(() => { controller.abort(); }, 3000);
    let reply: false | { charged: string[]; rejected?: number } | { refused: string };
    try {
      const res = await doFetch(opts.postUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionName: opts.sessionName,
          nodeId: opts.nodeId,
          generation: opts.generation,
          piSessionId: opts.piSessionId,
          sessionCreatedAt: boundary?.createdAt ?? null,
          forked: boundary ? boundary.parentSession !== null : null,
          facts: chunk,
          malformed: index === 0 ? malformed : 0,
          ...(opts.openRouterCharge ? { wantCharged: true } : {}),
        }),
        signal: controller.signal,
      });
      reply = await interpretUsageFactsReply(res);
    } catch {
      return posted;
    } finally {
      clearTimeout(timeout);
    }
    if (reply === false) return posted;
    if ("refused" in reply) {
      for (const f of chunk) state.postedIds.add(f.entryId);
      if (index === 0) state.lastReportedMalformed = malformed;
      log(`[pi-tui-runner] usage facts refused: code=${reply.refused} count=${String(chunk.length)}; not retried`);
      continue;
    }
    if (index === 0) state.lastReportedMalformed = malformed;
    for (const f of chunk) {
      if (f.origin !== "unknown") state.postedIds.add(f.entryId);
    }
    if (reply.rejected != null && reply.rejected > 0) {
      log(`[pi-tui-runner] usage facts rejected by the daemon: code=usage_fact_rejected count=${String(reply.rejected)}`);
    }
    if (opts.openRouterCharge && opts.enqueueChargeLookups && chunk.length > 0) {
      opts.enqueueChargeLookups(
        opts.piSessionId,
        chunk.map((fact) => ({
          fact,
          provenance: state.chargeProvenance.get(fact.entryId) ?? { ok: false, reason: "its credential wasn't observed" },
        })),
        new Set(reply.charged),
      );
    }
    posted += chunk.length;
  }
  return posted;
}

export async function runPiTuiRunner(argv: string[] = process.argv.slice(2)): Promise<number> {
  let args: PiTuiRunnerArgs;
  try {
    args = parsePiTuiRunnerArgs(argv);
  } catch (err) {
    console.error(sanitizeForPane(`${PI_RUNNER_ERROR_MARKER} ${(err as Error).message}`));
    return 2;
  }

  const paths = piSeatPaths(args.stateRoot, args.sessionName);
  fs.mkdirSync(paths.agentDir, { recursive: true });
  fs.mkdirSync(paths.sessionsDir, { recursive: true });

  const prior = fs.existsSync(paths.runnerStatePath) ? parsePiRunnerState(fs.readFileSync(paths.runnerStatePath, "utf8")) : null;
  writeSidecarAtomic(paths.runnerStatePath, buildPendingRunnerState(args.launchId, systemClock.now(), prior));

  const prepared = preparePiTuiSeatAgentDir({
    stateRoot: args.stateRoot,
    sessionName: args.sessionName,
    cwd: args.cwd,
    modelOverrides: args.modelOverrides,
    operatorLoginDir: args.operatorLoginDir,
    linkOperatorModels: args.linkOperatorModels,
    piSkills: args.piSkills,
  });
  if (!prepared.ok) {
    console.error(sanitizeForPane(`${PI_RUNNER_ERROR_MARKER} launch: ${prepared.error}`));
    writeExitedSidecar(paths.runnerStatePath, args.launchId, 78);
    return 78;
  }

  const endpoint = resolveActivityEndpoint(process.env);
  const plan = buildPiTuiChildPlan({
    sessionName: args.sessionName,
    stateRoot: args.stateRoot,
    cwd: args.cwd,
    model: args.model,
    trust: args.trust,
    sessionFile: args.sessionFile,
    forkRef: args.forkRef,
    launchId: args.launchId,
    envPassthrough: args.envPassthrough,
    assetsDir: args.assetsDir,
    sourceEnv: process.env,
    nodeId: process.env["OPENRIG_NODE_ID"],
    openrigHome: process.env["OPENRIG_HOME"],
    openrigUrl: endpoint?.baseUrl ?? process.env["OPENRIG_URL"],
    codeMode: args.codeMode,
  });
  if (!plan.ok) {
    console.error(sanitizeForPane(`${PI_RUNNER_ERROR_MARKER} launch: ${plan.error}`));
    writeExitedSidecar(paths.runnerStatePath, args.launchId, 127);
    return 127;
  }
  for (const warning of plan.warnings) {
    process.stdout.write(`[pi-tui-runner] WARN launch: ${sanitizeForPane(warning)}\n`);
  }

  // OF-279: Credential launch gate (exact parity with pi-runner.ts).
  // A launch with no credential for the provider the spec names is refused (exit 78) before Pi spawns.
  const readMetadata = piSeatMetadataReader(args.operatorLoginDir);
  const credentialNow = (): number => Date.parse(systemClock.now());
  const credentialEvidence = (): PiCredentialEvidence => piCredentialEvidence({
    agentDir: paths.agentDir,
    cwd: args.cwd,
    env: plan.env,
    now: credentialNow,
    readFile: readMetadata,
    statId: (file) => {
      try { const st = fs.statSync(file); return `${String(st.dev)}:${String(st.ino)}:${String(st.size)}:${String(st.mtimeMs)}`; }
      catch (error) { if (typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT") return "absent"; throw error; }
    },
    listDir: (dir) => {
      try { return fs.readdirSync(dir); }
      catch (error) { if (typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    },
  });
  const credSource = piCredentialSource({ model: args.model, agentDir: paths.agentDir, env: plan.env, readFile: readMetadata });
  const credGate = piCredentialLaunchGate(
    credSource,
    credSource.kind === "none" ? credentialEvidence().extensions : "none",
    paths.agentDir,
    plan.env,
    () => {
      const v = spawnSync("pi", ["--version"], {
        cwd: args.cwd,
        env: plan.env,
        encoding: "utf8",
        timeout: 3000,
        killSignal: "SIGKILL",
        maxBuffer: 4096,
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (v.error || v.status !== 0) return undefined;
      return piVersionNumber(v.stdout.trim() || v.stderr.trim());
    },
  );
  if (credGate.action === "refuse") {
    console.error(sanitizeForPane(`${PI_RUNNER_ERROR_MARKER} launch: ${credGate.message}`));
    writeExitedSidecar(paths.runnerStatePath, args.launchId, 78);
    return 78;
  }
  // workspaces-3pjo: an exempt launch says why, before pi takes the pane (parity with pi-runner.ts's credentialGateNote).
  if (credGate.action === "exempt") console.log(sanitizeForPane(`[pi-tui-runner] seat ${args.sessionName}: ${credGate.message}`));

  // Seat gate startup crash reconciliation (parity with pi-runner.ts): settle any
  // open intents left in seat-gate.log against the persisted session file before spawning pi.
  try {
    const gate = SeatGateStore.open(seatGateLogPath(paths.seatRoot), systemClock);
    gate.reconcile();
  } catch (err) {
    console.error(sanitizeForPane(`${PI_RUNNER_ERROR_MARKER} seat-gate reconcile failed: ${(err as Error).message}`));
  }

  const launchCredentialEvidence = args.openRouterCharge === true ? credentialEvidence() : undefined;
  const usageSyncState = createPiTuiUsageSyncState(launchCredentialEvidence);
  const chargeLookup = args.openRouterCharge === true && endpoint
    ? new OpenRouterChargeLookup({
      fetchGeneration: openRouterGenerationFetcher(() => plan.env["OPENROUTER_API_KEY"]),
      postCharges: async (piSessionId, charges) => {
        if (typeof fetch !== "function") return false;
        const controller = new AbortController();
        const timeout = setTimeout(() => { controller.abort(); }, 3000);
        return safeCredentialFetch()(new URL("/api/activity/pi-usage-charges", endpoint.baseUrl).toString(), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            sessionName: args.sessionName,
            nodeId: process.env["OPENRIG_NODE_ID"],
            piSessionId,
            charges,
          }),
          signal: controller.signal,
        }).then(interpretChargesReply, () => false as const).finally(() => { clearTimeout(timeout); });
      },
      schedule: (fn, ms) => { setTimeout(fn, ms).unref(); },
      notice: (line) => { process.stdout.write(`${sanitizeForPane(line)}\n`); },
    })
    : null;
  const activityUrl = endpoint ? new URL("/api/activity/hooks", endpoint.baseUrl).toString() : null;
  const activityRelay = startPiTuiActivityRelay({
    seatRoot: paths.seatRoot,
    launchId: args.launchId,
    sessionName: args.sessionName,
    nodeId: process.env["OPENRIG_NODE_ID"],
    generation: process.env["OPENRIG_OCCUPANT_GENERATION"],
    postUrl: activityUrl,
  });

  const usageUrl = args.usageFacts && endpoint ? new URL("/api/activity/pi-usage", endpoint.baseUrl).toString() : null;
  const pollUsage = async (): Promise<void> => {
    if (!usageUrl) return;
    try {
      const current = fs.existsSync(paths.runnerStatePath) ? parsePiRunnerState(fs.readFileSync(paths.runnerStatePath, "utf8")) : null;
      if (!current?.sessionFile || !current.sessionId) return;
      await syncPiTuiUsageFacts({
        sessionFile: current.sessionFile,
        sessionName: args.sessionName,
        nodeId: process.env["OPENRIG_NODE_ID"],
        generation: process.env["OPENRIG_OCCUPANT_GENERATION"],
        piSessionId: current.sessionId,
        syncState: usageSyncState,
        openRouterCharge: args.openRouterCharge === true,
        ...(args.openRouterCharge === true ? {
          credentialEvidence,
          enqueueChargeLookups: (piSessionId, items, charged) => chargeLookup?.enqueue(piSessionId, items, charged),
        } : {}),
        postUrl: usageUrl,
      });
    } catch { /* best-effort */ }
  };
  const usageTimer = usageUrl
    ? setInterval(() => {
      pollUsage().catch((err: unknown) => {
        console.error(sanitizeForPane(`[pi-tui-runner] usage poll failed: ${(err as Error).message}`));
      });
    }, 15_000)
    : null;
  usageTimer?.unref();

  const exitCode = await new Promise<number>((resolve) => {
    let settled = false;
    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      resolve(code);
    };
    const child = spawn("pi", plan.argv, {
      cwd: args.cwd,
      env: plan.env,
      stdio: "inherit",
    });
    child.on("error", (err) => {
      console.error(sanitizeForPane(`${PI_RUNNER_ERROR_MARKER} failed to spawn pi: ${err.message}`));
      finish(127);
    });
    child.on("exit", (code, signal) => {
      if (signal) {
        console.error(sanitizeForPane(`${PI_RUNNER_ERROR_MARKER} pi terminated by signal ${signal}`));
        finish(1);
        return;
      }
      finish(code ?? 0);
    });
    const forward = (sig: NodeJS.Signals): void => {
      try { child.kill(sig); } catch { /* ignore */ }
    };
    process.on("SIGTERM", () => { forward("SIGTERM"); });
    process.on("SIGHUP", () => { forward("SIGHUP"); });
  });

  if (usageTimer) clearInterval(usageTimer);
  await activityRelay.stop();
  await pollUsage();
  writeExitedSidecar(paths.runnerStatePath, args.launchId, exitCode);
  process.stdout.write(`${sanitizeForPane(`${PI_RUNNER_EXIT_MARKER} pi exited (code ${String(exitCode)})`)}\n`);
  return exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(nodePath.resolve(process.argv[1])).href) {
  runPiTuiRunner().then((code) => {
    process.exitCode = code;
  }).catch((err: unknown) => {
    console.error(sanitizeForPane(`${PI_RUNNER_ERROR_MARKER} ${(err as Error).message}`));
    process.exitCode = 1;
  });
}
