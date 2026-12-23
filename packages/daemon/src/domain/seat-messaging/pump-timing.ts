// The pump's timing defaults (census-delivery-guarantees-20261101, part 2; the values are the design's, to be tuned on M7). Kept apart
// from message-pump.ts, which reads `ports.ts` at load, so the context's ports can publish them without a load cycle (workspaces-43k2.37).

/** workspaces-7w59 (a): how long a Claude message over the paste limit waits for its socket before it goes in inline parts. Long enough for a
 *  socket that is coming back to win (a relaunch takes about a minute), short enough that 21 messages do not wait 15 h behind it. */
export const LONG_INLINE_AFTER_MS: number = 5 * 60_000;
export const PUMP_TICK_MS = 5_000;
/** How soon a paused seat is looked at again. A pause is not an attempt, so it spends no backoff. */
export const PUMP_PAUSE_RECHECK_MS = 15_000;
/** After the first attempt (at once), then after each further one, capped at the last. */
export const ATTEMPT_BACKOFF_MS: readonly [number, number, number] = [2 * 60_000, 5 * 60_000, 15 * 60_000] as const;
