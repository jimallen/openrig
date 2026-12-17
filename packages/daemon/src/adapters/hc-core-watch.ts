import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants, existsSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { delimiter, isAbsolute, join } from "node:path";
import { HC_GENERATION, HcClient, coreRuntimeLocationRefusal, type CoreAccount, HcError, HcOutcomeUnknownError, HcUnavailableError, notThisInstanceCore, readThisInstanceCore, setHcHelloCheck, type HcHello, type HcTerminal, type ThisInstanceCore } from "./hc-client.js";
import { OPERATOR_SECRET_ENV_NAMES } from "./hc-seat.js";
import { osResolvedPath } from "./os-resolved-path.js";
import { judgeHcVersion, type HcVersionJudgement } from "./hc-version.js";
import { HERDR_CORE_TERMINAL_ENV_KEYS } from "../domain/parent-session-env.js";
import { hcGenerationMismatch } from "../domain/terminal/hc-protocol.js";
import type { Clock } from "../domain/time-values.js";
import { systemClock } from "./system-clock.js";

/** The core sends `heartbeat` this often when nothing else is sent (measured: first beat 15.0 s after the last event). */
export const HC_HEARTBEAT_INTERVAL_MS = 15_000;
/** Two beats and some slack: one late beat is not a dead stream, two missing ones are. */
export const HC_HEARTBEAT_TIMEOUT_MS: number = 2 * HC_HEARTBEAT_INTERVAL_MS + 5_000;

const HELLO_TIMEOUT_MS = 10_000;
const RECONNECT_DELAYS_MS = [100, 200, 500, 1_000, 2_000, 5_000];

/** The core is reachable and wrong for this daemon. The daemon must stop there and not proceed (design section 6):
 *  retrying cannot fix a generation, a version, a swapped core or another state dir's core (core_not_this_instance, workspaces-o9o.165). */
export class HcCoreRefusedError extends Error {
  readonly kind: "unsupported_generation" | "unsupported_version" | "core_changed" | "core_not_this_instance";
  constructor(message: string, kind: "unsupported_generation" | "unsupported_version" | "core_changed" | "core_not_this_instance") {
    super(message);
    this.kind = kind;
    this.name = "HcCoreRefusedError";
  }
}

export interface HcCorePin {
  /** An exact list of versions to accept INSTEAD of the version rule (hc-version.ts). A test seam: the real-core refusal tests use
   *  it to make a real core's own version the refused one. The daemon never sets it. */
  versions?: readonly string[];
  /** The core id seen first. A different one later is another core, with its own terminals. */
  coreId?: string | undefined;
}

/** Throws HcCoreRefusedError unless the core speaks this build's generation, an accepted hc version (hc-version.ts: the tested
 *  minor line from the oldest accepted release up), and is the pinned core. Returns how the version was judged, so a caller can
 *  say that an accepted version is not the tested one; a refusal throws. Generation and core id are judged exactly as before. */
export function verifyHello(hello: HcHello, pin: HcCorePin = {}): Exclude<HcVersionJudgement, { verdict: "refused" }> {
  if (hello.generation !== HC_GENERATION) {
    throw new HcCoreRefusedError(hcGenerationMismatch(hello.generation), "unsupported_generation");
  }
  let judged: HcVersionJudgement;
  if (pin.versions) {
    judged = pin.versions.includes(hello.version)
      ? { verdict: "tested", version: hello.version }
      : { verdict: "refused", version: hello.version, reason: `hc ${hello.version} is not one of the versions this build accepts here: ${pin.versions.join(" or ")}` };
  } else {
    judged = judgeHcVersion(hello.version);
  }
  if (judged.verdict === "refused") throw new HcCoreRefusedError(`the core is refused: ${judged.reason}`, "unsupported_version");
  // workspaces-87f (CoS ruling on verify-sec's FAIL, refining o9o.165 F4): once an id is known for the core, a hello that names
  // another id, or none, is another core: the same core keeps sending its id. An id-less hello passes only while no id is known
  // (an older hc that never sends one); the watch warns when it joins such a core.
  if (pin.coreId !== undefined && hello.core?.id !== pin.coreId) {
    throw new HcCoreRefusedError(hello.core?.id === undefined
      ? `the core answering reports no id, but this daemon knows its core as ${pin.coreId}`
      : "the core answering is not the one this daemon first saw", "core_changed");
  }
  return judged;
}

export type HcCorePresence =
  | { state: "present"; hello: HcHello }
  /** The socket file exists and nothing listens (ECONNREFUSED): a killed core. Nothing restarts it. */
  | { state: "stale_socket" }
  /** No socket file (ENOENT): no core has run here, or its state was removed. */
  | { state: "absent" }
  /** Connected and no `hello` answer: a stopped or hung core. Never start another beside it. */
  | { state: "unresponsive"; cause: string }
  | { state: "unreachable"; cause: string };

function errorCode(err: unknown): string | undefined {
  const cause = err instanceof HcUnavailableError ? err.cause : err;
  if (typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string") return cause.code;
  return undefined;
}

/** Is a core there? One socket connection and a `hello`: the hc CLI is never run, because `hc server status`, `hc schema`
 *  and `hc --skill` each START a core when none runs (design section 4, spike 1+2). Generation and version are not
 *  judged here; see verifyHello. */
export async function probeCore(socketPath: string, options: { helloTimeoutMs?: number } = {}): Promise<HcCorePresence> {
  try {
    return { state: "present", hello: await new HcClient(socketPath, options.helloTimeoutMs ?? HELLO_TIMEOUT_MS, false).hello() };
  } catch (err) {
    // A generation the core refuses still proves a core is there; the caller's verify names the refusal.
    if (err instanceof HcError && err.kind === "unsupported_generation") throw new HcCoreRefusedError(err.message, "unsupported_generation");
    if (!(err instanceof HcUnavailableError)) throw err;
    const code = errorCode(err);
    if (code === "ECONNREFUSED") return existsSync(socketPath) ? { state: "stale_socket" } : { state: "absent" };
    if (code === "ENOENT") return { state: "absent" };
    if (err.cause instanceof HcOutcomeUnknownError) return { state: "unresponsive", cause: err.message };
    return { state: "unreachable", cause: err.message };
  }
}

/** Starts a core with the hc CLI, which is the one thing that does. The core's env is the env given here without the operator
 *  secrets, whatever env that is, and every terminal on the core inherits it (design section 4), so pass the env a core should
 *  have. `hc run` on that core goes through no launch wrapper, so what the core never held is the only thing it cannot pass on. */
/**
 *  workspaces-cn79 (upstream #2749, re-authored for hc): a daemon that is a systemd user service starts the core inside a transient
 *  systemd user scope of its own. Otherwise the core is in the daemon unit's cgroup, and stopping or restarting that unit ends the
 *  core and every seat (measured on release-7). Elsewhere the start is today's plain `hc server start`, and why no scope was tried
 *  is logged once per start function. A refused option is retried without it; any other systemd-run failure falls back with
 *  systemd's own reason. `systemdRun`: the systemd-run to use, null for none (default: found on the env's PATH).
 *  The core's env also never carries the hc terminal scope of whatever started the daemon (HERDR_CORE_TERMINAL_ENV_KEYS):
 *  closing that terminal would end the core and every seat with it.
 */
export function startCoreWithCli(options: { env?: NodeJS.ProcessEnv; hcPath?: string; timeoutMs?: number; platform?: NodeJS.Platform; account?: CoreAccount | null;
  systemdRun?: string | null; log?: (line: string) => void;
  /** How a runtime dir or socket path is resolved before it is judged (workspaces-etuei); the OS's, unless a test injects one. */
  realPath?: (path: string) => string } = {}): () => Promise<void> {
  const log = options.log ?? ((line: string) => { console.warn(line); });
  let skipLogged = false;
  return async () => {
    const inherited = { ...(options.env ?? process.env) };
    // Never start a core that names no runtime location of its own: it would take the host's (see coreRuntimeLocationRefusal).
    const refusal = coreRuntimeLocationRefusal(inherited, options.realPath ?? osResolvedPath, options.platform, options.account);
    if (refusal) throw new HcUnavailableError(refusal);
    const env = Object.fromEntries(Object.entries(inherited).filter(([name]) =>
      !OPERATOR_SECRET_ENV_NAMES.includes(name) && !HERDR_CORE_TERMINAL_ENV_KEYS.some((key) => key === name)));
    const hc = options.hcPath ?? "hc";
    const timeout = options.timeoutMs ?? 30_000;
    const plain = async () => {
      try {
        await runFile(hc, ["server", "start"], env, timeout);
      } catch (err) {
        throw new HcUnavailableError(`hc server start failed: ${(err as Error).message}`, err);
      }
    };
    const systemdRun = options.systemdRun === undefined ? findOnPath("systemd-run", env["PATH"]) : options.systemdRun;
    const unavailable = coreScopeUnavailable(env, options.platform ?? process.platform, systemdRun);
    if (unavailable || !systemdRun) {
      if (!skipLogged) { skipLogged = true; log(`[hc] Seat terminal core not in a systemd user scope (${unavailable ?? "systemd-run is not installed"}); starting it as before.`); }
      return plain();
    }
    const fallback = (reason: string) => { log(`[hc] Seat terminal core not in a systemd user scope (${reason}); starting it as before.`); return plain(); };
    let literal = true;
    let oomPolicy = true;
    const dropped: string[] = [];
    for (;;) {
      const args = ["--user", "--scope", "--quiet", "--collect", "--unit", `openrig-hc-core-${randomUUID().slice(0, 8)}`,
        "--description", "OpenRig seat terminal core",
        // systemd-run 254+ expands ${VAR} in the command's arguments (by default from 258, scopes too): hc's argv must reach it literally.
        ...(literal ? ["--expand-environment=no"] : []),
        // A scope's default OOM policy stops every process in it when the kernel OOM-kills one: one seat would take the rest.
        ...(oomPolicy ? ["-p", "OOMPolicy=continue"] : []),
        "--", hc, "server", "start"];
      try {
        await runFile(systemdRun, args, env, timeout);
        if (!oomPolicy) log(`[hc] Seat terminal core in a systemd user scope without OOMPolicy=continue (${dropped.join("; ")}).`);
        return;
      } catch (err) {
        // Only systemd's own words on stderr drop an option; a timeout or another failure falls back with its reason.
        const stderr = failureStderr(err);
        const reason = failureReason(err);
        if (literal && NO_EXPAND_ENVIRONMENT.test(stderr)) { literal = false; dropped.push(reason); continue; }
        if (oomPolicy && NO_OOM_POLICY.test(stderr)) { oomPolicy = false; dropped.push(reason); continue; }
        return fallback(reason);
      }
    }
  };
}

/** systemd-run's refusal of an option it does not have (before 254), read from its stderr only. */
const NO_EXPAND_ENVIRONMENT = /(?:unrecognized|unknown) option[^\n]*--expand-environment/i;
/** The user manager's refusal of OOMPolicy= for a scope (before 253), read from systemd-run's stderr only. */
const NO_OOM_POLICY = /Cannot set property OOMPolicy|Unknown (?:property|assignment)[^\n]*OOMPolicy/i;

/** Why the core is not started in a systemd user scope, or null. Only the environment is read. The scope is for a daemon that is
 *  itself a service of the systemd user manager (the manager sets MANAGERPID for its services): a daemon started from a login shell
 *  keeps its core in that session, as before, since a scope under the user manager would outlive nothing there. Exported for tests. */
export function coreScopeUnavailable(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, systemdRun: string | null): string | null {
  if (platform !== "linux") return "not Linux";
  if (!systemdRun) return "systemd-run is not installed";
  // systemd-run --user reaches the user manager through $XDG_RUNTIME_DIR; without it there is none to ask.
  if (!env["XDG_RUNTIME_DIR"] || !isAbsolute(env["XDG_RUNTIME_DIR"])) return "no systemd user manager: XDG_RUNTIME_DIR is not an absolute path";
  if (!env["MANAGERPID"]) return "the daemon is not a systemd user service: MANAGERPID is unset";
  return null;
}

/** The first executable named `name` on a PATH value, or null. */
function findOnPath(name: string, pathValue: string | undefined): string | null {
  for (const dir of (pathValue ?? "").split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, name);
    try { accessSync(candidate, fsConstants.X_OK); return candidate; } catch { /* not here */ }
  }
  return null;
}

/** execFile as a promise; a failure carries the child's stderr (never echoed into a message by us). */
function runFile(file: string, args: string[], env: NodeJS.ProcessEnv, timeout: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    execFile(file, args, { env, timeout }, (err, _stdout, stderr) => {
      if (err) {
        const failure: Error & { execStderr?: string } = err;
        failure.execStderr = stderr;
        reject(failure);
      } else resolve();
    });
  });
}
const failureStderr = (err: unknown): string => {
  const e = err as { execStderr?: unknown };
  return typeof e.execStderr === "string" ? e.execStderr : "";
};
/** What a failed run said, on one line: its stderr, else its exit code. Never the command line (Node's message repeats it). */
const failureReason = (err: unknown): string => {
  const said = failureStderr(err).trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join("; ");
  const e = err as { code?: unknown; killed?: unknown };
  const code = typeof e.code === "number" || typeof e.code === "string" ? ` (exit ${String(e.code)})` : "";
  return said || (e.killed === true ? "systemd-run timed out" : `systemd-run failed${code}`);
};

// ---- the view and its reducer -------------------------------------------------------------------------------------

/** A terminal as the stream knows it: the facts `terminal.get` gives, with the ones events change. */
export interface HcViewTerminal extends HcTerminal {
  reported?: boolean;
  records?: Record<string, unknown>;
  finished_ms?: number | null;
  signal?: number | null;
}

export interface HcView {
  /** The last event seq applied on THIS connection. Seq restarts at 0 on every connection and core; it is never
   *  compared across them, and a snapshot replaces it. */
  readonly seq: number;
  readonly terminals: ReadonlyMap<string, HcViewTerminal>;
  /** Addresses an event touched that the reducer cannot apply from the event alone: re-read them with `terminal.get`. */
  readonly stale: ReadonlySet<string>;
}

export const EMPTY_HC_VIEW: HcView = { seq: 0, terminals: new Map(), stale: new Set() };

export type HcStreamMessage =
  | { kind: "snapshot"; seq: number; terminals: readonly HcViewTerminal[] }
  | { kind: "event"; seq: number; type: string; terminal: string; data: unknown }
  | { kind: "missed"; seq: number; terminals: readonly HcViewTerminal[] }
  | { kind: "refreshed"; terminal: HcViewTerminal }
  | { kind: "gone"; address: string };

export type HcNotice =
  /** A terminal's history may be incomplete (a core crash): captures should note it. */
  | { kind: "screen_inexact"; address: string }
  | { kind: "finished"; address: string; reason: string | null; seat: string | null }
  | { kind: "gone"; address: string }
  | { kind: "missed" }
  | { kind: "stream_dead"; why: string }
  | { kind: "disconnected"; why: string }
  /** coreId: the core's `hello.core.id` when it sent one; an older hc sends none (workspaces-o9o.165, verify-sec F4). */
  | { kind: "connected"; coreId?: string; version: string }
  | { kind: "core_started" }
  | { kind: "refused"; refusal: HcCoreRefusedError };

export interface HcReduction { view: HcView; notices: HcNotice[]; dropped: boolean }

const SEAT_LABEL_KEY = "openrig.seat";

// Stream protocol fields stay unknown until their individual checks succeed.
type HcStreamRecord = Record<string, unknown> & Partial<Record<
  keyof HcViewTerminal | "seq" | "type" | "terminal" | "data" | "terminals", unknown
>>;

function isRecord(value: unknown): value is HcStreamRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHcViewTerminal(value: unknown): value is HcViewTerminal {
  return isRecord(value) && typeof value.address === "string";
}

function isStatus(value: unknown): value is { state: string; kind?: string | null } {
  return isRecord(value) && typeof value.state === "string";
}

function isLabels(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((v) => typeof v === "string");
}

/** Apply one measured event to a terminal. null means the event's shape is not one this reducer knows, so the
 *  terminal is re-read instead of guessed at. Types and shapes measured on hc 0.1.15 (Linux): status, turn,
 *  foreground, labels, finished. */
function applyEvent(prev: HcViewTerminal, type: string, data: unknown): HcViewTerminal | null {
  if (!isRecord(data)) return null;
  switch (type) {
    case "status": {
      const status = data.status;
      if (status !== null && !isStatus(status)) return null;
      return { ...prev, status, ...(typeof data.reported === "boolean" ? { reported: data.reported } : {}), ...(isRecord(data.records) ? { records: data.records } : {}) };
    }
    case "turn":
      return typeof data.turn === "number" ? { ...prev, turn: data.turn } : null;
    case "foreground":
      return typeof data.pid === "number" && typeof data.name === "string" && typeof data.cwd === "string" && Array.isArray(data.argv) && data.argv.every((a) => typeof a === "string")
        ? { ...prev, pid: data.pid, foreground: { pid: data.pid, name: data.name, argv: data.argv, cwd: data.cwd } }
        : null;
    case "labels":
      return isLabels(data.labels) ? { ...prev, labels: data.labels } : null;  // the full set, not a delta (measured)
    case "finished":
      return {
        ...prev, state: "finished", foreground: null,
        reason: typeof data.reason === "string" ? data.reason : null,
        exit_code: typeof data.exit_code === "number" ? data.exit_code : null,
        finished_ms: typeof data.finished_ms === "number" ? data.finished_ms : null,
        signal: typeof data.signal === "number" ? data.signal : null,
      };
    default:
      return null;
  }
}

function diffNotices(prev: HcViewTerminal | undefined, next: HcViewTerminal | undefined): HcNotice[] {
  const notices: HcNotice[] = [];
  if (next === undefined) {
    if (prev !== undefined) notices.push({ kind: "gone", address: prev.address });
    return notices;
  }
  if (next.screen === "inexact" && prev?.screen !== "inexact") notices.push({ kind: "screen_inexact", address: next.address });
  if (next.state === "finished" && prev?.state !== "finished") {
    notices.push({ kind: "finished", address: next.address, reason: next.reason ?? null, seat: next.labels[SEAT_LABEL_KEY] ?? null });
  }
  return notices;
}

function replaceAll(view: HcView, seq: number, terminals: readonly HcViewTerminal[]): HcReduction {
  const next: Map<string, HcViewTerminal> = new Map();
  for (const terminal of terminals) next.set(terminal.address, terminal);
  const notices: HcNotice[] = [];
  for (const [address, prev] of view.terminals) if (!next.has(address)) notices.push(...diffNotices(prev, undefined));
  for (const [address, terminal] of next) notices.push(...diffNotices(view.terminals.get(address), terminal));
  return { view: { seq, terminals: next, stale: new Set() }, notices, dropped: false };
}

/** The pure reducer. `snapshot` and `missed` are FULL replacements of the terminals (never a merge: a terminal removed
 *  while the subscriber lagged must vanish) and set the seq; an event at or below the current seq is dropped, which is
 *  how the events seen before a `missed` snapshot are discarded. */
export function reduceHcView(view: HcView, message: HcStreamMessage): HcReduction {
  switch (message.kind) {
    case "snapshot":
      return replaceAll(view, message.seq, message.terminals);
    case "missed": {
      const reduction = replaceAll(view, message.seq, message.terminals);
      return { ...reduction, notices: [{ kind: "missed" }, ...reduction.notices] };
    }
    case "refreshed": {
      const terminals = new Map(view.terminals).set(message.terminal.address, message.terminal);
      const stale = new Set(view.stale);
      stale.delete(message.terminal.address);
      return { view: { ...view, terminals, stale }, notices: diffNotices(view.terminals.get(message.terminal.address), message.terminal), dropped: false };
    }
    case "gone": {
      const terminals = new Map(view.terminals);
      terminals.delete(message.address);
      const stale = new Set(view.stale);
      stale.delete(message.address);
      return { view: { ...view, terminals, stale }, notices: diffNotices(view.terminals.get(message.address), undefined), dropped: false };
    }
    case "event": {
      if (message.seq <= view.seq) return { view, notices: [], dropped: true };
      const terminals = new Map(view.terminals);
      const stale = new Set(view.stale);
      const prev = view.terminals.get(message.terminal);
      let next: HcViewTerminal | undefined = prev;
      if (message.type === "removed") {
        terminals.delete(message.terminal);
        stale.delete(message.terminal);
        next = undefined;
      } else if (message.type === "created" && isHcViewTerminal(message.data)) {
        next = message.data;  // the wire's terminal record, as terminal.get returns it
        terminals.set(message.terminal, next);
      } else {
        const applied = prev !== undefined ? applyEvent(prev, message.type, message.data) : null;
        if (applied !== null) {
          next = applied;
          terminals.set(message.terminal, applied);
        } else {
          stale.add(message.terminal);  // an unmeasured type, an odd shape, or a terminal never seen: re-read it
        }
      }
      return { view: { seq: message.seq, terminals, stale }, notices: diffNotices(prev, next), dropped: false };
    }
  }
}

/** Status events are coalesced, not a log (20,000 reports became 3 events): a turn is only ever counted by comparing
 *  `turn` values read at two moments. */
export function turnsCompleted(before: Pick<HcTerminal, "turn"> | undefined, after: Pick<HcTerminal, "turn">): number {
  return Math.max(0, (after.turn ?? 0) - (before?.turn ?? 0));
}

/** A finished terminal whose end was not the program's own doing or an explicit kill: the seat was LOST (holder died,
 *  core stopped, host shutdown, a kept program killed by a signal). Read from `reason`, which hc reports. */
export function lossReason(terminal: Pick<HcTerminal, "state" | "reason">): string | null {
  if (terminal.state !== "finished") return null;
  const reason = terminal.reason ?? null;
  return reason !== null && ["holder_lost", "server_stop", "host_shutdown", "signaled", "stopped_by_restart"].includes(reason) ? reason : null;
}

// ---- the connection -----------------------------------------------------------------------------------------------

interface StreamHandlers {
  onSnapshot(seq: number, terminals: HcViewTerminal[]): void;
  onNotification(method: string, params: unknown): void;
  /** Any line at all: the heartbeat watchdog's clock. */
  onActivity(): void;
  onClose(why: string): void;
}

interface OpenStream {
  hello: HcHello;
  close(): void;
  /** Stop reading: the core's queue for this subscriber then fills and it answers `missed` (backpressure, measured). */
  pause(): void;
  resume(): void;
}

interface RpcLine { id?: number; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string; data?: { kind?: string; hint?: string } } }

/** A long-lived plain-mode connection: `hello` with the generation pinned, then `events.subscribe`. Notifications that
 *  arrive in the same chunk as the snapshot are delivered after it, in order. */
function openStream(socketPath: string, params: Record<string, unknown>, helloTimeoutMs: number, handlers: StreamHandlers): Promise<OpenStream> {
  return new Promise((resolve, reject) => {
    const socket: Socket = createConnection(socketPath);
    socket.setEncoding("utf8");
    let buffer = "";
    let phase: "connecting" | "hello" | "subscribe" | "streaming" = "connecting";
    let hello: HcHello | null = null;
    let closed = false;
    let timer: NodeJS.Timeout | null = null;

    const settleFail = (err: Error) => {
      if (timer) clearTimeout(timer);
      socket.destroy();
      reject(err);
    };
    const armTimer = (what: string) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { settleFail(new HcUnavailableError(`${what}: no reply in ${String(helloTimeoutMs)} ms`)); }, helloTimeoutMs);
    };
    const send = (id: number, method: string, body: Record<string, unknown>) => socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params: body })}\n`);

    socket.once("connect", () => {
      phase = "hello";
      armTimer("hello");
      send(1, "hello", { generation: HC_GENERATION, framed: false });
    });
    socket.on("error", (err) => {
      if (phase === "streaming") return;  // the close event follows and reports it
      settleFail(new HcUnavailableError(`hc core not reachable at ${socketPath}: ${err.message}`, err));
    });
    socket.on("close", () => {
      if (phase !== "streaming") {
        if (!closed) settleFail(new HcUnavailableError(`the core closed the connection during ${phase}`));
        return;
      }
      if (!closed) {
        closed = true;
        handlers.onClose("the core closed the connection");  // a plain EOF is what a core restart looks like
      }
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const raw = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (!raw.trim()) continue;
        let line: RpcLine;
        try {
          line = JSON.parse(raw) as RpcLine;
        } catch {
          if (phase === "streaming") {
            closed = true;
            socket.destroy();
            handlers.onClose("the core sent a line that is not JSON");
          } else {
            settleFail(new HcUnavailableError("the core sent a line that is not JSON"));
          }
          return;
        }
        if (phase === "streaming") {
          handlers.onActivity();
          if (typeof line.method === "string") handlers.onNotification(line.method, line.params);
          continue;
        }
        if (line.error) {
          const { code, message, data } = line.error;
          settleFail(new HcError(message, data?.kind ?? "unknown", code, data?.hint));
          return;
        }
        if (phase === "hello" && line.id === 1) {
          hello = line.result as HcHello;
          phase = "subscribe";
          armTimer("events.subscribe");
          send(2, "events.subscribe", params);
        } else if (phase === "subscribe" && line.id === 2 && hello) {
          if (timer) clearTimeout(timer);
          const result = line.result as { seq: number; terminals: HcViewTerminal[] };
          phase = "streaming";
          handlers.onActivity();
          handlers.onSnapshot(result.seq, result.terminals);
          resolve({
            hello,
            close: () => { closed = true; socket.destroy(); },
            pause: () => socket.pause(),
            resume: () => socket.resume(),
          });
        }
      }
    });
  });
}

// ---- the watch ----------------------------------------------------------------------------------------------------

export interface HcCoreWatchOptions {
  socketPath: string;
  onNotice?: (notice: HcNotice) => void;
  /** Starts a core when the socket is stale or gone (see startCoreWithCli). Without it a killed core stays down and the watch
   *  keeps retrying and reporting. */
  startCore?: () => Promise<void>;
  pin?: Pick<HcCorePin, "versions">;
  /** The core this instance's state dir names (readThisInstanceCore), read at every connect: a core at the socket with another id is
   *  refused as core_not_this_instance, and an id read before the first connect is the pinned one from the start (workspaces-o9o.165). */
  thisInstanceCore?: () => ThisInstanceCore;
  /** Told what the watch could not verify and went on anyway (a core that does not report its id). */
  warn?: (message: string) => void;
  /** Only terminals carrying all of these labels. */
  labels?: Record<string, string>;
  heartbeatTimeoutMs?: number;
  helloTimeoutMs?: number;
  reconnectDelaysMs?: readonly number[];
  /** How long after `startCore` the socket may take to answer. */
  startSettleMs?: number;
  /** The wall clock heardAt() reads (workspaces-ljrm). */
  clock: Clock;
}

export type HcWatchState = "idle" | "connecting" | "streaming" | "reconnecting" | "refused" | "stopped";

/** The daemon's view of the core: terminals kept current by `events.subscribe`, surviving core restarts and kills. */
export class HcCoreWatch {
  private readonly options: HcCoreWatchOptions;
  private current: HcView = EMPTY_HC_VIEW;
  private watchState: HcWatchState = "idle";
  private coreId: string | undefined;
  private stream: OpenStream | null = null;
  private generation = 0;
  private stopped = false;
  private wake: (() => void) | null = null;
  private first: { resolve: (state: HcWatchState) => void; reject: (err: unknown) => void } | null = null;
  private heard: number | null = null;

  constructor(options: HcCoreWatchOptions) {
    this.options = options;
    // workspaces-o9o.165: pin the core this instance's state dir names from the start, not the first core that answers, so the
    // calls pinCallsToCore guards are held to it even while the core is down.
    const instance = options.thisInstanceCore?.();
    if (instance?.kind === "id") this.coreId = instance.id;
  }

  view(): HcView { return this.current; }
  /** workspaces-ljrm: when the watch last heard the core on its current connection (any line, heartbeats included: the watchdog's
   *  own clock); null before the first line and once the connection ends. The view is kept as it was when a stream ends, so a reader
   *  of it bounds its answers by this, not by the view. */
  heardAt(): number | null { return this.heard; }
  state(): HcWatchState { return this.watchState; }
  /** The core id the first successful `hello` pinned. */
  pinnedCoreId(): string | undefined { return this.coreId; }

  /** workspaces-87f (verify-sec, attempt 2; CoS ruling): the first hello carrying an id on ANY handshake pins it: the watch's probe, its
   *  stream, or a call's own (pinCallsToCore). Called only with a hello that has passed verifyHello against the current pin, so it sets
   *  the pin when none is set and never changes one. */
  pinFromHello(hello: HcHello): void {
    this.coreId ??= hello.core?.id;
  }

  /** First connection attempt. Resolves when it has streamed or found the core unavailable (the watch then keeps
   *  retrying in the background); rejects with HcCoreRefusedError when the core is refused. */
  start(): Promise<HcWatchState> {
    if (this.watchState !== "idle") return Promise.resolve(this.watchState);
    this.watchState = "connecting";
    const firstAttempt: Promise<HcWatchState> = new Promise((resolve, reject) => { this.first = { resolve, reject }; });
    void this.loop();
    return firstAttempt;
  }

  stop(): void {
    this.stopped = true;
    this.watchState = "stopped";
    this.heard = null;
    this.stream?.close();
    this.wake?.();
  }

  pause(): void { this.stream?.pause(); }
  resume(): void { this.stream?.resume(); }

  private notify(notice: HcNotice): void {
    try { this.options.onNotice?.(notice); } catch { /* a listener never breaks the stream */ }
  }

  private apply(message: HcStreamMessage): void {
    const reduction = reduceHcView(this.current, message);
    this.current = reduction.view;
    for (const notice of reduction.notices) this.notify(notice);
  }

  private settleFirst(state: HcWatchState): void {
    this.first?.resolve(state);
    this.first = null;
  }

  private isStopped(): boolean {
    return this.stopped;
  }

  private async loop(): Promise<void> {
    const delays = this.options.reconnectDelaysMs ?? RECONNECT_DELAYS_MS;
    let attempt = 0;
    while (!this.isStopped()) {
      try {
        const { closed } = await this.connectOnce();
        attempt = 0;
        this.watchState = "streaming";
        this.settleFirst("streaming");
        const why = await closed;
        if (this.isStopped()) return;
        this.notify({ kind: "disconnected", why });
      } catch (err) {
        if (err instanceof HcCoreRefusedError) {
          this.watchState = "refused";
          this.notify({ kind: "refused", refusal: err });
          this.first?.reject(err);
          this.first = null;
          return;
        }
        this.settleFirst("reconnecting");
      }
      if (this.isStopped()) return;
      this.watchState = "reconnecting";
      const delay = delays[Math.min(attempt++, delays.length - 1)] ?? 1_000;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay);
        this.wake = () => { clearTimeout(timer); resolve(); };
      });
      this.wake = null;
    }
  }

  /** One connection: find the core (starting it when its socket is stale or gone, as after a reboot, and never when one may
   *  be alive and slow), verify it, subscribe. Resolves with a
   *  promise of why the stream ended, inside an object so it is not awaited. */
  private async connectOnce(): Promise<{ closed: Promise<string> }> {
    const { socketPath } = this.options;
    const helloTimeoutMs = this.options.helloTimeoutMs ?? HELLO_TIMEOUT_MS;
    // workspaces-o9o.165 (verify-sec F1): an identity file that cannot be read refuses before anything else, a core start included:
    // a core started here would write a new core.json beside it, or adopt holders, before the refusal.
    const known = this.options.thisInstanceCore?.();
    if (known?.kind === "unreadable") {
      const refusal = notThisInstanceCore(known, "");
      if (refusal === null) throw new Error(`unreadable core identity ${known.file} produced no refusal reason`);
      throw new HcCoreRefusedError(refusal, "core_not_this_instance");
    }
    let presence = await probeCore(socketPath, { helloTimeoutMs });
    if ((presence.state === "stale_socket" || presence.state === "absent") && this.options.startCore) {
      await this.options.startCore();
      this.notify({ kind: "core_started" });
      const settleMs = this.options.startSettleMs ?? 5_000;
      for (let waited = 0; presence.state !== "present" && waited <= settleMs; waited += 100) {
        presence = await probeCore(socketPath, { helloTimeoutMs });
        if (presence.state !== "present") await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    if (presence.state !== "present") {
      throw new HcUnavailableError(`hc core ${presence.state.replace("_", " ")} at ${socketPath}`);
    }
    // Re-verify core id and generation after any start: nothing restarts a killed core, and a swapped one is another core.
    verifyHello(presence.hello, { ...this.options.pin });
    // workspaces-o9o.165: and it must be this instance's core, by the id its state dir names, before the core seen first is judged.
    const instance = this.options.thisInstanceCore?.();
    const answeringId = presence.hello.core?.id;
    if (answeringId === undefined) {
      // An older hc that reports no core id cannot be verified. An unreadable file still refuses (o9o.165 F4). workspaces-87f (CoS
      // ruling): such a core is joined, with the warning, ONLY while no id has ever been known for this core; once one is known
      // (this instance's core.json, or an earlier hello that carried one), a core without an id is refused as core_changed.
      if (instance?.kind === "unreadable") {
        const refusal = notThisInstanceCore(instance, "");
        if (refusal === null) throw new Error(`unreadable core identity ${instance.file} produced no refusal reason`);
        throw new HcCoreRefusedError(refusal, "core_not_this_instance");
      }
      const known = this.coreId ?? (instance?.kind === "id" ? instance.id : undefined);
      if (known !== undefined) {
        throw new HcCoreRefusedError(`refusing the hc core at ${socketPath}: it reports no id, but this instance's core is ${known}`
          + `${instance?.kind === "id" ? ` (${instance.file})` : " (seen earlier)"}; an hc that sends its id keeps sending it`, "core_changed");
      }
      this.options.warn?.(`cannot verify that the hc core at ${socketPath} is this instance's: the core does not report its id, and no id `
        + "is known for this instance's core (an older hc); joining it");
    } else {
      const notMine = instance ? notThisInstanceCore(instance, answeringId) : null;
      if (notMine) throw new HcCoreRefusedError(notMine, "core_not_this_instance");
    }
    verifyHello(presence.hello, { ...this.options.pin, coreId: this.coreId });
    this.pinFromHello(presence.hello);

    const generation = ++this.generation;
    let resolveClosed: (why: string) => void = () => undefined;
    const closed: Promise<string> = new Promise((resolve) => { resolveClosed = resolve; });
    const heartbeatMs = this.options.heartbeatTimeoutMs ?? HC_HEARTBEAT_TIMEOUT_MS;
    const timerState: { watchdog: NodeJS.Timeout | null } = { watchdog: null };
    let live: OpenStream | null = null;
    let ended = false;
    const end = (why: string) => {
      if (ended) return;
      ended = true;
      if (timerState.watchdog !== null) clearTimeout(timerState.watchdog);
      if (generation === this.generation) this.heard = null;
      resolveClosed(why);
    };
    const handlers: StreamHandlers = {
      onSnapshot: (seq, terminals) => {
        // A new connection's seq counts from its own start: the snapshot replaces the view, seq included.
        this.apply({ kind: "snapshot", seq, terminals });
      },
      onNotification: (method, params) => { this.onNotification(generation, method, params); },
      onActivity: () => {
        if (!ended && generation === this.generation) this.heard = Date.parse(this.options.clock.now());
        if (timerState.watchdog !== null) clearTimeout(timerState.watchdog);
        timerState.watchdog = setTimeout(() => {
          this.notify({ kind: "stream_dead", why: `no heartbeat or event in ${String(heartbeatMs)} ms` });
          live?.close();
          end(`no heartbeat or event in ${String(heartbeatMs)} ms`);
        }, heartbeatMs);
      },
      onClose: (why) => { end(why); },
    };
    const stream = await openStream(socketPath, this.options.labels ? { labels: this.options.labels } : {}, helloTimeoutMs, handlers).catch((err: unknown) => {
      if (err instanceof HcError && err.kind === "unsupported_generation") throw new HcCoreRefusedError(err.message, "unsupported_generation");
      throw err;
    });
    try {
      verifyHello(stream.hello, { ...this.options.pin, coreId: this.coreId });
    } catch (err) {
      stream.close();
      if (timerState.watchdog !== null) clearTimeout(timerState.watchdog);
      throw err;
    }
    // The stream's own handshake pins too: a core that first sends its id here is held to it from now on.
    this.pinFromHello(stream.hello);
    live = stream;
    this.stream = stream;
    const coreId = stream.hello.core?.id;
    this.notify({ kind: "connected", ...(coreId !== undefined ? { coreId } : {}), version: stream.hello.version });
    return { closed };  // wrapped: an async function would otherwise wait for the promise it returns
  }

  private onNotification(generation: number, method: string, params: unknown): void {
    if (generation !== this.generation) return;
    if (!isRecord(params)) return;
    if (method === "event" && typeof params.seq === "number" && typeof params.type === "string" && typeof params.terminal === "string") {
      this.apply({ kind: "event", seq: params.seq, type: params.type, terminal: params.terminal, data: params.data });
      if (this.current.stale.size > 0) void this.refreshStale(generation);
    } else if (method === "missed" && typeof params.seq === "number" && Array.isArray(params.terminals)) {
      this.apply({ kind: "missed", seq: params.seq, terminals: params.terminals as HcViewTerminal[] });
    }
    // `heartbeat` only feeds the watchdog (onActivity). Its seq is global, so it says nothing about a filtered view.
  }

  private async refreshStale(generation: number): Promise<void> {
    // workspaces-87f (verify-sec, attempt 3): the re-read is a handshake like any other. It passes the per-socket check (when the daemon
    // has installed one) AND the watch's own pin, and pins the first id it carries, so a core that is not the pinned one, or that sends
    // no id once one is known, is refused before `terminal.get` is asked and nothing it says reaches the view.
    const client = new HcClient(this.options.socketPath, undefined, true, (hello) => {
      try {
        verifyHello(hello, { ...this.options.pin, coreId: this.coreId });
      } catch (err) {
        if (err instanceof HcCoreRefusedError) throw new HcError(err.message, err.kind, -32000);
        throw err;
      }
      this.pinFromHello(hello);
    });
    for (const address of [...this.current.stale]) {
      try {
        const terminal = await client.call<HcViewTerminal>("terminal.get", { terminal: address });
        if (generation === this.generation) this.apply({ kind: "refreshed", terminal });
      } catch (err) {
        if (err instanceof HcError && err.kind === "not_found" && generation === this.generation) this.apply({ kind: "gone", address });
        // anything else: the stream's own failure handling reconnects and the snapshot replaces the view
      }
    }
  }
}

export interface ConnectHcCoreOptions {
  socketPath: string;
  log?: (message: string) => void;
  /** Test runs set OPENRIG_HC_NO_START_CORE=1: a suite must never start a core under a scratch HOME and leave it. */
  env?: NodeJS.ProcessEnv;
  startCore?: () => Promise<void>;
  pin?: Pick<HcCorePin, "versions">;
  firstAttemptMs?: number;
  /** The daemon's own client. A refusal after the first attempt (a core upgraded, swapped or restarted onto another version
   *  under a running daemon) makes its calls fail as an unavailable core instead of going on talking to a core this build was
   *  not written for. */
  client?: Pick<HcClient, "refuseCore">;
  /** Told the version of the core the watch is streaming from, every time it connects (a core restarted or swapped onto another
   *  accepted version under a running daemon reports the new one), and null when a core is refused. `rig health` reads it to say
   *  that the running core is accepted but not the tested version (HcUntestedVersionHealthSource). */
  onCoreVersion?: (version: string | null) => void;
  /** Told the cause of the latest core start that was refused or failed, and null once a start goes through or a core is found. `rig health`
   *  reads it (HcCoreRefusalHealthSource): without it the cause was a log line and nothing else. */
  onCoreStartFailure?: (why: string | null) => void;
}

/** Make every later `hello` to this socket (every `call`, attach and size watch of this build) pass the pin, not only the first:
 *  a core swapped for another version or another core id after startup is refused as an HcError of the same kind, so a read of
 *  "absent" from the wrong core can never be taken for the seat's. The core id is the first one any handshake saw (none yet if the
 *  core was down at start, or has sent none: then only the version is checked, until a hello carries one). A call's own hello pins
 *  too (workspaces-87f, CoS ruling): once it has carried an id, a later hello without one is refused. Returns the function that lifts it. */
export function pinCallsToCore(socketPath: string, watch: Pick<HcCoreWatch, "pinnedCoreId" | "pinFromHello">, pin: HcCorePin = {}): () => void {
  setHcHelloCheck(socketPath, (hello) => {
    try {
      verifyHello(hello, { ...pin, coreId: watch.pinnedCoreId() });
      watch.pinFromHello(hello);
    } catch (err) {
      if (err instanceof HcCoreRefusedError) throw new HcError(err.message, err.kind, -32000);
      throw err;
    }
  });
  return () => { setHcHelloCheck(socketPath, null); };
}

/** What the watch knows of its core starts: the cause of the latest refused or failed one, null while they go through. One per
 *  connectHcCore, so a second outage after a recovery is reported and logged again. */
interface CoreStartState { why: string | null }

/** The watch keeps retrying when a core will not start and says nothing: the daemon log must name why (a refusal to start one, or hc's own
 *  failure), once per distinct reason while the outage lasts, and `rig health` reads the same cause through `report`. A start that goes
 *  through, or a core that turns up by another route, ends the outage (see connectHcCore), so the next one is new again. */
function loggingRefusals(start: () => Promise<void>, log: (message: string) => void, state: CoreStartState, report: (why: string | null) => void): () => Promise<void> {
  return () => start().then(
    () => { state.why = null; report(null); },
    (err: unknown) => {
      const why = err instanceof Error ? err.message : String(err);
      report(why);
      if (why !== state.why) { state.why = why; log(JSON.stringify({ kind: "core_start_failed", why })); }
      throw err;
    },
  );
}

/** The daemon's link to the seat host: pins the core's generation and version at startup and keeps watching. A refused core
 *  stops the daemon's start, here, before any seat is touched. A core that is simply down is not refused: the watch keeps
 *  trying, seats read transport_unavailable, and nothing is archived (OF-177). */
export async function connectHcCore(options: ConnectHcCoreOptions): Promise<HcCoreWatch> {
  const env = options.env ?? process.env;
  const log = options.log ?? ((message: string) => { console.warn(`[hc] ${message}`); });
  const startState: CoreStartState = { why: null };
  const report = (why: string | null): void => { try { options.onCoreStartFailure?.(why); } catch { /* a listener never breaks the watch */ } };
  const startCore = env["OPENRIG_HC_NO_START_CORE"] === "1" ? undefined : options.startCore ?? loggingRefusals(startCoreWithCli({ env }), log, startState, report);
  const watch = new HcCoreWatch({
    socketPath: options.socketPath,
    clock: systemClock,
    // workspaces-o9o.165: the core at this socket must be the one this instance's state dir names (the daemon's env, as resolveHcSocket).
    thisInstanceCore: () => readThisInstanceCore(env),
    warn: (message) => { log(JSON.stringify({ kind: "core_identity_unverified", why: message })); },
    ...(startCore ? { startCore } : {}),
    ...(options.pin ? { pin: options.pin } : {}),
    onNotice: (notice) => {
      if (notice.kind === "refused") {
        options.client?.refuseCore(notice.refusal.message);
        options.onCoreVersion?.(null);  // the refusal has its own notice; a stale version beside it would contradict it
      }
      if (notice.kind === "connected") {
        // A core is there, whoever started it: the outage is over, and the next one is a new one.
        startState.why = null;
        report(null);
        options.onCoreVersion?.(notice.version);
        const judged = judgeHcVersion(notice.version);
        if (judged.verdict === "untested") log(JSON.stringify({ kind: "untested_version", version: judged.version, warning: judged.warning }));
      }
      // A refusal is not a loss of the core and a loss is not "gone": the log line says which.
      log(JSON.stringify(notice.kind === "refused" ? { kind: "refused", why: notice.refusal.message, refusalKind: notice.refusal.kind } : notice));
    },
  });
  let timer: NodeJS.Timeout | undefined;
  const firstAttemptOver: Promise<void> = new Promise((resolve) => { timer = setTimeout(resolve, options.firstAttemptMs ?? 15_000); });
  try {
    await Promise.race([watch.start(), firstAttemptOver]);
  } finally {
    clearTimeout(timer);
  }
  return watch;
}
