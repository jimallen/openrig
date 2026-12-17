import type { MiddlewareHandler } from "hono";
import type { MonotonicClock } from "../domain/monotonic-clock.js";
import type { SlowOperationInstrumentation } from "../domain/slow-op-recorder.js";

// The request-timing MIDDLEWARE, extracted as a wired seam (OPR request-observer); moved out of the domain by workspaces-egy6.2. It is
// MEASUREMENT-ONLY: the observer is invoked in a `finally` and isolated in its own try/catch, so a
// throwing observer can NEVER replace the route's real status/body. `clock` is an injected MonotonicClock
// so the recorded durations are DETERMINISTIC under test — the same injectable-clock
// discipline as the compaction-restore + mission-bucket seams. server.ts wires this via
// `app.use("*", createSlowOpRequestMiddleware(recorder, nodeMonotonicClock))`; the startup-wiring pin proves that enable path.
export function createSlowOpRequestMiddleware(
  recorder: Pick<SlowOperationInstrumentation, "recordRequest">,
  clock: MonotonicClock,
): MiddlewareHandler {
  return async (c, next) => {
    const startedAt = clock.nowMs();
    try {
      await next();
    } finally {
      try {
        recorder.recordRequest?.(`${c.req.method} ${c.req.path}`, clock.nowMs() - startedAt);
      } catch (error) {
        // A measurement throw must never re-enter Hono control flow (would turn the route into a 500).
        console.error("[slow-operation] request observer failed", error);
      }
    }
  };
}
