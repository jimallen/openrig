import { createHash } from "node:crypto";
import path from "node:path";
import { shellQuote } from "./shell-quote.js";
import { shimDir } from "./git-worktree-shim.js";
import type { PaneObservation, SessionControl } from "./seat-terminal.js";
import type { NodeId } from "./node-id.js";
import type { MonotonicClock } from "./monotonic-clock.js";

/** Filesystem port for SeatLaunchEnvironment and executable resolution. */
/** Making the seat's rig link: made, or exists (something is already at the name, then checked by readlink). Any other failure is
 *  thrown as the platform raised it. */
export type RigLinkClaim = { kind: "made" } | { kind: "exists" };

export interface SeatLaunchEnvironmentFiles {
  readText(filePath: string): string;
  readFirstLine(filePath: string): string;
  isExecutableFile(filePath: string): boolean;
  realpath(filePath: string): string;
  mkdirp(dirPath: string): void;
  claimLink(target: string, linkPath: string): RigLinkClaim;
  readlink(linkPath: string): string;
  readdir(dirPath: string): string[];
}

/** What this file needs of a seat's terminal: PaneObservation, SessionControl (domain/seat-terminal.ts). */
type SeatTerminal = PaneObservation & SessionControl;

// Explicit public launch metadata, not a prefix/denylist over credential names.
// Provider keys keep their non-typed channel.
export const SEAT_PUBLIC_ENV_KEYS = [
  "OPENRIG_HOME", "OPENRIG_URL", "OPENRIG_HOST", "OPENRIG_PORT",
  "OPENRIG_NODE_ID", "OPENRIG_SESSION_NAME", "OPENRIG_RUNTIME",
  "OPENRIG_OCCUPANT_GENERATION", "OPENRIG_TRANSCRIPTS_LINES",
  "OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS",
] as const;

export function publicSeatEnvironment(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of SEAT_PUBLIC_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined) result[key] = value;
  }
  if (result["OPENRIG_URL"]) {
    try {
      const url = new URL(result["OPENRIG_URL"]);
      if (url.username || url.password || url.search || url.hash) throw new Error("Not a public URL");
    } catch {
      delete result["OPENRIG_URL"];
      // The existing tmux environment channel still carries it. Never log its value.
      console.warn("[seat launch] URL omitted from typed metadata; retaining the existing environment channel.");
    }
  }
  return result;
}

/** The pane shells whose syntax takes leading `NAME=value` assignments (and the `$PATH` expression) as POSIX sh does. */
const POSIX_PANE_SHELLS: readonly string[] = ["bash", "zsh", "sh", "dash", "ksh"];

/** workspaces-f286: git's own config environment that switches git hooks off (core.hooksPath=/dev/null) for a seat's process and
 *  everything it starts: scripts, subprocesses, git by absolute path. The account's git template installs a post-checkout hook in
 *  every clone with side effects outside the repo, and the guard sees only the git a seat types, not one inside a script.
 *  Appended after any GIT_CONFIG_COUNT entries the daemon's environment already gives seats, never replacing them. */
export function seatGitHookOverride(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const count = env["GIT_CONFIG_COUNT"] !== undefined && /^\d+$/.test(env["GIT_CONFIG_COUNT"]) ? Number(env["GIT_CONFIG_COUNT"]) : 0;
  return { GIT_CONFIG_COUNT: String(count + 1), [`GIT_CONFIG_KEY_${String(count)}`]: "core.hooksPath", [`GIT_CONFIG_VALUE_${String(count)}`]: "/dev/null" };
}

/** workspaces-f286 review F2: the git config entries a process env carries through git's environment (GIT_CONFIG_COUNT and its
 *  KEY_<n>/VALUE_<n>, n below the count). A seat's pane inherits the daemon's own env (hc-seat.ts seatEnvironment; the tmux server the
 *  daemon starts), so these are what a seat already has: the daemon hands them to the launch environment, which appends after them.
 *  An unset or non-numeric count is no entries. */
export function inheritedGitConfig(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const raw = env["GIT_CONFIG_COUNT"];
  if (raw === undefined || !/^\d+$/.test(raw) || Number(raw) === 0) return {};
  const result: Record<string, string> = { GIT_CONFIG_COUNT: raw };
  for (let n = 0; n < Number(raw); n++) {
    for (const key of [`GIT_CONFIG_KEY_${String(n)}`, `GIT_CONFIG_VALUE_${String(n)}`]) {
      const value = env[key];
      if (value !== undefined) result[key] = value;
    }
  }
  return result;
}

/** Locate the CLI paired with this daemon, never a PATH-first global install.
 * The first layout is the bundled CLI; the second is the workspace build.
 */
function pairedCli(files: Pick<SeatLaunchEnvironmentFiles, "readText">): string {
  for (const relative of ["../../../package.json", "../../../cli/package.json"]) {
    const manifest = path.resolve(import.meta.dirname, relative);
    try {
      const pkg = JSON.parse(files.readText(manifest)) as { name?: unknown; bin?: { rig?: unknown } };
      if (pkg.name === "@openrig/cli" && typeof pkg.bin?.rig === "string") {
        return path.resolve(path.dirname(manifest), pkg.bin.rig);
      }
    } catch { /* try the other supported layout */ }
  }
  throw new Error("Paired CLI unavailable");
}

/** Pin npm Codex's interpreter as well as its entry file to the probe PATH.
 * Child tools still inherit the pane PATH. Unrecognised env shebang syntax
 * falls back to the old literal-PATH command instead of guessing its meaning.
 */
function codexEntry(
  searchPath: string,
  cwd: string,
  files: Pick<SeatLaunchEnvironmentFiles, "isExecutableFile" | "readFirstLine">,
): string {
  const executable = launchExecutable("codex", searchPath, cwd, files);
  const firstLine = files.readFirstLine(executable);
  if (/^#!\s*\/usr\/bin\/env(?:\s|$)/.test(firstLine)) {
    if (!/^#![ \t]*\/usr\/bin\/env[ \t]+node[ \t]*\r?$/.test(firstLine)) throw new Error("Unsupported env shebang");
    return `${shellQuote(launchExecutable("node", searchPath, cwd, files))} ${shellQuote(executable)}`;
  }
  return shellQuote(executable);
}

/** Resolve exactly on the daemon launch PATH, without consulting the pane rc. */
export function launchExecutable(
  name: string,
  searchPath: string,
  cwd: string,
  files: Pick<SeatLaunchEnvironmentFiles, "isExecutableFile">,
): string {
  for (const entry of searchPath.split(path.delimiter)) {
    const file = path.resolve(cwd, entry, name);
    try { if (files.isExecutableFile(file)) return file; } catch { /* next entry */ }
  }
  throw new Error(`Seat launch requires ${name} on the daemon launch PATH.`);
}

/** Reassert only public seat metadata after shell startup. Session identity is
 * read from tmux's launch environment; a successor's reserved identity wins.
 * Credentials stay in the inherited channel. An explicitly selected Codex home
 * is reasserted for Codex only; an unset selection retains the pane's defaults.
 */
export class SeatLaunchEnvironment {
  private readonly monotonicClock: MonotonicClock;
  private readonly tmux: SeatTerminal;
  private readonly sessionEnv: Readonly<Record<string, string | undefined>>;
  private readonly daemonCwd: string;
  private readonly files: SeatLaunchEnvironmentFiles;
  private readonly cliPath: string | undefined;
  private readonly codexHome: string | undefined;
  /** How long to wait for a fresh pane's foreground process to be known (see foreground()). */
  private readonly foregroundWait: { timeoutMs: number; pollMs: number };
  constructor(monotonicClock: MonotonicClock,
    tmux: SeatTerminal,
    sessionEnv: Readonly<Record<string, string | undefined>>,
    daemonCwd: string,
    files: SeatLaunchEnvironmentFiles,
    cliPath?: string,
    codexHome?: string,
    foregroundWait: { timeoutMs: number; pollMs: number } = { timeoutMs: 3000, pollMs: 100 }) {
    this.monotonicClock = monotonicClock;
    this.tmux = tmux;
    this.sessionEnv = sessionEnv;
    this.daemonCwd = daemonCwd;
    this.files = files;
    this.cliPath = cliPath;
    this.codexHome = codexHome;
    this.foregroundWait = foregroundWait;
  }

  /** The pane's foreground process name. A fresh hc terminal reports none for its first ~0.5 s, while its login shell starts (measured on
   *  Sparky: null, then zsh), and a launch typed at once read that gap as "no shell" and fell back. Waits, bounded, until a name is known;
   *  a known name is returned at once, whatever it is, so the gate below judges it unchanged. Each read is bounded by the time left: a
   *  read that does not answer (tmux exec has no timeout; an hc read waits up to ~20 s: a hello, then the request, 10 s each) is abandoned at the deadline and reads as no name. */
  private async foreground(session: string): Promise<string> {
    const deadline = this.monotonicClock.nowMs() + this.foregroundWait.timeoutMs;
    for (;;) {
      const read = await this.boundedPaneCommand(session, deadline - this.monotonicClock.nowMs());
      const name = path.basename(read ?? "").replace(/^-/, "");
      if (name !== "" || this.monotonicClock.nowMs() >= deadline) return name;
      await new Promise(resolve => setTimeout(resolve, Math.min(this.foregroundWait.pollMs, Math.max(0, deadline - this.monotonicClock.nowMs()))));
    }
  }

  /** One pane read, or null once `withinMs` passes first. The timer is cleared when the read settles, and an abandoned read's later
   *  failure is absorbed; a read that fails in time still throws, so the caller's fallback names it. */
  private async boundedPaneCommand(session: string, withinMs: number): Promise<string | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The read itself carries the time left, so a tmux child that does not answer is killed rather than abandoned (review of
    // 3eb791147). The race below still bounds a host whose read takes no timeout: an hc read runs on in the background for up to ~20 s
    // (HcClient.call sends a hello, then the request, each with its own 10 s default).
    const read = this.tmux.getPaneCommand(session, { timeoutMs: Math.max(1, withinMs) });
    try {
      return await Promise.race([read, new Promise<null>(resolve => { timer = setTimeout(() => { resolve(null); }, Math.max(0, withinMs)); })]);
    } finally {
      clearTimeout(timer);
      read.catch(() => { /* abandoned at the deadline: its outcome no longer matters */ });
    }
  }

  private rigBin(): string {
    const cli = this.files.realpath(this.cliPath ?? pairedCli(this.files));
    if (!this.files.isExecutableFile(cli) || !this.sessionEnv["OPENRIG_HOME"]) throw new Error("Paired CLI or instance home unavailable");
    // Separate aliases for concurrent installed versions; never retarget another
    // daemon's link. Only rig is exposed, not the other tools in a shared bin.
    const bin = path.resolve(this.daemonCwd, this.sessionEnv["OPENRIG_HOME"], "run", "seat-bin", createHash("sha256").update(cli).digest("hex"));
    this.files.mkdirp(bin);
    const link = path.join(bin, "rig");
    this.files.claimLink(cli, link); // exists: a link already there is checked below, never remade
    if (this.files.readlink(link) !== cli || this.files.readdir(bin).some(name => name !== "rig")) throw new Error("Seat bin is not rig-only");
    return bin;
  }

  /** Invariant "seat PATH head": in every process a seat runs tool commands from, PATH starts with this install's
   *  rig-only link, then the git worktree shim (`<OPENRIG_HOME>/rig-bin`), ahead of every entry the pane's rc put first.
   *  The one place that order is defined; the launch command and the managed launch both take it from here. */
  pathHead(): string[] {
    const seatBin = this.rigBin();
    const openrigHome = this.sessionEnv["OPENRIG_HOME"];
    if (!openrigHome) throw new Error("Instance home unavailable");
    return [seatBin, shimDir(path.resolve(this.daemonCwd, openrigHome))];
  }

  /** workspaces-f286 review: the git hook override alone, in front of `command`, through /usr/bin/env (any pane shell runs it). For a
   *  launch that cannot take the full corrected line (a runner's launch_path_too_long retry). */
  gitHookCommand(command: string): string {
    return `/usr/bin/env ${Object.entries(seatGitHookOverride(this.sessionEnv)).map(([key, value]) => shellQuote(`${key}=${value}`)).join(" ")} ${command}`;
  }

  /** workspaces-f286 review: a runner launch whose corrected line was refused as too long (launch_path_too_long) is retried with
   *  the git hook override alone in front of the bare command; only if that is refused the same way does the bare command go out,
   *  and the warning says the hooks are not off for that launch. `send` types one line and returns the transport's result. */
  async retryTooLongLaunch<R extends { ok: boolean; code?: string }>(session: string, command: string, send: (line: string) => Promise<R>): Promise<R> {
    const result = await send(this.gitHookCommand(command));
    if (result.ok || result.code !== "launch_path_too_long") return result;
    console.warn(`[seat launch] The launch line for ${session} is too long to carry the git hook override; git hooks are not switched off for this launch.`);
    return send(command);
  }

  async command(session: string, command: string, target: {
    codexCwd?: string; nodeId?: NodeId | undefined; generation?: string | undefined; runtime?: string;
    /** workspaces-hfdb.3: the whole program to run, given the resolved Codex entry words. Used only on the corrected path; when
     *  the correction is unavailable the legacy `command` runs unchanged, so a wrap can never cost a seat its launch. */
    codexWrap?: (entry: string) => string;
  } = {}): Promise<string> {
    const searchPath = this.sessionEnv["PATH"];
    const codexEnv = target.codexCwd !== undefined
      ? [searchPath ? `PATH=${shellQuote(searchPath)}` : "", this.codexHome ? `CODEX_HOME=${shellQuote(this.codexHome)}` : ""].filter(Boolean)
      : [];
    const gitEnv = seatGitHookOverride(this.sessionEnv);
    const original = command;
    let shell: string | null = null;
    // The step under way names a failure that is not one of the typed refusals below.
    let step = "pane_read_failed";
    try {
      // Nushell does not expand "$PATH". Keep its pre-existing literal command.
      shell = await this.foreground(session);
      if (shell === "nu" || shell === "nu.exe") throw new LaunchCorrectionUnavailable("non_posix_pane");
      // Pi keeps its existing command on shells where this PATH expression is not supported.
      if (target.runtime === "pi" && !POSIX_PANE_SHELLS.includes(shell)) {
        throw new LaunchCorrectionUnavailable(`pi_pane_shell: ${foregroundLabel(shell)}`);
      }
      step = "identity_read_failed";
      const identity: Record<string, string | undefined> = {};
      for (const key of ["OPENRIG_NODE_ID", "OPENRIG_SESSION_NAME", "OPENRIG_RUNTIME", "OPENRIG_OCCUPANT_GENERATION"]) {
        identity[key] = await this.tmux.getSessionEnv(session, key);
      }
      if (!identity["OPENRIG_NODE_ID"] || !identity["OPENRIG_SESSION_NAME"]) {
        throw new LaunchCorrectionUnavailable("identity_missing");
      }
      if (target.nodeId !== undefined && identity["OPENRIG_NODE_ID"] !== target.nodeId) {
        throw new LaunchCorrectionUnavailable("identity_mismatch");
      }
      // Handover respawns an existing pane with -e; tmux's session environment
      // still names the predecessor. The caller owns the reserved generation.
      if (target.runtime !== undefined) identity["OPENRIG_RUNTIME"] = target.runtime;
      if (target.generation !== undefined) identity["OPENRIG_OCCUPANT_GENERATION"] = target.generation;
      // Codex help/preflight uses the daemon PATH. Preserve its executable and
      // interpreter selection while child tools retain the user's PATH.
      if (target.codexCwd !== undefined) {
        if (!searchPath || !command.startsWith("codex ")) throw new LaunchCorrectionUnavailable("codex_command_shape");
        step = "codex_entry_unavailable";
        const entry = codexEntry(searchPath, target.codexCwd, this.files);
        command = target.codexWrap ? target.codexWrap(entry) : entry + command.slice(5);
      }
      step = "seat_bin_unavailable";
      // Prepended here, after the pane rc has run, so nothing the rc puts first can bury it.
      const head = `PATH=${this.pathHead().map(shellQuote).join(":")}:"$PATH"`;
      step = "internal";
      const env = publicSeatEnvironment({ OPENRIG_TRANSCRIPTS_LINES: "", OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS: "", ...this.sessionEnv, ...identity });
      if (target.codexCwd !== undefined && this.codexHome) env["CODEX_HOME"] = this.codexHome;
      Object.assign(env, gitEnv);
      // Classic Claude may be an rc alias or function, not a PATH executable.
      // Its caller sources the staged command in a pane-shell subshell. Leading
      // assignments preserve shell lookup; /usr/bin/env would bypass it.
      if (target.runtime === "claude-code") {
        const assignments = Object.entries(env).map(([key, value]) => `${key}=${shellQuote(value)}`);
        return `${assignments.join(" ")} ${head} ${command}`;
      }
      const assignments = Object.entries(env).map(([key, value]) => shellQuote(`${key}=${value}`));
      return `/usr/bin/env ${assignments.join(" ")} ${head} ${command}`;
    } catch (error) {
      // This best-effort correction is not a new launch admission gate. Never
      // include error text: transport errors may contain environment values.
      // The reason is a fixed code (plus, for Pi, a sanitized process name).
      const reason = error instanceof LaunchCorrectionUnavailable ? error.reason : step;
      // workspaces-f286: the previous command still switches git hooks off where the line can say so: through `env` (the Codex
      // form, as before) or as leading assignments in a pane shell known to be POSIX. An unread or other shell keeps the line as
      // it was, and the warning says the hooks are not off for this launch.
      const gitAssignments = Object.entries(gitEnv).map(([key, value]) => `${key}=${shellQuote(value)}`);
      const posix = shell !== null && POSIX_PANE_SHELLS.includes(shell);
      const carried = codexEnv.length > 0 || posix;
      const fallback = codexEnv.length ? `env ${[...codexEnv, ...gitAssignments].join(" ")} ${original}`
        : posix ? `${gitAssignments.join(" ")} ${original}` : original;
      const gitNote = carried ? "" : ` Git hooks are not switched off for this launch (pane shell ${foregroundLabel(shell ?? "")}).`;
      console.warn(`[seat launch] Environment correction unavailable for ${session} (${reason}); using the previous launch command.${gitNote}`);
      return fallback;
    }
  }
}

/** A typed refusal of the launch correction, carrying a fixed reason code and never an environment value. */
class LaunchCorrectionUnavailable extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

/** The pane's foreground process name as a diagnostic: absent reads "none"; anything but a plain short name reads "other". */
function foregroundLabel(name: string): string {
  if (name === "") return "none";
  return /^[A-Za-z0-9._+-]{1,40}$/.test(name) ? name : "other";
}
