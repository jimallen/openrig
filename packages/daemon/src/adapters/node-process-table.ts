// workspaces-pocg.3 step 4: the node implementation of the domain's ProcessTable port (domain/process-table.ts): `ps`, /proc and osascript. The domain parses what
// this returns and judges it; nothing here judges.
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { readNativeExecutablePaths } from "./node-process-executable.js";
import { runAsyncSite } from "../domain/sync-site-wrap.js";
import {
  PROCESS_TABLE_MAX_BYTES, PROCESS_TABLE_TIMEOUT_MS, ProcessTableTooLargeError, type CodexProcessEnvironment, type ProcessTable, type ProcessTableFormat,
} from "../domain/process-table.js";
import { ProcessTableScanGate } from "../domain/process-table-scan-gate.js";

const execFileAsync = promisify(execFile);

/** Runs `ps` with `args` and returns all it prints, read as a stream with no buffer smaller than `maxBytes`
 *  (default PROCESS_TABLE_MAX_BYTES). Rejects with ProcessTableTooLargeError past the bound (and stops `ps` at once),
 *  with the spawn error (ENOENT ...) when `ps` cannot start, and when `ps` exits non-zero or is killed because it printed
 *  nothing for `timeoutMs` (default PROCESS_TABLE_TIMEOUT_MS; SIGKILL, so a `ps` that ignores SIGTERM cannot hold the read open).
 *  The bound counts only time in which `ps` printed nothing (workspaces-0z7p), and each chunk starts it again: a listing larger than the pipe blocks `ps`
 *  until the daemon reads it, so time the daemon's event loop spent stalled is not time `ps` hung. When the bound runs out,
 *  the kill waits one setImmediate, which runs after the loop has polled the pipe: output already waiting there counts as
 *  progress and starts the bound again. A `ps` that prints nothing, or stops printing, is still killed.
 *  The one way every full process-table listing reads `ps` (artery: native process observation). */
export function readProcessTable(
  args: readonly string[],
  opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number; maxBytes?: number } = {},
): Promise<string> {
  const maxBytes = opts.maxBytes ?? PROCESS_TABLE_MAX_BYTES;
  const quietMs = opts.timeoutMs ?? PROCESS_TABLE_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const child = spawn("ps", [...args], { env: opts.env ?? process.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let stderr = "";
    let settled = false;
    let quiet: NodeJS.Timeout | undefined;
    // A bound that ran out kills only if it is still the current one when the deferred check runs: output read in between re-armed it.
    const armQuiet = (): void => {
      const mine = setTimeout(() => setImmediate(() => {
        if (!settled && quiet === mine) child.kill("SIGKILL");
      }), quietMs);
      quiet = mine;
    };
    armQuiet();
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(quiet);
      child.kill("SIGKILL");
      reject(err);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      // Each chunk starts the bound again (workspaces-bvrf): quiet time is measured from the last output, never more than one bound.
      clearTimeout(quiet);
      armQuiet();
      bytes += chunk.length;
      if (bytes > maxBytes) fail(new ProcessTableTooLargeError(args, maxBytes));
      else chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 4096) stderr += chunk.toString("utf8"); });
    child.on("error", fail);
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(quiet);
      if (code === 0) resolve(Buffer.concat(chunks).toString("utf8"));
      else reject(new Error(`ps ${args.join(" ")} ${code === null ? `was killed (${signal})` : `exited ${code}`}${stderr.trim() ? `: ${stderr.trim()}` : ""}`));
    });
  });
}

/** The environment of process `pid` as `ps eww` prints it (BSD, macOS and procps-ng 4.0.4 on Linux, measured 43k2.68), or undefined. */
async function environmentLineOf(pid: number): Promise<string | undefined> {
  try {
    // BSD/macOS `ps` supports `eww` to expose the full process environment.
    // If OpenRig grows a Linux daemon target, this likely needs a /proc-based path.
    const output = (await runAsyncSite("codex_thread_id.resolve_home", async () => {
      // A finite bound: a hung `ps` must not leave the caller pending (workspaces-o9o.67); a timeout reads as unknown.
      const { stdout } = await execFileAsync("ps", ["eww", "-p", String(pid), "-o", "command="], { encoding: "utf-8", timeout: 5_000, killSignal: "SIGKILL" });
      return stdout;
    })).trim();
    return output || undefined;
  } catch {
    return undefined;
  }
}

/** One variable's value from a `ps eww` line. ps prints values unquoted and whitespace can belong to one, so a value ends at the next
 *  assignment rather than at the first space. */
function environmentValue(line: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|\\s)${name}=(.*?)(?=\\s[A-Za-z_][A-Za-z0-9_]*=|$)`).exec(line);
  return match?.[1] || undefined;
}

/** The HOME of process `pid`, read from `ps eww`. */
async function resolveHomeDirByPid(pid: number): Promise<string | undefined> {
  const line = await environmentLineOf(pid);
  return line === undefined ? undefined : environmentValue(line, "HOME");
}

/** The HOME and CODEX_HOME of process `pid`, from one `ps eww` read. */
async function codexEnvironmentOf(pid: number): Promise<CodexProcessEnvironment | undefined> {
  const line = await environmentLineOf(pid);
  if (line === undefined) return undefined;
  const home = environmentValue(line, "HOME");
  const codexHome = environmentValue(line, "CODEX_HOME");
  return { ...(home ? { HOME: home } : {}), ...(codexHome ? { CODEX_HOME: codexHome } : {}) };
}

const SNAPSHOT_COLUMNS: Record<"lineage" | "start-times" | "memory-watch", string> = {
  lineage: "pid,ppid,pgid,tpgid,ucomm,lstart,command",
  "start-times": "pid,ppid,lstart,command",
  "memory-watch": "pid,ppid,uid,rss,ucomm,lstart",
};

/** The native inbox's two formats (workspaces-dd32 moved them behind the port): their `ps` arguments as they always were, with no header row and argv never truncated. */
const NATIVE_INBOX_ARGS: Record<"argv" | "foreground-groups", readonly string[]> = {
  argv: ["-A", "-ww", "-o", "pid=,ppid=,args="],
  "foreground-groups": ["-A", "-ww", "-o", "pgid=,tpgid=,comm=,args="],
};

/** One scan of `format`. lstart is locale-formatted, so the `-Ao` formats run in a child-only C locale (the English date the parsers expect); the native
 *  inbox's formats never had it, and keep the daemon's locale (argv bytes print as they always did). */
function scanOf(format: ProcessTableFormat): Promise<string> {
  if (format === "argv" || format === "foreground-groups") return readProcessTable(NATIVE_INBOX_ARGS[format]);
  return readProcessTable(["-Ao", SNAPSHOT_COLUMNS[format]], { env: { ...process.env, LC_ALL: "C" } });
}

/** The host's process table. Every snapshot goes through one ProcessTableScanGate, held by this table and by nothing else (no module state): build ONE
 *  per host, in the composition root, and hand it to every reader (workspaces-dd32: readers that each spawned their own `ps` piled up under load). */
export function createNodeProcessTable(): ProcessTable {
  const gate = new ProcessTableScanGate();
  return {
    snapshot: (format) => gate.read(format, () => scanOf(format)),
    homeOf: resolveHomeDirByPid,
    codexEnvironmentOf,
    executablePathsOf: (pids) => readNativeExecutablePaths([...pids]),
  };
}
