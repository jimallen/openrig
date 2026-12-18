import { c5ClockFromIso } from "./helpers/c5-real-clocks.js";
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
import { parseInstant, timeTextOf } from "../src/domain/time-values.js";
import { usageSeriesRowView } from "../src/domain/usage-samples.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { must } from "./helpers/must.js";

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
        sampledAt: timeTextOf(at),
        totalInputTokens: tin,
        totalOutputTokens: 0,
        usedPercentage: 10,
      },
      parseInstant(at),
    );
  seed("burner@r", "2026-08-07T10:00:00.000Z", 100_000);
  seed("burner@r", "2026-08-07T12:00:00.000Z", 700_000);
  seed("calm@r", "2026-08-07T10:00:00.000Z", 1_000);
  seed("calm@r", "2026-08-07T12:00:00.000Z", 2_000);
  return db;
}

function appWith(db: Database, nowIso: string): Hono {
  const app = new Hono();
  app.route("/api/telemetry", telemetryRoutes({ history: () => new SqliteTelemetryHistoryFacts(db), usageSamples: () => new SqliteUsageSamples(db), piUsage: () => new SqlitePiUsage(db), clock: c5ClockFromIso(() => nowIso) }));
  return app;
}

describe("telemetry routes", () => {
  const NOW = "2026-08-07T12:30:00.000Z";

  // workspaces-pocg.15: each time below is stored without milliseconds, the same moment as its canonical spelling, so only a reader that
  // re-writes the time (its parsed instant reads "...00.000Z") could tell the two apart.
  it("serves the usage series, top burn and cost times as the text the store holds, each in its own position (workspaces-pocg.15)", async () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const store = new SqliteUsageSamples(db);
      const nonCanonicalCaptured: string[] = [];
      for (const [sampled, captured, input, cost] of [["2026-08-07T11:00:00Z", "2026-08-07T11:00:01Z", 100, 1.5], ["2026-08-07T11:30:00Z", "2026-08-07T11:30:01Z", 900, 2.5]] as const) {
        store.appendContextSample({ nodeId: mintNodeId("n-text"), seatSession: "text@r", source: "claude_statusline_json", sampledAt: timeTextOf(sampled),
          totalInputTokens: input, totalOutputTokens: 0, usedPercentage: 10, nativeSessionId: "s1", clientCostEstimateUsd: cost }, parseInstant(captured.replace("Z", ".000Z")));
        nonCanonicalCaptured.push(captured);
      }
      store.appendProviderWindowSample({ seatSession: "text@r", window: "five_hour", usedPercent: 40, resetsAt: timeTextOf("2026-08-07T15:00:00Z"),
        asOf: "2026-08-07T11:30:00Z" }, parseInstant("2026-08-07T11:30:02.000Z"));
      nonCanonicalCaptured.push("2026-08-07T11:30:02Z");
      const ids = db.prepare("SELECT id FROM usage_samples ORDER BY id").pluck().all();
      const rewriteCaptured = db.prepare("UPDATE usage_samples SET captured_at = ? WHERE id = ?");
      for (let i = 0; i < ids.length; i++) rewriteCaptured.run(must(nonCanonicalCaptured[i]), ids[i]);
      const stored = db.prepare("SELECT sampled_at, captured_at, resets_at FROM usage_samples ORDER BY id").all() as { sampled_at: string | null; captured_at: string; resets_at: string | null }[];
      expect(stored.map((r) => r.captured_at)).toEqual(["2026-08-07T11:00:01Z", "2026-08-07T11:30:01Z", "2026-08-07T11:30:02Z"]);
      const app = appWith(db, NOW);
      const { rows } = await (await app.request("/api/telemetry/usage/series?seat=text%40r")).json() as { rows: Record<string, unknown>[] };
      expect(rows.map((r) => [r["sampledAt"], r["capturedAt"], r["resetsAt"]])).toEqual(stored.map((r) => [r.sampled_at, r.captured_at, r.resets_at]));
      const domainKeys = queryUsageSeries(new SqliteUsageSamples(db), { seatSession: "text@r" }).map((r) => Object.keys(r));
      expect(rows.map((r) => Object.keys(r))).toEqual(domainKeys);
      const top = await (await app.request("/api/telemetry/usage/top?window_hours=4")).json() as { ranked: { seatSession: string; windows: { resetsAt: string | null }[] }[] };
      expect(must(top.ranked.find((r) => r.seatSession === "text@r")).windows.map((w) => w.resetsAt)).toEqual(["2026-08-07T15:00:00Z"]);
      const cost = await (await app.request("/api/telemetry/usage/cost?seat=text%40r")).json() as { seats: { seatSession: string; window: { since: string; asOf: string } }[] };
      expect(must(cost.seats.find((r) => r.seatSession === "text@r")).window).toMatchObject({ since: "2026-08-07T11:00:00Z", asOf: "2026-08-07T11:30:00Z" });
    } finally { db.close(); }
  });

  it("series, top and cost preserve the complete base projection results in order", async () => {
    const db = seeded();
    try {
      const samples = new SqliteUsageSamples(db);
      const app = appWith(db, NOW);
      const series = await app.request("/api/telemetry/usage/series?seat=burner%40r");
      expect(await series.json()).toEqual({ rows: queryUsageSeries(samples, { seatSession: "burner@r", lane: undefined, sinceIso: undefined, untilIso: undefined, limit: undefined }).map(usageSeriesRowView) });
      const top = await app.request("/api/telemetry/usage/top?window_hours=4&top=2");
      expect(await top.json()).toEqual(computeTopBurn(samples, { windowHours: 4, nowIso: NOW, topN: 2 }));
      const cost = await app.request("/api/telemetry/usage/cost?seat=burner%40r");
      expect(await cost.json()).toEqual(computeCostView(samples, new SqlitePiUsage(db), { nowIso: NOW, seatSession: "burner@r" }));
    } finally { db.close(); }
  });

  it("GET /usage/series serves raw rows for a seat, and no response key carries account identity", async () => {
    const app = appWith(seeded(), NOW);
    const res = await app.request("/api/telemetry/usage/series?seat=burner%40r");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rows: Record<string, unknown>[] };
    expect(body.rows.length).toBe(2);
    expect(must(body.rows[0])["seatSession"]).toBe("burner@r");
    expect(JSON.stringify(body).toLowerCase()).not.toContain("account");
  });

  it("GET /usage/top ranks the burner top-1 with tokens/hour computed from the series", async () => {
    const app = appWith(seeded(), NOW);
    const res = await app.request("/api/telemetry/usage/top?window_hours=4&top=10");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ranked: { seatSession: string; tokensPerHour: number }[];
      unknown: unknown[];
      totalRankedSeats: number;
    };
    expect(must(body.ranked[0]).seatSession).toBe("burner@r");
    expect(must(body.ranked[0]).tokensPerHour).toBe(300_000);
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
