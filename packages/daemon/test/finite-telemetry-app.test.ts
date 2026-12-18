import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { SqliteTelemetryHistoryFacts } from "../src/adapters/sqlite-telemetry-history-facts.js";
import { SqliteUsageSamples } from "../src/adapters/sqlite-usage-samples.js";
import { SqlitePiUsage } from "../src/adapters/sqlite-pi-usage.js";
import { describe, expect, it, vi } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { computeCostView } from "../src/domain/usage-series.js";
import { mintBootEpoch, parseInstant, timeTextOf } from "../src/domain/time-values.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { usageSeriesRowView } from "../src/domain/usage-samples.js";

describe("finite telemetry app registration", () => {
  it("preserves legacy app construction and reports an unavailable epoch honestly", async () => {
    const db = createFullTestDb();
    try {
      // The shared fixture deliberately omits the lifecycle store and epoch.
      const { app } = createTestApp(db);
      const response = await app.request("/api/telemetry/v1/events");
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ code: "telemetry_read_unavailable" });
    } finally { db.close(); }
  });

  it("binds the real server registration to the supplied process boot epoch", async () => {
    const db = createFullTestDb();
    try {
      const { app } = createTestApp(db, { appDeps: { daemonBootEpoch: mintBootEpoch("fixture-process-boot") } });
      const response = await app.request("/api/telemetry/v1/events");
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        source: { bootEpoch: "fixture-process-boot", sequenceSpaceId: null },
        rows: [],
        coverage: { gaps: [{ code: "historical_events_not_read", through: "0" }] },
      });
    } finally { db.close(); }
  });

  it("constructs supplied usage ports only when the route needs each one", async () => {
    const db = createDb(); migrate(db, ALL_MIGRATIONS);
    try {
      const calls: string[] = [];
      const telemetryUsage = {
        usageSamples: () => { calls.push("samples"); return new SqliteUsageSamples(db); },
        piUsage: () => { calls.push("pi"); return new SqlitePiUsage(db); },
      };
      const { app } = createTestApp(db, { appDeps: { telemetryUsage } });
      expect(calls).toEqual([]);
      expect((await app.request("/api/telemetry/usage/series")).status).toBe(200);
      expect(calls).toEqual(["samples"]);
      expect((await app.request("/api/telemetry/usage/cost")).status).toBe(200);
      expect(calls).toEqual(["samples", "samples", "pi"]);
    } finally { db.close(); }
  });

  it("separate history and usage connections return the complete usage rows from the supplied port", async () => {
    const db = createDb(); const usageDb = createDb();
    migrate(db, ALL_MIGRATIONS); migrate(usageDb, ALL_MIGRATIONS);
    try {
      const samples = new SqliteUsageSamples(usageDb);
      for (const [at, input] of [["2026-10-04T09:00:00.000Z", 10], ["2026-10-04T09:01:00.000Z", 25]] as const) {
        samples.appendContextSample({ nodeId: mintNodeId("node-a"), seatSession: "seat@rig", source: "claude_statusline_json", sampledAt: timeTextOf(at), totalInputTokens: input, totalOutputTokens: 0, usedPercentage: 10 }, parseInstant(at));
      }
      const baseline = new SqliteUsageSamples(usageDb).series({ seatSession: "seat@rig" });
      expect(baseline).toHaveLength(2);
      expect(new SqliteUsageSamples(db).series({ seatSession: "seat@rig" })).toEqual([]);
      const { app } = createTestApp(db, { appDeps: {
        daemonBootEpoch: mintBootEpoch("fixture-process-boot"),
        telemetryHistory: () => new SqliteTelemetryHistoryFacts(db),
        telemetryUsage: { usageSamples: () => new SqliteUsageSamples(usageDb), piUsage: () => new SqlitePiUsage(usageDb) },
      } });
      const usage = await app.request("/api/telemetry/usage/series?seat=seat%40rig");
      expect(usage.status).toBe(200);
      expect(await usage.json()).toEqual({ rows: baseline.map(usageSeriesRowView) });
      expect((await app.request("/api/telemetry/v1/events?start=retained")).status).toBe(200);
    } finally { db.close(); usageDb.close(); }
  });

  it("the cost route preserves full Pi ledger projection from the supplied usage ports", async () => {
    const db = createDb(); const usageDb = createDb();
    migrate(db, ALL_MIGRATIONS); migrate(usageDb, ALL_MIGRATIONS);
    const now = "2026-11-23T09:00:20.000Z";
    vi.useFakeTimers(); vi.setSystemTime(new Date(now));
    try {
      const pi = new SqlitePiUsage(usageDb);
      pi.record({ seatSession: "p@r", nodeId: null, generation: null, piSessionId: "s1", facts: [
        { entryId: "p1", parentEntryId: null, entryTimestamp: timeTextOf("2026-11-23T09:00:01.000Z"), kind: "assistant", usageCategory: null,
          provider: "openrouter", model: "m", input: 1, output: 2, cacheRead: 0, cacheWrite: 0, costTotal: 0.01, stopReason: "stop", origin: "own" },
      ] }, parseInstant(now));

      const samples = new SqliteUsageSamples(usageDb);
      const expected = computeCostView(samples, pi, { nowIso: now });
      expect(expected.seats.map((seat) => seat.seatSession).sort()).toEqual(["p@r"]);
      const { app } = createTestApp(db, { appDeps: { telemetryUsage: { usageSamples: () => new SqliteUsageSamples(usageDb), piUsage: () => new SqlitePiUsage(usageDb) } } });
      const response = await app.request("/api/telemetry/usage/cost");
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(expected);
    } finally { vi.useRealTimers(); db.close(); usageDb.close(); }
  });

  describe.each(["series", "cost", "top"] as const)("usage %s unavailable", (endpoint) => {
    it("returns 503 JSON when the usage port is unwired", async () => {
      const db = createFullTestDb();
      const errors = vi.spyOn(console, "error").mockImplementation(() => { return; });
      try {
        const { app } = createTestApp(db, { appDeps: { daemonBootEpoch: mintBootEpoch("fixture-process-boot"), telemetryUsage: undefined } });
        const response = await app.request(`/api/telemetry/usage/${endpoint}`);
        expect(response.status).toBe(503);
        expect(response.headers.get("content-type")).toContain("application/json");
        expect(await response.json()).toMatchObject({ code: "telemetry_read_unavailable" });
        expect((await app.request("/api/telemetry/v1/events?start=retained")).status).toBe(200);
      } finally { errors.mockRestore(); db.close(); }
    });

    it("returns 503 JSON when the usage database is closed", async () => {
      const db = createFullTestDb();
      const usageDb = createDb(); migrate(usageDb, ALL_MIGRATIONS);
      const samples = new SqliteUsageSamples(usageDb); const pi = new SqlitePiUsage(usageDb);
      const { app } = createTestApp(db, { appDeps: { telemetryUsage: { usageSamples: () => samples, piUsage: () => pi } } });
      usageDb.close();
      const errors = vi.spyOn(console, "error").mockImplementation(() => { return; });
      try {
        const response = await app.request(`/api/telemetry/usage/${endpoint}`);
        expect(response.status).toBe(503);
        expect(response.headers.get("content-type")).toContain("application/json");
        expect(await response.json()).toMatchObject({ code: "telemetry_read_unavailable" });
      } finally { errors.mockRestore(); db.close(); }
    });
  });

  it("keeps invalid usage arguments at 400 when the usage port is unwired", async () => {
    const db = createFullTestDb();
    try {
      const { app } = createTestApp(db, { appDeps: { telemetryUsage: undefined } });
      expect((await app.request("/api/telemetry/usage/series?lane=invalid")).status).toBe(400);
      expect((await app.request("/api/telemetry/usage/top?window_hours=0")).status).toBe(400);
    } finally { db.close(); }
  });

  it("treats a failed Pi ledger factory as unavailable without exposing its details", async () => {
    const db = createFullTestDb();
    try {
      const { app } = createTestApp(db, { appDeps: { telemetryUsage: {
        usageSamples: () => new SqliteUsageSamples(db),
        piUsage: () => { throw new Error("private ledger path"); },
      } } });
      const response = await app.request("/api/telemetry/usage/cost");
      expect(response.status).toBe(503);
      const body = await response.text();
      expect(JSON.parse(body)).toMatchObject({ code: "telemetry_read_unavailable" });
      expect(body).not.toContain("private ledger path");
    } finally { db.close(); }
  });

  it("an unwired history port reports the existing unavailable answer", async () => {
    const db = createFullTestDb();
    try {
      const { app } = createTestApp(db, { appDeps: { daemonBootEpoch: mintBootEpoch("fixture-process-boot"), telemetryHistory: undefined } });
      const response = await app.request("/api/telemetry/v1/events?start=retained");
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ code: "telemetry_read_unavailable" });
    } finally { db.close(); }
  });

  it("refuses queue reads from a history port on another connection", async () => {
    const db = createDb(); const other = createDb();
    migrate(db, ALL_MIGRATIONS); migrate(other, ALL_MIGRATIONS);
    try {
      const queueRepo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const { app } = createTestApp(db, { appDeps: { daemonBootEpoch: mintBootEpoch("fixture-process-boot"), queueRepo, telemetryHistory: (queue) => new SqliteTelemetryHistoryFacts(other, queue) } });
      expect((await app.request("/api/telemetry/v1/queue-transitions?start=retained")).status).toBe(503);
      expect((await app.request("/api/telemetry/v1/events?start=retained")).status).toBe(200);
    } finally { db.close(); other.close(); }
  });

  it("Q2c-1: the real server registration answers the queue-transitions stream through the repository's port (not unavailable)", async () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const queueRepo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const { app } = createTestApp(db, { appDeps: { daemonBootEpoch: mintBootEpoch("fixture-process-boot"), queueRepo } });
      const response = await app.request("/api/telemetry/v1/queue-transitions");
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ rows: [] });
    } finally { db.close(); }
  });
});
