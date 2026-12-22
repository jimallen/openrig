import { instantOf, parseInstant, type Clock } from "../../src/domain/time-values.js";

export { systemClock as c5WallClock } from "../../src/adapters/system-clock.js";
export { nodeMonotonicClock as c5MonotonicClock } from "../../src/adapters/node-monotonic-clock.js";
/** Adapts a test's existing Date producer to the shared wall-clock port. */
export const c5ClockFromDate = (now: () => Date): Clock => ({ now: () => instantOf(now()) });
/** Adapts canonical test timestamp text to the shared wall-clock port. */
export const c5ClockFromIso = (now: () => string): Clock => ({ now: () => parseInstant(now()) });
/** Follows Vitest fake timers in transcript cadence tests. */
export const c5FakeTimerMonotonicClock = { nowMs: (): number => Date.now() };
