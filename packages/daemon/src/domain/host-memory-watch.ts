// workspaces-goc1 U1: Kernel host memory/swap watch (observation, attribution, logging, and alerting;
// ZERO kill authority in U1 — kill authority lives in U2, lane=irreversible).
// Pure domain core: zero OS, filesystem, child_process, or database imports. Every external fact arrives
// through an outbound port declared below. Fail closed on unreadable or unparseable host/process output.
import type { RigId } from "./rig-id.js";
import type { HostMemoryKillMode, KillExecutionRecord, KillRefusalRecord } from "./host-memory-kill.js";
import { parsePsLstartMs } from "./process-start-clock.js";
import type { ProcessCwds } from "./worktree-sweep.js";
import { escapeSweepField } from "./worktree-sweep.js";
import { surelyWithin } from "./worktree/ports.js";

export const HOST_MEMORY_WATCH_SOURCE = "daemon@kernel";
export const HOST_MEMORY_WATCH_HUMAN = "human@kernel";
export const HOST_MEMORY_WATCH_TAG = "host-memory-watch";
export const HOST_MEMORY_WATCH_INTERVAL_MS: number = 60 * 60_000;
export const SWAP_ALERT_THRESHOLD_PCT = 80;
export const FREE_MEMORY_ALERT_THRESHOLD_PCT = 20;
export const ORPHAN_MIN_AGE_MS: number = 10 * 60_000;
export const RUNAWAY_HELPER_MIN_BYTES: number = 16 * 1024 * 1024 * 1024;
export const ALERT_REMINDER_INTERVAL_MS: number = 6 * 60 * 60_000;
export const SWAP_WORSEN_DELTA_PCT = 10;
export const FREE_WORSEN_DELTA_PCT = 5;
/** workspaces-alskr: swap use alone is not memory pressure (a host parks cold pages in swap with RAM to spare). Swap over
 *  SWAP_ALERT_THRESHOLD_PCT alerts only when one of these corroborates it: available RAM at or below this share of total, */
export const SWAP_PRESSURE_AVAILABLE_PCT = 25;
/** ... or Linux PSI `some avg60` (share of time some task stalled on memory) at or above this, ... */
export const SWAP_PRESSURE_PSI_SOME_AVG60 = 10;
/** ... or a macOS kernel memory pressure level in this set. */
export const SWAP_PRESSURE_DARWIN_LEVELS: ReadonlySet<string> = new Set(["warn", "critical"]);

/** Rule (a) executables (Jim's spec): strictly ppid === 1 and older than 10 min. */
export const ORPHAN_WATCH_EXECUTABLES: ReadonlySet<string> = new Set([
  "swift-test",
  "swift-build",
  "swift-frontend",
  "swiftpm-testing-helper",
]);

/** Rule (b) executables (Jim's spec): any helper above 16 GiB memory held. */
export const RUNAWAY_HELPER_EXECUTABLES: ReadonlySet<string> = new Set([
  "swiftpm-testing-helper",
  "xctest",
]);

export type HostMemoryWatchTrigger = "load" | "hourly";
export type MemoryHeldMetric = "rss" | "phys_footprint" | "vm_rss_plus_swap";
export type AttributionBasis = "pane_lineage" | "seat_cwd" | "worktree_owner" | "rig_repo" | "unowned";
export type HostMemoryAlertKind = "swap_high" | "free_low" | "probe_unavailable" | "kill" | "kill_refused";

export interface ProcessMemoryRow {
  readonly pid: number;
  readonly ppid: number;
  readonly uid: number;
  readonly rssBytes: number;
  readonly ucomm: string;
  readonly startedAt: string;
  readonly executablePath?: string | undefined;
}

export type ProcessTableParseResult =
  | {
      readonly ok: true;
      readonly rows: readonly ProcessMemoryRow[];
      readonly skippedRows: number;
      readonly skippedReasons: readonly string[];
    }
  | { readonly ok: false; readonly reason: string };

export interface LinuxPsiMetric {
  readonly avg10: number;
  readonly avg60: number;
  readonly avg300: number;
}

export interface LinuxPsiObservation {
  readonly some: LinuxPsiMetric;
  readonly full: LinuxPsiMetric | null;
}

export interface HostMemoryObservationOk {
  readonly ok: true;
  readonly platform: string;
  readonly source: string;
  readonly swapConfigured: boolean;
  readonly swapTotalBytes: number;
  readonly swapUsedBytes: number;
  readonly swapFreeBytes: number;
  readonly swapUsedPct: number;
  readonly memTotalBytes: number | null;
  readonly memAvailableBytes: number | null;
  readonly freePct: number;
  readonly memoryPressureLevel: string | null;
  readonly memoryPressureFreePct: number | null;
  readonly linuxPsi: LinuxPsiObservation | null;
}

export interface HostMemoryObservationError {
  readonly ok: false;
  readonly platform: string;
  readonly source: string;
  readonly reason: string;
}

export type HostMemoryObservation = HostMemoryObservationOk | HostMemoryObservationError;

export interface ProcessMemoryHeldSample {
  readonly memoryHeldBytes: number;
  readonly metric: MemoryHeldMetric;
  readonly physFootprintBytes?: number;
  readonly vmRssBytes?: number;
  readonly vmSwapBytes?: number;
}

export interface SeatOwnerRecord {
  readonly rigId: RigId;
  readonly rigName: string;
  readonly seat: string;
  readonly cwd: string | null;
  readonly panePid: number | null;
}

export interface WorktreeOwnerRecord {
  readonly path: string;
  readonly rigId: RigId;
  readonly rigName: string;
  readonly seat: string | null;
}

export interface RigRepoRootRecord {
  readonly rigId: RigId;
  readonly rigName: string;
  readonly repoRoot: string;
}

export interface AttributionContext {
  readonly seats: readonly SeatOwnerRecord[];
  readonly worktrees: readonly WorktreeOwnerRecord[];
  readonly repoRoots: readonly RigRepoRootRecord[];
  readonly cwdsByPid: ReadonlyMap<number, string>;
  readonly rowsByPid: ReadonlyMap<number, ProcessMemoryRow>;
}

export interface ProcessOwnerAttribution {
  readonly rigId: RigId | null;
  readonly rigName: string | null;
  readonly seat: string | null;
  readonly basis: AttributionBasis;
}

export interface ObservedProcessSummary {
  readonly pid: number;
  readonly ppid: number;
  readonly uid: number;
  readonly ucomm: string;
  readonly executablePath: string | null;
  readonly rssBytes: number;
  readonly memoryHeldBytes: number;
  readonly memoryHeldMetric: MemoryHeldMetric;
  readonly startedAt: string;
  readonly ageMs: number | null;
  readonly owner: ProcessOwnerAttribution;
}

export interface ObservedOrphanProcess extends ObservedProcessSummary {
  readonly matchedExecutable: string;
  readonly exceedsTenMinutes: boolean;
}

export interface ObservedRunawayHelper extends ObservedProcessSummary {
  readonly matchedExecutable: string;
  readonly exceedsSixteenGiB: boolean;
}

export interface HostMemoryWatchReport {
  readonly ts: string;
  readonly host: string;
  readonly platform: string;
  readonly trigger: HostMemoryWatchTrigger;
  readonly durationMs: number;
  readonly memory: HostMemoryObservation;
  readonly processTable:
    | {
        readonly ok: true;
        readonly totalRows: number;
        readonly skippedRows?: number;
        readonly skippedReasons?: readonly string[];
        readonly killsSuspendedReason?: "partial_process_table";
        readonly cwdReadOk: boolean;
        readonly cwdReadReason: string | null;
      }
    | { readonly ok: false; readonly totalRows: 0; readonly reason: string };
  readonly top5Rss: readonly ObservedProcessSummary[];
  readonly orphans: readonly ObservedOrphanProcess[];
  readonly runawayHelpers: readonly ObservedRunawayHelper[];
  readonly killMode?: HostMemoryKillMode;
  readonly kills?: readonly KillExecutionRecord[];
  readonly killRefusals?: readonly KillRefusalRecord[];
  readonly alertsSent: readonly SentHostMemoryAlert[];
}

export interface SentHostMemoryAlert {
  readonly kind: HostMemoryAlertKind;
  readonly recipients: readonly string[];
  readonly routingNote: string;
}

export interface HostMemoryAlertConditionState {
  readonly active: boolean;
  readonly lastAlertAtMs: number | null;
  readonly lastReportedPct?: number;
  readonly lastReason?: string;
}

export interface HostMemoryAlertState {
  readonly swapHigh: HostMemoryAlertConditionState;
  readonly freeLow: HostMemoryAlertConditionState;
  readonly probeUnavailable: HostMemoryAlertConditionState;
  /** Dedup ledger for standing kill refusals (keyed by refusalAlertDedupKey -> lastAlertAtMs). */
  readonly refusalAlerts?: Readonly<Record<string, number>>;
}

export const EMPTY_HOST_MEMORY_ALERT_STATE: HostMemoryAlertState = {
  swapHigh: { active: false, lastAlertAtMs: null },
  freeLow: { active: false, lastAlertAtMs: null },
  probeUnavailable: { active: false, lastAlertAtMs: null },
};

export interface PlannedHostMemoryAlert {
  readonly kind: HostMemoryAlertKind;
  readonly recipients: readonly string[];
  readonly routingNote: string;
  readonly summary: string;
  readonly body: string;
}

export interface HostMemoryNotice {
  readonly sourceSession: string;
  readonly destinationSession: string;
  readonly summary: string;
  readonly body: string;
  readonly evidenceRef: string;
  readonly tags: string[];
  readonly nudge: false;
}

export type RigChiefOfStaffResult =
  | { readonly ok: true; readonly session: string; readonly basis: string }
  | { readonly ok: false; readonly reason: string };

/** Outbound port: read host memory, swap, and pressure metrics (macOS or Linux). */
export interface HostMemoryReader {
  read(): Promise<HostMemoryObservation>;
}

/** Outbound port: read OS-specific memory held for targeted PIDs (darwin phys_footprint, linux VmRSS+VmSwap). */
export interface ProcessMemoryHeldReader {
  readForPids(rows: readonly ProcessMemoryRow[]): Promise<ReadonlyMap<number, ProcessMemoryHeldSample>>;
}

/** Outbound port: read live/registered seats, worktrees, repo roots, and rig Chief of Staff. */
export interface HostMemoryOwnerLookup {
  snapshot(): Promise<{
    readonly seats: readonly SeatOwnerRecord[];
    readonly worktrees: readonly WorktreeOwnerRecord[];
    readonly repoRoots: readonly RigRepoRootRecord[];
  }>;
  chiefOfStaff(rigId: RigId): RigChiefOfStaffResult;
}

/** Outbound port: append structured watch record to the host log. */
export interface HostMemoryWatchLog {
  append(report: HostMemoryWatchReport): Promise<void>;
}

/** Outbound port: persist standing-threshold alert dedup state atomically. */
export interface HostMemoryAlertLedger {
  read(): HostMemoryAlertState;
  write(state: HostMemoryAlertState): void;
}

/** Outbound port: deliver durable queue alert notices. */
export interface HostMemoryAlertSink {
  file(notice: HostMemoryNotice): Promise<void>;
}

/** Outbound port: read process cwds (reuses worktree-sweep's ProcessCwds contract). */
export type HostProcessCwdsReader = () => Promise<ProcessCwds>;

// ---------------------------------------------------------------------------
// Pure parsers (strict fail-closed)
// ---------------------------------------------------------------------------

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
    const startedAt = rawStartedAt.trim();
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
      || Number.isNaN(parsePsLstartMs(startedAt))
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

function parseByteUnit(numStr: string, unit: string): number | null {
  const value = Number(numStr);
  if (!Number.isFinite(value) || value < 0) return null;
  switch (unit.toUpperCase()) {
    case "B": return Math.round(value);
    case "K":
    case "KB":
    case "KIB": return Math.round(value * 1024);
    case "M":
    case "MB":
    case "MIB": return Math.round(value * 1024 * 1024);
    case "G":
    case "GB":
    case "GIB": return Math.round(value * 1024 * 1024 * 1024);
    case "T":
    case "TB":
    case "TIB": return Math.round(value * 1024 * 1024 * 1024 * 1024);
    default: return null;
  }
}

export interface ParsedSwapUsage {
  readonly swapConfigured: boolean;
  readonly swapTotalBytes: number;
  readonly swapUsedBytes: number;
  readonly swapFreeBytes: number;
  readonly swapUsedPct: number;
}

/** Parse macOS `sysctl -n vm.swapusage` output, e.g.
 *  `total = 6144.00M  used = 5850.25M  free = 293.75M  (encrypted)`. */
export function parseDarwinSwapUsage(raw: string): { readonly ok: true; readonly swap: ParsedSwapUsage } | { readonly ok: false; readonly reason: string } {
  const totalMatch = /\btotal\s*=\s*([0-9]+(?:\.[0-9]+)?)\s*([BKMGT](?:i?B)?)\b/i.exec(raw);
  const usedMatch = /\bused\s*=\s*([0-9]+(?:\.[0-9]+)?)\s*([BKMGT](?:i?B)?)\b/i.exec(raw);
  const freeMatch = /\bfree\s*=\s*([0-9]+(?:\.[0-9]+)?)\s*([BKMGT](?:i?B)?)\b/i.exec(raw);
  const totalNum = totalMatch?.[1];
  const totalUnit = totalMatch?.[2];
  const usedNum = usedMatch?.[1];
  const usedUnit = usedMatch?.[2];
  const freeNum = freeMatch?.[1];
  const freeUnit = freeMatch?.[2];
  if (
    totalNum === undefined || totalUnit === undefined
    || usedNum === undefined || usedUnit === undefined
    || freeNum === undefined || freeUnit === undefined
  ) {
    return { ok: false, reason: "unparseable_darwin_swapusage" };
  }
  const total = parseByteUnit(totalNum, totalUnit);
  const used = parseByteUnit(usedNum, usedUnit);
  const free = parseByteUnit(freeNum, freeUnit);
  if (total === null || used === null || free === null) {
    return { ok: false, reason: "invalid_darwin_swapusage_numbers" };
  }
  const swapConfigured = total > 0;
  const swapUsedPct = swapConfigured ? roundPct((used / total) * 100) : 0;
  return {
    ok: true,
    swap: {
      swapConfigured,
      swapTotalBytes: total,
      swapUsedBytes: used,
      swapFreeBytes: free,
      swapUsedPct,
    },
  };
}

/** Parse macOS `memory_pressure -Q` output.
 *  Strictly fails closed if `System-wide memory free percentage: <N>%` is missing or out of [0, 100]. */
export function parseDarwinMemoryPressure(
  raw: string,
): { readonly ok: true; readonly freePct: number } | { readonly ok: false; readonly reason: string } {
  const match = /System-wide\s+memory\s+free\s+percentage\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*%/i.exec(raw);
  if (!match) {
    return { ok: false, reason: "unparseable_darwin_memory_pressure" };
  }
  const freePct = Number(match[1]);
  if (!Number.isFinite(freePct) || freePct < 0 || freePct > 100) {
    return { ok: false, reason: "out_of_range_darwin_memory_pressure" };
  }
  return { ok: true, freePct: roundPct(freePct) };
}

/** Map macOS `sysctl -n kern.memorystatus_vm_pressure_level` numeric value to label. */
export function parseDarwinPressureLevel(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const code = Number(raw.trim());
  if (code === 1) return "normal";
  if (code === 2) return "warn";
  if (code === 4) return "critical";
  return null;
}

/** Parse Linux `/proc/meminfo` (strict fail-closed on missing MemTotal / MemAvailable / SwapTotal / SwapFree). */
export function parseLinuxMeminfo(raw: string): HostMemoryObservation {
  const valuesKiB: Map<string, number> = new Map();
  for (const line of raw.split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_()]+):\s+(\d+)\s*(kB)?$/.exec(line);
    const key = match?.[1];
    if (!match || key === undefined) continue;
    const num = Number(match[2]);
    if (Number.isSafeInteger(num) && num >= 0) valuesKiB.set(key, num);
  }
  const memTotalKiB = valuesKiB.get("MemTotal");
  const memAvailableKiB = valuesKiB.get("MemAvailable");
  const swapTotalKiB = valuesKiB.get("SwapTotal");
  const swapFreeKiB = valuesKiB.get("SwapFree");
  if (
    memTotalKiB === undefined || memTotalKiB <= 0
    || memAvailableKiB === undefined
    || swapTotalKiB === undefined
    || swapFreeKiB === undefined
    || swapFreeKiB > swapTotalKiB
    || memAvailableKiB > memTotalKiB
  ) {
    return { ok: false, platform: "linux", source: "/proc/meminfo", reason: "unparseable_linux_meminfo" };
  }
  const memTotalBytes = memTotalKiB * 1024;
  const memAvailableBytes = memAvailableKiB * 1024;
  const swapTotalBytes = swapTotalKiB * 1024;
  const swapFreeBytes = swapFreeKiB * 1024;
  const swapUsedBytes = swapTotalBytes - swapFreeBytes;
  const swapConfigured = swapTotalBytes > 0;
  const swapUsedPct = swapConfigured ? roundPct((swapUsedBytes / swapTotalBytes) * 100) : 0;
  const freePct = roundPct((memAvailableBytes / memTotalBytes) * 100);
  return {
    ok: true,
    platform: "linux",
    source: "/proc/meminfo",
    swapConfigured,
    swapTotalBytes,
    swapUsedBytes,
    swapFreeBytes,
    swapUsedPct,
    memTotalBytes,
    memAvailableBytes,
    freePct,
    memoryPressureLevel: null,
    memoryPressureFreePct: null,
    linuxPsi: null,
  };
}

/** Parse Linux `/proc/pressure/memory` (PSI). Returns null when absent or unparseable (non-fatal telemetry). */
export function parseLinuxMemoryPressure(raw: string): LinuxPsiObservation | null {
  const parseLine = (prefix: "some" | "full"): LinuxPsiMetric | null => {
    const re = new RegExp(`^${prefix}\\s+avg10=([0-9.]+)\\s+avg60=([0-9.]+)\\s+avg300=([0-9.]+)\\b`, "m");
    const match = raw.match(re);
    if (!match) return null;
    const avg10 = Number(match[1]);
    const avg60 = Number(match[2]);
    const avg300 = Number(match[3]);
    if (!Number.isFinite(avg10) || !Number.isFinite(avg60) || !Number.isFinite(avg300)) return null;
    return { avg10, avg60, avg300 };
  };
  const some = parseLine("some");
  if (!some) return null;
  return { some, full: parseLine("full") };
}

/** Parse Linux `/proc/<pid>/status` for `VmRSS` and `VmSwap` (KiB -> bytes). */
export function parseLinuxProcessStatusMemory(raw: string): { readonly vmRssBytes: number; readonly vmSwapBytes: number } | null {
  const rssMatch = /^VmRSS:\s+(\d+)\s+kB$/m.exec(raw);
  const swapMatch = /^VmSwap:\s+(\d+)\s+kB$/m.exec(raw);
  if (!rssMatch && !swapMatch) return null;
  const vmRssKiB = rssMatch ? Number(rssMatch[1]) : 0;
  const vmSwapKiB = swapMatch ? Number(swapMatch[1]) : 0;
  if (!Number.isSafeInteger(vmRssKiB) || vmRssKiB < 0 || !Number.isSafeInteger(vmSwapKiB) || vmSwapKiB < 0) {
    return null;
  }
  return { vmRssBytes: vmRssKiB * 1024, vmSwapBytes: vmSwapKiB * 1024 };
}

// ---------------------------------------------------------------------------
// Process classification & attribution
// ---------------------------------------------------------------------------

/** Extract normalized executable basename from an OS executable path or ucomm. */
export function executableBasename(pathOrName: string): string {
  const stripped = pathOrName.trim().replace(/\s+\(deleted\)$/, "");
  const parts = stripped.split("/");
  return (parts[parts.length - 1] ?? stripped).trim();
}

/** Resolve the best executable name for observation (OS witness preferred, fallback ucomm). */
export function observedExecutableName(row: ProcessMemoryRow): string {
  if (row.executablePath && row.executablePath.trim().length > 0) {
    return executableBasename(row.executablePath);
  }
  return executableBasename(row.ucomm);
}

/** Whether a process row should have its OS executable path and memory-held metric queried. */
export function isInterestingForTargetedProbes(row: ProcessMemoryRow): boolean {
  const name = executableBasename(row.ucomm);
  if (ORPHAN_WATCH_EXECUTABLES.has(name) || RUNAWAY_HELPER_EXECUTABLES.has(name)) return true;
  // On Linux ucomm is truncated to 15 chars (`swiftpm-testing` for `swiftpm-testing-helper`).
  if (name === "swiftpm-testing") return true;
  return false;
}

/** Known shared host infrastructure daemons (container VMs, container runtimes, host services) that may be
 *  started from a seat's working directory but serve multiple rigs or the whole host (workspaces-a5487). */
export const SHARED_HOST_DAEMON_EXECUTABLES: ReadonlySet<string> = new Set([
  "krunkit",
  "gvproxy",
  "vfkit",
  "limactl",
  "podman",
  "colima",
  "dockerd",
  "containerd",
  "containerd-shim",
  "containerd-shim-runc-v2",
  "fseventsd",
  "omlx-server",
]);

/** Whether a process is a known seat-scoped build/test orphan or runaway helper whose cwd remains
 *  meaningful attribution evidence even after its parent shell exited (ppid === 1). */
function isSeatBuildOrphanOrHelper(row: ProcessMemoryRow): boolean {
  const observed = observedExecutableName(row);
  if (ORPHAN_WATCH_EXECUTABLES.has(observed) || RUNAWAY_HELPER_EXECUTABLES.has(observed)) return true;
  return isInterestingForTargetedProbes(row);
}

/** Whether a process (or any ancestor in the process table) is a shared host infrastructure daemon
 *  that must not be attributed to a single seat by cwd alone (workspaces-a5487). */
function isSharedHostDaemonOrDescendant(
  row: ProcessMemoryRow,
  rowsByPid: ReadonlyMap<number, ProcessMemoryRow>,
): boolean {
  const visited: Set<number> = new Set();
  let cur: ProcessMemoryRow | undefined = row;
  while (cur && !visited.has(cur.pid)) {
    visited.add(cur.pid);
    const ucommName = executableBasename(cur.ucomm).toLowerCase();
    const obsName = observedExecutableName(cur).toLowerCase();
    if (
      SHARED_HOST_DAEMON_EXECUTABLES.has(ucommName)
      || SHARED_HOST_DAEMON_EXECUTABLES.has(obsName)
      || ucommName.startsWith("qemu-system-")
      || obsName.startsWith("qemu-system-")
      || ucommName.startsWith("containerd-shim")
      || obsName.startsWith("containerd-shim")
    ) {
      return true;
    }
    if (cur.ppid <= 1) break;
    cur = rowsByPid.get(cur.ppid);
  }
  return false;
}

/** Attribute a process to an owning rig & seat using the deterministic ladder (no argv inspection):
 *  1. pane_lineage (ancestor walk to live seat pane PID)
 *  2. detached / shared-daemon guard (workspaces-a5487): reparented (ppid <= 1) non-orphan processes and
 *     shared host daemons (or their descendants) are NOT attributed to a seat/rig by cwd alone -> unowned
 *  3. seat_cwd / worktree_owner / rig_repo (via ProcessCwds; skips seat_cwd if the matched seat has a live
 *     panePid in rowsByPid that is not an ancestor of this non-orphan process)
 *  4. unowned */
export function attributeProcessOwner(row: ProcessMemoryRow, ctx: AttributionContext): ProcessOwnerAttribution {
  // 1. Ancestor walk against live seat pane PIDs (cycle-guarded).
  const seatByPanePid: Map<number, SeatOwnerRecord> = new Map();
  for (const seat of ctx.seats) {
    if (seat.panePid !== null && seat.panePid > 1) {
      seatByPanePid.set(seat.panePid, seat);
    }
  }
  if (seatByPanePid.size > 0) {
    const visited: Set<number> = new Set();
    let cur: ProcessMemoryRow | undefined = row;
    while (cur && !visited.has(cur.pid)) {
      visited.add(cur.pid);
      const matchedSeat = seatByPanePid.get(cur.pid);
      if (matchedSeat) {
        return { rigId: matchedSeat.rigId, rigName: matchedSeat.rigName, seat: matchedSeat.seat, basis: "pane_lineage" };
      }
      if (cur.ppid <= 1) break;
      cur = ctx.rowsByPid.get(cur.ppid);
    }
  }

  // 2. Detached / reparented / shared host daemon guard (workspaces-a5487):
  // A long-lived daemon reparented to ppid <= 1 (or a shared host daemon / its children) only inherited a seat's
  // cwd when started; it is outside every seat's process tree and must report as unowned so pressure alerts route
  // to human@kernel rather than a seat that cannot act on it. Known seat build/test orphans retain cwd attribution.
  const isBuildOrphan = isSeatBuildOrphanOrHelper(row);
  if (isSharedHostDaemonOrDescendant(row, ctx.rowsByPid)) {
    return { rigId: null, rigName: null, seat: null, basis: "unowned" };
  }
  if (row.ppid <= 1 && !isBuildOrphan) {
    return { rigId: null, rigName: null, seat: null, basis: "unowned" };
  }

  // 3. Process CWD match (most-specific path wins: seat cwd -> worktree owner -> unique rig repo root).
  const procCwd = ctx.cwdsByPid.get(row.pid);
  if (procCwd) {
    const cwdMatch = matchPathToOwner(procCwd, ctx, isBuildOrphan);
    if (cwdMatch) return cwdMatch;
  }

  return { rigId: null, rigName: null, seat: null, basis: "unowned" };
}

function matchPathToOwner(
  targetPath: string,
  ctx: AttributionContext,
  isBuildOrphan: boolean,
): ProcessOwnerAttribution | null {
  // 3a. Seat cwd match (longest matching cwd first; ambiguous across distinct seats -> skip to worktree/repo check).
  const seatHits = ctx.seats
    .flatMap((s) => (s.cwd !== null && s.cwd.length > 0 && surelyWithin(s.cwd, targetPath) ? [{ ...s, cwd: s.cwd }] : []))
    .sort((a, b) => b.cwd.length - a.cwd.length);
  const bestSeatHit = seatHits[0];
  if (bestSeatHit !== undefined) {
    const bestLen = bestSeatHit.cwd.length;
    const tied = seatHits.filter((s) => s.cwd.length === bestLen);
    const winner = tied.length === 1 ? tied[0] : undefined;
    if (winner !== undefined) {
      // workspaces-a5487: if the matched seat's live panePid is present in rowsByPid yet pane_lineage did not match,
      // this non-orphan process is outside the seat's process tree (e.g. a child of a detached daemon) -> unowned.
      if (!isBuildOrphan && winner.panePid !== null && winner.panePid > 1 && ctx.rowsByPid.has(winner.panePid)) {
        return null;
      }
      return { rigId: winner.rigId, rigName: winner.rigName, seat: winner.seat, basis: "seat_cwd" };
    }
  }

  // 2b. Worktree owner match (.rig-worktrees/<name>).
  const wtHits = ctx.worktrees
    .filter((w) => w.path.length > 0 && surelyWithin(w.path, targetPath))
    .sort((a, b) => b.path.length - a.path.length);
  const bestWtHit = wtHits[0];
  if (bestWtHit !== undefined) {
    const bestLen = bestWtHit.path.length;
    const tied = wtHits.filter((w) => w.path.length === bestLen);
    const winner = tied.length === 1 ? tied[0] : undefined;
    if (winner !== undefined) {
      return { rigId: winner.rigId, rigName: winner.rigName, seat: winner.seat, basis: "worktree_owner" };
    }
  }

  // 2c. Unique rig repo root match.
  const repoHits = ctx.repoRoots
    .filter((r) => r.repoRoot.length > 0 && surelyWithin(r.repoRoot, targetPath))
    .sort((a, b) => b.repoRoot.length - a.repoRoot.length);
  const bestRepoHit = repoHits[0];
  if (bestRepoHit !== undefined) {
    const bestLen = bestRepoHit.repoRoot.length;
    const tied = repoHits.filter((r) => r.repoRoot.length === bestLen);
    const distinctRigs = new Set(tied.map((r) => r.rigId));
    const winner = distinctRigs.size === 1 ? tied[0] : undefined;
    if (winner !== undefined) {
      return { rigId: winner.rigId, rigName: winner.rigName, seat: null, basis: "rig_repo" };
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Sweep evaluation & alert planning
// ---------------------------------------------------------------------------

export interface EvaluateHostMemoryWatchInput {
  readonly nowMs: number;
  readonly rows: readonly ProcessMemoryRow[];
  readonly memoryHeldByPid: ReadonlyMap<number, ProcessMemoryHeldSample>;
  readonly attributionContext: AttributionContext;
}

export interface EvaluatedHostMemoryProcesses {
  readonly top5Rss: readonly ObservedProcessSummary[];
  readonly orphans: readonly ObservedOrphanProcess[];
  readonly runawayHelpers: readonly ObservedRunawayHelper[];
}

export function evaluateHostMemoryProcesses(input: EvaluateHostMemoryWatchInput): EvaluatedHostMemoryProcesses {
  const summarize = (row: ProcessMemoryRow): ObservedProcessSummary => {
    const held = input.memoryHeldByPid.get(row.pid);
    const memoryHeldBytes = held ? Math.max(row.rssBytes, held.memoryHeldBytes) : row.rssBytes;
    const memoryHeldMetric: MemoryHeldMetric =
      held && held.memoryHeldBytes >= row.rssBytes ? held.metric : "rss";
    const startMs = parsePsLstartMs(row.startedAt);
    const ageMs = !Number.isNaN(startMs) && startMs <= input.nowMs ? input.nowMs - startMs : null;
    return {
      pid: row.pid,
      ppid: row.ppid,
      uid: row.uid,
      ucomm: row.ucomm,
      executablePath: row.executablePath ?? null,
      rssBytes: row.rssBytes,
      memoryHeldBytes,
      memoryHeldMetric,
      startedAt: row.startedAt,
      ageMs,
      owner: attributeProcessOwner(row, input.attributionContext),
    };
  };

  const top5Rows = [...input.rows]
    .sort((a, b) => (b.rssBytes - a.rssBytes) || (a.pid - b.pid))
    .slice(0, 5);
  const top5Rss = top5Rows.map(summarize);

  const orphans: ObservedOrphanProcess[] = [];
  const runawayHelpers: ObservedRunawayHelper[] = [];

  for (const row of input.rows) {
    const name = observedExecutableName(row);
    if (row.ppid === 1 && ORPHAN_WATCH_EXECUTABLES.has(name)) {
      const summary = summarize(row);
      orphans.push({
        ...summary,
        matchedExecutable: name,
        exceedsTenMinutes: summary.ageMs !== null && summary.ageMs > ORPHAN_MIN_AGE_MS,
      });
    }
    if (RUNAWAY_HELPER_EXECUTABLES.has(name)) {
      const summary = summarize(row);
      if (summary.memoryHeldBytes > RUNAWAY_HELPER_MIN_BYTES) {
        runawayHelpers.push({
          ...summary,
          matchedExecutable: name,
          exceedsSixteenGiB: true,
        });
      }
    }
  }

  orphans.sort((a, b) => (b.memoryHeldBytes - a.memoryHeldBytes) || (a.pid - b.pid));
  runawayHelpers.sort((a, b) => (b.memoryHeldBytes - a.memoryHeldBytes) || (a.pid - b.pid));

  return { top5Rss, orphans, runawayHelpers };
}

export interface PlanHostMemoryAlertsInput {
  readonly nowMs: number;
  readonly host: string;
  readonly trigger: HostMemoryWatchTrigger;
  readonly memory: HostMemoryObservation;
  readonly processTableOk: boolean;
  readonly processTableReason: string | null;
  readonly top5Rss: readonly ObservedProcessSummary[];
  readonly orphans: readonly ObservedOrphanProcess[];
  readonly runawayHelpers: readonly ObservedRunawayHelper[];
  readonly previousState: HostMemoryAlertState;
  readonly chiefOfStaff: (rigId: RigId) => RigChiefOfStaffResult;
}

export interface PlanHostMemoryAlertsResult {
  readonly alerts: readonly PlannedHostMemoryAlert[];
  readonly nextState: HostMemoryAlertState;
}

export function planHostMemoryAlerts(input: PlanHostMemoryAlertsInput): PlanHostMemoryAlertsResult {
  const alerts: PlannedHostMemoryAlert[] = [];

  // 1. Probe unavailable alert (memory OR process table failed to read).
  const unavailableReasons: string[] = [];
  if (!input.memory.ok) unavailableReasons.push(`memory(${input.memory.source}): ${input.memory.reason}`);
  if (!input.processTableOk) unavailableReasons.push(`process_table: ${input.processTableReason ?? "unavailable"}`);
  const probeBroken = unavailableReasons.length > 0;
  const probeReason = unavailableReasons.join("; ");

  let nextProbeState: HostMemoryAlertConditionState;
  if (probeBroken) {
    const prev = input.previousState.probeUnavailable;
    const shouldFire = !prev.active
      || prev.lastReason !== probeReason
      || prev.lastAlertAtMs === null
      || (input.nowMs - prev.lastAlertAtMs) >= ALERT_REMINDER_INTERVAL_MS;
    if (shouldFire) {
      alerts.push({
        kind: "probe_unavailable",
        recipients: [HOST_MEMORY_WATCH_HUMAN],
        routingNote: "Sent to human@kernel: host memory watch probe failed closed",
        summary: `host-memory-watch (${input.host}): probe unavailable (${probeReason})`,
        body: [
          `Host memory watch (${input.trigger}) on ${escapeSweepField(input.host)} failed closed.`,
          `Unavailable probe(s): ${escapeSweepField(probeReason)}`,
          "Action taken: none (fail-closed; no process was signaled).",
        ].join("\n"),
      });
      nextProbeState = { active: true, lastAlertAtMs: input.nowMs, lastReason: probeReason };
    } else {
      nextProbeState = prev;
    }
  } else {
    nextProbeState = { active: false, lastAlertAtMs: null };
  }

  // 2. Swap > 80% alert, only under corroborated memory pressure (workspaces-alskr).
  let nextSwapState: HostMemoryAlertConditionState;
  const swapPressure = input.memory.ok ? swapPressureEvidence(input.memory) : null;
  if (input.memory.ok && input.memory.swapConfigured && input.memory.swapUsedPct > SWAP_ALERT_THRESHOLD_PCT && swapPressure !== null && !swapPressure.corroborated) {
    // Swap is full but RAM is not under pressure: no alert, and the standing condition keeps its state so a
    // corroboration flap while swap stays high never re-files it.
    nextSwapState = input.previousState.swapHigh;
  } else if (input.memory.ok && input.memory.swapConfigured && input.memory.swapUsedPct > SWAP_ALERT_THRESHOLD_PCT) {
    const prev = input.previousState.swapHigh;
    const worsened = prev.lastReportedPct !== undefined && (input.memory.swapUsedPct - prev.lastReportedPct) >= SWAP_WORSEN_DELTA_PCT;
    const reminderDue = prev.lastAlertAtMs === null || (input.nowMs - prev.lastAlertAtMs) >= ALERT_REMINDER_INTERVAL_MS;
    if (!prev.active || worsened || reminderDue) {
      const routing = resolvePressureAlertRecipients(input.top5Rss, input.chiefOfStaff);
      alerts.push({
        kind: "swap_high",
        recipients: routing.recipients,
        routingNote: routing.routingNote,
        summary: `host-memory-watch (${input.host}): swap ${input.memory.swapUsedPct.toFixed(1)}% (> ${String(SWAP_ALERT_THRESHOLD_PCT)}%)`,
        body: renderPressureAlertBody(input, "swap_high", routing.routingNote, swapPressure?.basis ?? null),
      });
      nextSwapState = { active: true, lastAlertAtMs: input.nowMs, lastReportedPct: input.memory.swapUsedPct };
    } else {
      nextSwapState = prev;
    }
  } else if (input.memory.ok) {
    nextSwapState = { active: false, lastAlertAtMs: null };
  } else {
    // Keep previous state while memory probe is unreadable so recovery isn't fabricated.
    nextSwapState = input.previousState.swapHigh;
  }

  // 3. Free memory < 20% alert.
  let nextFreeState: HostMemoryAlertConditionState;
  if (input.memory.ok && input.memory.freePct < FREE_MEMORY_ALERT_THRESHOLD_PCT) {
    const prev = input.previousState.freeLow;
    const worsened = prev.lastReportedPct !== undefined && (prev.lastReportedPct - input.memory.freePct) >= FREE_WORSEN_DELTA_PCT;
    const reminderDue = prev.lastAlertAtMs === null || (input.nowMs - prev.lastAlertAtMs) >= ALERT_REMINDER_INTERVAL_MS;
    if (!prev.active || worsened || reminderDue) {
      const routing = resolvePressureAlertRecipients(input.top5Rss, input.chiefOfStaff);
      alerts.push({
        kind: "free_low",
        recipients: routing.recipients,
        routingNote: routing.routingNote,
        summary: `host-memory-watch (${input.host}): free memory ${input.memory.freePct.toFixed(1)}% (< ${String(FREE_MEMORY_ALERT_THRESHOLD_PCT)}%)`,
        body: renderPressureAlertBody(input, "free_low", routing.routingNote, null),
      });
      nextFreeState = { active: true, lastAlertAtMs: input.nowMs, lastReportedPct: input.memory.freePct };
    } else {
      nextFreeState = prev;
    }
  } else if (input.memory.ok) {
    nextFreeState = { active: false, lastAlertAtMs: null };
  } else {
    nextFreeState = input.previousState.freeLow;
  }

  return {
    alerts,
    nextState: {
      swapHigh: nextSwapState,
      freeLow: nextFreeState,
      probeUnavailable: nextProbeState,
    },
  };
}

/** workspaces-alskr: what corroborates swap use as memory pressure, in the order checked. */
export interface SwapPressureEvidence {
  readonly corroborated: boolean;
  readonly basis: string;
}

/** Judge swap use by the memory pressure behind it: available RAM, Linux PSI, or the macOS pressure level. */
export function swapPressureEvidence(memory: HostMemoryObservationOk): SwapPressureEvidence {
  const available = `available RAM ${memory.freePct.toFixed(1)}%`;
  if (memory.freePct <= SWAP_PRESSURE_AVAILABLE_PCT) {
    return { corroborated: true, basis: `${available} <= ${String(SWAP_PRESSURE_AVAILABLE_PCT)}%` };
  }
  const psiSomeAvg60 = memory.linuxPsi?.some.avg60;
  if (psiSomeAvg60 !== undefined && psiSomeAvg60 >= SWAP_PRESSURE_PSI_SOME_AVG60) {
    return { corroborated: true, basis: `PSI some avg60 ${String(psiSomeAvg60)} >= ${String(SWAP_PRESSURE_PSI_SOME_AVG60)}` };
  }
  if (memory.memoryPressureLevel !== null && SWAP_PRESSURE_DARWIN_LEVELS.has(memory.memoryPressureLevel)) {
    return { corroborated: true, basis: `memory_pressure ${memory.memoryPressureLevel}` };
  }
  return { corroborated: false, basis: `${available}; no memory stall or pressure level` };
}

/** Resolve the ONE recipient of a host memory pressure condition (workspaces-alskr): the coordinator of the rig that owns
 *  the largest attributed consumer in Top 5 RSS (sorted by RSS), or human@kernel when that rig has no coordinator or no
 *  consumer is attributed. Seats in Top 5 are named in the body, never sent a copy: the condition is host-wide. */
export function resolvePressureAlertRecipients(
  top5Rss: readonly ObservedProcessSummary[],
  chiefOfStaff: (rigId: RigId) => RigChiefOfStaffResult,
): { readonly recipients: readonly string[]; readonly routingNote: string } {
  const largest = top5Rss.find((proc) => proc.owner.rigId !== null);
  if (!largest?.owner.rigId) {
    return {
      recipients: [HOST_MEMORY_WATCH_HUMAN],
      routingNote: `Sent to ${HOST_MEMORY_WATCH_HUMAN}: no owning OpenRig rig attributed in Top 5 RSS`,
    };
  }
  const rigLabel = largest.owner.rigName ?? largest.owner.rigId;
  const consumer = `largest attributed consumer pid=${String(largest.pid)} (${largest.owner.seat ?? `rig:${rigLabel}`}, ${largest.owner.basis})`;
  const coordinator = chiefOfStaff(largest.owner.rigId);
  if (coordinator.ok) {
    return {
      recipients: [coordinator.session],
      routingNote: `${rigLabel} -> ${coordinator.session} (${coordinator.basis}); ${consumer}`,
    };
  }
  return {
    recipients: [HOST_MEMORY_WATCH_HUMAN],
    routingNote: `${rigLabel} -> ${HOST_MEMORY_WATCH_HUMAN} (${coordinator.reason}); ${consumer}`,
  };
}

function renderPressureAlertBody(
  input: PlanHostMemoryAlertsInput,
  kind: "swap_high" | "free_low",
  routingNote: string,
  pressureBasis: string | null,
): string {
  const mem = input.memory;
  const header = kind === "swap_high"
    ? `Host swap exceeded ${String(SWAP_ALERT_THRESHOLD_PCT)}% on ${escapeSweepField(input.host)} (${input.trigger} sweep).`
    : `Host free memory dropped below ${String(FREE_MEMORY_ALERT_THRESHOLD_PCT)}% on ${escapeSweepField(input.host)} (${input.trigger} sweep).`;
  const lines: string[] = [header];
  if (mem.ok) {
    lines.push(
      `Swap: ${formatGiB(mem.swapUsedBytes)} / ${formatGiB(mem.swapTotalBytes)} (${mem.swapUsedPct.toFixed(1)}%) | `
      + `Free: ${mem.freePct.toFixed(1)}%`
      + (mem.memoryPressureLevel ? ` | memory_pressure: ${mem.memoryPressureLevel}` : "")
      + (mem.memoryPressureFreePct !== null ? ` (${mem.memoryPressureFreePct.toFixed(1)}% free)` : ""),
    );
  }
  if (pressureBasis !== null) lines.push(`Memory pressure: ${pressureBasis}`);
  if (input.top5Rss.length > 0) {
    lines.push("Top 5 RSS:");
    for (const proc of input.top5Rss) {
      const ownerLabel = proc.owner.seat
        ? `${proc.owner.seat} (${proc.owner.basis})`
        : proc.owner.rigName
          ? `rig:${proc.owner.rigName} (${proc.owner.basis})`
          : "unowned";
      lines.push(
        `  pid=${String(proc.pid)} ppid=${String(proc.ppid)} comm=${escapeSweepField(proc.ucomm)} `
        + `rss=${formatGiB(proc.rssBytes)} held=${formatGiB(proc.memoryHeldBytes)}(${proc.memoryHeldMetric}) `
        + `owner=${escapeSweepField(ownerLabel)}`,
      );
    }
  }
  if (input.orphans.length > 0) {
    lines.push(`Orphans observed (ppid=1, report-only in U1): ${String(input.orphans.length)}`);
    for (const orph of input.orphans.slice(0, 5)) {
      lines.push(
        `  pid=${String(orph.pid)} exe=${escapeSweepField(orph.matchedExecutable)} `
        + `age=${orph.ageMs !== null ? `${String(Math.floor(orph.ageMs / 60_000))}m` : "unknown"} `
        + `rss=${formatGiB(orph.rssBytes)} held=${formatGiB(orph.memoryHeldBytes)}(${orph.memoryHeldMetric})`,
      );
    }
  }
  if (input.runawayHelpers.length > 0) {
    lines.push(`Runaway helpers >16 GiB observed (report-only in U1): ${String(input.runawayHelpers.length)}`);
    for (const helper of input.runawayHelpers.slice(0, 5)) {
      lines.push(
        `  pid=${String(helper.pid)} exe=${escapeSweepField(helper.matchedExecutable)} `
        + `rss=${formatGiB(helper.rssBytes)} held=${formatGiB(helper.memoryHeldBytes)}(${helper.memoryHeldMetric})`,
      );
    }
  }
  lines.push(`Routing: ${escapeSweepField(routingNote)}`);
  return lines.join("\n");
}

export function formatGiB(bytes: number): string {
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function roundPct(value: number): number {
  return Math.round(value * 100) / 100;
}
