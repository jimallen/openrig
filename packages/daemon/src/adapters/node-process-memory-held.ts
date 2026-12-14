// workspaces-goc1 U1: OS adapter for ProcessMemoryHeldReader (domain/host-memory-watch.ts).
// - Linux: reads /proc/<pid>/status and returns VmRSS + VmSwap (metric: "vm_rss_plus_swap").
// - macOS: calls proc_pid_rusage(pid, RUSAGE_INFO_V2, buf) via JXA and decodes ri_phys_footprint
//   (byte offset 72 of XNU struct rusage_info_v2 in <bsd/sys/resource.h>) via Node Buffer.readBigUInt64LE,
//   returning max(rssBytes, physFootprintBytes) with exact metric ("phys_footprint" or "rss").
// Queried ONLY for the small targeted set (top-5 RSS + rule (a)/(b) candidates). Unavailable/exited PIDs are omitted.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import {
  parseLinuxProcessStatusMemory,
  type ProcessMemoryHeldReader,
  type ProcessMemoryHeldSample,
  type ProcessMemoryRow,
} from "../domain/host-memory-watch.js";

const SYSTEM_PATH = "/usr/sbin:/usr/bin:/sbin:/bin";
const MAX_TARGET_PIDS = 64;
const DARWIN_RUSAGE_TIMEOUT_MS = 3_000;
const RUSAGE_INFO_V2_SIZE = 160;
const RI_PHYS_FOOTPRINT_OFFSET = 72;

// RUSAGE_INFO_V2 = 2. Returns base64 of the raw struct bytes so Node decodes the 64-bit uint without JXA float loss.
const MAC_RUSAGE_SCRIPT = `ObjC.import("Foundation");
ObjC.bindFunction("proc_pid_rusage", ["int", ["int", "int", "void *"]]);
function run(argv) {
  return JSON.stringify(argv.map(function(value) {
    var pid = Number(value);
    var buffer = $.NSMutableData.dataWithLength(512);
    var rc = $.proc_pid_rusage(pid, 2, buffer.mutableBytes);
    if (rc !== 0) return [pid, null];
    var b64 = ObjC.unwrap(buffer.base64EncodedStringWithOptions(0));
    return [pid, b64];
  }));
}`;

export interface ProcessMemoryHeldSystemDeps {
  readonly platform?: NodeJS.Platform;
  readonly readProcStatus?: (pid: number) => Promise<string>;
  readonly runDarwinRusage?: (pids: readonly number[]) => Promise<string>;
}

function defaultRunDarwinRusage(pids: readonly number[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", MAC_RUSAGE_SCRIPT, ...pids.map(String)],
      {
        encoding: "utf8",
        timeout: DARWIN_RUSAGE_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        killSignal: "SIGKILL",
        env: { PATH: SYSTEM_PATH, LC_ALL: "C" },
      },
      (err, stdout) => {
        if (err) reject(new Error(err.message));
        else resolve(stdout);
      },
    );
  });
}

/** Decode `ri_phys_footprint` (uint64 LE at offset 72) from base64-encoded `rusage_info_v2` bytes. */
export function decodeDarwinPhysFootprintBase64(b64: string): number | null {
  try {
    const buf = Buffer.from(b64, "base64");
    if (buf.length < RUSAGE_INFO_V2_SIZE) return null;
    const raw = buf.readBigUInt64LE(RI_PHYS_FOOTPRINT_OFFSET);
    if (raw > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(raw);
  } catch {
    return null;
  }
}

export function createNodeProcessMemoryHeldReader(deps: ProcessMemoryHeldSystemDeps = {}): ProcessMemoryHeldReader {
  const platform = deps.platform ?? process.platform;
  const readProcStatus = deps.readProcStatus ?? ((pid: number) => readFile(`/proc/${String(pid)}/status`, "utf8"));
  const runDarwinRusage = deps.runDarwinRusage ?? defaultRunDarwinRusage;

  return {
    async readForPids(rows: readonly ProcessMemoryRow[]): Promise<ReadonlyMap<number, ProcessMemoryHeldSample>> {
      const result: Map<number, ProcessMemoryHeldSample> = new Map();
      const validRows = rows
        .filter((row) => Number.isInteger(row.pid) && row.pid > 0 && row.pid <= 2147483647)
        .slice(0, MAX_TARGET_PIDS);
      if (validRows.length === 0) return result;

      if (platform === "linux") {
        await Promise.all(validRows.map(async (row) => {
          try {
            const raw = await readProcStatus(row.pid);
            const parsed = parseLinuxProcessStatusMemory(raw);
            if (!parsed) return;
            const totalHeld = parsed.vmRssBytes + parsed.vmSwapBytes;
            result.set(row.pid, {
              memoryHeldBytes: Math.max(row.rssBytes, totalHeld),
              metric: totalHeld >= row.rssBytes ? "vm_rss_plus_swap" : "rss",
              vmRssBytes: parsed.vmRssBytes,
              vmSwapBytes: parsed.vmSwapBytes,
            });
          } catch {
            // Exited or inaccessible PID: omit honestly; domain falls back to ps rssBytes.
          }
        }));
        return result;
      }

      if (platform === "darwin") {
        const rowByPid: Map<number, ProcessMemoryRow> = new Map();
        for (const row of validRows) rowByPid.set(row.pid, row);
        let parsedJson: unknown;
        try {
          const stdout = await runDarwinRusage([...rowByPid.keys()]);
          parsedJson = JSON.parse(stdout);
        } catch {
          return result;
        }
        if (!Array.isArray(parsedJson)) return result;
        for (const entry of parsedJson) {
          if (!Array.isArray(entry) || entry.length < 2) continue;
          const pid: unknown = entry[0];
          const b64: unknown = entry[1];
          if (typeof pid !== "number" || typeof b64 !== "string") continue;
          const row = rowByPid.get(pid);
          if (!row) continue;
          const physFootprint = decodeDarwinPhysFootprintBase64(b64);
          if (physFootprint === null) continue;
          const useFootprint = physFootprint >= row.rssBytes;
          result.set(pid, {
            memoryHeldBytes: useFootprint ? physFootprint : row.rssBytes,
            metric: useFootprint ? "phys_footprint" : "rss",
            physFootprintBytes: physFootprint,
          });
        }
        return result;
      }

      return result;
    },
  };
}
