import { performance } from "node:perf_hooks";
import type { MonotonicClock } from "../domain/monotonic-clock.js";

/** Node `perf_hooks` monotonic clock behind the domain `MonotonicClock` port (workspaces-4irw9). */
export const nodeMonotonicClock: MonotonicClock = {
  nowMs: () => performance.now(),
};
