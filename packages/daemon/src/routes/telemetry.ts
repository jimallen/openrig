// 51-08 A3 — the telemetry read surface over usage_samples (plan-lock rev-1).
// Serves the ONE projection (usage-series.ts) that also backs the CLI (PM
// decision 4) — facts only; thresholds and judgments live at the edge (the
// oversight detector). Option-A bar: no account identity in any response.
import type { Hono } from "hono";
import { createRouteApp } from "../middleware/json-body-error.js";
import { usageSeriesRowView, type UsageSamples } from "../domain/usage-samples.js";
import type { PiUsage } from "../domain/provider/pi/pi-usage-ledger.js";
import { queryUsageSeries, computeTopBurn, computeCostView } from "../domain/usage-series.js";
import { readTelemetryPage, TelemetryInputError, type QueueTransitionTelemetry, type TelemetryHistoryFacts, type TelemetrySource } from "../domain/finite-telemetry.js";
import { timeTextOf } from "../domain/time-values.js";

export interface TelemetryRouteDeps {
  history: (queue?: QueueTransitionTelemetry) => TelemetryHistoryFacts;
  /** The usage series (workspaces-pocg.9 U6a): what the three /usage reads are answered from. */
  usageSamples: () => UsageSamples;
  /** Pi's usage ledger contributes seat estimates to the cost view. */
  piUsage: () => PiUsage;
  /** injectable clock so tests and VM seeds are deterministic */
  nowIso?: () => string;
  source?: TelemetrySource;
  /** The queue-transitions stream's port (workspaces-pocg.9.10 Q2c-1): unwired, that stream answers 503. */
  queueTransitions?: () => QueueTransitionTelemetry | undefined;
}

export function telemetryRoutes(deps: TelemetryRouteDeps): Hono {
  const app = createRouteApp();
  const now = deps.nowIso ?? (() => new Date().toISOString());

  for (const [path, stream] of [["/v1/events", "events"], ["/v1/queue-transitions", "queue-transitions"], ["/v1/nodes/:nodeId/tenures", "tenures"]] as const) {
    app.get(path, (c) => {
      try {
        const input = { cursor: c.req.query("cursor"), start: c.req.query("start"), limit: c.req.query("limit"),
          nodeId: stream === "tenures" ? c.req.param("nodeId") : c.req.query("nodeId"), rigId: c.req.query("rigId"), qitemId: c.req.query("qitemId") };
        const queue = stream === "queue-transitions" ? deps.queueTransitions?.() : undefined;
        return c.json(readTelemetryPage(deps.history(queue), deps.source ?? { hostId: null, bootEpoch: null }, stream, input, now()));
      } catch (error) {
        if (error instanceof TelemetryInputError) return c.json({ code: "telemetry_invalid_request", error: error.message }, 400);
        // Database paths, SQL and stored content are not an error-response surface.
        return c.json({ code: "telemetry_read_unavailable", error: "Telemetry history could not be read.", coverage: { status: "unavailable", historyCompleteness: "unknown" } }, 503);
      }
    });
  }

  const nonEmpty = (v: string | undefined): string | undefined => (v !== undefined && v.length > 0 ? v : undefined);

  app.get("/usage/series", (c) => {
    const seat = nonEmpty(c.req.query("seat"));
    const lane = c.req.query("lane");
    const rawSince = nonEmpty(c.req.query("since"));
    const rawUntil = nonEmpty(c.req.query("until"));
    const sinceIso = rawSince ? timeTextOf(rawSince) : undefined;
    const untilIso = rawUntil ? timeTextOf(rawUntil) : undefined;
    const limitRaw = c.req.query("limit");
    if (lane && lane !== "context" && lane !== "provider_window") {
      return c.json({ error: `unknown lane "${lane}" — known: context, provider_window` }, 400);
    }
    let limit: number | undefined;
    if (limitRaw !== undefined) {
      limit = Number(limitRaw);
      if (!Number.isFinite(limit) || limit < 1) {
        return c.json({ error: `invalid limit "${limitRaw}" — must be a positive number` }, 400);
      }
    }
    try {
      const rows = queryUsageSeries(deps.usageSamples(), {
        seatSession: seat,
        lane: lane as "context" | "provider_window" | undefined,
        sinceIso,
        untilIso,
        limit,
      });
      return c.json({ rows: rows.map(usageSeriesRowView) });
    } catch {
      return c.json({ code: "telemetry_read_unavailable", error: "Telemetry usage could not be read." }, 503);
    }
  });

  // OPR.0.7.0.2: what each seat's harness reports about cost, labelled; absent and stale stay visible.
  app.get("/usage/cost", (c) => {
    const seat = nonEmpty(c.req.query("seat"));
    try {
      return c.json(computeCostView(deps.usageSamples(), deps.piUsage(), { nowIso: now(), seatSession: seat }));
    } catch {
      return c.json({ code: "telemetry_read_unavailable", error: "Telemetry usage could not be read." }, 503);
    }
  });

  app.get("/usage/top", (c) => {
    const windowRaw = c.req.query("window_hours") ?? "1";
    const windowHours = Number(windowRaw);
    if (!Number.isFinite(windowHours) || windowHours <= 0) {
      return c.json({ error: `invalid window_hours "${windowRaw}" — must be a positive number of hours` }, 400);
    }
    const topRaw = c.req.query("top");
    let topN: number | undefined;
    if (topRaw !== undefined) {
      topN = Number(topRaw);
      if (!Number.isFinite(topN) || topN < 1) {
        return c.json({ error: `invalid top "${topRaw}" — must be a positive count` }, 400);
      }
    }
    const nowIso = now();
    const since = new Date(new Date(nowIso).getTime() - windowHours * 3_600_000);
    if (!Number.isFinite(since.getTime())) {
      return c.json({ error: `invalid window_hours "${windowRaw}" — exceeds the supported date range` }, 400);
    }
    try {
      return c.json(computeTopBurn(deps.usageSamples(), { windowHours, nowIso, topN }));
    } catch {
      return c.json({ code: "telemetry_read_unavailable", error: "Telemetry usage could not be read." }, 503);
    }
  });

  return app;
}
