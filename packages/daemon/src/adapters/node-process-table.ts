// workspaces-pocg.3 step 4: the node implementation of the domain's ProcessTable port (domain/process-table.ts): `ps`, /proc and osascript. The domain parses what
// this returns and judges it; nothing here judges.
import { spawn } from "node:child_process";
import fs from "node:fs";
import {
  DARWIN_PROCARGS2_MAX_BYTES,
  nodeDarwinProcessFactsIo,
  readDarwinProcessEnv,
  type DarwinProcessFactsIo,
} from "./darwin-process-facts.js";
import { readNativeExecutablePaths } from "./node-process-executable.js";
import { runAsyncSite } from "../domain/sync-site-wrap.js";
import {
  PROCESS_TABLE_MAX_BYTES, PROCESS_TABLE_TIMEOUT_MS, ProcessTableTooLargeError, type CodexProcessEnvironment, type ProcessTable, type ProcessTableFormat,
} from "../domain/process-table.js";
import { ProcessTableScanGate } from "../domain/process-table-scan-gate.js";

const MAX_PID = 2_147_483_647;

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
      else reject(new Error(`ps ${args.join(" ")} ${typeof code === "number" ? `exited ${String(code)}` : typeof signal === "string" && signal ? `was killed (${signal})` : "ended without a reported exit status or signal"}${stderr.trim() ? `: ${stderr.trim()}` : ""}`));
    });
  });
}

/** Parse a NUL-separated Linux `/proc/<pid>/environ` buffer into `{ HOME, CODEX_HOME }` only (workspaces-6jp3o). */
export function parseProcEnviron(raw: Buffer): CodexProcessEnvironment {
  let home: string | undefined;
  let codexHome: string | undefined;
  for (const entry of raw.toString("utf8").split("\0")) {
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    const key = entry.slice(0, eq);
    const value = entry.slice(eq + 1);
    if (!value) continue;
    if (key === "HOME") home = value;
    else if (key === "CODEX_HOME") codexHome = value;
  }
  return { ...(home ? { HOME: home } : {}), ...(codexHome ? { CODEX_HOME: codexHome } : {}) };
}

export interface ProcEnvironFileHandle {
  read(buffer: Buffer, offset: number, length: number, position: number | null): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}

export type ProcEnvironOpener = (filePath: string, flags: number) => Promise<ProcEnvironFileHandle>;

const defaultOpenProcEnviron: ProcEnvironOpener = (filePath, flags) =>
  fs.promises.open(filePath, flags);

/** Bounded async read of a NUL-separated procfs environ file (no symlinks, hard cap = `maxBytes`), or null on any error
 *  (open, read, over-cap, or close rejection). Uses `fs.promises.open` so `codex_thread_id.resolve_home` yields to the event loop. */
export async function readProcEnvironFile(
  filePath: string,
  maxBytes: number = DARWIN_PROCARGS2_MAX_BYTES,
  openFile: ProcEnvironOpener = defaultOpenProcEnviron,
): Promise<Buffer | null> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) return null;
  let handle: ProcEnvironFileHandle;
  try {
    handle = await openFile(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  let result: Buffer | null = null;
  try {
    const chunks: Buffer[] = [];
    const scratch = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    for (;;) {
      const toRead = Math.min(scratch.length, maxBytes - total + 1);
      const { bytesRead } = await handle.read(scratch, 0, toRead, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        result = null;
        break;
      }
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }
    if (total <= maxBytes) {
      result = Buffer.concat(chunks, total);
    }
  } catch {
    result = null;
  } finally {
    try {
      await handle.close();
    } catch {
      result = null;
    }
  }
  return result;
}

/** Bounded async read of `/proc/<pid>/environ` on Linux (no symlinks, hard cap = DARWIN_PROCARGS2_MAX_BYTES), or null. */
async function readLinuxProcEnviron(pid: number): Promise<Buffer | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_PID) return null;
  return readProcEnvironFile(`/proc/${String(pid)}/environ`);
}

export interface NodeProcessTableOptions {
  platform?: NodeJS.Platform;
  darwin?: DarwinProcessFactsIo;
  readProcEnviron?: (pid: number) => Promise<Buffer | null>;
}

/** The HOME and CODEX_HOME of process `pid`, read from NUL-separated kernel environment sources (KERN_PROCARGS2 on macOS,
 *  `/proc/<pid>/environ` on Linux; workspaces-6jp3o). Never parses space-delimited `ps eww` (spoofable via argv). */
async function readCodexEnvironment(
  pid: number,
  platform: NodeJS.Platform,
  darwinIo: DarwinProcessFactsIo,
  readProcEnviron: (pid: number) => Promise<Buffer | null>,
): Promise<CodexProcessEnvironment | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_PID) return undefined;
  return runAsyncSite("codex_thread_id.resolve_home", async () => {
    if (platform === "darwin") {
      const facts = await readDarwinProcessEnv(pid, darwinIo);
      if (!facts) return undefined;
      return {
        ...(facts.env.HOME ? { HOME: facts.env.HOME } : {}),
        ...(facts.env.CODEX_HOME ? { CODEX_HOME: facts.env.CODEX_HOME } : {}),
      };
    }
    if (platform === "linux") {
      const raw = await readProcEnviron(pid);
      return raw === null ? undefined : parseProcEnviron(raw);
    }
    return undefined;
  });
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
export function createNodeProcessTable(options: NodeProcessTableOptions = {}): ProcessTable {
  const platform = options.platform ?? process.platform;
  const darwinIo = options.darwin ?? nodeDarwinProcessFactsIo();
  const readProcEnviron = options.readProcEnviron ?? readLinuxProcEnviron;
  const gate = new ProcessTableScanGate();
  return {
    snapshot: (format) => gate.read(format, () => scanOf(format)),
    homeOf: async (pid) => (await readCodexEnvironment(pid, platform, darwinIo, readProcEnviron))?.HOME,
    codexEnvironmentOf: (pid) => readCodexEnvironment(pid, platform, darwinIo, readProcEnviron),
    executablePathsOf: (pids) => readNativeExecutablePaths([...pids]),
  };
}
