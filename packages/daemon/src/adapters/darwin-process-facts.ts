// workspaces-dsco: the macOS reader behind InPlaceRestartIo.readProcess, the port a keep-conversation restart reads a running Codex's working
// directory, Codex home and executable through. Linux answers from /proc (node-in-place-restart-io.ts); macOS has no /proc, so each fact comes
// from the system tool that reads the kernel's own record of it. Every value that cannot be read, or whose reading is ambiguous, makes the whole
// answer null, which the restart reports as settings_unverified before anything is stopped. A home is never guessed.
//
// The macOS behaviours each read depends on (the real-Mac check proves exactly these):
//   1. cwd: `/usr/sbin/lsof -a -p PID -d cwd -Fpn` prints the process's cwd as an `n<path>` field; lsof reads it through libproc's vnode path.
//      The same parse as the worktree sweep's macOS adapter (darwin-lsof-cwds.ts, workspaces-o2ic.3).
//   2. environment: `/bin/ps -E -ww -o command= -p PID` prints the command line, then one space, then the process's environment as
//      space-separated NAME=value entries. That is the environment the process was started with (the kernel's KERN_PROCARGS2 copy, not later
//      setenv changes: the same exec-time environment Linux's /proc/PID/environ gives). ps shows it only for a process of the same uid; for
//      another uid's process the command line comes alone, which reads here as no environment and refuses.
//   3. executable: proc_pidpath, through readNativeExecutablePaths (osascript). Unread, it is null: it feeds only the nullable sameExecutable.
//
// The environment's boundaries are ambiguous by construction: ps joins entries with a space and does not quote a value that holds one. So the
// command line alone (the same ps without -E) must be an exact prefix (an argument is never read as an entry), a name may appear only once, and
// CODEX_HOME, HOME and the API-key names must each be followed by another NAME= entry or the end: a value holding a space (a macOS home folder
// can) is refused, never cut short. Residual, named: a value of another variable that itself holds " CODEX_HOME=<path>" reads as that entry
// when the process has no CODEX_HOME of its own; ps output cannot tell them apart. The restart's codex-home drift check still compares the read
// home with the relaunch's.
import type { ProcessFacts } from "../domain/seat-restart-in-place.js";
import { parseLsofCwds, systemCommandRunner, type LsofCwdsIo } from "./darwin-lsof-cwds.js";
import { readNativeExecutablePaths } from "./node-process-executable.js";

/** The variables a keep-conversation restart reads (their values) and the API-key variables it names (never their values). */
const READ_NAMES = ["CODEX_HOME", "HOME"] as const;
const API_KEY_NAMES = ["OPENAI_API_KEY", "CODEX_API_KEY"];
const ENTRY = /^[A-Za-z_][A-Za-z0-9_]*=/;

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
  const entries: Array<{ name: string; value: string; spaced: boolean }> = [];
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
  if (entries.length === 0) return null;
  const names = new Set<string>();
  const env: ProcessFacts["env"] = {};
  const apiKeyEnvNames: string[] = [];
  for (const entry of entries) {
    if (names.has(entry.name)) return null;
    names.add(entry.name);
    const read = (READ_NAMES as readonly string[]).includes(entry.name);
    if ((read || API_KEY_NAMES.includes(entry.name)) && entry.spaced) return null;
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
