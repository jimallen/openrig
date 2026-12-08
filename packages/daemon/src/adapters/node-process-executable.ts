// workspaces-pocg.3 step 4: the OS's own executable path for a process (the part of the ProcessTable port, domain/process-table.ts, that reads /proc on Linux and asks
// macOS's proc_pidpath through osascript). Moved here from domain/native-process-executable.ts unchanged.
import { execFile } from "node:child_process";
import { readlink } from "node:fs/promises";
import { promisify } from "node:util";
import { ProcessTableUnavailableError } from "../domain/process-table.js";

const execFileAsync = promisify(execFile);

// macOS has no /proc/<pid>/exe. JXA's built-in C bridge calls the same
// proc_pidpath API without a compiler, Python installation or native addon.
// One invocation covers the sample; argv contains numeric PIDs only.
const MAC_PROCESS_PATHS = `ObjC.import("Foundation");
ObjC.bindFunction("proc_pidpath", ["int", ["int", "void *", "uint32_t"]]);
function run(argv) {
  return JSON.stringify(argv.map(function(value) {
    var pid = Number(value);
    var buffer = $.NSMutableData.dataWithLength(4096);
    var size = $.proc_pidpath(pid, buffer.mutableBytes, 4096);
    return [pid, size > 0 ? ObjC.unwrap($.NSString.alloc.initWithDataEncoding(buffer, $.NSUTF8StringEncoding)).split("\\u0000")[0] : null];
  }));
}`;

/** Optional OS executable witnesses. Unavailable, exited and over-budget PIDs
 * have no witness; this never substitutes argv or a version string for a path.
 * workspaces-hjy1: a read that itself failed (osascript timed out under load, errored or printed something unparseable) is unknown,
 * never "no path for these pids": it rejects with ProcessTableUnavailableError, so a sweep reads its seats as unavailable that once
 * instead of recording process_identity_ambiguous. A pid the read could not say is still only left out. */
export async function readNativeExecutablePaths(requested: number[]): Promise<Map<number, string>> {
  const pids = [...new Set(requested.filter(pid => Number.isInteger(pid) && pid > 0 && pid <= 2147483647))].slice(0, 1024);
  const result = new Map<number, string>();
  if (pids.length === 0) return result;
  let entries: unknown;
  if (process.platform === "linux") {
    // Per pid: an exited or unreadable process has no witness; the read as a whole cannot fail.
    entries = await Promise.all(pids.map(async pid => [pid, await readlink(`/proc/${pid}/exe`).catch(() => null)]));
  } else if (process.platform === "darwin") {
    try {
      const { stdout } = await execFileAsync("/usr/bin/osascript", ["-l", "JavaScript", "-e", MAC_PROCESS_PATHS, ...pids.map(String)], {
        encoding: "utf-8", timeout: 2000, maxBuffer: 1024 * 1024,
      });
      entries = JSON.parse(stdout);
    } catch (error) {
      throw new ProcessTableUnavailableError("process-table.executable_paths", error);
    }
    if (!Array.isArray(entries)) throw new ProcessTableUnavailableError("process-table.executable_paths", new Error("osascript printed no list of paths"));
  } else return result;
  if (!Array.isArray(entries)) return result;
  const requestedPids = new Set(pids);
  const rows: unknown[] = entries;
  for (const entry of rows) {
    if (!Array.isArray(entry)) continue;
    const pid: unknown = entry[0];
    const path: unknown = entry[1];
    if (typeof pid !== "number" || !requestedPids.has(pid)) continue;
    if (typeof path === "string" && path.startsWith("/") && !path.includes("\0")
      && !path.split("/").some(part => part === "." || part === "..")) result.set(pid, path);
  }
  return result;
}
