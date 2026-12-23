// OF-220 — when a process really started, as a port the domain owns.
import {
  instantOfProcessStartStamp, processStartInstantOrNull, type ProcessStartInstant, type ProcessStartStamp,
} from "./process-start-stamp.js";
//
// The domain stores a process's start time as part of its identity (`pid` + start: a reused pid starts later) and
// orders other facts against it (a Codex log row, a transcript turn, a status-line sample is "of this process" only when
// it is later than the start). Every such reader assumes the start second it holds is the one the process truly began in:
// the true start lies in [L, L+1) seconds.
//
// `ps -o lstart=` keeps that promise on macOS (measured, OF-220: 0.010 to 0.999 s, 60 of 60 spawns) and breaks it on
// Linux. procps dates a process as /proc/stat `btime` (whole seconds, truncated) plus the process's start tick, then cuts
// to whole seconds again, so `lstart` can name a second up to two seconds before the process began, by an amount fixed
// for the boot (Sparky, boot of 2026-11-03: btime fraction 0.199 s, true start minus lstart 0.213 to 1.187 s over 200
// spawns, 41 of 200 a whole second or more). A row logged by a retired occupant of a reused pid inside that margin then
// passes the gate as the new occupant's.
//
// The kernel dates a process exactly: starttime (ticks since boot, /proc/<pid>/stat) against /proc/uptime. The adapter
// that reads those implements this port. The process table hands the domain each start as a ProcessStartInstant (the ps
// adapters read ps's text, workspaces-43k2.99); the clock re-dates that instant, and the stored stamp layout
// (domain/process-start-stamp.ts) stays as it was, so only the second a stamp names becomes the true one.

/** Dates processes by the OS's own boot clock. */
export interface ProcessStartClock {
  /** Epoch ms at which each requested pid began. A pid that is gone or cannot be read is absent from the map. */
  startedAtMs(pids: readonly number[]): Promise<ReadonlyMap<number, number>>;
}

/**
 * Where a boot instant, once measured, is kept for the rest of that boot (OF-230). The platform's boot id names the boot: a
 * record of another boot is not this boot's. The adapter reads the id and owns the file; the domain only names the need.
 */
export interface BootInstantStore {
  /** The boot instant (epoch ms) kept for this boot id, or null when none is kept for it or the record cannot be read. */
  read(bootId: string): Promise<number | null>;
  /** Keep the boot instant for this boot id (replacing a record of any other boot). */
  write(bootId: string, bootMs: number): Promise<void>;
}

let installed: ProcessStartClock | null = null;

/** The composition root installs the platform's clock once (null: the platform has none, the start `ps` names stands). */
export function installProcessStartClock(clock: ProcessStartClock | null): void {
  installed = clock;
}

export function installedProcessStartClock(): ProcessStartClock | null {
  return installed;
}

/** How far after the `ps` second the true start may fall and still be that process: two seconds (btime's lost fraction plus
 *  the second `ps` cuts again) and the tick and read error. */
export const CLOCK_START_MAX_AFTER_PS_MS = 2_050;
/** How far before the `ps` second a clock reading may fall: none, bar the read error. */
export const CLOCK_START_MAX_BEFORE_PS_MS = 50;

/**
 * The clock's reading for a pid, when it is the same process `ps` described. `ps` and the clock are read at different
 * moments: a pid reused in between would be dated by the newcomer. A genuine reading lies within [L, L+2) s of the `ps`
 * second; anything else is a different process and the `ps` value stands (null).
 */
export function clockStartForPsStart(psStart: ProcessStartInstant, clockStartMs: number | undefined): ProcessStartInstant | null {
  if (clockStartMs === undefined) return null;
  const after = clockStartMs - psStart;
  return after >= -CLOCK_START_MAX_BEFORE_PS_MS && after < CLOCK_START_MAX_AFTER_PS_MS ? processStartInstantOrNull(clockStartMs) : null;
}

/** How far apart, for one pid, two readings of the same process's start may name (OF-230): one whole second. A start is a
 *  second-granular string; the true second and the second the old `ps` clock named differ by at most one (the true start lies
 *  in [L, L+2) s of the second `ps` named), and a boot instant re-measured within its jitter can move a start across one
 *  second boundary. Two seconds apart is never the same reading of one process. */
export const SAME_PROCESS_START_TOLERANCE_MS = 1_000;

export interface ProcessIdentity { pid: number | null; startedAt?: string | null | undefined }

/**
 * Whether two stored/observed identities are one process. The pid must be equal, always. The start must be equal, or, where a
 * boot clock is installed (Linux: starts are dated by it, and a value stored under the old `ps` clock or across a boundary flap
 * can differ by a second), within SAME_PROCESS_START_TOLERANCE_MS. Where no clock is installed (macOS: `ps` is deterministic)
 * the comparison is the exact string it always was.
 *
 * A reused pid cannot pass: a different process on the same pid needs the old one gone and the kernel's pid counter to wrap
 * its whole range inside that second or two (pid_max is 32768 or more), and every caller binds the identity to more than the
 * start (the launch token in argv, the pane's process chain).
 */
export function sameProcessIdentity(a: ProcessIdentity, b: ProcessIdentity): boolean {
  if (a.pid === null || b.pid === null || a.pid !== b.pid) return false;
  const left = a.startedAt ?? null;
  const right = b.startedAt ?? null;
  if (left === right) return true;
  if (left === null || right === null || installed === null) return false;
  const leftMs = instantOfProcessStartStamp(left);
  const rightMs = instantOfProcessStartStamp(right);
  return leftMs !== null && rightMs !== null && Math.abs(leftMs - rightMs) <= SAME_PROCESS_START_TOLERANCE_MS;
}

/** A live process as one look at the process table saw it: its pid, its start, and where the start came from. */
export interface ObservedProcess {
  readonly pid: number;
  readonly startedAt: ProcessStartStamp;
  /** A clock is installed but could not date the process at this look, so the start is the second ps named: at or up to 2 s before the true one. */
  readonly startIsPsFallback: boolean;
}

/**
 * Whether two looks saw one process. Two starts from one source are its identity: equal is the same, anything else is another process (a reused pid).
 * With a ps fallback on either side a match is never proof. The true second lies in the range the clock is accepted in (clockStartForPsStart), so a
 * start outside it is another process, and one inside it is undetermined: the caller needs other evidence before it carries anything over.
 */
export function matchObservedProcess(known: ObservedProcess, seen: ObservedProcess): "same" | "other" | "undetermined" {
  if (known.pid !== seen.pid) return "other";
  if (known.startIsPsFallback === seen.startIsPsFallback) {
    if (known.startedAt !== seen.startedAt) return "other";
    return known.startIsPsFallback ? "undetermined" : "same";
  }
  const [clock, ps] = known.startIsPsFallback ? [seen, known] : [known, seen];
  const clockSecond = instantOfProcessStartStamp(clock.startedAt);
  const psSecond = instantOfProcessStartStamp(ps.startedAt);
  if (clockSecond === null || psSecond === null) return "other";
  const after = clockSecond - psSecond;
  return after >= wholeSecond(-CLOCK_START_MAX_BEFORE_PS_MS) && after <= wholeSecond(CLOCK_START_MAX_AFTER_PS_MS) ? "undetermined" : "other";
}

const wholeSecond = (ms: number): number => Math.floor(ms / 1000) * 1000;

/**
 * Each row with its `startedAt` re-dated by the installed clock where it names the same process, to the second it truly began in (the second the
 * stored stamp names: the re-dated start is never finer than the stamp written from it), and whether an installed clock could not date it, so that
 * the start `ps` named stands. With no clock installed the start `ps` names is the true one, and no row is a fallback. Never throws.
 */
export async function dateProcessStarts<T extends { pid: number; startedAt?: ProcessStartInstant | undefined }>(rows: readonly T[]): Promise<{ readonly row: T; readonly psFallback: boolean }[]> {
  const clock = installed;
  if (!clock || rows.length === 0) return rows.map((row) => ({ row, psFallback: false }));
  let starts: ReadonlyMap<number, number>;
  try { starts = await clock.startedAtMs(rows.map((row) => row.pid)); } catch { starts = new Map(); }
  return rows.map((row) => {
    if (row.startedAt === undefined) return { row, psFallback: false };
    const dated = clockStartForPsStart(row.startedAt, starts.get(row.pid));
    const second = dated === null ? null : processStartInstantOrNull(Math.floor(dated / 1000) * 1000);
    return second === null ? { row, psFallback: true } : { row: { ...row, startedAt: second }, psFallback: false };
  });
}

/** The rows of `dateProcessStarts` alone, for a reader that does not ask where a start came from. The same array when no clock dated any. */
export async function withTrueStartTimes<T extends { pid: number; startedAt?: ProcessStartInstant | undefined }>(rows: T[]): Promise<T[]> {
  const dated = await dateProcessStarts(rows);
  return dated.some(({ row }, i) => row !== rows[i]) ? dated.map(({ row }) => row) : rows;
}
