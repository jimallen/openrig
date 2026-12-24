import { UNAVAILABLE_PROCESS_TABLE, type ProcessTable, PROCESS_TABLE_MAX_BYTES, PROCESS_TABLE_TIMEOUT_MS, ProcessTableTooLargeError, ProcessTableUnavailableError } from "./process-table.js";
export { PROCESS_TABLE_MAX_BYTES, PROCESS_TABLE_TIMEOUT_MS, ProcessTableTooLargeError, ProcessTableUnavailableError };
import { isShellForeground } from "./shell-classifier.js";
import type { PanePidReads } from "./seat-terminal.js";
import { runAsyncSite } from "./sync-site-wrap.js";
import { dateProcessStarts, sameProcessIdentity } from "./process-start-clock.js";
import { processStartStampOf, processStartStampOrNull, type ProcessStartStamp } from "./process-start-stamp.js";
import { type NativeRuntime, programOfNative, vendorOf } from "./runtime.js";

const unreadableProcessTable: Map<string, string> = new Map();

/** Says in the daemon log that `site` could not read the process table and why, once per distinct reason, so a host that
 *  stays past the bound logs one line rather than one per poll. The reason is the failure's own message (workspaces-ca02.6:
 *  the domain reads no platform code; a failed spawn's message already names it, as in `spawn ps ENOENT`). */
export function reportProcessTableFailure(site: string, err: unknown, warn: (message: string) => void = console.warn): void {
  const reason = err instanceof Error ? err.message : String(err);
  if (unreadableProcessTable.get(site) === reason) return;
  unreadableProcessTable.set(site, reason);
  warn(`[openrig] ${site} could not read the process table: ${reason}. Checks that read it (liveness, identity, delivery) see no processes until it can be read again.`);
}

/** Says in the daemon log that `site` reads the process table again, once, after reportProcessTableFailure. */
export function reportProcessTableRead(site: string, warn: (message: string) => void = console.warn): void {
  if (!unreadableProcessTable.delete(site)) return;
  warn(`[openrig] ${site}: the process table can be read again.`);
}

export interface NativeProcessRow {
  pid: number;
  ppid: number;
  command: string;
  pgid?: number | undefined;
  tpgid?: number | undefined;
  executableName?: string | undefined;
  /** OS executable path, not argv[0], for otherwise unresolved Claude rows. */
  executablePath?: string | undefined;
  /** The start half of the process's identity, in the stamp layout (domain/process-start-stamp.ts), from the table's instant. */
  startedAt?: string | undefined;
  /** Set when an installed clock could not date the process at this read, so `startedAt` is the second ps named (process-start-clock.ts). */
  startIsPsFallback?: true;
}

export type { NativeRuntime };

/** `ps` flattens argv on whitespace without quoting, so any unquoted non-JSON flag value
 *  (`--model`, `--effort`, `--plugin-dir`, `--mcp-config`, `--allowedTools`) must remain a single
 *  whitespace-free token: consuming across spaces would allow a positional argument or smuggled
 *  flag (`--fork-session --session-id <other>`) to break or spoof seat identity proof
 *  (workspaces-t2u2 / v5o1 U1). */
export function psArgvTokenHasWhitespace(value: string): boolean {
  return /\s/.test(value);
}

export type ClaudeSingleTokenFlag = "--model" | "--effort";

export type ClaudeFlagTokenResult =
  | { ok: true; value: string | null }
  | { ok: false; error: string };

/** Validates a Claude CLI flag value (`--model` or `--effort`) that `ps` flattens on whitespace
 *  without quoting and `claudeSessionIdentity` parses as a single non-flag token. Absent or
 *  whitespace-only values omit the flag (`value: null`). Non-empty values containing whitespace
 *  or starting with `-` are refused fail-closed before anything is written or sent. */
export function validateClaudeSingleTokenFlag(
  flag: ClaudeSingleTokenFlag,
  raw: string | null | undefined,
): ClaudeFlagTokenResult {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return { ok: true, value: null };
  if (psArgvTokenHasWhitespace(trimmed)) {
    return {
      ok: false,
      error: `Claude Code launch refused: ${flag} value ${JSON.stringify(trimmed)} contains whitespace; ps flattens argv on whitespace, so ${flag} must be a single whitespace-free token to preserve seat identity proof`,
    };
  }
  if (trimmed.startsWith("-")) {
    return {
      ok: false,
      error: `Claude Code launch refused: ${flag} value ${JSON.stringify(trimmed)} starts with "-"; ${flag} must be a single non-flag token`,
    };
  }
  return { ok: true, value: trimmed };
}

/** Whether the character at index is whitespace, exactly as the regular expression class has it. Printable ASCII, nearly all of a command line, is told by its
 *  code alone. */
function isWhitespaceAt(command: string, index: number): boolean {
  const code = command.charCodeAt(index);
  return (code <= 32 || code >= 127) && /\s/.test(command.charAt(index));
}

/** The words of a ps command line, the first limit of them at most. A compiler names every source file of its module on its command line (hundreds of KB) and
 *  a host that builds runs dozens of them, so a reader of every process says how many words it needs (workspaces-bh7w0). */
function tokens(command: string, limit: number = Infinity): string[] {
  // ps flattens argv: inline settings JSON retains its string delimiters.
  // A quote inside a name or filename is literal, not a shell span delimiter.
  const result: string[] = [];
  let start = 0;
  let quote: string | null = null;
  const append = (end: number) => {
    if (start === end) return;
    const token = command.slice(start, end);
    result.push(token.startsWith('"') && token.at(-1) === '"'
      ? token.slice(1, -1) : token);
  };
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (char === undefined) break;
    if (result.length >= limit) return result;
    if (quote !== null) {
      if (quote === '"' && char === "\\") { index += 1; continue; }
      if (char === quote) quote = null;
    } else if (char === '"' && (command.startsWith('"{', start) || command[start] === "{"
      || command.startsWith("'{", start) || command.startsWith("--settings={", start)
      || command.startsWith('--settings="', start))) {
      quote = char;
    } else if (isWhitespaceAt(command, index)) {
      append(index);
      start = index + 1;
    }
  }
  // Keep an unfinished structured value opaque too. Re-splitting it could
  // promote text inside settings into apparent top-level identity options.
  append(command.length);
  return result;
}

/** The program a command line names, the rest of the line unread; empty when it names none. */
function argv0Of(command: string): string {
  return tokens(command, 1)[0] ?? "";
}

function executableName(token: string): string {
  return (token.split("/").pop() ?? token).toLowerCase().replace(/\.exe$/, "");
}

// The native installer resolves `claude` to this versioned path. A bare version
// number is never executable identity. A launch receipt takes precedence over
// layout recognition, so a later PATH update cannot replace that launch's binary.
function claudeExecutable(token: string, selectedExecutable?: string): boolean {
  // An observed path must match the frozen launch path, even when its basename
  // is claude. A bare process title carries no path and retains legacy token proof.
  if (selectedExecutable && token.includes("/")) return token === selectedExecutable;
  if (executableName(token) === programOfNative("claude-code")) return true; // includes native process-title spelling
  if (selectedExecutable) return token === selectedExecutable;
  return token.startsWith("/") && !token.split("/").some(part => part === "." || part === "..")
    && /\/\.local\/share\/claude\/versions\/\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(token);
}

// Nixpkgs packages Claude as a wrapper that execs its sibling `.claude-unwrapped`
// (wrapProgram: `.claude-wrapped`) with argv[0] inherited. Linux truncates that OS
// name to 15 bytes, so ucomm reads `.claude-unwrapp`.
const NIX_WRAPPED_CLAUDE_NAMES = [".claude-unwrapped", ".claude-wrapped"];
const TASK_COMM_LENGTH = 15;

function osNameIs(osName: string, name: string): boolean {
  return osName === name || (osName.length === TASK_COMM_LENGTH && name.startsWith(osName));
}

// Only the wrapped binary inside a claude-code store output, and when a launch froze
// its executable, only the sibling of that wrapper.
function nixWrappedClaudeExecutable(path: string, selectedExecutable?: string): boolean {
  const match = /^(\/nix\/store\/[0-9a-df-np-sv-z]{32}-claude-code(?:-[^/]+)?\/bin)\/\.claude-(?:un)?wrapped$/.exec(path);
  if (match?.[1] === undefined || path.split("/").some(part => part === "." || part === "..")) return false;
  return !selectedExecutable || selectedExecutable === `${match[1]}/claude`;
}

function claudeProcess(row: NativeProcessRow, selectedExecutable?: string): boolean {
  const argv0 = argv0Of(row.command);
  if (!claudeExecutable(argv0, selectedExecutable)) return false;
  const osName = row.executableName ?? "";
  if (executableName(osName) === executableName(argv0)) return true;
  // Native Claude can retain its versioned OS name while rewriting argv[0] to
  // claude, and a Nix wrapper leaves its wrapped OS name. Either name only selects
  // candidates for an OS path read; it is not proof.
  const path = row.executablePath;
  if (!needsClaudeExecutablePath(row) || !path) return false;
  if (claudeExecutable(path, selectedExecutable) && executableName(path) === executableName(osName)) return true;
  const baseName = path.split("/").pop();
  return nixWrappedClaudeExecutable(path, selectedExecutable) && baseName !== undefined && osNameIs(osName, baseName);
}

function needsClaudeExecutablePath(row: NativeProcessRow): boolean {
  const argv0 = argv0Of(row.command);
  const osName = row.executableName ?? "";
  return claudeExecutable(argv0)
    && executableName(osName) !== executableName(argv0)
    && (/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(osName)
      || NIX_WRAPPED_CLAUDE_NAMES.some(name => osNameIs(osName, name)));
}

function commandUsesExpectedToken(command: string, runtime: NativeRuntime, expectedToken: string): boolean {
  // Every word is a piece of the line, so a line that holds the token nowhere is not split.
  if (!command.includes(expectedToken)) return false;
  const argv = tokens(command);
  const executable = vendorOf(runtime);
  const executableIndex = argv.findIndex((token) => runtime === "claude-code" ? claudeExecutable(token) : executableName(token) === executable);
  if (executableIndex < 0) return false;
  const args = argv.slice(executableIndex + 1);
  if (runtime === "claude-code") {
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index];
      if (arg === undefined) continue;
      if ((arg === "--resume" || arg === "--session-id") && args[index + 1] === expectedToken) return true;
      if (arg === `--resume=${expectedToken}` || arg === `--session-id=${expectedToken}`) return true;
    }
    return false;
  }

  return codexResumeToken(args) === expectedToken;
}

/** Codex's top-level options that take a value, so the word after one is never the subcommand. */
const CODEX_TOP_LEVEL_VALUE_OPTIONS = new Set([
  "-a", "--ask-for-approval", "-c", "--config", "-m", "--model",
  "-p", "--profile", "-s", "--sandbox",
  // workspaces-vf4pb.4 + workspaces-vf4pb.1: native Codex Code Mode emits `--enable code_mode_host` ahead of `resume`/`app-server`.
  "--enable", "--disable",
  // workspaces-hfdb.3: a socket seat's TUI connects with `--remote unix://<socket>` ahead of its subcommand.
  "--remote",
]);

/** The index of a Codex argv's subcommand (`resume`, `app-server`, a prompt...): its first word that is neither an option nor an option's value. */
function codexSubcommandIndex(args: string[]): number {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (CODEX_TOP_LEVEL_VALUE_OPTIONS.has(arg)) { index += 1; continue; }
    if (arg.startsWith("-")) continue;
    return index;
  }
  return -1;
}

/** workspaces-hfdb.3: a socket seat runs its own `codex app-server` in the terminal's foreground group beside the remote TUI (measured,
 *  evidence hfdb3/m38). The server is the seat's, never its agent, so it is not a candidate for the seat's Codex. */
function isCodexAppServer(args: string[]): boolean {
  const index = codexSubcommandIndex(args);
  return index >= 0 && args[index] === "app-server";
}

// undefined is a fresh command; null is a resume command without an exact token.
function codexResumeToken(args: string[]): string | null | undefined {
  const subcommand = codexSubcommandIndex(args);
  const resumeIndex = subcommand >= 0 && args[subcommand] === "resume" ? subcommand : -1;
  if (resumeIndex < 0) return undefined;
  const resumeArgs = args.slice(resumeIndex + 1);
  let index = 0;
  while (index < resumeArgs.length) {
    const arg = resumeArgs[index];
    if (arg === undefined) break;
    if (arg === "--add-dir") { index += 2; continue; }
    if (arg.startsWith("-")) { index += 1; continue; }
    return arg;
  }
  return null;
}

/** A `ps` command line split the way identity proof splits it. */
/** workspaces-kox5: whether a `ps` command line is a Codex app-server (its subcommand is `app-server`). */
export function codexCommandIsAppServer(command: string): boolean {
  return isCodexAppServer(tokens(command).slice(1));
}

export function processArgv(command: string): string[] {
  return tokens(command);
}

/** The first word of that split, the rest of the line unread; empty when there is none. */
export function processProgram(command: string): string {
  return argv0Of(command);
}

/** The conversation a Claude command line names (--resume, --session-id, or a fork's own --session-id);
 *  null when it names none or can't be parsed as one. */
export function claudeCommandSessionToken(command: string): string | null {
  return claudeSessionToken(tokens(command).slice(1));
}

/** The conversation a Codex command line resumes: its token, null for a resume naming none, undefined
 *  when the command is not a resume at all (a fresh `codex -C …`). */
export function codexCommandResumeToken(command: string): string | null | undefined {
  return codexResumeToken(tokens(command).slice(1));
}

interface ClaudeArgvIds { resume: string | null; "session-id": string | null }

/** The conversation a parsed Claude argv names. A fork's --resume names its parent, so with
 *  --fork-session only the fork's own --session-id names it, and both must be present. Without
 *  --fork-session one identity names it and two prove nothing. undefined: no positive proof. */
function claudeArgvIdentity(ids: ClaudeArgvIds, fork: boolean): string | null | undefined {
  if (fork) return ids.resume !== null && ids["session-id"] !== null ? ids["session-id"] : undefined;
  if (ids.resume !== null && ids["session-id"] !== null) return undefined;
  return ids.resume ?? ids["session-id"];
}

/** Claude CLI flags emitted by OpenRig that take a mandatory non-flag value (`--flag <val>` or `--flag=<val>`). */
const CLAUDE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--permission-mode",
  "--model",
  "--name",
  "--settings",
  "--effort",
  "--plugin-dir",
  "--mcp-config",
  "--allowedTools",
]);

/** Claude CLI boolean flags emitted by OpenRig (never take a value). */
const CLAUDE_BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  "--chrome",
  "--dangerously-skip-permissions",
  "--strict-mcp-config",
]);

// Managed fresh/resume/fork launches name the current Claude identity explicitly.
function claudeSessionToken(args: string[]): string | null {
  const identity = claudeSessionIdentity(args);
  return typeof identity === "string" ? identity : null;
}

// Strict reading of a Claude argv shared by identity proof (`claudeSessionToken`) and
// delivery / direct-child verification (`claudeSessionIdentity`). null: the argv parsed
// and names no session. "unparsed": an argument was not recognised or lacked a valid
// value, so the argv proves nothing (workspaces-v5o1).
function claudeSessionIdentity(args: string[]): string | null | { unparsed: true } {
  const unparsed = { unparsed: true } as const;
  const ids: ClaudeArgvIds = { resume: null, "session-id": null };
  let fork = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (index === 0 && /^\(\d+\.\d+\.\d+[^)]*\)$/.test(arg)) continue;
    if (CLAUDE_VALUE_FLAGS.has(arg)) {
      const value = args[++index];
      if (!value || value.startsWith("-")) return unparsed;
      continue;
    }
    if (arg === "--remote-control") {
      const nextArg = args[index + 1];
      if (nextArg && !nextArg.startsWith("-")) index += 1;
      continue;
    }
    if (CLAUDE_BOOLEAN_FLAGS.has(arg) || arg.startsWith("--remote-control=")) continue;
    const eqIndex = arg.indexOf("=");
    if (eqIndex > 0) {
      const flag = arg.slice(0, eqIndex);
      const eqValue = arg.slice(eqIndex + 1);
      if (CLAUDE_VALUE_FLAGS.has(flag)) {
        if (!eqValue || eqValue.startsWith("-")) return unparsed;
        continue;
      }
    }
    if (arg === "--fork-session") { fork = true; continue; }
    const identity = /^--(session-id|resume)(?:=(.*))?$/.exec(arg);
    if (!identity) return unparsed; // Unknown argv is not positive identity proof.
    const kind = identity[1] as keyof ClaudeArgvIds;
    const value = identity[2] ?? args[++index];
    if (ids[kind] !== null || !value || value.startsWith("-")) return unparsed;
    ids[kind] = value;
  }
  const named = claudeArgvIdentity(ids, fork);
  return named === undefined ? unparsed : named;
}

const DELETED_WITNESS = " (deleted)";

/** A Claude process with a present executable witness: `claudeProcess`, or a native
 * or Nix Claude whose Linux witness is its unlinked binary (`<path> (deleted)` after
 * an upgrade or garbage collection) and whose stripped path passes `claudeProcess`.
 * Kept out of `claudeProcess` itself, which delivery also uses. Any other present
 * path that does not match stays unverified. */
function witnessedClaudeRow(row: NativeProcessRow): boolean {
  return claudeProcess(row) || (needsClaudeExecutablePath(row) && row.executablePath?.endsWith(DELETED_WITNESS) === true
    && claudeProcess({ ...row, executablePath: row.executablePath.slice(0, -DELETED_WITNESS.length) }));
}

/** A Claude runtime where only main's result is kept: a witnessed Claude, or a
 * native or Nix Claude (argv0 claude, a version or Nix OS name) whose witness is
 * unavailable (unreadable, exited or over budget). Used for the parent role and the
 * intermediate stop only, never to recognise a child that refuses its launcher or
 * takes the proof. */
function claudeRuntimeRow(row: NativeProcessRow): boolean {
  return witnessedClaudeRow(row) || (needsClaudeExecutablePath(row) && row.executablePath === undefined);
}

/** Verified Claude runtimes that `parent` starts directly (same process group,
 * no shell or other Claude runtime between), keyed by the conversation each
 * names. A child counts only on a present executable witness
 * (`witnessedClaudeRow`), never on an argument that mentions claude, and only an
 * explicitly parsed `--session-id`/`--resume` names one: an opaque or unparsed
 * child names nothing. The lowest pid wins, so row order cannot change it. */
function directClaudeChildren(parent: NativeProcessRow, processes: NativeProcessRow[], byPid: Map<number, NativeProcessRow>): Map<string, NativeProcessRow> {
  const children: Map<string, NativeProcessRow> = new Map();
  if (parent.pgid === undefined) return children;
  const isShell = (row: NativeProcessRow) => isShellForeground(executableName(argv0Of(row.command).replace(/^-/, "")));
  for (const row of processes) {
    if (row === parent || row.pgid !== parent.pgid || !witnessedClaudeRow(row)) continue;
    const identity = claudeSessionIdentity(tokens(row.command).slice(1));
    if (typeof identity !== "string") continue;
    const seen: Set<number> = new Set();
    let current = byPid.get(row.ppid);
    while (current && !seen.has(current.pid)) {
      if (current.pid === parent.pid) {
        const known = children.get(identity);
        if (!known || row.pid < known.pid) children.set(identity, row);
        break;
      }
      // A child of an intermediate runtime belongs to that runtime, not to parent.
      if (isShell(current) || claudeRuntimeRow(current)) break;
      seen.add(current.pid);
      current = byPid.get(current.ppid);
    }
  }
  return children;
}

/** Parents main already accepts as a Claude runtime, for keeping main's result
 * when a child names another conversation: a Claude runtime by OS evidence
 * (`claudeRuntimeRow`); Node (OS name node or unknown) with a Claude executable
 * among its arguments, which is main's own match and is kept for compatibility,
 * not as runtime evidence (it never feeds child recognition); or an older row
 * with no OS name whose argv0 is claude. A shell script launcher and a helper
 * whose argv merely mentions claude are not runtimes. */
function claudeRuntimeParent(row: NativeProcessRow): boolean {
  if (claudeRuntimeRow(row)) return true;
  const [argv0 = "", ...args] = tokens(row.command);
  if (executableName(argv0) === "node" && args.some((arg) => claudeExecutable(arg))
    && (row.executableName === undefined || executableName(row.executableName) === "node")) return true;
  return row.executableName === undefined && claudeExecutable(argv0);
}

/** Require a live process in the pane's own lineage whose argv names both the
 * declared runtime and the exact native resume identity. For Claude, one search also accepts a
 * recorded rotation (#1077): the process that qualified it, naming the token it was launched on,
 * with no Claude beneath it in its foreground process group. */
export function findExactNativeResumeProcess(
  processes: NativeProcessRow[],
  panePid: number,
  runtime: string | null,
  expectedToken: string,
  rotation?: ClaudeResumeRotation | null,
): NativeProcessRow | null {
  if (runtime === "codex") return selectNativeProcess(processes, panePid, expectedToken, true)?.process ?? null;
  if (runtime !== "claude-code") return null;
  const byParent: Map<number, NativeProcessRow[]> = new Map();
  for (const process of processes) {
    const children = byParent.get(process.ppid) ?? [];
    children.push(process);
    byParent.set(process.ppid, children);
  }
  const byPid = new Map(processes.map((process) => [process.pid, process]));
  const queue = [panePid];
  const visited: Set<number> = new Set();
  while (queue.length > 0) {
    const pid = queue.shift();
    if (pid === undefined || visited.has(pid)) continue;
    visited.add(pid);
    const process = byPid.get(pid);
    if (process && commandUsesExpectedToken(process.command, runtime, expectedToken)) {
      const deeper = directClaudeChildren(process, processes, byPid);
      const exact = deeper.get(expectedToken);
      // A deeper runtime naming the token is the proof process, returned directly so
      // the descent never stops at a helper. The pane root keeps its own row: pane
      // identity stays the root, as on main.
      if (exact) return pid === panePid ? process : exact;
      // A launcher that is not itself a Claude runtime is refused only when a
      // deeper runtime positively names another conversation; its subtree
      // is that runtime chain, so nothing below it is searched. A verified Claude
      // on the token keeps its proof: ps cannot tell a launcher binary over the
      // real Claude from a real Claude that started a child Claude.
      if (claudeRuntimeParent(process) || deeper.size === 0) return process;
      continue;
    }
    // #1077: a recorded rotation, as a separate clause. Only a process that does not name the stored
    // token reaches it (the clause above returns or refuses every one that does), and it is
    // accepted only as the launch-observed process with no Claude runtime beneath it.
    if (process && rotation && rotationProcess(process, rotation) && commandUsesExpectedToken(process.command, runtime, rotation.token)
      && !claudeBeneath(process, byParent)) return process;
    for (const child of byParent.get(pid) ?? []) queue.push(child.pid);
  }
  return null;
}

/** Whether a Claude process runs beneath `top` in its foreground process group: the deepest Claude
 *  receives input, so `top`'s argv no longer says which conversation the seat holds. */
function claudeBeneath(top: NativeProcessRow, byParent: Map<number, NativeProcessRow[]>): boolean {
  const queue = [...(byParent.get(top.pid) ?? [])];
  const seen: Set<number> = new Set([top.pid]);
  while (queue.length > 0) {
    const row = queue.shift();
    if (row === undefined || seen.has(row.pid)) continue;
    seen.add(row.pid);
    // An unknown process group may be the foreground one; a foreground group of -1 or 0 is unknown.
    const foreground = row.pgid === undefined || top.tpgid === undefined || top.tpgid <= 0 || row.pgid === top.tpgid;
    if (foreground && mayBeClaudeRuntime(row)) return true;
    queue.push(...(byParent.get(row.pid) ?? []));
  }
  return false;
}

/** Any process that may be a Claude runtime. This only refuses a proof, so it is broader than the
 *  identity check: a verified native Claude, any argv0 naming claude (including an older entry with
 *  no OS executable name), and Node with any argument naming a Claude executable or the npm
 *  package's cli.js/cli.mjs. Node's own options are not parsed, so none can hide the script. */
function mayBeClaudeRuntime(row: NativeProcessRow): boolean {
  if (claudeProcess(row)) return true;
  const argv0 = argv0Of(row.command);
  if (claudeExecutable(argv0)) return true;
  // Every argument looked for spells claude, so a Node line that does not is not split (review-368: a build beneath the seat).
  if (executableName(argv0) !== "node" || !/claude/i.test(row.command)) return false;
  return tokens(row.command).slice(1).some(arg => claudeExecutable(arg) || /\/@anthropic-ai\/claude-code\/cli\.m?js$/.test(arg));
}

/** The same OS observation serves menu input, restore proof and periodic identity.
 * Older callers may carry only pid/ppid/command; that is insufficient positive Codex proof.
 * Rejects with ProcessTableUnavailableError when the table cannot be read: an empty table would read as "no processes"
 * and become a false identity verdict (workspaces-o9o.67 review). */
export async function listNativeProcesses(table: ProcessTable): Promise<NativeProcessRow[]> {
  try {
    const output = await runAsyncSite("codex.runtime.list_processes", async () => {
      return table.listLineage();
    });
    reportProcessTableRead("codex.runtime.list_processes");
    // The table dates each process; the domain's view of a row carries the start as its identity stamp (workspaces-43k2.99).
    const rows: NativeProcessRow[] = (await dateProcessStarts(output)).map(({ row, psFallback }) => ({ ...row, startedAt: processStartStampOf(row.startedAt), ...(psFallback ? { startIsPsFallback: true } : {}) }));
    const candidates = rows.filter(needsClaudeExecutablePath);
    if (candidates.length > 0) {
      const paths = await table.executablePathsOf(candidates.map(row => row.pid));
      for (const row of candidates) row.executablePath = paths.get(row.pid);
    }
    return rows;
  } catch (err) {
    reportProcessTableFailure("codex.runtime.list_processes", err);
    throw err instanceof ProcessTableUnavailableError ? err : new ProcessTableUnavailableError("codex.runtime.list_processes", err);
  }
}

export type NativeProcessLister = () => NativeProcessRow[] | Promise<NativeProcessRow[]>;

/** The lister of a given table: what the composition root hands every consumer of the process table. */
export const nativeProcessListerOf = (table: ProcessTable): NativeProcessLister => () => listNativeProcesses(table);

/** The honest default of a consumer that is handed no lister: the table is unavailable (it rejects with ProcessTableUnavailableError), never "no process". */
export const UNAVAILABLE_NATIVE_LISTER: NativeProcessLister = nativeProcessListerOf(UNAVAILABLE_PROCESS_TABLE);

/** A lister wrapped so its caller can tell "the table could not be read" from "no matching process" after an
 *  observer that answers null for both (workspaces-o9o.72). Any rejection of the wrapped lister counts. */
export function watchProcessTable(list: NativeProcessLister = UNAVAILABLE_NATIVE_LISTER): { list: NativeProcessLister; unavailable: () => boolean } {
  let unavailable = false;
  return {
    list: () => Promise.resolve().then(() => list()).catch((err: unknown) => { unavailable = true; throw err; }),
    unavailable: () => unavailable,
  };
}

/** listNativeProcesses, but [] when the table cannot be read (the failure is still logged). Only for a consumer whose
 *  every use of [] already means "unknown": it may refuse, wait or leave a value pending on it, never record a negative
 *  verdict. A new consumer takes listNativeProcesses and handles ProcessTableUnavailableError (workspaces-o9o.67). */
export async function listNativeProcessesBestEffort(table: ProcessTable): Promise<NativeProcessRow[]> {
  try { return await listNativeProcesses(table); } catch (err) {
    if (err instanceof ProcessTableUnavailableError) return [];
    throw err;
  }
}

/** One OS process, by pid and `ps` start time: a reused pid has another start time. */
export interface ClaudeLaunchedProcess { pid: number; startedAt: ProcessStartStamp }

/** The launched process a process-table row names: its pid and its start as a ProcessStartStamp, or null when the row has no start
 *  (absent or empty; workspaces-pocg.15). The one place a row becomes a ClaudeLaunchedProcess. */
export function launchedProcessOf(row: { pid: number; startedAt?: string | undefined }): ClaudeLaunchedProcess | null {
  const startedAt = processStartStampOrNull(row.startedAt);
  return startedAt ? { pid: row.pid, startedAt } : null;
}

/** A recorded Claude resume rotation (#1077): OpenRig launched `process` to resume `token`, and that
 *  process's first hook said the conversation continued as the stored token. argv may name `token`
 *  instead of the stored one only in that same process. */
export interface ClaudeResumeRotation { token: string; process: ClaudeLaunchedProcess }

function rotationProcess(row: NativeProcessRow, rotation: ClaudeResumeRotation | null | undefined): boolean {
  return !!rotation && !!row.startedAt && sameProcessIdentity(row, rotation.process);
}

export interface NativeProcessObservation { panePid: number; process: NativeProcessRow; fingerprint: string }
export type CodexProcessObservation = NativeProcessObservation;

function nativeProcessCandidates(rows: NativeProcessRow[], panePid: number, runtime: NativeRuntime, selectedExecutable?: string): NativeProcessObservation[] {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const root = byPid.get(panePid);
  if (byPid.size !== rows.length || !root?.startedAt || !root.tpgid || root.tpgid <= 0) return [];
  const matches: { process: NativeProcessRow; chain: NativeProcessRow[] }[] = [];
  const executable = vendorOf(runtime);
  for (const row of rows) {
    const osExecutable = runtime === "claude-code" ? executableName(row.executableName ?? "") : row.executableName;
    if ((runtime === "claude-code" ? !claudeProcess(row, selectedExecutable)
      : osExecutable !== executable || executableName(argv0Of(row.command)) !== executable
        || isCodexAppServer(tokens(row.command).slice(1)))
      || row.pgid !== root.tpgid || row.tpgid !== root.tpgid) continue;
    const chain: NativeProcessRow[] = [];
    const visited: Set<number> = new Set();
    let current: NativeProcessRow | undefined = row;
    while (current && !visited.has(current.pid) && current.startedAt) {
      visited.add(current.pid);
      chain.push(current);
      if (current.pid === panePid) { matches.push({ process: row, chain }); break; }
      current = byPid.get(current.ppid);
    }
  }
  return matches.map(({ process, chain }) => ({ panePid, process,
    fingerprint: JSON.stringify(chain.map(row => [row.pid, row.ppid, row.startedAt, row.pgid, row.tpgid, row.executableName, row.command, row.executablePath])) }));
}

function selectNativeProcess(rows: NativeProcessRow[], panePid: number, expectedToken?: string | null, requireResume = false, runtime: NativeRuntime = "codex", selectedExecutable?: string, rotation?: ClaudeResumeRotation | null): NativeProcessObservation | null {
  const matches = nativeProcessCandidates(rows, panePid, runtime, selectedExecutable);
  // #1079: a Codex launcher that spawns Codex is one runtime on one chain.
  const chain = runtime === "codex" ? launcherChain(matches, rows) : matches;
  const observation = chain?.[0];
  if (!chain || observation === undefined || (runtime !== "codex" && chain.length !== 1)) return null;
  const { process } = observation;
  if (runtime === "claude-code") {
    if (!expectedToken) return null;
    const launched = claudeSessionToken(tokens(process.command).slice(1));
    if (launched !== expectedToken && !(launched === rotation?.token && rotationProcess(process, rotation))) return null;
  } else {
    // Every link that names a conversation must name the expected one, and
    // links naming different conversations stay refused. Exact resume proof
    // needs the deepest process's own argv: a launcher's token is never
    // inherited by a child that names nothing, which stays deliverable but unproved.
    const identities = chain.map((link) => codexResumeToken(tokens(link.process.command).slice(1)));
    if (new Set(identities.filter((value) => typeof value === "string")).size > 1) return null;
    if (requireResume && (!expectedToken || identities[0] !== expectedToken)) return null;
    if (expectedToken !== undefined && identities.some((value) => value !== undefined
      && (!expectedToken || value !== expectedToken))) return null;
  }
  return observation;
}

async function observeNativePaneProcess(input: {
  target: string;
  tmux: { getPanePid(target: string): Promise<number | null> };
  listProcesses?: NativeProcessLister | undefined;
  expectedToken?: string | null | undefined;
  requireResume?: boolean;
  /** Canonical executable frozen by the managed launch, never re-resolved at observation time. */
  selectedExecutable?: string | undefined;
  /** Claude only: the recorded rotation into `expectedToken` (`claudeResumeRotation`). Its process
   *  may name the rotation's token instead of `expectedToken`. */
  rotation?: ClaudeResumeRotation | null;
}, runtime: NativeRuntime): Promise<NativeProcessObservation | null> {
  try {
    const pid = await input.tmux.getPanePid(input.target);
    if (!pid) return null;
    const rows = await (input.listProcesses ?? UNAVAILABLE_NATIVE_LISTER)();
    return selectNativeProcess(rows, pid, input.expectedToken, input.requireResume, runtime, input.selectedExecutable,
      runtime === "claude-code" ? input.rotation : undefined);
  } catch { return null; }
}

export async function observeCodexPaneProcess(input: Parameters<typeof observeNativePaneProcess>[0]): Promise<CodexProcessObservation | null> {
  return observeNativePaneProcess(input, "codex");
}

export async function verifyCodexPaneProcess(input: Parameters<typeof observeCodexPaneProcess>[0]): Promise<CodexProcessObservation | null> {
  const first = await observeCodexPaneProcess(input);
  if (!first) return null;
  const second = await observeCodexPaneProcess(input);
  return second?.fingerprint === first.fingerprint ? second : null;
}

/** #1077 — the process OpenRig launched to resume `launchToken`, when it emitted a Claude hook:
 *  the pane's one foreground Claude, whose argv names that token, must be the hook process's parent
 *  or grandparent (Claude runs a hook through a shell, which may exec it), with no other Claude
 *  between. A `claude -p --resume` started from inside the seat inherits the launch environment,
 *  but its own hooks have that child as their nearest Claude. Null on anything unobserved. */
export async function claudeHookFromLaunchedProcess(input: {
  target: string;
  tmux: { getPanePid(target: string): Promise<number | null> };
  listProcesses?: NativeProcessLister;
  launchToken: string;
  hookPid: number;
}): Promise<ClaudeLaunchedProcess | null> {
  try {
    const panePid = await input.tmux.getPanePid(input.target);
    if (!panePid) return null;
    const rows = await (input.listProcesses ?? UNAVAILABLE_NATIVE_LISTER)();
    const launched = selectNativeProcess(rows, panePid, input.launchToken, false, "claude-code");
    if (!launched) return null;
    const byPid = new Map(rows.map((row) => [row.pid, row]));
    let current = byPid.get(input.hookPid);
    if (!current) return null;
    for (let hop = 0; hop < 2; hop++) {
      current = byPid.get(current.ppid);
      if (!current) return null;
      if (current.pid === launched.process.pid) {
        const hooked = launchedProcessOf(current);
        return hooked && hooked.startedAt === launched.process.startedAt ? hooked : null;
      }
      if (claudeExecutable(argv0Of(current.command)) || /claude/i.test(current.executableName ?? "")) return null;
    }
    return null;
  } catch { return null; }
}

/** #1077 — the launch path's own record of the process it started to resume `token`: the pane's one
 *  foreground Claude naming that token, stable across two samples, observed right after the launch
 *  succeeded. A rotation counts only for this process. Null when it cannot be observed. */
export async function observeClaudeResumeLaunch(input: {
  target: string;
  tmux: { getPanePid(target: string): Promise<number | null> };
  listProcesses?: NativeProcessLister | undefined;
  token: string;
}): Promise<ClaudeLaunchedProcess | null> {
  const native = await verifyClaudePaneProcess({ target: input.target, tmux: input.tmux, listProcesses: input.listProcesses,
    expectedToken: input.token });
  return native ? launchedProcessOf(native.process) : null;
}

export async function observeClaudePaneProcess(input: Parameters<typeof observeNativePaneProcess>[0]): Promise<NativeProcessObservation | null> {
  return observeNativePaneProcess(input, "claude-code");
}

export async function verifyClaudePaneProcess(input: Parameters<typeof observeNativePaneProcess>[0]): Promise<NativeProcessObservation | null> {
  const first = await observeClaudePaneProcess(input);
  if (!first) return null;
  const second = await observeClaudePaneProcess(input);
  return second?.fingerprint === first.fingerprint ? second : null;
}

/** One foreground-runtime observation, without a conversation identity claim.
 * Sweep callers must compare two independent samples before using this as proof. */
export async function observeClaudePaneRuntime(input: Omit<Parameters<typeof observeNativePaneProcess>[0], "expectedToken" | "requireResume">): Promise<NativeProcessObservation | null> {
  try {
    const pid = await input.tmux.getPanePid(input.target);
    if (!pid) return null;
    const candidates = nativeProcessCandidates(await (input.listProcesses ?? UNAVAILABLE_NATIVE_LISTER)(), pid, "claude-code", input.selectedExecutable);
    return candidates.length === 1 && candidates[0] !== undefined ? candidates[0] : null;
  } catch { return null; }
}

/** What a seat's pane shows, for a sweep that must tell "Claude is not there" from "could not tell" (workspaces-l6g3 b). "gone": the pane has no pid, its
 *  pid is not in the process table, or the table shows no Claude in its foreground group. "unknown": the tmux or process-table read failed, the pane's own row
 *  lacks what the match needs (start time, terminal group), or the table is ambiguous (duplicate pids, several Claudes). Never "gone" on a read failure. */
export async function classifyClaudePane(input: Omit<Parameters<typeof observeClaudePaneRuntime>[0], "expectedToken" | "requireResume" | "tmux"> & { tmux: PanePidReads }): Promise<"present" | "gone" | "unknown"> {
  try {
    const read = await input.tmux.readPanePid(input.target);
    if (read.state === "unknown") return "unknown";
    if (read.state === "gone") return "gone";
    const pid = read.pid;
    const rows = await (input.listProcesses ?? UNAVAILABLE_NATIVE_LISTER)();
    if (new Set(rows.map((row) => row.pid)).size !== rows.length) return "unknown";
    const root = rows.find((row) => row.pid === pid);
    if (!root) return "gone";
    if (!root.startedAt || !root.tpgid || root.tpgid <= 0) return "unknown";
    const found = nativeProcessCandidates(rows, pid, "claude-code", input.selectedExecutable).length;
    return found === 1 ? "present" : found === 0 ? "gone" : "unknown";
  } catch { return "unknown"; }
}

/** Stable runtime occupancy only; never a substitute for exact resume proof. */
export async function verifyClaudePaneRuntime(input: Parameters<typeof observeClaudePaneRuntime>[0]): Promise<NativeProcessObservation | null> {
  const first = await observeClaudePaneRuntime(input);
  if (!first) return null;
  const second = await observeClaudePaneRuntime(input);
  return second?.fingerprint === first.fingerprint ? second : null;
}

/** The start stamp (domain/process-start-stamp.ts) of the one stable Claude foreground
 * process. This makes no claim about its conversation token. */
/** The start time of the pane's Claude process; null when it cannot be told. Rejects with ProcessTableUnavailableError
 *  when the process table could not be read (workspaces-o9o.72), so a caller can tell that from "no Claude here". */
export async function observeClaudePaneStartedAt(input: Parameters<typeof observeClaudePaneRuntime>[0]): Promise<string | null> {
  const table = watchProcessTable(input.listProcesses);
  const startedAt = (await verifyClaudePaneRuntime({ ...input, listProcesses: table.list }))?.process.startedAt ?? null;
  if (startedAt === null && table.unavailable()) throw new ProcessTableUnavailableError("claude.pane_started_at", new Error("the process table could not be read"));
  return startedAt;
}

/** A launcher shim that spawns (rather than execs) Claude or Codex leaves several
 * same-runtime processes on one parent chain. That chain is one runtime: the deepest process
 * receives input, and a shim's argv may carry the identity its child lacks.
 * Returns the chain deepest-first, or null when candidates sit on separate
 * branches, which stays ambiguous. */
function launcherChain(candidates: NativeProcessObservation[], rows: NativeProcessRow[]): NativeProcessObservation[] | null {
  if (candidates.length <= 1) return candidates;
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const ancestors = (observation: NativeProcessObservation): Set<number> => {
    const seen: Set<number> = new Set();
    let current = byPid.get(observation.process.ppid);
    while (current && !seen.has(current.pid)) {
      seen.add(current.pid);
      if (current.pid === observation.panePid) break;
      current = byPid.get(current.ppid);
    }
    return seen;
  };
  const deepest = candidates.find((candidate) => {
    const above = ancestors(candidate);
    return candidates.every((other) => other === candidate || above.has(other.process.pid));
  });
  if (!deepest) return null;
  // On one chain every link has a distinct depth; order them all by it, so an
  // ancestor's identity is never read ahead of a deeper link's.
  const depth = new Map(candidates.map((candidate) => [candidate, ancestors(candidate).size]));
  return [...candidates].sort((a, b) => (depth.get(b) ?? 0) - (depth.get(a) ?? 0));
}

export interface ClaudeDeliveryObservation {
  state: "verified" | "unknown" | "idle_shell" | "conflict";
  detail: string;
}

/** Ordinary delivery's uncertainty policy is separate from readiness/identity proof.
 *  `unknownKeepsIdle` (default true, for delivery): one unavailable sample can't erase a positive idle-shell refusal,
 *  because declining to type into an idle shell is safe. Launch passes false: there idle means "tell the person to
 *  restart", so it needs both samples idle with the same fingerprint, and a foreground starting between them reads
 *  unknown. */
export async function observeClaudeDelivery(
  input: Parameters<typeof observeNativePaneProcess>[0],
  opts: { unknownKeepsIdle?: boolean } = {},
): Promise<ClaudeDeliveryObservation> {
  const unknown = { state: "unknown" as const, detail: "Claude runtime identity could not be established" };
  const sample = async (): Promise<ClaudeDeliveryObservation & { fingerprint?: string }> => {
    try {
      const pid = await input.tmux.getPanePid(input.target);
      if (!pid) return unknown;
      const rows = await (input.listProcesses ?? UNAVAILABLE_NATIVE_LISTER)();
      const candidates = nativeProcessCandidates(rows, pid, "claude-code", input.selectedExecutable);
      const chain = launcherChain(candidates, rows);
      if (!chain) return { state: "conflict", detail: "Multiple Claude processes occupy the bound foreground" };
      const native = chain[0];
      if (native) {
        const fingerprint = native.fingerprint;
        const identities = chain.map((link) => claudeSessionIdentity(tokens(link.process.command).slice(1)));
        const named = new Set(identities.filter((value): value is string => typeof value === "string"));
        if (named.size > 1) {
          // A Claude can start a fork of its own conversation, and ancestry in one foreground group doesn't show which
          // of them receives input. When only a --fork-session link names the second conversation, keep the warn-and-send
          // that held before forks were read, without verifying either.
          const unforked = new Set(identities.filter((value, index): value is string => {
            const link = chain[index];
            return typeof value === "string" && link !== undefined && !tokens(link.process.command).includes("--fork-session");
          }));
          if (unforked.size <= 1) return { state: "unknown", detail: "A Claude process and a fork of a conversation share the bound foreground; current conversation is unverified", fingerprint };
          return { state: "conflict", detail: "Claude processes in the bound foreground name different conversations", fingerprint };
        }
        if (!input.expectedToken) return { ...unknown, fingerprint };
        // argv records launch identity, not the current conversation: /clear can
        // rotate the hook-persisted token without replacing this process. A sole
        // launch-token mismatch cannot distinguish that from stale resume metadata.
        // Do not promote either source over the other; ordinary delivery warns on
        // uncertainty. Live lineage/binding conflicts and strict resume proof stay
        // separate. A shim's token is never inherited by an opaque child.
        // The one exception is a launch token the runtime itself reported resuming
        // into the stored one, named by the process that reported it (rotation).
        const launchedAs = (index: number) => {
          const link = chain[index];
          return identities[index] === input.expectedToken
            || (link !== undefined && identities[index] === input.rotation?.token && rotationProcess(link.process, input.rotation));
        };
        if (named.size === 1 && !chain.some((_link, index) => launchedAs(index))) {
          return { state: "unknown", detail: "Claude launch identity differs from the stored conversation; current conversation is unverified", fingerprint };
        }
        return launchedAs(0)
          ? { state: "verified", detail: "Expected Claude conversation in the bound foreground", fingerprint }
          : { ...unknown, fingerprint };
      }
      // Main's rule here: only a single Codex process is a conflicting runtime.
      // A Codex launcher chain in a Claude seat keeps warn-and-send (#1088 review).
      const other = nativeProcessCandidates(rows, pid, "codex").length === 1 ? selectNativeProcess(rows, pid) : null;
      if (other) return { state: "conflict", detail: "A different native runtime occupies the bound foreground", fingerprint: other.fingerprint };
      const root = rows.find(row => row.pid === pid);
      // A wrapper's label is not an idle shell. Positive shell proof requires
      // the pane shell itself to own the foreground, with no receiving child.
      // A background child/helper in another group does not receive terminal input.
      if (new Set(rows.map(row => row.pid)).size === rows.length && root?.startedAt
        && root.pgid === pid && root.tpgid === pid
        && isShellForeground(executableName(root.executableName ?? ""))
        && isShellForeground(executableName(argv0Of(root.command).replace(/^-/, "")))
        && !rows.some(row => row.pid !== pid && row.pgid === root.tpgid)) {
        return { state: "idle_shell", detail: "The bound foreground is an idle shell with no receiving child", fingerprint: JSON.stringify(root) };
      }
      return unknown;
    } catch { return unknown; }
  };
  const first = await sample();
  const second = await sample();
  if (first.state === "conflict") return first;
  if (second.state === "conflict") return second;
  // An unavailable sample cannot erase a positive idle-shell refusal (delivery only; see unknownKeepsIdle).
  if (opts.unknownKeepsIdle !== false) {
    if (first.state === "idle_shell" && second.state === "unknown") return first;
    if (second.state === "idle_shell" && first.state === "unknown") return second;
  }
  if (first.fingerprint && second.fingerprint && first.fingerprint !== second.fingerprint) {
    return { state: "conflict", detail: "The observed foreground process changed during delivery verification" };
  }
  return first.state === second.state && first.fingerprint && first.fingerprint === second.fingerprint ? second : unknown;
}

/** OF-161: is a Claude process running under this pane, whatever name the pane's foreground shows? Claude run by a
 *  launcher shell that does not exec leaves `zsh`/`bash`/`sh` as the foreground name, so the name proves nothing.
 *  `absent` needs positive evidence: the process listing contains the pane's own pid and no descendant of it looks like
 *  Claude. A listing that cannot be read, or that lacks the pane's pid, is `unobservable`, never `absent`. The Claude test
 *  is deliberately loose (any descendant naming claude, or a versioned native binary label): wrongly saying `present`
 *  only declines to fail a seat, while wrongly saying `absent` would kill one. */
export async function claudePaneOccupancy(input: {
  target: string;
  tmux: { getPanePid(target: string): Promise<number | null> };
  listProcesses?: NativeProcessLister;
}): Promise<"present" | "absent" | "unobservable"> {
  return nativePaneOccupancy("claude-code", input);
}

/** OF-167: the same occupancy truth for any native runtime. Codex shape measured on Sparky: pane `bash`/`sh` ->
 *  `sh /tmp/openrig-tmux-send-<id>.txt` -> `node .../codex` -> `codex`, so the foreground name (`sh`/`bash`) proves
 *  nothing and a descendant naming codex (ucomm, argv0, or an argv path in tokens 1-2) is what counts. */
export async function nativePaneOccupancy(runtime: NativeRuntime, input: {
  target: string;
  tmux: { getPanePid(target: string): Promise<number | null> };
  listProcesses?: NativeProcessLister | undefined;
}): Promise<"present" | "absent" | "unobservable"> {
  try {
    const panePid = await input.tmux.getPanePid(input.target);
    if (!panePid) return "unobservable";
    const rows = await (input.listProcesses ?? UNAVAILABLE_NATIVE_LISTER)();
    const byPid = new Map(rows.map((row) => [row.pid, row]));
    if (!byPid.has(panePid)) return "unobservable";
    const descends = (row: NativeProcessRow): boolean => {
      const seen: Set<number> = new Set();
      let current: NativeProcessRow | undefined = row;
      while (current && !seen.has(current.pid)) {
        if (current.pid === panePid) return true;
        seen.add(current.pid);
        current = byPid.get(current.ppid);
      }
      return false;
    };
    // Live shapes: ucomm `claude` (Linux) or `claude.exe` (macOS) with argv0 `claude`; a versioned native binary
    // (ucomm is only the version); an npm install is `node .../claude-code/cli.js`, so a path naming claude in argv
    // tokens 1-2 counts too.
    const claudeLike = (row: NativeProcessRow): boolean => {
      const argv = tokens(row.command, 3);
      return /claude/i.test(row.executableName ?? "") || /claude/i.test(argv[0] ?? "")
        || /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(row.executableName ?? "")
        || argv.slice(1, 3).some((token) => /claude/i.test(token));
    };
    const codexLike = (row: NativeProcessRow): boolean => {
      const argv = tokens(row.command, 3);
      return /codex/i.test(row.executableName ?? "") || /codex/i.test(argv[0] ?? "")
        || argv.slice(1, 3).some((token) => /codex/i.test(token));
    };
    const runtimeLike = runtime === "codex" ? codexLike : claudeLike;
    return rows.some((row) => row.pid !== panePid && descends(row) && runtimeLike(row)) ? "present" : "absent";
  } catch { return "unobservable"; }
}
