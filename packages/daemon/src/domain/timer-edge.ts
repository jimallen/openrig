// workspaces-8w5l: the edge between a timer and the promise its callback starts. A timer ignores what its callback returns, so a rejection
// there is unhandled, and Node 22 ends the process on an unhandled rejection: the daemon installs no handler. Every timer callback that starts
// async work goes through here (or catches on its own) so the failure is logged and the next tick still runs.

/** Opaque cancellable handle returned by a scheduled timer, so domain code never names NodeJS.Timeout. */
export interface TimerHandle {
  cancel(): void;
}

/** Outbound delay port (workspaces-h0tmy, HEX-005): async sleep seam so domain code never hardcodes setTimeout. */
export type SleepPort = (ms: number) => Promise<void>;

/** Outbound timer port (workspaces-h0tmy, HEX-005): schedules unref'd one-shot and repeating timers returning opaque handles. */
export interface TimerPort {
  /** Schedule a one-shot callback after `ms` milliseconds. */
  defer(fn: () => void, ms: number): TimerHandle;
  /** Schedule a repeating callback every `ms` milliseconds. */
  repeat(fn: () => void, ms: number): TimerHandle;
}

/** Start `task` from a timer callback. A rejection, or a throw before the promise exists, is logged under `label` and goes no further. */
export function runTimerTask(label: string, task: () => Promise<unknown>, log: (line: string) => void = (line) => { console.warn(line); }): void {
  const failed = (err: unknown): void => {
    try { log(`[${label}] timer task failed: ${err instanceof Error ? err.message : String(err)}`); } catch { /* a logger that throws must not undo this guard */ }
  };
  try {
    task().catch(failed);
  } catch (err) {
    failed(err);
  }
}
