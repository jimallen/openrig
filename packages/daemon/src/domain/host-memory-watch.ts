// workspaces-goc1 U1: Kernel host memory/swap watch (observation, attribution, logging, and alerting;
// ZERO kill authority in U1 — kill authority lives in U2, lane=irreversible).
// Pure domain core: zero OS, filesystem, child_process, or database imports. Every external fact arrives
// through an outbound port declared below. Fail closed on unreadable or unparseable host/process output.
import type { RigId } from "./rig-id.js";
import { parsePsLstartMs } from "./process-start-clock.js";
import type { ProcessCwds } from "./worktree-sweep.js";
import { escapeSweepField } from "./worktree-sweep.js";
import { surelyWithin } from "./worktree-removal.js";

export const HOST_MEMORY_WATCH_SOURCE = "daemon@kernel";
export const HOST_MEMORY_WATCH_HUMAN = "human@kernel";
export const HOST_MEMORY_WATCH_TAG = "host-memory-watch";
export const HOST_MEMORY_WATCH_INTERVAL_MS = 60 * 60_000;
export const SWAP_ALERT_THRESHOLD_PCT = 80;
export const FREE_MEMORY_ALERT_THRESHOLD_PCT = 20;
export const ORPHAN_MIN_AGE_MS = 10 * 60_000;
export const RUNAWAY_HELPER_MIN_BYTES = 16 * 1024 * 1024 * 1024;
export const ALERT_REMINDER_INTERVAL_MS = 6 * 60 * 60_000;
export const SWAP_WORSEN_DELTA_PCT = 10;
export const FREE_WORSEN_DELTA_PCT = 5;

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
export type AttributionBasis = "pane_lineage" | "seat_cwd" | "worktree_owner" | "rig_repo" | "argv_path" | "unowned";
export type HostMemoryAlertKind = "swap_high" | "free_low" | "probe_unavailable";

export interface ProcessMemoryRow {
  readonly pid: number;
  readonly ppid: number;
  readonly uid: number;
  readonly rssBytes: number;
  readonly ucomm: string;
  readonly startedAt: string;
  /** Kept in-memory for path-based attribution only; never serialized into logs or queue alerts. */
  readonly command: string;
  readonly executablePath?: string;
}

export type ProcessTableParseResult =
  | { readonly ok: true; readonly rows: readonly ProcessMemoryRow[] }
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
    | { readonly ok: true; readonly totalRows: number; readonly cwdReadOk: boolean; readonly cwdReadReason: string | null }
    | { readonly ok: false; readonly totalRows: 0; readonly reason: string };
  readonly top5Rss: readonly ObservedProcessSummary[];
  readonly orphans: readonly ObservedOrphanProcess[];
  readonly runawayHelpers: readonly ObservedRunawayHelper[];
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
const PS_MEMORY_WATCH_ROW_RE =
  /^(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})(?:\s+(.*))?$/;

/** Parse `ps -Ao pid,ppid,uid,rss,ucomm,lstart,command` (C locale).
 *  Fail-closed: missing header, zero rows, or ANY unparseable non-empty row rejects the snapshot. */
export function parseMemoryWatchProcessTable(raw: string): ProcessTableParseResult {
  const lines = raw.split(/\r?\n/);
  const firstNonEmptyIdx = lines.findIndex((line) => line.trim().length > 0);
  if (firstNonEmptyIdx === -1) {
    return { ok: false, reason: "empty_output" };
  }
  const header = lines[firstNonEmptyIdx]!;
  if (!PS_HEADER_RE.test(header)) {
    return { ok: false, reason: "invalid_header" };
  }
  const rows: ProcessMemoryRow[] = [];
  for (let i = firstNonEmptyIdx + 1; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed.length === 0) continue;
    const match = trimmed.match(PS_MEMORY_WATCH_ROW_RE);
    if (!match) {
      return { ok: false, reason: `malformed_row_at_line_${i + 1}` };
    }
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const uid = Number(match[3]);
    const rssKiB = Number(match[4]);
    const ucomm = match[5]!.trim();
    const startedAt = match[6]!.trim();
    const command = (match[7] ?? "").trim();
    if (
      !Number.isSafeInteger(pid) || pid <= 0
      || !Number.isSafeInteger(ppid) || ppid < 0
      || !Number.isSafeInteger(uid) || uid < 0
      || !Number.isSafeInteger(rssKiB) || rssKiB < 0
      || ucomm.length === 0
      || Number.isNaN(parsePsLstartMs(startedAt))
    ) {
      return { ok: false, reason: `invalid_fields_at_line_${i + 1}` };
    }
    rows.push({
      pid,
      ppid,
      uid,
      rssBytes: rssKiB * 1024,
      ucomm,
      startedAt,
      command,
    });
  }
  if (rows.length === 0) {
    return { ok: false, reason: "zero_process_rows" };
  }
  return { ok: true, rows };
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
  const totalMatch = raw.match(/\btotal\s*=\s*([0-9]+(?:\.[0-9]+)?)\s*([BKMGT](?:i?B)?)\b/i);
  const usedMatch = raw.match(/\bused\s*=\s*([0-9]+(?:\.[0-9]+)?)\s*([BKMGT](?:i?B)?)\b/i);
  const freeMatch = raw.match(/\bfree\s*=\s*([0-9]+(?:\.[0-9]+)?)\s*([BKMGT](?:i?B)?)\b/i);
  if (!totalMatch || !usedMatch || !freeMatch) {
    return { ok: false, reason: "unparseable_darwin_swapusage" };
  }
  const total = parseByteUnit(totalMatch[1]!, totalMatch[2]!);
  const used = parseByteUnit(usedMatch[1]!, usedMatch[2]!);
  const free = parseByteUnit(freeMatch[1]!, freeMatch[2]!);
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
  const match = raw.match(/System-wide\s+memory\s+free\s+percentage\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*%/i);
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
  const valuesKiB = new Map<string, number>();
  for (const line of raw.split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z0-9_()]+):\s+(\d+)\s*(kB)?$/);
    if (!match) continue;
    const key = match[1]!;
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
  const rssMatch = raw.match(/^VmRSS:\s+(\d+)\s+kB$/m);
  const swapMatch = raw.match(/^VmSwap:\s+(\d+)\s+kB$/m);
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

/** Attribute a process to an owning rig & seat using the deterministic ladder:
 *  1. pane_lineage (ancestor walk to live seat pane PID)
 *  2. seat_cwd / worktree_owner / rig_repo (via ProcessCwds)
 *  3. argv_path (unambiguous match in command to .rig-worktrees/<name>, .workspaces/<seat>, DerivedData/<seat>)
 *  4. unowned */
export function attributeProcessOwner(row: ProcessMemoryRow, ctx: AttributionContext): ProcessOwnerAttribution {
  // 1. Ancestor walk against live seat pane PIDs (cycle-guarded).
  const seatByPanePid = new Map<number, SeatOwnerRecord>();
  for (const seat of ctx.seats) {
    if (seat.panePid !== null && seat.panePid > 1) {
      seatByPanePid.set(seat.panePid, seat);
    }
  }
  if (seatByPanePid.size > 0) {
    const visited = new Set<number>();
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

  // 2. Process CWD match (most-specific path wins: seat cwd -> worktree owner -> unique rig repo root).
  const procCwd = ctx.cwdsByPid.get(row.pid);
  if (procCwd) {
    const cwdMatch = matchPathToOwner(procCwd, ctx);
    if (cwdMatch) return cwdMatch;
  }

  // 3. Unambiguous argv path hint (never echoes raw argv into output).
  if (row.command.length > 0) {
    const argvMatch = matchCommandPathToOwner(row.command, ctx);
    if (argvMatch) return argvMatch;
  }

  return { rigId: null, rigName: null, seat: null, basis: "unowned" };
}

function matchPathToOwner(targetPath: string, ctx: AttributionContext): ProcessOwnerAttribution | null {
  // 2a. Seat cwd match (longest matching cwd first; ambiguous across distinct seats -> skip to worktree/repo check).
  const seatHits = ctx.seats
    .filter((s) => s.cwd !== null && s.cwd.length > 0 && surelyWithin(s.cwd, targetPath))
    .sort((a, b) => (b.cwd?.length ?? 0) - (a.cwd?.length ?? 0));
  if (seatHits.length > 0) {
    const bestLen = seatHits[0]!.cwd!.length;
    const tied = seatHits.filter((s) => s.cwd!.length === bestLen);
    if (tied.length === 1) {
      const winner = tied[0]!;
      return { rigId: winner.rigId, rigName: winner.rigName, seat: winner.seat, basis: "seat_cwd" };
    }
  }

  // 2b. Worktree owner match (.rig-worktrees/<name>).
  const wtHits = ctx.worktrees
    .filter((w) => w.path.length > 0 && surelyWithin(w.path, targetPath))
    .sort((a, b) => b.path.length - a.path.length);
  if (wtHits.length > 0) {
    const bestLen = wtHits[0]!.path.length;
    const tied = wtHits.filter((w) => w.path.length === bestLen);
    if (tied.length === 1) {
      const winner = tied[0]!;
      return { rigId: winner.rigId, rigName: winner.rigName, seat: winner.seat, basis: "worktree_owner" };
    }
  }

  // 2c. Unique rig repo root match.
  const repoHits = ctx.repoRoots
    .filter((r) => r.repoRoot.length > 0 && surelyWithin(r.repoRoot, targetPath))
    .sort((a, b) => b.repoRoot.length - a.repoRoot.length);
  if (repoHits.length > 0) {
    const bestLen = repoHits[0]!.repoRoot.length;
    const tied = repoHits.filter((r) => r.repoRoot.length === bestLen);
    const distinctRigs = new Set(tied.map((r) => r.rigId));
    if (distinctRigs.size === 1) {
      const winner = tied[0]!;
      return { rigId: winner.rigId, rigName: winner.rigName, seat: null, basis: "rig_repo" };
    }
  }

  return null;
}

function matchCommandPathToOwner(command: string, ctx: AttributionContext): ProcessOwnerAttribution | null {
  const candidates = new Map<string, { rigId: RigId; rigName: string; seat: string | null }>();

  // Match known worktree paths or seat cwds appearing as path tokens in argv.
  for (const wt of ctx.worktrees) {
    if (wt.path.length > 0 && containsPathToken(command, wt.path)) {
      candidates.set(`${wt.rigId}:${wt.seat ?? ""}`, { rigId: wt.rigId, rigName: wt.rigName, seat: wt.seat });
    }
  }
  for (const seat of ctx.seats) {
    if (seat.cwd && seat.cwd.length > 0 && containsPathToken(command, seat.cwd)) {
      candidates.set(`${seat.rigId}:${seat.seat}`, { rigId: seat.rigId, rigName: seat.rigName, seat: seat.seat });
    }
  }

  // Match house DerivedData convention: /DerivedData/<seat-folder>(/|$)
  const derivedMatches = command.matchAll(/\/DerivedData\/([A-Za-z0-9._-]+)(?:\/|\s|$)/g);
  for (const m of derivedMatches) {
    const seatFolder = m[1]!;
    for (const seat of ctx.seats) {
      const prefix = seat.seat.split("@")[0];
      if (prefix && (seatFolder === prefix || seatFolder.startsWith(`${prefix}-`))) {
        candidates.set(`${seat.rigId}:${seat.seat}`, { rigId: seat.rigId, rigName: seat.rigName, seat: seat.seat });
      }
    }
  }

  if (candidates.size !== 1) return null;
  const only = [...candidates.values()][0]!;
  return { rigId: only.rigId, rigName: only.rigName, seat: only.seat, basis: "argv_path" };
}

function containsPathToken(command: string, targetPath: string): boolean {
  const idx = command.indexOf(targetPath);
  if (idx === -1) return false;
  const before = idx === 0 ? " " : command[idx - 1]!;
  const after = idx + targetPath.length >= command.length ? " " : command[idx + targetPath.length]!;
  const validBefore = before === " " || before === "=" || before === '"' || before === "'";
  const validAfter = after === " " || after === "/" || after === '"' || after === "'" || after === ":";
  return validBefore && validAfter;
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

  // 2. Swap > 80% alert.
  let nextSwapState: HostMemoryAlertConditionState;
  if (input.memory.ok && input.memory.swapConfigured && input.memory.swapUsedPct > SWAP_ALERT_THRESHOLD_PCT) {
    const prev = input.previousState.swapHigh;
    const worsened = prev.lastReportedPct !== undefined && (input.memory.swapUsedPct - prev.lastReportedPct) >= SWAP_WORSEN_DELTA_PCT;
    const reminderDue = prev.lastAlertAtMs === null || (input.nowMs - prev.lastAlertAtMs) >= ALERT_REMINDER_INTERVAL_MS;
    if (!prev.active || worsened || reminderDue) {
      const routing = resolvePressureAlertRecipients(input.top5Rss, input.chiefOfStaff);
      alerts.push({
        kind: "swap_high",
        recipients: routing.recipients,
        routingNote: routing.routingNote,
        summary: `host-memory-watch (${input.host}): swap ${input.memory.swapUsedPct.toFixed(1)}% (> ${SWAP_ALERT_THRESHOLD_PCT}%)`,
        body: renderPressureAlertBody(input, "swap_high", routing.routingNote),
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
        summary: `host-memory-watch (${input.host}): free memory ${input.memory.freePct.toFixed(1)}% (< ${FREE_MEMORY_ALERT_THRESHOLD_PCT}%)`,
        body: renderPressureAlertBody(input, "free_low", routing.routingNote),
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

/** Resolve alert recipients for host memory pressure:
 *  owning rig's CoS AND owning seat for OpenRig-owned consumers in Top 5 RSS; fallback to human@kernel. */
export function resolvePressureAlertRecipients(
  top5Rss: readonly ObservedProcessSummary[],
  chiefOfStaff: (rigId: RigId) => RigChiefOfStaffResult,
): { readonly recipients: readonly string[]; readonly routingNote: string } {
  const recipients = new Set<string>();
  const notes: string[] = [];
  const seenRigs = new Set<RigId>();

  for (const proc of top5Rss) {
    if (!proc.owner.rigId) continue;
    if (proc.owner.seat) recipients.add(proc.owner.seat);
    if (!seenRigs.has(proc.owner.rigId)) {
      seenRigs.add(proc.owner.rigId);
      const cos = chiefOfStaff(proc.owner.rigId);
      if (cos.ok) {
        recipients.add(cos.session);
        notes.push(`${proc.owner.rigName ?? proc.owner.rigId} -> ${cos.session} (${cos.basis})`);
      } else {
        recipients.add(HOST_MEMORY_WATCH_HUMAN);
        notes.push(`${proc.owner.rigName ?? proc.owner.rigId} -> ${HOST_MEMORY_WATCH_HUMAN} (${cos.reason})`);
      }
    }
  }

  if (recipients.size === 0) {
    return {
      recipients: [HOST_MEMORY_WATCH_HUMAN],
      routingNote: `Sent to ${HOST_MEMORY_WATCH_HUMAN}: no owning OpenRig rig attributed in Top 5 RSS`,
    };
  }
  return {
    recipients: [...recipients],
    routingNote: notes.join("; "),
  };
}

function renderPressureAlertBody(
  input: PlanHostMemoryAlertsInput,
  kind: "swap_high" | "free_low",
  routingNote: string,
): string {
  const mem = input.memory;
  const header = kind === "swap_high"
    ? `Host swap exceeded ${SWAP_ALERT_THRESHOLD_PCT}% on ${escapeSweepField(input.host)} (${input.trigger} sweep).`
    : `Host free memory dropped below ${FREE_MEMORY_ALERT_THRESHOLD_PCT}% on ${escapeSweepField(input.host)} (${input.trigger} sweep).`;
  const lines: string[] = [header];
  if (mem.ok) {
    lines.push(
      `Swap: ${formatGiB(mem.swapUsedBytes)} / ${formatGiB(mem.swapTotalBytes)} (${mem.swapUsedPct.toFixed(1)}%) | `
      + `Free: ${mem.freePct.toFixed(1)}%`
      + (mem.memoryPressureLevel ? ` | memory_pressure: ${mem.memoryPressureLevel}` : "")
      + (mem.memoryPressureFreePct !== null ? ` (${mem.memoryPressureFreePct.toFixed(1)}% free)` : ""),
    );
  }
  if (input.top5Rss.length > 0) {
    lines.push("Top 5 RSS:");
    for (const proc of input.top5Rss) {
      const ownerLabel = proc.owner.seat
        ? `${proc.owner.seat} (${proc.owner.basis})`
        : proc.owner.rigName
          ? `rig:${proc.owner.rigName} (${proc.owner.basis})`
          : "unowned";
      lines.push(
        `  pid=${proc.pid} ppid=${proc.ppid} comm=${escapeSweepField(proc.ucomm)} `
        + `rss=${formatGiB(proc.rssBytes)} held=${formatGiB(proc.memoryHeldBytes)}(${proc.memoryHeldMetric}) `
        + `owner=${escapeSweepField(ownerLabel)}`,
      );
    }
  }
  if (input.orphans.length > 0) {
    lines.push(`Orphans observed (ppid=1, report-only in U1): ${input.orphans.length}`);
    for (const orph of input.orphans.slice(0, 5)) {
      lines.push(
        `  pid=${orph.pid} exe=${escapeSweepField(orph.matchedExecutable)} `
        + `age=${orph.ageMs !== null ? `${Math.floor(orph.ageMs / 60_000)}m` : "unknown"} `
        + `rss=${formatGiB(orph.rssBytes)} held=${formatGiB(orph.memoryHeldBytes)}(${orph.memoryHeldMetric})`,
      );
    }
  }
  if (input.runawayHelpers.length > 0) {
    lines.push(`Runaway helpers >16 GiB observed (report-only in U1): ${input.runawayHelpers.length}`);
    for (const helper of input.runawayHelpers.slice(0, 5)) {
      lines.push(
        `  pid=${helper.pid} exe=${escapeSweepField(helper.matchedExecutable)} `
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
