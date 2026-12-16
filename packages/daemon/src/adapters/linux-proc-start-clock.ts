// OF-220 — the Linux adapter of the domain's ProcessStartClock port (domain/process-start-clock.ts).
//
// A process's start is the kernel's own: `starttime` (field 22 of /proc/<pid>/stat, ticks since boot) on the boot clock
// that /proc/uptime reports. The boot instant in epoch ms is "now minus uptime", measured once and kept, because /proc/uptime
// has 10 ms resolution and a boot instant re-measured on every read would move a process's start by a few ms between two
// reads, and flip the second it names for the few processes that began within those ms of a second boundary. It is
// measured again only when the wall clock has plainly moved (stepped) under it, by more than BOOT_REMEASURE_MS.
// OF-230: the measured boot instant is also kept across daemon lives, keyed by the kernel's boot id, so the ~10 ms the
// measurement varies by cannot move a process's start across a second boundary under the next daemon (about 0.75% of live
// processes, on every restart). A kept instant is used while the boot id matches; after a reboot it is measured again.
// CLK_TCK is 100 on Linux: USER_HZ is fixed by the kernel's userspace ABI.
import { readFile } from "node:fs/promises";
import type { BootInstantStore, ProcessStartClock } from "../domain/process-start-clock.js";

const TICKS_PER_SECOND = 100;
/** A boot instant that differs from the kept one by less than this is read jitter (10 ms uptime resolution, scheduling), not a
 *  clock step. */
export const BOOT_REMEASURE_MS = 500;
const READ_CHUNK = 64;
/** The kernel's id of this boot: new at every boot, constant until the next. */
export const BOOT_ID_PATH = "/proc/sys/kernel/random/boot_id";

export interface LinuxProcStartClockIo {
  readText(path: string): Promise<string>;
  now(): number;
}

const nodeIo: LinuxProcStartClockIo = { readText: (path) => readFile(path, "utf8"), now: () => Date.now() };

/** Field 22 of a /proc/<pid>/stat line, in ticks, or null. Field 2 (the command) may hold spaces and parentheses, so fields
 *  are counted after the LAST ")". */
export function parseStatStartTicks(stat: string): number | null {
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  const fields = stat.slice(close + 2).split(" "); // fields[0] is field 3 (state), so field 22 is fields[19]
  const ticks = Number(fields[19]);
  return fields.length >= 20 && Number.isInteger(ticks) && ticks >= 0 ? ticks : null;
}

export class LinuxProcStartClock implements ProcessStartClock {
  private readonly io: LinuxProcStartClockIo;
  private readonly store: BootInstantStore | null;
  private bootMs: number | null = null;
  private bootId: string | null | undefined;

  constructor(io: LinuxProcStartClockIo = nodeIo, store: BootInstantStore | null = null) {
    this.io = io;
    this.store = store;
  }

  /** This boot's id, read once (undefined: not read yet; null: unreadable, so nothing is kept or reused). */
  private async currentBootId(): Promise<string | null> {
    if (this.bootId === undefined) {
      try { this.bootId = (await this.io.readText(BOOT_ID_PATH)).trim() || null; } catch { this.bootId = null; }
    }
    return this.bootId;
  }

  private async bootInstantMs(): Promise<number | null> {
    const before = this.io.now();
    const uptime = Number((await this.io.readText("/proc/uptime")).split(" ")[0]);
    const after = this.io.now();
    if (!Number.isFinite(uptime)) return null;
    const measured = (before + after) / 2 - uptime * 1000;
    const store = this.store;
    const bootId = store ? await this.currentBootId() : null;
    if (this.bootMs === null && store !== null && bootId !== null) {
      // First read of this daemon: the instant kept for this boot, if any, stands in for a fresh measurement.
      try {
        const kept = await store.read(bootId);
        if (kept !== null && Number.isFinite(kept)) this.bootMs = kept;
      } catch { /* unreadable record: measure */ }
    }
    if (this.bootMs === null || Math.abs(measured - this.bootMs) > BOOT_REMEASURE_MS) {
      this.bootMs = measured;
      if (store !== null && bootId !== null) {
        try { await store.write(bootId, measured); } catch { /* not kept: the next daemon measures again */ }
      }
    }
    return this.bootMs;
  }

  async startedAtMs(pids: readonly number[]): Promise<ReadonlyMap<number, number>> {
    const result: Map<number, number> = new Map();
    const boot = await this.bootInstantMs();
    if (boot === null) return result;
    for (let i = 0; i < pids.length; i += READ_CHUNK) {
      await Promise.all(pids.slice(i, i + READ_CHUNK).map(async (pid) => {
        try {
          const ticks = parseStatStartTicks(await this.io.readText(`/proc/${String(pid)}/stat`));
          if (ticks !== null) result.set(pid, boot + (ticks * 1000) / TICKS_PER_SECOND);
        } catch { /* gone or unreadable: no date, the caller keeps ps's */ }
      }));
    }
    return result;
  }
}

/** The platform's clock, or null where there is no /proc boot clock (macOS: `ps` lstart is already the true second). */
export function createProcessStartClock(platform: NodeJS.Platform = process.platform, store: BootInstantStore | null = null): ProcessStartClock | null {
  return platform === "linux" ? new LinuxProcStartClock(nodeIo, store) : null;
}
