import { SqliteTelemetryHistoryFacts } from "../src/adapters/sqlite-telemetry-history-facts.js";
// 51-08 A3 — telemetry routes: the series + top-N burn served over HTTP from
// the ONE projection (PM decision 4: one projection, CLI + HTTP both).
// RED-first: written before routes/telemetry.ts existed.
import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import BetterSqlite3, { type Database } from "better-sqlite3";
import { usageSamplesSchema } from "../src/db/migrations/062_usage_samples.js";
import { SqliteUsageSamples } from "../src/adapters/sqlite-usage-samples.js";
import { queryUsageSeries, computeTopBurn, computeCostView } from "../src/domain/usage-series.js";
import { telemetryRoutes } from "../src/routes/telemetry.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { SqlitePiUsage } from "../src/adapters/sqlite-pi-usage.js";
import { SqlitePdaUsage } from "../src/adapters/sqlite-pda-usage.js";

function seeded(): Database {
  const db = new BetterSqlite3(":memory:");
  db.exec(usageSamplesSchema.sql);
  const store = new SqliteUsageSamples(db);
  const seed = (seat: string, at: string, tin: number) =>
    store.appendContextSample(
      {
        nodeId: mintNodeId(`n-${seat}`),
        seatSession: seat,
        source: "claude_statusline_json",
        sampledAt: at,
        totalInputTokens: tin,
        totalOutputTokens: 0,
        usedPercentage: 10,
      },
      at,
    );
  seed("burner@r", "2026-08-07T10:00:00.000Z", 100_000);
  seed("burner@r", "2026-08-07T12:00:00.000Z", 700_000);
  seed("calm@r", "2026-08-07T10:00:00.000Z", 1_000);
  seed("calm@r", "2026-08-07T12:00:00.000Z", 2_000);
  return db;
}

function appWith(db: Database, nowIso: string): Hono {
  const app = new Hono();
  app.route("/api/telemetry", telemetryRoutes({ history: () => new SqliteTelemetryHistoryFacts(db), usageSamples: () => new SqliteUsageSamples(db), piUsage: () => new SqlitePiUsage(db), pdaUsage: () => new SqlitePdaUsage(db), nowIso: () => nowIso }));
  return app;
}

describe("telemetry routes", () => {
  const NOW = "2026-08-07T12:30:00.000Z";

  it("series, top and cost preserve the complete base projection results in order", async () => {
    const db = seeded();
    try {
      const samples = new SqliteUsageSamples(db);
      const app = appWith(db, NOW);
      const series = await app.request("/api/telemetry/usage/series?seat=burner%40r");
      expect(await series.json()).toEqual({ rows: queryUsageSeries(samples, { seatSession: "burner@r", lane: undefined, sinceIso: undefined, untilIso: undefined, limit: undefined }) });
      const top = await app.request("/api/telemetry/usage/top?window_hours=4&top=2");
      expect(await top.json()).toEqual(computeTopBurn(samples, { windowHours: 4, nowIso: NOW, topN: 2 }));
      const cost = await app.request("/api/telemetry/usage/cost?seat=burner%40r");
      expect(await cost.json()).toEqual(computeCostView(samples, new SqlitePiUsage(db), new SqlitePdaUsage(db), { nowIso: NOW, seatSession: "burner@r" }));
    } finally { db.close(); }
  });

  it("GET /usage/series serves raw rows for a seat, and no response key carries account identity", async () => {
    const app = appWith(seeded(), NOW);
    const res = await app.request("/api/telemetry/usage/series?seat=burner%40r");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rows: Array<Record<string, unknown>> };
    expect(body.rows.length).toBe(2);
    expect(body.rows[0]!.seatSession).toBe("burner@r");
    expect(JSON.stringify(body).toLowerCase()).not.toContain("account");
  });

  it("GET /usage/top ranks the burner top-1 with tokens/hour computed from the series", async () => {
    const app = appWith(seeded(), NOW);
    const res = await app.request("/api/telemetry/usage/top?window_hours=4&top=10");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ranked: Array<{ seatSession: string; tokensPerHour: number }>;
      unknown: unknown[];
      totalRankedSeats: number;
    };
    expect(body.ranked[0]!.seatSession).toBe("burner@r");
    expect(body.ranked[0]!.tokensPerHour).toBe(300_000);
    expect(body.totalRankedSeats).toBe(2);
  });

  it.each(["2500000000", "1e308"])("out-of-range finite window %s returns 400", async (window) => {
    const db = seeded();
    try {
      const res = await appWith(db, NOW).request(`/api/telemetry/usage/top?window_hours=${window}`);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toMatch(/supported date range/);
    } finally {
      db.close();
    }
  });

  it("invalid window_hours is a teaching 400, never a silent default", async () => {
    const app = appWith(seeded(), NOW);
    const res = await app.request("/api/telemetry/usage/top?window_hours=zero");
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/window_hours/);
  });
});
