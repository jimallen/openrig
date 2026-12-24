// Node implementation of the ProcessTable port: reads and parses ps output, /proc, and osascript into typed host facts.
// Domain consumers judge those facts without parsing ps output.
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import {
  DARWIN_PROCARGS2_MAX_BYTES,
  nodeDarwinProcessFactsIo,
  readDarwinProcessEnv,
  type DarwinProcessFactsIo,
} from "./darwin-process-facts.js";
import { readNativeExecutablePaths } from "./node-process-executable.js";
import { commandHead } from "../domain/command-head.js";
import { runAsyncSite } from "../domain/sync-site-wrap.js";
import {
  PROCESS_TABLE_MAX_BYTES, PROCESS_TABLE_TIMEOUT_MS, ProcessTableTooLargeError, type CodexProcessEnvironment, type ProcessTable,
} from "../domain/process-table.js";
import { parsePsLstart } from "./ps-lstart.js";
import type { ProcessMemoryRow, ProcessTableParseResult } from "../domain/process-table.js";
import { ProcessTableScanGate } from "../domain/process-table-scan-gate.js";

const MAX_PID = 2_147_483_647;
export type ProcessTableFormat = "lineage" | "start-times" | "memory-watch" | "argv" | "foreground-groups";

/** How long a `ps` sent SIGKILL may take to exit before the read gives up on it (workspaces-g46dl). On macOS a `ps` in uninterruptible sleep
 *  (U state) defers SIGKILL, so its close event can be minutes away or never come; the read must not wait for it. */
export const PROCESS_TABLE_KILL_GRACE_MS = 1_000;

/** `ps` children sent SIGKILL that had not exited a grace period later (workspaces-g46dl). While any is here the host's `ps` is wedged, and
 *  readProcessTable starts no new one: each would wedge too, and they would pile up without limit. A child leaves the set when it finally closes. */
const unreapedPs: Set<ChildProcess> = new Set();

/** Runs `ps` with `args` and returns all it prints, read as a stream with no buffer smaller than `maxBytes`
 *  (default PROCESS_TABLE_MAX_BYTES). Rejects with ProcessTableTooLargeError past the bound (and stops `ps` at once),
 *  with the spawn error (ENOENT ...) when `ps` cannot start, and when `ps` exits non-zero or is killed because it printed
 *  nothing for `timeoutMs` (default PROCESS_TABLE_TIMEOUT_MS; SIGKILL, so a `ps` that ignores SIGTERM cannot hold the read open).
 *  The bound counts only time in which `ps` printed nothing (workspaces-0z7p), and each chunk starts it again: a listing larger than the pipe blocks `ps`
 *  until the daemon reads it, so time the daemon's event loop spent stalled is not time `ps` hung. When the bound runs out,
 *  the kill waits one setImmediate, which runs after the loop has polled the pipe: output already waiting there counts as
 *  progress and starts the bound again. A `ps` that prints nothing, or stops printing, is still killed.
 *  A killed `ps` that has not exited PROCESS_TABLE_KILL_GRACE_MS later rejects the read and is held as unreaped; while one is held, every read
 *  rejects at once without starting `ps` (workspaces-g46dl), so a wedged host fails every reader fast instead of holding them forever.
 *  The one way every full process-table listing reads `ps` (artery: native process observation). */
export function readProcessTable(
  args: readonly string[],
  opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number; maxBytes?: number; operation?: string } = {},
): Promise<string> {
  const maxBytes = opts.maxBytes ?? PROCESS_TABLE_MAX_BYTES;
  const quietMs = opts.timeoutMs ?? PROCESS_TABLE_TIMEOUT_MS;
  if (unreapedPs.size > 0) {
    return Promise.reject(new Error(`ps ${args.join(" ")} not started: ${String(unreapedPs.size)} earlier ps still unreaped ${String(PROCESS_TABLE_KILL_GRACE_MS)} ms or more after SIGKILL (the host's ps is wedged)`));
  }
  return new Promise((resolve, reject) => {
    const child = spawn("ps", [...args], { env: opts.env ?? process.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let stderr = "";
    let settled = false;
    let quiet: NodeJS.Timeout | undefined;
    let grace: NodeJS.Timeout | undefined;
    // SIGKILL, then a grace period: a child still open at its end is held as unreaped, and a read still unsettled rejects (workspaces-g46dl).
    const killHard = (): void => {
      child.kill("SIGKILL");
      grace ??= setTimeout(() => {
        unreapedPs.add(child);
        if (settled) return;
        settled = true;
        reject(new Error(`ps ${args.join(" ")} did not exit within ${String(PROCESS_TABLE_KILL_GRACE_MS)} ms of SIGKILL`));
      }, PROCESS_TABLE_KILL_GRACE_MS);
    };
    // A bound that ran out kills only if it is still the current one when the deferred check runs: output read in between re-armed it.
    const armQuiet = (): void => {
      const mine = setTimeout(() => setImmediate(() => {
        if (!settled && quiet === mine) killHard();
      }), quietMs);
      quiet = mine;
    };
    armQuiet();
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(quiet);
      killHard();
      reject(err);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      // Each chunk starts the bound again (workspaces-bvrf): quiet time is measured from the last output, never more than one bound.
      clearTimeout(quiet);
      armQuiet();
      bytes += chunk.length;
      if (bytes > maxBytes) fail(new ProcessTableTooLargeError(opts.operation ?? "process table read", maxBytes));
      else chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 4096) stderr += chunk.toString("utf8"); });
    child.on("error", fail);
    child.on("close", (code, signal) => {
      clearTimeout(grace);
      unreapedPs.delete(child);
      if (settled) return;
      settled = true;
      clearTimeout(quiet);
      if (code === 0) resolve(Buffer.concat(chunks).toString("utf8"));
      else reject(new Error(`ps ${args.join(" ")} ${typeof code === "number" ? `exited ${String(code)}` : typeof signal === "string" ? `was killed (${signal})` : "ended without a reported exit status or signal"}${stderr.trim() ? `: ${stderr.trim()}` : ""}`));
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
  if (format === "argv" || format === "foreground-groups") return readProcessTable(NATIVE_INBOX_ARGS[format], { operation: format });
  return readProcessTable(["-Ao", SNAPSHOT_COLUMNS[format]], { env: { ...process.env, LC_ALL: "C" }, operation: format });
}

/** Decode the host's C-locale lineage listing at the OS boundary. */
export function parseProcessLineage(raw: string): import("../domain/process-table.js").ProcessLineageRow[] {
  return raw.split("\n").slice(1).flatMap((line) => {
    const match = /^(\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(.+?)\s+(\w{3}\s+\w{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/.exec(line.trim());
    const executableName = match?.[5];
    const startedAt = match?.[6] === undefined ? null : parsePsLstart(match[6]);
    const command = match?.[7];
    // A row whose start ps printed in a form that names no instant is left out (workspaces-43k2.99): the port carries instants only.
    return match && executableName !== undefined && startedAt !== null && command !== undefined
      ? [{ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), tpgid: Number(match[4]), executableName, startedAt, command }]
      : [];
  });
}

export function parseProcessStartTimes(raw: string): import("../domain/process-table.js").ProcessStartTimeRow[] {
  return raw.split("\n").slice(1).map((line) => line.trim()).filter(Boolean).flatMap((line) => {
    const match = /^(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/.exec(line);
    const startedAt = match?.[3] === undefined ? null : parsePsLstart(match[3]);
    return match && startedAt !== null ? [{ pid: Number(match[1]), ppid: Number(match[2]), startedAt, command: match[4] ?? "" }] : [];
  });
}

export function parseProcessArgv(raw: string): import("../domain/process-table.js").ProcessArgvRow[] {
  const rows: import("../domain/process-table.js").ProcessArgvRow[] = [];
  for (const line of raw.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(line);
    if (match) {
      const args = match[3];
      if (args === undefined) throw new Error("unreachable: process argv regex match missing args group");
      rows.push({ pid: Number(match[1]), ppid: Number(match[2]), args });
    }
  }
  return rows;
}

export function parseForegroundGroup(ps: string, pgid: number): import("../domain/process-table.js").ForegroundGroupProgram[] {
  const out: import("../domain/process-table.js").ForegroundGroupProgram[] = [];
  for (const line of ps.split("\n")) {
    const m = /^\s*(\d+)\s+(-?\d+)\s+(.*)$/.exec(line);
    if (!m || Number(m[1]) !== pgid || Number(m[2]) !== pgid) continue;
    const rest = m[3];
    if (rest === undefined) throw new Error("unreachable: foreground group regex match missing command group");
    const [name = "", argv0 = ""] = commandHead(rest.trimStart()).split(/\s+/, 2);
    out.push({ name, argv0: argv0 === "" ? name : argv0 });
  }
  return out;
}

/** The host's process table. Every snapshot goes through one ProcessTableScanGate, held by this table and by nothing else (no module state): build ONE
 *  per host, in the composition root, and hand it to every reader (workspaces-dd32: readers that each spawned their own `ps` piled up under load). */
export function createNodeProcessTable(options: NodeProcessTableOptions = {}): ProcessTable {
  const platform = options.platform ?? process.platform;
  const darwinIo = options.darwin ?? nodeDarwinProcessFactsIo();
  const readProcEnviron = options.readProcEnviron ?? readLinuxProcEnviron;
  const gate = new ProcessTableScanGate();
  return {
    listLineage: async () => parseProcessLineage(await gate.read("lineage", () => scanOf("lineage"))),
    listStartTimes: async () => parseProcessStartTimes(await gate.read("start-times", () => scanOf("start-times"))),
    listMemoryWatch: async () => parseMemoryWatchProcessTable(await gate.read("memory-watch", () => scanOf("memory-watch"))),
    listArgv: async () => parseProcessArgv(await gate.read("argv", () => scanOf("argv"))),
    listForegroundGroups: async (pgid) => parseForegroundGroup(await gate.read("foreground-groups", () => scanOf("foreground-groups")), pgid),
    homeOf: async (pid) => (await readCodexEnvironment(pid, platform, darwinIo, readProcEnviron))?.HOME,
    codexEnvironmentOf: (pid) => readCodexEnvironment(pid, platform, darwinIo, readProcEnviron),
    executablePathsOf: (pids) => readNativeExecutablePaths([...pids]),
  };
}

const PS_HEADER_RE = /\bPID\b.*\bPPID\b.*\bUID\b.*\bRSS\b/i;
const PS_HEADER_TRAILING_COL_RE = /\bSTARTED\s+\S/i;
const PS_LSTART_FRAGMENT_RE = /\b[A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4}\b/;
// Signed UID (`-?\d+`) handles macOS negative uid_t formatting (e.g. `nobody` = -2) (workspaces-x7u4).
const PS_MEMORY_WATCH_ROW_RE =
  /^(\d+)\s+(\d+)\s+(-?\d+)\s+(\d+)\s+(.+?)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})$/;
// Matches a row carrying trailing argv tokens after lstart (e.g. `... <lstart> /usr/bin/node --secret=x`).
const PS_TRAILING_ARGV_ROW_RE =
  /^\d+\s+\d+\s+-?\d+\s+\d+\s+.+?\s+[A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4}\s+\S/;
const MAX_SKIPPED_ROW_REASONS = 5;

/** Parse `ps -Ao pid,ppid,uid,rss,ucomm,lstart` (C locale; no argv/command column).
 *  Accepts signed UIDs (e.g. macOS nobody=-2). Argv-bearing output (trailing tokens after lstart,
 *  an lstart-shaped date inside ucomm from date-ending argv, or a trailing header column after STARTED)
 *  ALWAYS fails the entire snapshot closed so argv secrets can never reach watch.jsonl. Plainly
 *  unparseable rows are skipped and counted in `skippedRows` / redacted `skippedReasons` (never raw text)
 *  so one bad row does not hide the table; kill authority checks `skippedRows === 0` and stays fail-closed
 *  on partial tables. Empty output, missing header, zero rows, or all-bad snapshots still fail closed. */
export function parseMemoryWatchProcessTable(raw: string): ProcessTableParseResult {
  const lines = raw.split(/\r?\n/);
  const firstNonEmptyIdx = lines.findIndex((line) => line.trim().length > 0);
  if (firstNonEmptyIdx === -1) {
    return { ok: false, reason: "empty_output" };
  }
  const header = lines[firstNonEmptyIdx];
  if (header === undefined || !PS_HEADER_RE.test(header)) {
    return { ok: false, reason: "invalid_header" };
  }
  const rows: ProcessMemoryRow[] = [];
  let skippedRows = 0;
  const skippedReasons: string[] = [];
  const recordSkipped = (reason: string): void => {
    skippedRows += 1;
    if (skippedReasons.length < MAX_SKIPPED_ROW_REASONS) {
      skippedReasons.push(reason);
    }
  };
  for (let i = firstNonEmptyIdx + 1; i < lines.length; i += 1) {
    const rawLine = lines[i];
    if (rawLine === undefined) continue;
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    const match = PS_MEMORY_WATCH_ROW_RE.exec(trimmed);
    const rawUcomm = match?.[5];
    const rawStartedAt = match?.[6];
    if (!match || rawUcomm === undefined || rawStartedAt === undefined) {
      if (PS_TRAILING_ARGV_ROW_RE.test(trimmed)) {
        return { ok: false, reason: `malformed_row_at_line_${String(i + 1)}` };
      }
      recordSkipped(`malformed_row_at_line_${String(i + 1)}`);
      continue;
    }
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const rawUid = Number(match[3]);
    const uid = rawUid === 0 ? 0 : rawUid;
    const rssKiB = Number(match[4]);
    const ucomm = rawUcomm.trim();
    const startedAt = parsePsLstart(rawStartedAt);
    // F1 (workspaces-x7u4): if lazy ucomm swallowed an earlier lstart + argv up to a trailing date token,
    // fail the ENTIRE snapshot closed so argv secrets can never be logged.
    if (PS_LSTART_FRAGMENT_RE.test(ucomm)) {
      return { ok: false, reason: `malformed_row_at_line_${String(i + 1)}` };
    }
    if (
      !Number.isSafeInteger(pid) || pid <= 0
      || !Number.isSafeInteger(ppid) || ppid < 0
      || !Number.isSafeInteger(uid)
      || !Number.isSafeInteger(rssKiB) || rssKiB < 0
      || ucomm.length === 0
      || startedAt === null
    ) {
      recordSkipped(`invalid_fields_at_line_${String(i + 1)}`);
      continue;
    }
    rows.push({
      pid,
      ppid,
      uid,
      rssBytes: rssKiB * 1024,
      ucomm,
      startedAt,
    });
  }
  if (PS_HEADER_TRAILING_COL_RE.test(header)) {
    return { ok: false, reason: "unexpected_trailing_column_in_header" };
  }
  if (rows.length === 0) {
    const firstSkippedReason = skippedReasons[0];
    if (firstSkippedReason !== undefined) {
      return { ok: false, reason: firstSkippedReason };
    }
    return { ok: false, reason: "zero_process_rows" };
  }
  return { ok: true, rows, skippedRows, skippedReasons };
}
