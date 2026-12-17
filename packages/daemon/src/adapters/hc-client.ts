import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { userInfo } from "node:os";
import { join, normalize, resolve } from "node:path";

import { HC_GENERATION, HcError, HcOutcomeUnknownError, HcUnavailableError, hcGenerationMismatch, type HcHello } from "../domain/terminal/hc-protocol.js";
export { HC_GENERATION, HcError, HcOutcomeUnknownError, HcUnavailableError, type HcHello };

const DEFAULT_TIMEOUT_MS = 10_000;


export interface HcTerminal {
  address: string;
  name?: string | null;
  labels: Record<string, string>;
  argv: string[];
  cwd: string;
  state: string;
  created_ms: number;
  screen: string;
  cols: number;
  rows: number;
  pid?: number | null;
  reason?: string | null;
  keep?: boolean | undefined;
  status_ms?: number | null;
  finished_ms?: number | null;
  reported?: boolean;
  exit_code?: number | null;
  turn?: number;
  /** The title the program set (schema `Terminal.title`, default ""). */
  title?: string;
  status?: { state: string; kind?: string | null } | null | undefined;
  foreground?: { pid: number; name: string; argv: string[]; cwd: string } | null;
}

const HC_SOCKET_SUFFIX = ".sock";

/** The file name of a session's core socket, `<session>.sock`: the name resolveHcSocket joins in both of its locations. */
export function hcSocketFileName(session: string): string {
  return `${session}${HC_SOCKET_SUFFIX}`;
}

/** The exact inverse of hcSocketFileName: the session whose socket file is `name` (only the trailing `.sock` is removed, so a
 *  session with dots in its name keeps them), or null when `name` is not a socket file name. */
export function hcSessionOfSocketFileName(name: string): string | null {
  return name.endsWith(HC_SOCKET_SUFFIX) && name.length > HC_SOCKET_SUFFIX.length ? name.slice(0, -HC_SOCKET_SUFFIX.length) : null;
}

/** The core's socket, as hc itself finds it: HC_SOCKET, else the runtime dir (Linux), else the state dir (macOS, read
 *  from the live core's open files; `<state>/herdr-core/<session>/<session>.sock`). */
export function resolveHcSocket(env: NodeJS.ProcessEnv = process.env, home?: string): string {
  if (env["HC_SOCKET"]) return env["HC_SOCKET"];
  return normalize(hcSocketSpelling(env, home));
}

/**
 * workspaces-2xig (4t07 review F3): the socket resolveHcSocket names, spelled as the env spells it, with no `..` or `.` collapsed.
 * `join` and `resolve` collapse `link/..` onto the folder holding the link; the OS follows the link first, so hc binds where the
 * link's parent is. A guard asks osResolvedPath about this spelling, never about the joined one. resolveHcSocket is this, normalized
 * (HC_SOCKET is returned as given by both).
 */
function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 ? value : undefined;
}

export function hcSocketSpelling(env: NodeJS.ProcessEnv = process.env, home?: string): string {
  if (env["HC_SOCKET"]) return env["HC_SOCKET"];
  const session = nonEmpty(env["HC_SESSION"]) ?? "default";
  if (env["XDG_RUNTIME_DIR"]) return `${env["XDG_RUNTIME_DIR"]}/herdr-core/${hcSocketFileName(session)}`;
  // The env names the location or there is none (OF-199): os.homedir() reads the passwd entry when HOME is unset, which is the
  // account's real home, so a daemon started without a HOME joined the account's real core. An empty value is no value.
  const homeDir = nonEmpty(home) ?? nonEmpty(env["HOME"]);
  const base = nonEmpty(env["XDG_STATE_HOME"]) ?? (homeDir ? `${homeDir}/.local/state` : "");
  if (!base) throw new HcUnavailableError("refusing to resolve an hc socket: none of HC_SOCKET, XDG_RUNTIME_DIR, XDG_STATE_HOME or HOME is set, so there is no named location (the account's home is not assumed)");
  return `${base}/herdr-core/${session}/${hcSocketFileName(session)}`;
}

/** Where hc keeps the identity of the core of this env's state dir: `<state dir>/herdr-core/<session>/core.json`, the state dir being
 *  XDG_STATE_HOME, else `$HOME/.local/state` (as resolveHcSocket). Null when the env names no state dir. workspaces-o9o.165, measured
 *  with hc 0.1.18: the file holds `{ id, name, machine_id }`, its `id` is the one `hello` answers with, it stays the same across
 *  restarts of that state dir's core, and a core started with another state dir has another, even at the same socket. */
export function hcCoreIdentityFile(env: NodeJS.ProcessEnv = process.env, home?: string): string | null {
  const homeDir = nonEmpty(home) ?? nonEmpty(env["HOME"]);
  const base = nonEmpty(env["XDG_STATE_HOME"]) ?? (homeDir ? join(homeDir, ".local", "state") : "");
  if (!base) return null;
  const session = nonEmpty(env["HC_SESSION"]) ?? "default";
  return join(base, "herdr-core", session, "core.json");
}

/** The core this instance's state dir names: none (it has never held a core), its id, or a file that cannot be read as one. */
export type ThisInstanceCore =
  | { kind: "none"; file: string | null }
  | { kind: "id"; id: string; file: string }
  | { kind: "unreadable"; file: string; detail: string };

const CORE_ID = /^[0-9a-f]{16,64}$/i;
/** hc writes about 100 bytes; anything far larger is not its core.json. */
const CORE_IDENTITY_MAX_BYTES = 64 * 1024;

/** Reads hc's core.json the way a credential file is read (verify-sec, o9o.165 review): lstat first, and only a path that is
 *  not there is missing (its ENOENT is the one error passed on as is); a link, even a dangling one, or anything but a regular
 *  file is refused; the open follows no link and never blocks (a FIFO); the opened file must still be regular and small. */
export function readCoreIdentityFile(file: string): string {
  const st = lstatSync(file);
  if (st.isSymbolicLink()) throw new Error("it is a symbolic link, not a regular file");
  if (!st.isFile()) throw new Error("it is not a regular file");
  let fd: number;
  try {
    fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (err) {
    // Not ENOENT: a path removed between the lstat and the open is not "missing", it is a file that changed under the read.
    throw new Error(`it cannot be opened: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) throw new Error("it is not a regular file");
    if (opened.size > CORE_IDENTITY_MAX_BYTES) throw new Error(`it is larger than ${String(CORE_IDENTITY_MAX_BYTES)} bytes`);
    const buffer = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < buffer.length) {
      const n = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    return buffer.subarray(0, offset).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** Reads hcCoreIdentityFile. A missing file (or no state dir) is `none`; anything else that is not a core id is `unreadable`. */
export function readThisInstanceCore(
  env: NodeJS.ProcessEnv = process.env, home?: string, read: (file: string) => string = readCoreIdentityFile,
): ThisInstanceCore {
  const file = hcCoreIdentityFile(env, home);
  if (!file) return { kind: "none", file: null };
  let text: string;
  try {
    text = read(file);
  } catch (err) {
    const code = typeof err === "object" && err !== null && "code" in err ? (err as { code?: unknown }).code : undefined;
    if (code === "ENOENT") return { kind: "none", file };
    return { kind: "unreadable", file, detail: err instanceof Error ? err.message : String(err) };
  }
  let id: unknown;
  try {
    id = (JSON.parse(text) as { id?: unknown } | null)?.id;
  } catch {
    return { kind: "unreadable", file, detail: "not JSON" };
  }
  if (typeof id !== "string" || !CORE_ID.test(id)) return { kind: "unreadable", file, detail: "no core id in it" };
  return { kind: "id", id, file };
}

/** Why the core answering `answeringId` at this instance's socket is not this instance's, or null when it is (or nothing says otherwise).
 *  On Linux the socket is the runtime dir's and the id the state dir's, so a core of another state dir (another HOME or XDG_STATE_HOME
 *  in the same runtime dir) can answer at this instance's socket, with another registry of terminals (workspaces-o9o.165). A state dir
 *  that has never held a core names none, and any core is joined, as a scratch harness's private core is. */
export function notThisInstanceCore(expected: ThisInstanceCore, answeringId: string): string | null {
  if (expected.kind === "none") return null;
  if (expected.kind === "unreadable") {
    return `refusing the hc core: this instance's core identity file ${expected.file} cannot be read as one (${expected.detail}), so the core at its socket `
      + "cannot be shown to be this instance's. hc writes that file when it starts a core with this state dir; have the operator repair it, or stop the core and start again.";
  }
  if (expected.id === answeringId) return null;
  return `refusing the hc core: the core answering at this instance's socket is ${answeringId}, but this instance's state dir names core ${expected.id} `
    + `(${expected.file}). It is the core of another state dir (another HOME or XDG_STATE_HOME in the same runtime dir), with another registry of terminals. `
    + "Have the operator stop that core, or start the daemon with the HOME that core was started with.";
}

/** The account the process runs as: its uid names the host's runtime dir (`/run/user/<uid>`), its home the host's state dir. */
export interface CoreAccount { uid: number; home: string }

export function currentAccount(): CoreAccount | null {
  try {
    const { uid, homedir: home } = userInfo();
    return uid >= 0 && home ? { uid, home } : null;
  } catch { return null; }
}

/** Why a core must not be started with this env, or null when it names where its runtime lives. A core started with no named runtime
 *  location takes the host's: on Linux hc asks the user manager and uses `/run/user/<uid>`, where a core with a fresh state dir adopts
 *  every holder it finds and ends the programs its own registry does not know (incident 2026-11-02, every terminal under the host's
 *  holder ended). On macOS there is no runtime dir: the socket and the holders live under the state dir, `XDG_STATE_HOME` or else
 *  `$HOME/.local/state` (see resolveHcSocket), so HOME names the location and an env without one is the refusal. `HC_SOCKET` and
 *  `XDG_RUNTIME_DIR` name it on both. An empty value is no value, as for resolveHcSocket.
 *
 *  Naming the HOST's runtime dir is not enough on Linux: the registry lives in the state dir, so the same runtime dir with another state
 *  dir is the destructive pair (two homes, one runtime dir, no lock between them; second plan read S2b). A core whose runtime dir is
 *  `/run/user/<this uid>` (named by XDG_RUNTIME_DIR or under it by HC_SOCKET) is refused unless its state dir is the account's own
 *  (`XDG_STATE_HOME`, else `$HOME/.local/state`, equal to `<account home>/.local/state`). A private runtime dir with a private HOME, the
 *  scratch cores' shape, and the production unit (account HOME, the manager's runtime dir) both pass. OPENRIG_HOME is not judged here: it
 *  does not key the registry. A second instance with its own OPENRIG_HOME and the account's HOME or runtime dir would join the account's
 *  core; the daemon refuses that at start (privateInstanceOnAccountCoreRefusal, workspaces-4t07) unless OPENRIG_SHARE_ACCOUNT_CORE=1.
 *  Never makes `resolveHcSocket` fall back to `/run/user/<uid>`: a scratch daemon would then talk to the host's core.
 *  The runtime dir and the socket are judged as written and as the OS resolves them (workspaces-etuei: `/var/run/user/<uid>` is
 *  `/run/user/<uid>` where /var/run links to /run): `realPath` is the caller's resolver (the daemon and the CLI pass osResolvedPath,
 *  which resolves the nearest existing ancestor); a runtime dir or socket it cannot resolve is refused, since it cannot be told apart
 *  from the host's. */
export function coreRuntimeLocationRefusal(env: NodeJS.ProcessEnv, realPath: (path: string) => string, platform: NodeJS.Platform = process.platform,
  account: CoreAccount | null = currentAccount()): string | null {
  if (env["HC_SOCKET"] || env["XDG_RUNTIME_DIR"]) return hostRuntimeWithOtherState(env, platform, account, realPath);
  if (platform === "linux") {
    return "refusing to start an hc core: neither XDG_RUNTIME_DIR nor HC_SOCKET is set, so hc would use the host's runtime dir (/run/user/<uid>) "
      + "and could take over, or end the programs of, a core that is not this instance's. Set XDG_RUNTIME_DIR to this instance's runtime dir (or HC_SOCKET to its socket) and start again.";
  }
  if (env["XDG_STATE_HOME"] || env["HOME"]) return null;
  return "refusing to start an hc core: none of HC_SOCKET, XDG_RUNTIME_DIR, XDG_STATE_HOME or HOME is set, so hc would take the account's own home for "
    + "its state dir and could take over a core that is not this instance's. Set HOME (or XDG_STATE_HOME, or HC_SOCKET) to this instance's and start again.";
}

function hostRuntimeWithOtherState(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, account: CoreAccount | null,
  realPath: (path: string) => string): string | null {
  if (platform !== "linux" || account === null) return null;
  const hostRuntime = `/run/user/${String(account.uid)}`;
  // Paths, not text: `/run/user//1000`, `/run/user/1000/.` and `/run/user/1000/../1000` are the host's runtime dir too (review of 6f813a07, F2),
  // and so is any spelling the OS resolves to it, such as /var/run/user/1000 (workspaces-etuei). Each named location is judged as written and as
  // resolved, against the host's dir as written and as resolved.
  const hostForms = new Set([hostRuntime]);
  try { hostForms.add(realPath(hostRuntime)); } catch { /* the host's dir may be absent on this machine: its written form still counts */ }
  const named: { kind: string; path: string }[] = [];
  if (env["XDG_RUNTIME_DIR"]) named.push({ kind: "runtime dir", path: env["XDG_RUNTIME_DIR"] });
  if (env["HC_SOCKET"]) named.push({ kind: "socket", path: env["HC_SOCKET"] });
  let inHost = false;
  for (const { kind, path } of named) {
    let resolved: string;
    try { resolved = realPath(path); } catch {
      return `refusing to start an hc core: its ${kind} ${path} cannot be resolved by the operating system, so it cannot be told apart from the host's `
        + `runtime dir (${hostRuntime}). Give this instance an XDG_RUNTIME_DIR (or HC_SOCKET) the operating system can resolve, and start again.`;
    }
    const forms = [resolve(path), resolved];
    const hit = kind === "runtime dir"
      ? forms.some((form) => hostForms.has(form))
      : forms.some((form) => [...hostForms].some((host) => form.startsWith(`${host}/`)));
    if (hit) inHost = true;
  }
  if (!inHost) return null;
  const accountState = resolve(account.home, ".local", "state");
  const state = resolve(nonEmpty(env["XDG_STATE_HOME"]) ?? join(nonEmpty(env["HOME"]) ?? account.home, ".local", "state"));
  if (state === accountState) return null;
  return `refusing to start an hc core: it names the host's runtime dir (${hostRuntime}) but its state dir is ${state}, not the account's (${accountState}). `
    + "A core with another state dir in the host's runtime dir adopts the host's holders and ends the programs its own registry does not know. "
    + "Give this instance its own XDG_RUNTIME_DIR with its own HOME, or the account's own HOME with the host's.";
}

/** The env name an operator sets to "1" to let an instance with its own OPENRIG_HOME run its seats on the account's hc core on purpose. */
export const SHARE_ACCOUNT_CORE_ENV = "OPENRIG_SHARE_ACCOUNT_CORE";

/** workspaces-4t07: why a daemon on OpenRig home `instance.openrigHome` must not start against this env's hc core, or null. An instance
 *  whose home is not the account's default (`instance.defaultHome`, decided by the caller with domain/default-home.ts) and whose core
 *  socket (resolveHcSocket) lies in the account's runtime dir (`/run/user/<uid>`) or the account's state dir
 *  (`<account home>/.local/state`) would put its seats on the account's core, beside the default instance's, usually because the
 *  operator changed OPENRIG_HOME and kept the account's HOME and runtime dir. Paths are judged as the OS resolves them as well as as
 *  written (review F1: `/var/run/user/<uid>` is `/run/user/<uid>` where /var/run links to /run): the caller's `realPath` (the daemon
 *  passes osResolvedPath) resolves the nearest existing ancestor (the socket may not exist yet), and a socket path the OS cannot resolve is refused, since it cannot be told apart
 *  from the account's. The default install, an instance with its own runtime and state dirs, and an env naming no core location
 *  (resolveHcSocket's own refusal) pass; so does OPENRIG_SHARE_ACCOUNT_CORE=1, the explicit opt-in. */
export function privateInstanceOnAccountCoreRefusal(env: NodeJS.ProcessEnv, instance: { openrigHome: string; defaultHome: boolean },
  account: CoreAccount | null, realPath: (path: string) => string): string | null {
  if (instance.defaultHome || account === null || env[SHARE_ACCOUNT_CORE_ENV] === "1") return null;
  let named: string;
  try { named = hcSocketSpelling(env); } catch { return null; }
  const socket = resolve(named);
  // The OS is asked about the socket as spelled (workspaces-2xig): `resolve` collapses `link/..` before the link is followed.
  let resolvedSocket: string | null;
  try { resolvedSocket = realPath(named); } catch { resolvedSocket = null; }
  const asResolved = (dir: string): string => { try { return realPath(dir); } catch { return dir; } };
  const accountDirs = [{ kind: "runtime", dir: `/run/user/${String(account.uid)}` }, { kind: "state", dir: resolve(account.home, ".local", "state") }];
  const inside = accountDirs.find(({ dir }) => [socket, resolvedSocket].some((path) => path !== null
    && [dir, asResolved(dir)].some((form) => path.startsWith(`${form}/`))));
  const fix = "Give this instance its own XDG_RUNTIME_DIR and HOME (or its own HC_SOCKET), "
    + `or set ${SHARE_ACCOUNT_CORE_ENV}=1 to share the account's core on purpose.`;
  const home = `this instance's OpenRig home is ${instance.openrigHome}, not the account's default (${join(account.home, ".openrig")})`;
  if (inside !== undefined) {
    return `refusing to start: ${home}, but its hc core socket ${socket} is in the account's ${inside.kind} dir (${inside.dir}), so its seats would `
      + `run on the account's own core. ${fix}`;
  }
  if (resolvedSocket === null) {
    return `refusing to start: ${home}, and its hc core socket ${socket} cannot be resolved by the operating system, so it cannot be told `
      + `apart from the account's own core. ${fix}`;
  }
  return null;
}

/** A check every `hello` this build makes to a socket must pass, beyond the generation: the daemon's pin on the core's version and
 *  identity (hc-core-watch.ts `pinCallsToCore`). It lives here, keyed by socket, because three places say `hello` (HcClient, the
 *  attach wire, the size watch) and all three must refuse a core that is no longer the one the daemon pinned (security review F5).
 *  No pin registered for a socket is no check, as for the CLI and for tests on a private core. Throws an HcError to refuse. */
export type HcHelloCheck = (hello: HcHello) => void;
const helloChecks: Map<string, HcHelloCheck> = new Map();
export function setHcHelloCheck(socketPath: string, check: HcHelloCheck | null): void {
  if (check) helloChecks.set(socketPath, check);
  else helloChecks.delete(socketPath);
}
export function checkHcHello(socketPath: string, hello: HcHello): void {
  helloChecks.get(socketPath)?.(hello);
}

/** How a held request ended (workspaces-xquh): the core answered, the core refused, the connection closed without an answer, or the cap passed. */
export type HcHeldEnd =
  | { kind: "reply"; result: unknown }
  | { kind: "error"; error: HcError }
  | { kind: "closed"; reason: string }
  | { kind: "cap" };

/** Keep the connection of a request open after the CALLER'S timeout, instead of closing it. herdr-core 0.1.22 drops a send that is waiting
 *  when its client disconnects (see hc-held-sends.ts), so closing at the caller's timeout loses it. The caller still gets its timeout error on
 *  time; `onEnd` hears how the connection ended. `capMs` is how long it is kept after the caller's timeout. */
export interface HcHold {
  capMs: number;
  /** The caller's timeout elapsed and the connection is now held. */
  onHold?: () => void;
  onEnd: (end: HcHeldEnd) => void;
}

interface RpcReply { id?: number; result?: unknown; error?: { code: number; message: string; data?: { kind?: string; hint?: string } } }

/** One short-lived connection per call: a queued send can block for as long as a person types, and must never hold up
 *  a liveness read. Reaching the core and hearing it are kept apart: see the two error classes. */
export class HcClient {
  readonly socketPath: string;
  private readonly defaultTimeoutMs: number;
  private readonly enforcePin: boolean;
  private readonly ownCheck: HcHelloCheck | undefined;
  /** `enforcePin` is false only for the core watch's own probe (probeCore): the watch judges and pins that hello itself and must see a
   *  refused core as `present`. A structural test (hc-unchecked-connections-census.test.ts) fails on any other construction that turns it off.
   *  `ownCheck` (workspaces-87f): a further check every hello of this client must pass, beside the per-socket one; the core watch's own
   *  reads pass its pin through it, so they are held to it even before pinCallsToCore installs the per-socket check. */
  constructor(socketPath: string = resolveHcSocket(), defaultTimeoutMs: number = DEFAULT_TIMEOUT_MS, enforcePin = true, ownCheck?: HcHelloCheck) {
    this.socketPath = socketPath;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.enforcePin = enforcePin;
    this.ownCheck = ownCheck;
  }

  private refusal: string | null = null;

  /** The core watch found the core wrong for this build (another generation, version or core id) after the daemon started.
   *  From here every call fails as an UNAVAILABLE core, which no caller reads as a seat that is gone. The watch stops at a
   *  refusal and nothing retries a generation or a version, so this holds until the daemon restarts. Calls already in
   *  flight are not touched. */
  refuseCore(reason: string): void { this.refusal = reason; }
  /** Why calls are refused now, or null. */
  get refusedBecause(): string | null { return this.refusal; }

  private launchBlock: string | null = null;
  /** A launch was refused because the core has no holder (hc-launch-refusal.ts). Read by `rig health`; the next launch that succeeds clears it. */
  noteLaunchBlocked(message: string): void { this.launchBlock = message; }
  get launchBlockedBecause(): string | null { return this.launchBlock; }

  private refuseIfRefused(): void {
    if (this.refusal !== null) throw new HcUnavailableError(`the hc core is refused: ${this.refusal}`);
  }

  async hello(): Promise<HcHello> {
    const conn = await this.open();
    try {
      return await this.greet(conn);
    } finally {
      conn.close();
    }
  }

  async call<T>(method: string, params: Record<string, unknown> = {}, options: { timeoutMs?: number; hold?: HcHold } = {}): Promise<T> {
    this.refuseIfRefused();
    const conn = await this.open();
    try {
      await this.greet(conn);
      const result = await conn.request<T>(method, params, options.timeoutMs ?? this.defaultTimeoutMs, options.hold);
      if (method === "terminal.run") this.launchBlock = null;
      return result;
    } finally {
      if (!conn.holding) conn.close();  // a held connection closes itself when the core answers, the connection ends or the cap passes
    }
  }

  private async greet(conn: Connection): Promise<HcHello> {
    let hello: HcHello;
    try {
      hello = await conn.request<HcHello>("hello", { generation: HC_GENERATION, framed: false }, this.defaultTimeoutMs);
    } catch (err) {
      if (err instanceof HcOutcomeUnknownError) throw new HcUnavailableError(err.message, err);  // hello changes nothing
      throw err;
    }
    if (hello.generation !== HC_GENERATION) {
      throw new HcError(hcGenerationMismatch(hello.generation), "unsupported_generation", -32000);
    }
    if (this.enforcePin) checkHcHello(this.socketPath, hello);
    this.ownCheck?.(hello);
    return hello;
  }

  private open(): Promise<Connection> {
    return new Promise((resolve, reject) => {
      const socket = createConnection(this.socketPath);
      socket.once("connect", () => {
        socket.removeAllListeners("error");
        resolve(new Connection(socket));
      });
      socket.once("error", (err) => { reject(new HcUnavailableError(`hc core not reachable at ${this.socketPath}: ${err.message}`, err)); });
    });
  }
}

class Connection {
  private readonly socket: Socket;
  private buffer = "";
  private nextId = 1;
  private pending: { id: number; method: string; resolve: (value: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout } | null = null;
  /** Set once the caller's timeout elapsed under a hold: the request stays pending, the connection stays open. */
  private held: HcHold | null = null;
  private capTimer: NodeJS.Timeout | null = null;

  get holding(): boolean { return this.held !== null; }

  constructor(socket: Socket) {
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => { this.onData(chunk); });
    socket.on("error", (err) => { this.fail(err.message); });
    socket.on("close", () => { this.fail("the core closed the connection"); });
  }

  request<T>(method: string, params: Record<string, unknown>, timeoutMs: number, hold?: HcHold): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        if (hold) this.hold(hold, timeoutMs);
        else this.fail(`no reply in ${String(timeoutMs)} ms`);
      }, timeoutMs);
      this.pending = { id, method, resolve: resolve as (value: unknown) => void, reject, timer };
      this.socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  close(): void {
    this.socket.destroy();
  }

  /** The caller's timeout elapsed under a hold: tell the caller now (the outcome is unknown), keep the request pending and the socket open. */
  private hold(hold: HcHold, timeoutMs: number): void {
    const pending = this.pending;
    if (!pending) return;
    this.held = hold;
    this.capTimer = setTimeout(() => { this.endHeld({ kind: "cap" }); }, hold.capMs);
    hold.onHold?.();
    pending.reject(new HcOutcomeUnknownError(`${pending.method}: no reply in ${String(timeoutMs)} ms (the connection is held open for the core's answer)`, pending.method));
  }

  /** A held connection's last word: report it once, then close the socket. */
  private endHeld(end: HcHeldEnd): void {
    const hold = this.held;
    if (!hold) return;
    this.held = null;
    this.pending = null;
    if (this.capTimer) clearTimeout(this.capTimer);
    this.capTimer = null;
    this.socket.destroy();
    hold.onEnd(end);
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    for (let end = this.buffer.indexOf("\n"); end >= 0; end = this.buffer.indexOf("\n")) {
      const line = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      if (line.trim()) this.onLine(line);
    }
  }

  private onLine(line: string): void {
    const pending = this.pending;
    if (!pending) return;
    let reply: RpcReply;
    try {
      reply = JSON.parse(line) as RpcReply;
    } catch {
      this.fail("the core sent a line that is not JSON");
      return;
    }
    if (reply.id !== pending.id) return;  // a notification, not this reply
    clearTimeout(pending.timer);
    if (this.held) {  // the caller was told long ago: this is the core's late answer
      const { code, message, data } = reply.error ?? { code: 0, message: "" };
      this.endHeld(reply.error ? { kind: "error", error: new HcError(message, data?.kind ?? "unknown", code, data?.hint) } : { kind: "reply", result: reply.result });
      return;
    }
    this.pending = null;
    if (reply.error) {
      const { code, message, data } = reply.error;
      pending.reject(new HcError(message, data?.kind ?? "unknown", code, data?.hint));
    } else {
      pending.resolve(reply.result);
    }
  }

  private fail(reason: string): void {
    if (this.held) { this.endHeld({ kind: "closed", reason }); return; }
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    clearTimeout(pending.timer);
    pending.reject(new HcOutcomeUnknownError(`${pending.method}: ${reason}`, pending.method));
  }
}
