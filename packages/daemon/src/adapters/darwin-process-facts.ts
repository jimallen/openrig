// workspaces-6a84 (replaces workspaces-dsco's ps -E parse): the macOS reader behind InPlaceRestartIo.readProcess, the port a keep-conversation
// restart reads a running Codex's working directory, Codex home and executable through. Linux answers from /proc (node-in-place-restart-io.ts);
// macOS has no /proc, so each fact comes from the kernel's own record of the process:
//   1. environment: sysctl([CTL_KERN=1, KERN_PROCARGS2=49, pid]) read through /usr/bin/osascript -l JavaScript (JXA's built-in ObjC bridge,
//      reusing node-process-executable.ts's proc_pidpath precedent — no shell, no compiler, no native build dependency). KERN_PROCARGS2 is the
//      kernel's exact NUL-separated exec-time argv+envp block, so values with spaces, mixed-case neighbors (__CFBundleIdentifier), or NAME=-shaped
//      words inside HOME/CODEX_HOME are read verbatim without ambiguity. For another uid's process, sysctl fails closed.
//   2. cwd: `lsof -a -p PID -d cwd -Fpn` run with PATH fixed to /usr/sbin:/usr/bin:/sbin:/bin (darwin-lsof-cwds.ts), reading libproc's vnode path.
//   3. executable: proc_pidpath, through readNativeExecutablePaths (osascript). Unread, it is null: it feeds only the nullable sameExecutable.
//   4. pid reuse bracket: proc_pidinfo(pid, PROC_PIDTBSDINFO=3) reads the process's kernel identity (pid, uid, microsecond start time) before and
//      after reading KERN_PROCARGS2, lsof, and proc_pidpath. Any mismatch or unreadable identity fails closed (null), so facts from a reused PID
//      or mixed across two processes are never returned.
//
// Security invariant: raw stdout and environment bytes are never logged and never rethrown in errors. API-key values are never retained or returned
// (only sorted non-empty variable names).
import { execFile } from "node:child_process";
import type { ProcessFacts } from "../domain/seat-restart-in-place.js";
import { parseLsofCwds, systemCommandRunner, type LsofCwdsIo } from "./darwin-lsof-cwds.js";
import { readNativeExecutablePaths } from "./node-process-executable.js";

/** The variables a keep-conversation restart reads (their values) and the API-key variables it names (never their values). */
const API_KEY_NAMES = ["OPENAI_API_KEY", "CODEX_API_KEY"] as const;
const MAX_PID = 2_147_483_647;
const OSASCRIPT_ENV = { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C" } as const;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

/** A bound for one probe: a hung osascript or lsof reads as unknown, never as a pending restart. */
export const DARWIN_PROBE_TIMEOUT_MS: number = 5_000;
/** Hard cap on KERN_PROCARGS2 binary size (macOS ARG_MAX is 1 MiB; 4 MiB accommodates any valid block while bounding memory). */
export const DARWIN_PROCARGS2_MAX_BYTES: number = 4 * 1024 * 1024;
/** Hard cap on argc in KERN_PROCARGS2 to bound parser work on malformed buffers. */
export const DARWIN_PROCARGS2_MAX_ARGC: number = 65_536;
/** Exact ABI size of macOS `struct proc_bsdinfo` (PROC_PIDTBSDINFO = 3, <sys/proc_info.h>). */
export const DARWIN_BSDINFO_BYTES: number = 136;

// JXA helper: sysctl([CTL_KERN=1, KERN_PROCARGS2=49, pid]). argv carries only the numeric PID string; the 12-byte little-endian MIB
// is packed inside JXA so no shell or untrusted input is ever interpolated. Retries once if the buffer grows between size probe and read.
const MAC_KERN_PROCARGS2 = `ObjC.import("Foundation");
ObjC.bindFunction("sysctl", ["int", ["void *", "uint32_t", "void *", "void *", "void *", "uint64_t"]]);
function encodeU32LE3(a, b, c) {
  var alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  var bytes = [
    a & 255, (a >>> 8) & 255, (a >>> 16) & 255, (a >>> 24) & 255,
    b & 255, (b >>> 8) & 255, (b >>> 16) & 255, (b >>> 24) & 255,
    c & 255, (c >>> 8) & 255, (c >>> 16) & 255, (c >>> 24) & 255
  ];
  var out = "";
  for (var i = 0; i < 12; i += 3) {
    var n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += alphabet[(n >>> 18) & 63] + alphabet[(n >>> 12) & 63] + alphabet[(n >>> 6) & 63] + alphabet[n & 63];
  }
  return out;
}
function run(argv) {
  var pid = Number(argv[0]);
  if (!Number.isInteger(pid) || pid <= 0 || pid > ${String(MAX_PID)}) return JSON.stringify({ ok: false });
  var rawMib = $.NSData.alloc.initWithBase64EncodedStringOptions(encodeU32LE3(1, 49, pid), 0);
  if (!rawMib || Number(rawMib.length) !== 12) return JSON.stringify({ ok: false });
  var mib = $.NSMutableData.dataWithData(rawMib);
  var maxBytes = ${String(DARWIN_PROCARGS2_MAX_BYTES)};
  for (var attempt = 0; attempt < 2; attempt++) {
    var sizeRef = Ref("uint64_t");
    if ($.sysctl(mib.mutableBytes, 3, null, sizeRef, null, 0) !== 0) return JSON.stringify({ ok: false });
    var size = Number(sizeRef[0]);
    if (!Number.isInteger(size) || size < 4 || size > maxBytes) return JSON.stringify({ ok: false });
    var buf = $.NSMutableData.dataWithLength(size);
    var outSizeRef = Ref("uint64_t");
    outSizeRef[0] = size;
    if ($.sysctl(mib.mutableBytes, 3, buf.mutableBytes, outSizeRef, null, 0) === 0) {
      var actual = Number(outSizeRef[0]);
      if (!Number.isInteger(actual) || actual < 4 || actual > size) return JSON.stringify({ ok: false });
      var slice = actual === size ? buf : buf.subdataWithRange($.NSMakeRange(0, actual));
      return JSON.stringify({ ok: true, pid: pid, bytes: ObjC.unwrap(slice.base64EncodedStringWithOptions(0)) });
    }
  }
  return JSON.stringify({ ok: false });
}`;

// JXA helper: proc_pidinfo(pid, PROC_PIDTBSDINFO=3, 0, buf, 136). Returns the raw 136-byte struct so Node can extract the kernel's
// exact pid, uid, and microsecond start timestamp (pbi_start_tvsec / pbi_start_tvusec) for PID-reuse detection.
const MAC_PROCESS_IDENTITY = `ObjC.import("Foundation");
ObjC.bindFunction("proc_pidinfo", ["int", ["int", "int", "uint64_t", "void *", "int"]]);
function run(argv) {
  var pid = Number(argv[0]);
  if (!Number.isInteger(pid) || pid <= 0 || pid > ${String(MAX_PID)}) return JSON.stringify({ ok: false });
  var buf = $.NSMutableData.dataWithLength(${String(DARWIN_BSDINFO_BYTES)});
  var n = $.proc_pidinfo(pid, 3, 0, buf.mutableBytes, ${String(DARWIN_BSDINFO_BYTES)});
  if (n !== ${String(DARWIN_BSDINFO_BYTES)}) return JSON.stringify({ ok: false });
  return JSON.stringify({ ok: true, pid: pid, bytes: ObjC.unwrap(buf.base64EncodedStringWithOptions(0)) });
}`;

export interface DarwinOsascriptRunOptions {
  encoding: "utf8";
  timeout: number;
  maxBuffer: number;
  killSignal: "SIGKILL";
  env: Readonly<Record<string, string>>;
}

export type DarwinOsascriptRunner = (
  args: readonly string[],
  options: DarwinOsascriptRunOptions,
) => Promise<{ stdout: string }>;

const defaultOsascriptRunner: DarwinOsascriptRunner = (args, options) =>
  new Promise((resolve, reject) => {
    execFile("/usr/bin/osascript", [...args], options, (error, stdout) => {
      if (error) reject(new Error("osascript failed"));
      else resolve({ stdout });
    });
  });

export interface DarwinProcessFactsIo {
  run: LsofCwdsIo["run"];
  /** Raw sysctl KERN_PROCARGS2 bytes for one pid, or null when unreadable. */
  procArgs2(pid: number): Promise<Buffer | null>;
  /** Kernel identity token for one pid (pid + uid + microsecond start time from proc_pidinfo PROC_PIDTBSDINFO), or null when unreadable. */
  processIdentity(pid: number): Promise<string | null>;
  /** proc_pidpath for one pid, or null when it could not be read. */
  executablePath(pid: number): Promise<string | null>;
}

/** Decode `{ ok: true, pid, bytes }` JSON emitted by our JXA shims. Never logs or throws on malformed output. */
export function decodeDarwinOsascriptBytes(
  stdout: string,
  expectedPid: number,
  maxBytes: number = DARWIN_PROCARGS2_MAX_BYTES,
): Buffer | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as { ok?: unknown; pid?: unknown; bytes?: unknown };
  if (record.ok !== true || record.pid !== expectedPid || typeof record.bytes !== "string") return null;
  if (record.bytes.length === 0 || record.bytes.length % 4 !== 0 || !BASE64_PATTERN.test(record.bytes)) return null;
  const buf = Buffer.from(record.bytes, "base64");
  if (buf.length === 0 || buf.length > maxBytes) return null;
  return buf;
}

/** Parse a 136-byte macOS `struct proc_bsdinfo` into an immutable per-process identity token (`pid:uid:startSec:startUsec`), or null. */
export function parseProcBsdIdentity(raw: Buffer, expectedPid: number): string | null {
  if (raw.length !== DARWIN_BSDINFO_BYTES) return null;
  const pbiPid = raw.readUInt32LE(12);
  if (pbiPid !== expectedPid) return null;
  const pbiUid = raw.readUInt32LE(20);
  const startSec = raw.readBigUInt64LE(120);
  const startUsec = raw.readBigUInt64LE(128);
  if (startSec === 0n || startUsec >= 1_000_000n) return null;
  return `${String(pbiPid)}:${String(pbiUid)}:${String(startSec)}:${String(startUsec)}`;
}

/**
 * Parse raw XNU `sysctl KERN_PROCARGS2` bytes into `{ env, apiKeyEnvNames }`, or null when malformed, truncated, or ambiguous.
 *
 * Exact XNU KERN_PROCARGS2 layout:
 *   [0..3]    int32LE argc (1 <= argc <= DARWIN_PROCARGS2_MAX_ARGC)
 *   [4..]     non-empty NUL-terminated exec_path
 *   [...]     1+ alignment NUL bytes before argv[0]
 *   [...]     exact count `argc` of NUL-terminated argv[0..argc-1] strings (empty argv[i] consumes its single NUL)
 *   [...]     0+ NUL-terminated envp[] strings (`NAME=value`), terminated by an empty string (`0x00`) before XNU's `apple[]` strings
 */
export function parseKernProcArgs2(raw: Buffer): Pick<ProcessFacts, "env" | "apiKeyEnvNames"> | null {
  if (raw.length < 4 || raw.length > DARWIN_PROCARGS2_MAX_BYTES) return null;
  const argc = raw.readInt32LE(0);
  if (argc < 1 || argc > DARWIN_PROCARGS2_MAX_ARGC) return null;
  let pos = 4;
  const execEnd = raw.indexOf(0, pos);
  if (execEnd === -1 || execEnd === pos) return null;
  pos = execEnd + 1;
  while (pos < raw.length && raw[pos] === 0) pos += 1;
  if (pos >= raw.length) return null;
  for (let i = 0; i < argc; i += 1) {
    if (pos >= raw.length) return null;
    const argEnd = raw.indexOf(0, pos);
    if (argEnd === -1) return null;
    pos = argEnd + 1;
  }
  const names: Set<string> = new Set();
  const env: ProcessFacts["env"] = {};
  const apiKeyEnvNames: string[] = [];
  while (pos < raw.length && raw[pos] !== 0) {
    const entryEnd = raw.indexOf(0, pos);
    if (entryEnd === -1) return null;
    const entry = raw.subarray(pos, entryEnd).toString("utf8");
    const eq = entry.indexOf("=");
    if (eq <= 0) return null;
    const name = entry.slice(0, eq);
    if (names.has(name)) return null;
    names.add(name);
    const value = entry.slice(eq + 1);
    if (name === "CODEX_HOME" || name === "HOME") env[name] = value;
    else if ((API_KEY_NAMES as readonly string[]).includes(name) && value !== "") apiKeyEnvNames.push(name);
    pos = entryEnd + 1;
  }
  // Require the explicit NUL terminator after envp[] (before apple[]) so truncation right after argv or mid-envp fails closed.
  if (pos >= raw.length) return null;
  return { env, apiKeyEnvNames: apiKeyEnvNames.sort() };
}

export const nodeDarwinProcessFactsIo = (
  execOsascript: DarwinOsascriptRunner = defaultOsascriptRunner,
): DarwinProcessFactsIo => ({
  run: systemCommandRunner(undefined, DARWIN_PROBE_TIMEOUT_MS),
  procArgs2: async (pid) => {
    try {
      const { stdout } = await execOsascript(["-l", "JavaScript", "-e", MAC_KERN_PROCARGS2, String(pid)], {
        encoding: "utf8",
        timeout: DARWIN_PROBE_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        killSignal: "SIGKILL",
        env: OSASCRIPT_ENV,
      });
      return decodeDarwinOsascriptBytes(stdout, pid, DARWIN_PROCARGS2_MAX_BYTES);
    } catch {
      // Never log or rethrow execFile errors: Node attaches raw stdout (containing env bytes) onto the error object.
      return null;
    }
  },
  processIdentity: async (pid) => {
    try {
      const { stdout } = await execOsascript(["-l", "JavaScript", "-e", MAC_PROCESS_IDENTITY, String(pid)], {
        encoding: "utf8",
        timeout: DARWIN_PROBE_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
        killSignal: "SIGKILL",
        env: OSASCRIPT_ENV,
      });
      const raw = decodeDarwinOsascriptBytes(stdout, pid, DARWIN_BSDINFO_BYTES);
      return raw ? parseProcBsdIdentity(raw, pid) : null;
    } catch {
      return null;
    }
  },
  executablePath: async (pid) => {
    try {
      return (await readNativeExecutablePaths([pid])).get(pid) ?? null;
    } catch {
      return null;
    }
  },
});

/** The cwd lsof names for exactly this pid, or null. */
async function lsofCwd(io: DarwinProcessFactsIo, pid: number): Promise<string | null> {
  const run = await io.run("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fpn"]);
  if (run.error !== null || run.code !== 0) return null;
  const parsed = parseLsofCwds(run.stdout);
  if (!parsed.ok || parsed.records.length !== 1) return null;
  const [record] = parsed.records;
  if (!record) return null;
  return record.pid === String(pid) ? record.cwd : null;
}

/** One process's NUL-separated environment on macOS (KERN_PROCARGS2 + PROC_PIDTBSDINFO PID-reuse bracket), or null. */
export async function readDarwinProcessEnv(
  pid: number,
  io: DarwinProcessFactsIo = nodeDarwinProcessFactsIo(),
): Promise<Pick<ProcessFacts, "env" | "apiKeyEnvNames"> | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_PID) return null;
  const before = await io.processIdentity(pid);
  if (before === null) return null;
  const raw = await io.procArgs2(pid);
  if (raw === null) return null;
  const environment = parseKernProcArgs2(raw);
  if (!environment) return null;
  const after = await io.processIdentity(pid);
  if (after === null || after !== before) return null;
  return environment;
}

/** One process's facts on macOS, or null when its identity, KERN_PROCARGS2 environment, or cwd could not be read unambiguously. */
export async function readDarwinProcessFacts(
  pid: number,
  io: DarwinProcessFactsIo = nodeDarwinProcessFactsIo(),
): Promise<ProcessFacts | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_PID) return null;
  const before = await io.processIdentity(pid);
  if (before === null) return null;
  const raw = await io.procArgs2(pid);
  if (raw === null) return null;
  const environment = parseKernProcArgs2(raw);
  if (!environment) return null;
  const cwd = await lsofCwd(io, pid);
  if (cwd === null) return null;
  const exe = await io.executablePath(pid);
  const after = await io.processIdentity(pid);
  if (after === null || after !== before) return null;
  return { cwd, exe, ...environment };
}
