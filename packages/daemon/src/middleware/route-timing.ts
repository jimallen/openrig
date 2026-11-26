import { performance } from "node:perf_hooks";
import type { MiddlewareHandler } from "hono";
import { expensiveRouteLabel, type RouteTimingRecorder } from "../domain/route-timing-recorder.js";

/**
 * The single timing middleware (OPR.0.4.3.21; moved out of the domain by workspaces-egy6.2): the HTTP edge of RouteTimingRecorder.
 * Measures wall-clock around `next()` and records ONLY when the request maps to an expensive route label.
 */
export function createRouteTimingMiddleware(recorder: RouteTimingRecorder): MiddlewareHandler {
  return async (c, next) => {
    const label = expensiveRouteLabel(c.req.method, c.req.path);
    if (!label) {
      await next();
      return;
    }
    const startedAt = performance.now();
    try {
      await next();
    } finally {
      recorder.record(label, performance.now() - startedAt);
    }
  };
}
