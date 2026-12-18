// Node timer adapter implementing the domain's SleepPort and TimerPort (workspaces-h0tmy, HEX-005).
// All scheduled timers are unref'd so background rotation / polling timers never pin process exit.
import type { SleepPort, TimerHandle, TimerPort } from "../domain/timer-edge.js";

export const nodeSleep: SleepPort = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export const nodeTimerPort: TimerPort = {
  defer(fn: () => void, ms: number): TimerHandle {
    const handle = setTimeout(fn, ms);
    if (typeof handle.unref === "function") handle.unref();
    return {
      cancel: () => {
        clearTimeout(handle);
      },
    };
  },
  repeat(fn: () => void, ms: number): TimerHandle {
    const handle = setInterval(fn, ms);
    if (typeof handle.unref === "function") handle.unref();
    return {
      cancel: () => {
        clearInterval(handle);
      },
    };
  },
};
