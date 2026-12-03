// workspaces-hfdb.3: the pure part of launching a Codex seat on its own app-server socket (design workspaces-hfdb-design.md,
// sections 3-5 and Amendments 1-2). Nothing here touches the file system or a process: the adapter writes the profile file,
// makes the run folder and types the wrapper this module builds.
//
// Measured on Codex 0.166.0 (evidence .workspaces/build-arch/evidence/hfdb3/m30-m34):
// - A remote TUI refuses -s, -a, a sandbox -c, --add-dir and --no-daemon on resume, so the posture and the writable roots
//   reach the TUI only through a profile file selected with -p.
// - `codex app-server` refuses -p, so the server takes the same keys as -c.
// - The thread is right on fresh and resume only when BOTH processes carry the posture.
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import type { CodexPostureDecision } from "../../yolo-mode.js";

/** The profile name both the seat profile file (`<seat CODEX_HOME>/openrig-seat.config.toml`) and the TUI's -p carry. */
export const CODEX_SEAT_PROFILE_NAME = "openrig-seat";

/** Why a seat launches on paste instead of its socket. Recorded with the launch; never a failed launch. */
export type CodexSocketRefusal =
  | "named_profile_unreadable" | "named_profile_invalid" | "named_profile_reserved"
  /** hfdb.3 review U1 (CoS ruling: never less restricted than paste): the named profile holds a key that narrows what commands may do
   *  beyond the four permission keys the server receives (narrowsBeyondServer). On paste the TUI applies it; the server would not. */
  | "named_profile_narrows_beyond_server"
  /** hfdb.3 review N2: the seat home is not this user's own folder closed to group and world writes, and could not be closed to 0700
   *  (a link, another user's folder, not a folder, or a folder that changed between the check and the close). */
  | "seat_home_unsafe"
  | "socket_path_too_long" | "run_folder_unsafe"
  /** The daemon was started with CODEX_HOME set, and that home wins over the seat's own (#638). The seat profile file would land
   *  in a home other seats share, so the socket is not used. */
  | "codex_home_selected"
  /** The seat profile file could not be written (a link, a special file, or a folder that is not the user's own). */
  | "seat_profile_unwritable";

type TomlTable = Record<string, unknown>;

/** The keys of a named profile that narrow what a seat's commands may do and that the server would not receive: everything in
 *  [sandbox_workspace_write] but writable_roots and network_access, and these top-level keys. Read from the Codex 0.166.0 binary's
 *  profile fields (hfdb.3 review U1): exclude_slash_tmp, exclude_tmpdir_env_var, default_permissions; permissions and
 *  shell_environment_policy are config keys of the same release. A later Codex key outside this list is not caught. */
const CODEX_NARROWING_TOP_KEYS = ["default_permissions", "permissions", "shell_environment_policy"] as const;
const SERVER_SANDBOX_KEYS = ["writable_roots", "network_access"];

function narrowsBeyondServer(table: TomlTable): boolean {
  if (CODEX_NARROWING_TOP_KEYS.some((key) => key in table)) return true;
  const ww = table.sandbox_workspace_write;
  return isTable(ww) && Object.keys(ww).some((key) => !SERVER_SANDBOX_KEYS.includes(key));
}

/** Outbound port: the seat-home files a socket launch reads and writes. The adapter (adapters/codex-seat-socket-files.ts) touches
 *  the file system; nothing here does. */
export interface CodexSeatSocketFiles {
  /** The seat's own CODEX_HOME and its app-server socket path (codex-seat-home.ts). */
  seatPaths(sessionName: string): { home: string; socket: string };
  /** Whether `<home>` is a folder, not a link, owned by this user and not writable by group or world (hfdb.3 review N2). Such a folder
   *  that is open to group or world (made under a umask of 002, as on Sparky) is first closed to 0700 (CoS ruling 2026-12-03: tighten,
   *  not refuse); a link, another user's folder or anything else is left as it is and refused. */
  secureSeatHome(home: string): boolean;
  /** Make `<home>/run` a folder that is not a link, owned by this user and closed to others (0700). False when it cannot be. */
  prepareRunFolder(home: string): boolean;
  /** The named profile's text from `<home>/<name>.config.toml`: "" when the file is absent (Codex layers nothing then, as on
   *  paste); null when the name is not a plain file name or the file is a link, not a regular file, or unreadable. */
  readNamedProfile(home: string, name: string): string | null;
  /** Write `<home>/openrig-seat.config.toml` at 0600, never through a link, never into a file another user owns; an existing file is
   *  made 0600. Throws when it cannot. */
  writeSeatProfile(home: string, toml: string): void;
  /** workspaces-kox5: the seat profile's text as a running seat's TUI loaded it; null when it is absent, a link, not a regular file,
   *  or unreadable. Never written by a restart. */
  readSeatProfile(home: string): string | null;
}

/** The seat profile file's text, and the `-c` words that give the server the same permission keys. */
export function codexSeatProfile(input: {
  decision: CodexPostureDecision;
  /** The named profile's text when the decision names one (read from the seat home's copy), else null. */
  namedProfileText: string | null;
  /** Folders the seat may write beyond its cwd: the queue-state root and the git metadata folders. */
  writableRoots: readonly string[];
  /** The floor's network default (codex-network-default.ts) decided on. */
  networkAccess: boolean;
}): { ok: true; toml: string; serverArgs: string[] } | { ok: false; reason: CodexSocketRefusal } {
  const { decision } = input;
  let table: TomlTable = {};
  if (decision.profile) {
    if (decision.profile === CODEX_SEAT_PROFILE_NAME) return { ok: false, reason: "named_profile_reserved" };
    if (input.namedProfileText === null) return { ok: false, reason: "named_profile_unreadable" };
    try {
      table = parseToml(input.namedProfileText);
    } catch {
      return { ok: false, reason: "named_profile_invalid" };
    }
    if (narrowsBeyondServer(table)) return { ok: false, reason: "named_profile_narrows_beyond_server" };
  }
  if (decision.sandbox) table.sandbox_mode = decision.sandbox;
  if (decision.approval) table.approval_policy = decision.approval;
  if (input.writableRoots.length > 0 || input.networkAccess) {
    const own = isTable(table.sandbox_workspace_write) ? { ...table.sandbox_workspace_write } : {};
    if (input.writableRoots.length > 0) {
      const roots = Array.isArray(own.writable_roots) ? own.writable_roots.filter((r): r is string => typeof r === "string") : [];
      for (const root of input.writableRoots) if (!roots.includes(root)) roots.push(root);
      own.writable_roots = roots;
    }
    if (input.networkAccess) own.network_access = true;
    table.sandbox_workspace_write = own;
  }
  return { ok: true, toml: stringifyToml(table), serverArgs: serverPermissionArgs(table) };
}

/**
 * workspaces-kox5: does the seat profile a running seat's TUI loaded still hold what OpenRig would write for it now? Every key OpenRig
 * writes is there with the same value, and the permission keys (sandbox_mode, approval_policy, sandbox_workspace_write's roots and
 * network) are exactly OpenRig's: one more of them changes the posture. Other keys are Codex's own: a running TUI writes its state into
 * its active profile (measured on a first launch, Codex 0.166.0: `[tui] screen_reader_detection_done`, `[tui.model_availability_nux]`).
 * False when the text is absent or not TOML.
 */
export function codexSeatProfileHolds(expectedToml: string, actualText: string | null): boolean {
  if (actualText === null) return false;
  let expected: TomlTable, actual: TomlTable;
  try {
    expected = parseToml(expectedToml);
    actual = parseToml(actualText);
  } catch {
    return false;
  }
  return holdsAll(expected, actual) && sameValue(permissionKeys(expected), permissionKeys(actual));
}

function permissionKeys(table: TomlTable): unknown {
  const ww = isTable(table.sandbox_workspace_write) ? table.sandbox_workspace_write : {};
  return [table.sandbox_mode, table.approval_policy, ww.writable_roots, ww.network_access];
}

function holdsAll(expected: TomlTable, actual: TomlTable): boolean {
  return Object.entries(expected).every(([key, value]) => {
    const other = actual[key];
    return isTable(value) ? isTable(other) && holdsAll(value, other) : sameValue(value, other);
  });
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a instanceof Date || b instanceof Date) return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
  if (isTable(a) || isTable(b)) {
    if (!isTable(a) || !isTable(b)) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => Object.prototype.hasOwnProperty.call(b, k) && sameValue(a[k], b[k]));
  }
  return Object.is(a, b);
}

/** The permission keys of the merged profile, as the server's -c words. A key the profile lacks is left to Codex's default. */
function serverPermissionArgs(table: TomlTable): string[] {
  const args: string[] = [];
  const add = (key: string, value: unknown) => { args.push("-c", `${key}=${tomlValue(value)}`); };
  if (table.sandbox_mode !== undefined) add("sandbox_mode", table.sandbox_mode);
  if (table.approval_policy !== undefined) add("approval_policy", table.approval_policy);
  const ww = table.sandbox_workspace_write;
  if (isTable(ww)) {
    if (ww.writable_roots !== undefined) add("sandbox_workspace_write.writable_roots", ww.writable_roots);
    if (ww.network_access !== undefined) add("sandbox_workspace_write.network_access", ww.network_access);
  }
  return args;
}

/** One TOML value as the right side of `key = value`, on one line. An array is its items joined with commas, each item stringified
 *  on its own, so no item's text is edited (hfdb.3 review N1: editing the joined text changed `/a/[ b` to `/a/[b`). */
function tomlValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(",")}]`;
  return stringifyToml({ v: value }).trim().replace(/^v = /, "");
}

function isTable(value: unknown): value is TomlTable {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);
}

/** sun_path holds 108 bytes on Linux and 104 on macOS, the terminating NUL included (design section 4; Linux measured, M0.e). */
export function codexSocketPathFits(socketPath: string, platform: NodeJS.Platform): boolean {
  return Buffer.byteLength(socketPath, "utf8") <= (platform === "darwin" ? 103 : 107);
}

/** A restart's wrapper status when the seat's app-server did not make its socket (EX_UNAVAILABLE). */
export const CODEX_SOCKET_RESTART_SERVER_FAILED = 69;
/** A restart's wrapper status when the seat's working directory could not be entered. */
export const CODEX_SOCKET_RESTART_CWD_FAILED = 70;

/** Why a restart's wrapper ended without a running TUI. */
export type CodexSocketRestartCause = "cwd_failed" | "app_server_failed";

/** Where a restart's wrapper records its cause: the seat home's run folder, beside the app-server's log. The restart clears it before the
 *  respawn and reads it when the resume is not proven, so a record left by an earlier restart is never read as this one's. */
export function codexSocketRestartCauseFile(seatHome: string): string {
  return `${seatHome.replace(/\/+$/, "")}/run/restart-cause`;
}

/** Private rendezvous for the attempt whose wrapper is about to start. */
export function codexSocketRestartAttemptFile(seatHome: string): string {
  return `${seatHome.replace(/\/+$/, "")}/run/restart-attempt`;
}

/** Where a socket seat's app-server writes its output: the seat home's run folder. */
export function codexSocketServerLogFile(seatHome: string): string {
  return `${seatHome.replace(/\/+$/, "")}/run/app-server.log`;
}

/** The cause bound to this attempt, or null when the record is malformed or belongs to another attempt. */
export function parseCodexSocketRestartCause(text: string, attempt: string): CodexSocketRestartCause | null {
  const [recorded, word, extra] = text.trim().split(/\s+/);
  if (!attempt || recorded !== attempt || extra !== undefined) return null;
  return word === "cwd_failed" || word === "app_server_failed" ? word : null;
}

/** How long a stopping seat gives its app-server after SIGTERM before SIGKILL, in tenths of a second (3 s). */
export const CODEX_SERVER_STOP_GRACE_TENTHS = 30;

/**
 * The POSIX sh program a socket seat's terminal runs, with the Codex entry words as its positional parameters (`"$@"`).
 * Every other word is already shell-quoted by the caller, so nothing here interprets a value.
 * 1. Starts the seat's app-server in the background, its output to the run folder's log, and waits up to 10 s for its socket.
 * 2. If the server does not come up, it is stopped and the legacy command runs instead (paste delivery): never a failed launch.
 *    A restart has no legacy command (fallbackArgs null; workspaces-kox5 review F1): its old TUI is already stopped, and a conversation
 *    restarted on paste would be a silent change of transport. The wrapper ends with CODEX_SOCKET_RESTART_SERVER_FAILED (the server)
 *    or CODEX_SOCKET_RESTART_CWD_FAILED (the working directory), says why, and records the cause in codexSocketRestartCauseFile, which the
 *    restart reads when it reports the resume unproven.
 * 3. Runs the remote TUI in the foreground. A watcher ends the process group when the server dies; when the TUI ends, or the
 *    terminal closes, or the seat is interrupted or stopped, the server is stopped and the socket removed.
 * Stopping the server is SIGTERM, a grace of CODEX_SERVER_STOP_GRACE_TENTHS tenths of a second, then SIGKILL, and the wrapper
 * reaps it before it exits: after a model turn Codex 0.166.0 survives the terminal's SIGHUP and runs ~30 s after SIGTERM holding
 * the thread's writer lock (measured, evidence hfdb3/m35/m37), so a seat resumed in that window would refuse the thread.
 */
export function codexSocketWrapperScript(input: {
  seatHome: string; sock: string; log: string;
  /** The seat's working directory. Both processes start in it: a remote TUI takes no -C (measured, m31), and the fallback keeps its own. */
  cwd: string;
  /** Leading-space, shell-quoted words after the entry: the server's flags and `app-server --listen unix://<sock>`. */
  serverArgs: string;
  /** Leading-space, shell-quoted words after the entry: the remote TUI's flags and its subcommand. */
  tuiArgs: string;
  /** Leading-space, shell-quoted words after the entry: today's command, used when the server does not start. Null for a restart:
   *  no fallback, the wrapper fails instead. */
  fallbackArgs: string | null;
}): string {
  const q = shQuote;
  const noPaste = (status: number, cause: CodexSocketRestartCause, why: string, tail = "") =>
    `{ current=; { IFS= read -r current < "$attempt_file"; } 2>/dev/null || current=; if [ -n "$attempt" ] && [ "$current" = "$attempt" ]; then printf '%s %s\\n' "$attempt" ${cause} >"$cause" 2>/dev/null; fi; echo ${q(`openrig: ${why}; this restart does not fall back to paste${tail}`)} >&2; exit ${status}; }`;
  return [
    `CODEX_HOME=${q(input.seatHome)}; export CODEX_HOME`,
    ...(input.fallbackArgs === null ? [
      `cause=${q(codexSocketRestartCauseFile(input.seatHome))}; attempt_file=${q(codexSocketRestartAttemptFile(input.seatHome))}`,
      // The old wrapper that has not read its ID before the new file is written can still capture the new ID until respawn kills it.
      // That interval is the accepted lb6v residual; after the read, compare again immediately before writing any cause.
      'attempt=; { IFS= read -r attempt < "$attempt_file"; } 2>/dev/null || attempt=',
    ] : []),
    input.fallbackArgs === null
      ? `cd -- ${q(input.cwd)} || ${noPaste(CODEX_SOCKET_RESTART_CWD_FAILED, "cwd_failed", `the seat's working directory ${input.cwd} could not be entered`)}`
      : `cd -- ${q(input.cwd)} || exec "$@"${input.fallbackArgs}`,
    "umask 077",
    `sock=${q(input.sock)}; log=${q(input.log)}`,
    'rm -f -- "$sock"',
    `"$@"${input.serverArgs} </dev/null >>"$log" 2>&1 &`,
    "srv=$!",
    // The terminal closing (HUP), an interrupt or a stop ends the seat the way a TUI exit does: server stopped, socket removed.
    // sh runs a trap once its foreground job has ended, so the TUI goes first, as it does on a TUI exit.
    "watch=",
    "stop_server() {",
    '  kill "$srv" 2>/dev/null; i=0',
    `  while kill -0 "$srv" 2>/dev/null && [ "$i" -lt ${CODEX_SERVER_STOP_GRACE_TENTHS} ]; do sleep 0.1; i=$((i + 1)); done`,
    '  kill -KILL "$srv" 2>/dev/null; wait "$srv" 2>/dev/null; rm -f -- "$sock"',
    "}",
    'stop_seat() { [ -n "$watch" ] && kill "$watch" 2>/dev/null; stop_server; exit "$1"; }',
    "trap 'stop_seat 129' HUP; trap 'stop_seat 130' INT; trap 'stop_seat 143' TERM",
    "n=0",
    'while [ ! -S "$sock" ]; do',
    '  if ! kill -0 "$srv" 2>/dev/null || [ "$n" -ge 100 ]; then',
    "    stop_server",
    ...(input.fallbackArgs === null
      ? [`    ${noPaste(CODEX_SOCKET_RESTART_SERVER_FAILED, "app_server_failed", "this seat's Codex app-server did not start", ` (see ${input.log})`)}`]
      : [`    echo "openrig: this seat's Codex app-server did not start; launching without it (see $log)" >&2`,
        `    exec "$@"${input.fallbackArgs}`]),
    "  fi",
    "  n=$((n + 1)); sleep 0.1",
    "done",
    '( while kill -0 "$srv" 2>/dev/null; do sleep 1; done; kill -TERM 0 ) </dev/null >/dev/null 2>&1 &',
    "watch=$!",
    `"$@"${input.tuiArgs}`,
    "rc=$?",
    'kill "$watch" 2>/dev/null',
    "stop_server",
    'exit "$rc"',
  ].join("\n");
}

/** The seat's launch command: the wrapper program run by /bin/sh, with the Codex entry words (already shell-quoted, as
 *  SeatLaunchEnvironment resolves them: the executable, or node and the script) as its positional parameters. */
export function codexSocketSeatCommand(entry: string, script: string): string {
  return `/bin/sh -c ${shQuote(script)} ${CODEX_SEAT_WRAPPER_NAME} ${entry}`;
}

/** workspaces-kox5: what a socket seat's relaunch starts, as Codex words (the entry written `codex`), and the seat home the wrapper
 *  exports: what an in-place restart compares with the running TUI and server before it stops anything. */
export interface CodexSocketRelaunch { tui: string; server: string; home: string }

/** workspaces-kox5: the native `threads.source` under which a seat's app-server records its remote TUI's conversation (measured on a
 *  real first launch, Codex 0.166.0: `vscode`, the app-server's client default; the remote TUI itself logs no thread). */
export const CODEX_APP_SERVER_THREAD_SOURCES: readonly string[] = ["vscode"];

/** The wrapper's `$0`: how a process table names a socket seat's wrapper (workspaces-kox5 reads it back). */
export const CODEX_SEAT_WRAPPER_NAME = "openrig-codex-seat";

/** workspaces-kox5: the writable roots a running app-server was given, read back from its `-c` words (the inverse of
 *  serverPermissionArgs): [] when it was given none, null when the value is there but is not a TOML array of strings. */
export function codexServerWritableRoots(args: readonly string[]): string[] | null {
  const prefix = "sandbox_workspace_write.writable_roots=";
  let value: string | undefined;
  for (let i = 0; i < args.length - 1; i += 1) {
    if ((args[i] === "-c" || args[i] === "--config") && args[i + 1]!.startsWith(prefix)) value = args[i + 1]!.slice(prefix.length);
  }
  if (value === undefined) return [];
  try {
    const roots = parseToml(`v = ${value}`).v;
    return Array.isArray(roots) && roots.every((root): root is string => typeof root === "string") ? roots : null;
  } catch {
    return null;
  }
}

/** POSIX single-quoting; the same rule as the fork's shellQuote, kept local so this module imports no adapter. */
function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
