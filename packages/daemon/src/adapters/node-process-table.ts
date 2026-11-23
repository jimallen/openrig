// workspaces-pocg.3 step 4: the node implementation of the domain's ProcessTable port (domain/process-table.ts): `ps`, /proc and osascript. The domain parses what
// this returns and judges it; nothing here judges.
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { readNativeExecutablePaths } from "./node-process-executable.js";
import { runAsyncSite } from "../domain/sync-site-wrap.js";
import {
  PROCESS_TABLE_MAX_BYTES, PROCESS_TABLE_TIMEOUT_MS, ProcessTableTooLargeError, type ProcessTable, type ProcessTableFormat,
} from "../domain/process-table.js";

const execFileAsync = promisify(execFile);

/** Runs `ps` with `args` and returns all it prints, read as a stream with no buffer smaller than `maxBytes`
 *  (default PROCESS_TABLE_MAX_BYTES). Rejects with ProcessTableTooLargeError past the bound (and stops `ps` at once),
 *  with the spawn error (ENOENT ...) when `ps` cannot start, and when `ps` exits non-zero or is killed by `timeoutMs`
 *  (default PROCESS_TABLE_TIMEOUT_MS; SIGKILL, so a `ps` that ignores SIGTERM cannot hold the read open).
 *  The one way every full process-table listing reads `ps` (artery: native process observation). */
export function readProcessTable(
  args: readonly string[],
  opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number; maxBytes?: number } = {},
): Promise<string> {
  const maxBytes = opts.maxBytes ?? PROCESS_TABLE_MAX_BYTES;
  return new Promise((resolve, reject) => {
    const child = spawn("ps", [...args], { env: opts.env ?? process.env, stdio: ["ignore", "pipe", "pipe"],
      timeout: opts.timeoutMs ?? PROCESS_TABLE_TIMEOUT_MS, killSignal: "SIGKILL", windowsHide: true });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let stderr = "";
    let settled = false;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(err);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > maxBytes) fail(new ProcessTableTooLargeError(args, maxBytes));
      else chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 4096) stderr += chunk.toString("utf8"); });
    child.on("error", fail);
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      if (code === 0) resolve(Buffer.concat(chunks).toString("utf8"));
      else reject(new Error(`ps ${args.join(" ")} ${code === null ? `was killed (${signal})` : `exited ${code}`}${stderr.trim() ? `: ${stderr.trim()}` : ""}`));
    });
  });
}

/** The HOME of process `pid`, read from `ps eww` (BSD and macOS `ps` print the process's environment there). */
async function resolveHomeDirByPid(pid: number): Promise<string | undefined> {
  try {
    // BSD/macOS `ps` supports `eww` to expose the full process environment.
    // If OpenRig grows a Linux daemon target, this likely needs a /proc-based path.
    const output = (await runAsyncSite("codex_thread_id.resolve_home", async () => {
      // A finite bound: a hung `ps` must not leave the caller pending (workspaces-o9o.67); a timeout reads as unknown.
      const { stdout } = await execFileAsync("ps", ["eww", "-p", String(pid), "-o", "command="], { encoding: "utf-8", timeout: 5_000, killSignal: "SIGKILL" });
      return stdout;
    })).trim();
    if (!output) return undefined;
    // ps prints unquoted environment values; whitespace can belong to HOME.
    // Stop at the next environment assignment rather than the first space.
    const match = output.match(/(?:^|\s)HOME=(.*?)(?=\s[A-Za-z_][A-Za-z0-9_]*=|$)/);
    return match?.[1] || undefined;
  } catch {
    return undefined;
  }
}

const SNAPSHOT_COLUMNS: Record<ProcessTableFormat, string> = {
  lineage: "pid,ppid,pgid,tpgid,ucomm,lstart,command",
  "start-times": "pid,ppid,lstart,command",
};

export function createNodeProcessTable(): ProcessTable {
  return {
    // lstart is locale-formatted; the child-only C locale keeps the English date the parsers expect.
    snapshot: (format) => readProcessTable(["-Ao", SNAPSHOT_COLUMNS[format]], { env: { ...process.env, LC_ALL: "C" } }),
    homeOf: resolveHomeDirByPid,
    executablePathsOf: (pids) => readNativeExecutablePaths([...pids]),
  };
}
