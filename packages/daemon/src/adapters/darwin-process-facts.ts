// workspaces-dsco: the macOS reader behind InPlaceRestartIo.readProcess, the port a keep-conversation restart reads a running Codex's working
// directory, Codex home and executable through. Linux answers from /proc (node-in-place-restart-io.ts); macOS has no /proc, so each fact comes
// from the system tool that reads the kernel's own record of it. Every value that cannot be read, or whose reading is ambiguous, makes the whole
// answer null, which the restart reports as settings_unverified before anything is stopped. A home is never guessed.
//
// The macOS behaviours each read depends on (the real-Mac check proves exactly these):
// lsof and ps are run by name with PATH fixed to /usr/sbin:/usr/bin:/sbin:/bin (darwin-lsof-cwds.ts), so they come from the system directories.
//   1. cwd: `lsof -a -p PID -d cwd -Fpn` prints the process's cwd as an `n<path>` field; lsof reads it through libproc's vnode path.
//      The same parse as the worktree sweep's macOS adapter (darwin-lsof-cwds.ts, workspaces-o2ic.3).
//   2. environment: `ps -E -ww -o command= -p PID` prints the command line, then one space, then the process's environment as
//      space-separated NAME=value entries. That is the environment the process was started with (the kernel's KERN_PROCARGS2 copy, not later
//      setenv changes: the same exec-time environment Linux's /proc/PID/environ gives). ps shows it only for a process of the same uid; for
//      another uid's process the command line comes alone, which reads here as no environment and refuses.
//   3. executable: proc_pidpath, through readNativeExecutablePaths (osascript). Unread, it is null: it feeds only the nullable sameExecutable.
//
// The environment's boundaries are ambiguous by construction: ps joins entries with a space and does not quote a value that holds one. So the
// command line alone (the same ps without -E) must be an exact prefix (an argument is never read as an entry), a name may appear only once, and
// CODEX_HOME, HOME and the API-key names must each be followed by the end or by an entry whose name is upper-case shaped ([A-Z_][A-Z0-9_]*):
// a value holding a space (a macOS home folder can) refuses when the word after the space is not an entry, and when it is an entry-shaped word
// of any other case (`/Users/jim/codex home=2`, `/Users/jim/My a=b`). That is a bound, not a proof. Residuals, named, that ps output cannot
// tell apart (the exact read is KERN_PROCARGS2, NUL-separated, which needs a real-Mac check):
//   - a CODEX_HOME or HOME value whose space is followed by an upper-case NAME= word (`/Users/jim/My X=1`) is read cut short at the space;
//   - with no CODEX_HOME or HOME of its own, a value of another variable holding " CODEX_HOME=<path>" or " HOME=<path>" reads as that entry;
//   - likewise a value holding " OPENAI_API_KEY=x" names that key.
// The bound also refuses a real environment whose entry after HOME or CODEX_HOME has a mixed-case name (macOS sets __CFBundleIdentifier):
// that is settings_unverified, the safe answer. The restart's codex-home drift check still compares the read home with the relaunch's.
import type { ProcessFacts } from "../domain/seat-restart-in-place.js";
import { parseLsofCwds, systemCommandRunner, type LsofCwdsIo } from "./darwin-lsof-cwds.js";
import { readNativeExecutablePaths } from "./node-process-executable.js";

/** The variables a keep-conversation restart reads (their values) and the API-key variables it names (never their values). */
const READ_NAMES = ["CODEX_HOME", "HOME"] as const;
const API_KEY_NAMES = ["OPENAI_API_KEY", "CODEX_API_KEY"];
const ENTRY = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** The name an entry after a read variable or an API-key name must have; any other entry-shaped word may be the rest of a cut-short value. */
const UPPER_NAME = /^[A-Z_][A-Z0-9_]*$/;

/** A bound for one probe: a hung lsof or ps reads as unknown, never as a pending restart. */
export const DARWIN_PROBE_TIMEOUT_MS = 5_000;

export interface DarwinProcessFactsIo {
  run: LsofCwdsIo["run"];
  /** proc_pidpath for one pid, or null when it could not be read. */
  executablePath(pid: number): Promise<string | null>;
}

export const nodeDarwinProcessFactsIo = (): DarwinProcessFactsIo => ({
  run: systemCommandRunner(undefined, DARWIN_PROBE_TIMEOUT_MS),
  executablePath: async (pid) => {
    try { return (await readNativeExecutablePaths([pid])).get(pid) ?? null; } catch { return null; }
  },
});

/** The read variables and API-key names of `ps -E` output, given the same process's `ps` output without -E; null when any is ambiguous. */
export function parseDarwinEnvironment(commandOnly: string, withEnvironment: string): Pick<ProcessFacts, "env" | "apiKeyEnvNames"> | null {
  const command = commandOnly.replace(/\n$/, "");
  const full = withEnvironment.replace(/\n$/, "");
  if (command === "" || command.includes("\n") || full.includes("\n")) return null;
  if (!full.startsWith(`${command} `)) return null; // no environment shown (another uid's process), or not the same command line
  const tokens = full.slice(command.length + 1).split(" ");
  const entries: { name: string; value: string; spaced: boolean }[] = [];
  for (const token of tokens) {
    if (ENTRY.test(token)) {
      const eq = token.indexOf("=");
      entries.push({ name: token.slice(0, eq), value: token.slice(eq + 1), spaced: false });
    } else if (entries.length === 0) {
      return null; // the environment does not start with an entry
    } else {
      const last = entries.at(-1)!;
      last.value += ` ${token}`;
      last.spaced = true;
    }
  }
  const names: Set<string> = new Set();
  const env: ProcessFacts["env"] = {};
  const apiKeyEnvNames: string[] = [];
  for (const [index, entry] of entries.entries()) {
    if (names.has(entry.name)) return null;
    names.add(entry.name);
    const read = (READ_NAMES as readonly string[]).includes(entry.name);
    if ((read || API_KEY_NAMES.includes(entry.name)) && entry.spaced) return null;
    const next = entries[index + 1];
    if ((read || API_KEY_NAMES.includes(entry.name)) && next !== undefined && !UPPER_NAME.test(next.name)) return null; // cannot rule out a cut
    if (entry.name === "CODEX_HOME" || entry.name === "HOME") env[entry.name] = entry.value;
    else if (API_KEY_NAMES.includes(entry.name) && entry.value !== "") apiKeyEnvNames.push(entry.name);
  }
  return { env, apiKeyEnvNames: apiKeyEnvNames.sort() };
}

/** The cwd lsof names for exactly this pid, or null. */
async function lsofCwd(io: DarwinProcessFactsIo, pid: number): Promise<string | null> {
  const run = await io.run("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fpn"]);
  if (run.error !== null || run.code !== 0) return null;
  const parsed = parseLsofCwds(run.stdout);
  if (!parsed.ok || parsed.records.length !== 1) return null;
  const [record] = parsed.records;
  return record!.pid === String(pid) ? record!.cwd : null;
}

async function psCommand(io: DarwinProcessFactsIo, pid: number, environment: boolean): Promise<string | null> {
  const run = await io.run("ps", [...(environment ? ["-E"] : []), "-ww", "-o", "command=", "-p", String(pid)]);
  return run.error === null && run.code === 0 ? run.stdout : null;
}

/** One process's facts on macOS, or null when its cwd or environment could not be read unambiguously. */
export async function readDarwinProcessFacts(pid: number, io: DarwinProcessFactsIo = nodeDarwinProcessFactsIo()): Promise<ProcessFacts | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const commandOnly = await psCommand(io, pid, false);
  const withEnvironment = await psCommand(io, pid, true);
  if (commandOnly === null || withEnvironment === null) return null;
  const environment = parseDarwinEnvironment(commandOnly, withEnvironment);
  if (!environment) return null;
  const cwd = await lsofCwd(io, pid);
  if (cwd === null) return null;
  return { cwd, exe: await io.executablePath(pid), ...environment };
}
