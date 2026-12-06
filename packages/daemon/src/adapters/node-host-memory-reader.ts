// workspaces-goc1 U1: OS adapter for HostMemoryReader (domain/host-memory-watch.ts).
// Linux reads /proc/meminfo (+ optional /proc/pressure/memory).
// macOS runs /usr/sbin/sysctl and /usr/bin/memory_pressure with fixed SYSTEM_PATH, LC_ALL=C, and 5s SIGKILL timeout.
// Strictly fails closed on any command failure or unparseable output — never fabricates 0% or healthy numbers.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import {
  parseDarwinMemoryPressure,
  parseDarwinPressureLevel,
  parseDarwinSwapUsage,
  parseLinuxMeminfo,
  parseLinuxMemoryPressure,
  type HostMemoryObservation,
  type HostMemoryReader,
} from "../domain/host-memory-watch.js";

const SYSTEM_PATH = "/usr/sbin:/usr/bin:/sbin:/bin";
const PROBE_TIMEOUT_MS = 5_000;
const PROBE_MAX_BYTES = 1024 * 1024;
const PROBE_EXEC_OPTS = {
  encoding: "utf8" as const,
  timeout: PROBE_TIMEOUT_MS,
  maxBuffer: PROBE_MAX_BYTES,
  killSignal: "SIGKILL" as const,
  env: { PATH: SYSTEM_PATH, LC_ALL: "C" },
};

export interface HostMemoryReaderSystemDeps {
  readonly platform?: NodeJS.Platform;
  readonly readTextFile?: (filePath: string) => Promise<string>;
  readonly runCommand?: (file: "/usr/sbin/sysctl" | "/usr/bin/memory_pressure", args: readonly string[]) => Promise<string>;
}

function defaultRunCommand(
  file: "/usr/sbin/sysctl" | "/usr/bin/memory_pressure",
  args: readonly string[],
): Promise<string> {
  if (file === "/usr/sbin/sysctl") {
    return new Promise((resolve, reject) => {
      execFile("/usr/sbin/sysctl", [...args], PROBE_EXEC_OPTS, (err, stdout) => {
        if (err) reject(new Error(err.message));
        else resolve(stdout);
      });
    });
  }
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/memory_pressure", [...args], PROBE_EXEC_OPTS, (err, stdout) => {
      if (err) reject(new Error(err.message));
      else resolve(stdout);
    });
  });
}

export function createNodeHostMemoryReader(deps: HostMemoryReaderSystemDeps = {}): HostMemoryReader {
  const platform = deps.platform ?? process.platform;
  const readTextFile = deps.readTextFile ?? ((p: string) => readFile(p, "utf8"));
  const runCommand = deps.runCommand ?? defaultRunCommand;

  return {
    async read(): Promise<HostMemoryObservation> {
      if (platform === "linux") {
        return readLinuxHostMemory(readTextFile);
      }
      if (platform === "darwin") {
        return readDarwinHostMemory(runCommand);
      }
      return {
        ok: false,
        platform,
        source: "unsupported-platform",
        reason: `unsupported_platform:${platform}`,
      };
    },
  };
}

async function readLinuxHostMemory(readTextFile: (filePath: string) => Promise<string>): Promise<HostMemoryObservation> {
  let meminfoRaw: string;
  try {
    meminfoRaw = await readTextFile("/proc/meminfo");
  } catch (err) {
    return {
      ok: false,
      platform: "linux",
      source: "/proc/meminfo",
      reason: `read_failed:${errorMessage(err)}`,
    };
  }
  const base = parseLinuxMeminfo(meminfoRaw);
  if (!base.ok) return base;
  let linuxPsi = null;
  try {
    const psiRaw = await readTextFile("/proc/pressure/memory");
    linuxPsi = parseLinuxMemoryPressure(psiRaw);
  } catch {
    // Kernel PSI may be absent or disabled; keep honest null without failing the meminfo observation.
  }
  return { ...base, linuxPsi };
}

async function readDarwinHostMemory(
  runCommand: (file: "/usr/sbin/sysctl" | "/usr/bin/memory_pressure", args: readonly string[]) => Promise<string>,
): Promise<HostMemoryObservation> {
  let swapRaw: string;
  try {
    swapRaw = await runCommand("/usr/sbin/sysctl", ["-n", "vm.swapusage"]);
  } catch (err) {
    return {
      ok: false,
      platform: "darwin",
      source: "sysctl:vm.swapusage",
      reason: `probe_failed:${errorMessage(err)}`,
    };
  }
  const parsedSwap = parseDarwinSwapUsage(swapRaw);
  if (!parsedSwap.ok) {
    return {
      ok: false,
      platform: "darwin",
      source: "sysctl:vm.swapusage",
      reason: parsedSwap.reason,
    };
  }

  let pressureRaw: string;
  try {
    pressureRaw = await runCommand("/usr/bin/memory_pressure", ["-Q"]);
  } catch (err) {
    return {
      ok: false,
      platform: "darwin",
      source: "memory_pressure:-Q",
      reason: `probe_failed:${errorMessage(err)}`,
    };
  }
  const parsedPressure = parseDarwinMemoryPressure(pressureRaw);
  if (!parsedPressure.ok) {
    return {
      ok: false,
      platform: "darwin",
      source: "memory_pressure:-Q",
      reason: parsedPressure.reason,
    };
  }

  let memTotalBytes: number | null = null;
  try {
    const memsizeRaw = await runCommand("/usr/sbin/sysctl", ["-n", "hw.memsize"]);
    const parsedMem = Number(memsizeRaw.trim());
    if (Number.isSafeInteger(parsedMem) && parsedMem > 0) memTotalBytes = parsedMem;
  } catch {
    memTotalBytes = null;
  }

  let memoryPressureLevel: string | null = null;
  try {
    const levelRaw = await runCommand("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"]);
    memoryPressureLevel = parseDarwinPressureLevel(levelRaw);
  } catch {
    // Keep honest null when pressure level sysctl is unavailable.
  }

  const memAvailableBytes = memTotalBytes !== null
    ? Math.round((memTotalBytes * parsedPressure.freePct) / 100)
    : null;

  return {
    ok: true,
    platform: "darwin",
    source: "darwin:sysctl+memory_pressure",
    swapConfigured: parsedSwap.swap.swapConfigured,
    swapTotalBytes: parsedSwap.swap.swapTotalBytes,
    swapUsedBytes: parsedSwap.swap.swapUsedBytes,
    swapFreeBytes: parsedSwap.swap.swapFreeBytes,
    swapUsedPct: parsedSwap.swap.swapUsedPct,
    memTotalBytes,
    memAvailableBytes,
    freePct: parsedPressure.freePct,
    memoryPressureLevel,
    memoryPressureFreePct: parsedPressure.freePct,
    linuxPsi: null,
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
