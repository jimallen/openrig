import { Hono } from "hono";
import { healthSummaryRoutes } from "../src/routes/health-summary.js";
import { SqliteContextUsageSamples } from "../src/adapters/sqlite-context-usage-samples.js";
// Operator Surface Reconciliation v0 — health summary tests.
//
// Pins the daemon-side aggregation helpers consumed by /api/health-summary/*.
// Both `computeNodeHealthSummary` and `computeContextHealthSummary` are
// pure functions over already-shipped tables; tests build a small
// fixture DB and assert the rolled-up counts.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import {
  computeContextHealthSummary,
  computeNodeHealthSummary,
} from "../src/domain/steering/health-summary.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { parseInstant, storedTimeOf } from "../src/domain/time-values.js";

describe("Operator Surface Reconciliation v0 — health summary", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  });

  afterEach(() => db.close());

  it("the context route reads the supplied samples and reports a missing port", async () => {
    const app: Hono<{ Variables: {
      rigRepo: RigRepository;
      seatInventory: ReturnType<typeof inventoryOver>;
      contextUsageStore: { healthSamples: { allCurrent: () => { usedPercentage: number; sampledAt: null }[] } };
    } }> = new Hono();
    app.use("*", async (c, next) => {
      c.set("rigRepo", rigRepo);
      c.set("seatInventory", inventoryOver(db));
      if (c.req.header("x-samples") === "yes") c.set("contextUsageStore", { healthSamples: { allCurrent: () => [{ usedPercentage: 92, sampledAt: null }] } });
      await next();
    });
    app.route("/", healthSummaryRoutes());
    const available = await app.request("/context", { headers: { "x-samples": "yes" } });
    expect(available.status).toBe(200);
    expect(await available.json()).toMatchObject({ total: 1, critical: 1, byFreshness: { none: 1 } });
    const unavailable = await app.request("/context");
    expect(unavailable.status).toBe(503);
  });

  it("the context route supplies the current clock for freshness", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2000-01-01T00:00:00.000Z"));
    try {
      const app: Hono<{ Variables: {
        rigRepo: RigRepository;
        seatInventory: ReturnType<typeof inventoryOver>;
        contextUsageStore: { healthSamples: { allCurrent: () => { usedPercentage: number; sampledAt: ReturnType<typeof storedTimeOf> }[] } };
      } }> = new Hono();
      app.use("*", async (c, next) => {
        c.set("rigRepo", rigRepo);
        c.set("seatInventory", inventoryOver(db));
        c.set("contextUsageStore", { healthSamples: { allCurrent: () => [
          { usedPercentage: 50, sampledAt: storedTimeOf("1999-12-31T23:55:00.000Z") },
        ] } });
        await next();
      });
      app.route("/", healthSummaryRoutes());
      const response = await app.request("/context");
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ byFreshness: { fresh: 1, stale: 0, none: 0 } });
    } finally { vi.useRealTimers(); }
  });

  describe("computeNodeHealthSummary", () => {
    it("returns zeros when no rigs exist", () => {
      const out = computeNodeHealthSummary({ inventory: inventoryOver(db), rigRepo });
      expect(out).toEqual({ total: 0, bySessionStatus: {}, byLifecycle: {}, attentionRequired: 0 });
    });

    it("aggregates node sessionStatus across rigs", () => {
      const rigA = rigRepo.createRig("rig-a");
      const rigB = rigRepo.createRig("rig-b");
      rigRepo.addNode(rigA.id, mintLogicalId("alpha"), { role: "worker" });
      rigRepo.addNode(rigA.id, mintLogicalId("beta"), { role: "worker" });
      rigRepo.addNode(rigB.id, mintLogicalId("gamma"), { role: "worker" });
      const out = computeNodeHealthSummary({ inventory: inventoryOver(db), rigRepo });
      expect(out.total).toBe(3);
      // Without sessions seeded, sessionStatus defaults to null/unknown.
      expect(Object.values(out.bySessionStatus).reduce((a, b) => a + b, 0)).toBe(3);
    });
  });

  describe("computeContextHealthSummary", () => {
    it("uses the supplied clock for the freshness boundary", () => {
      const deps = { clock: { now: () => parseInstant("2000-01-01T00:00:00.000Z") }, samples: { allCurrent: () => [
        { usedPercentage: 50, sampledAt: storedTimeOf("1999-12-31T23:55:00.000Z") },
        { usedPercentage: 50, sampledAt: storedTimeOf("1999-12-31T23:54:59.000Z") },
      ] } };
      expect(computeContextHealthSummary(deps).byFreshness).toEqual({ fresh: 1, stale: 1, none: 0 });
    });
    function insertContextUsage(nodeId: string, usedPercentage: number | null, sampledAt: string | null): void {
      // Insert a node row so the FK on context_usage(node_id) is satisfied.
      const rig = rigRepo.createRig(`rig-${nodeId}`);
      const node = rigRepo.addNode(rig.id, mintLogicalId(nodeId), { role: "worker" });
      db.prepare(
        `INSERT INTO context_usage (node_id, availability, used_percentage, sampled_at, updated_at)
         VALUES (?, 'known', ?, ?, ?)`
      ).run(node.id, usedPercentage, sampledAt, new Date().toISOString());
    }

    it("summarizes the samples supplied by the context usage port", () => {
      const deps = { clock: systemClock, samples: { allCurrent: () => [{ usedPercentage: 91, sampledAt: null }] } };
      const out = computeContextHealthSummary(deps);
      expect(out.total).toBe(1);
      expect(out.critical).toBe(1);
      expect(out.byFreshness["none"]).toBe(1);
    });

    it("returns zeros when no context usage rows exist", () => {
      const out = computeContextHealthSummary({ clock: systemClock, samples: new SqliteContextUsageSamples(db) });
      expect(out.total).toBe(0);
      expect(out.critical).toBe(0);
      expect(out.warning).toBe(0);
      expect(out.stale).toBe(0);
    });

    it("classifies usedPercentage into urgency buckets (critical ≥80, warning ≥60, low otherwise)", () => {
      insertContextUsage("crit", 92, new Date().toISOString());
      insertContextUsage("warn", 70, new Date().toISOString());
      insertContextUsage("ok-1", 25, new Date().toISOString());
      insertContextUsage("ok-2", 0, new Date().toISOString());
      insertContextUsage("unknown", null, new Date().toISOString());
      const out = computeContextHealthSummary({ clock: systemClock, samples: new SqliteContextUsageSamples(db) });
      expect(out.total).toBe(5);
      expect(out.critical).toBe(1);
      expect(out.warning).toBe(1);
      expect(out.byUrgency["low"]).toBe(2);
      expect(out.byUrgency["unknown"]).toBe(1);
    });

    it.each([
      ["BLOB", Buffer.from("bad")], ["TEXT", "bad"], ["infinity", Number.POSITIVE_INFINITY], ["negative infinity", Number.NEGATIVE_INFINITY],
    ])("classifies a %s stored percentage as unavailable", (_kind, bad) => {
      insertContextUsage("damaged", 50, null);
      db.prepare("UPDATE context_usage SET used_percentage = ?").run(bad);
      const samples = new SqliteContextUsageSamples(db);
      expect(samples.allCurrent()[0]?.usedPercentage).toEqual({ kind: "unavailable", reason: "stored percentage is not finite" });
      const out = computeContextHealthSummary({ clock: systemClock, samples });
      expect(out.byUrgency["unknown"]).toBe(1);
      expect(out.critical).toBe(0);
      expect(out.warning).toBe(0);
    });

    it("returns no samples when the context usage table is unavailable", () => {
      db.exec("DROP TABLE context_usage");
      expect(new SqliteContextUsageSamples(db).allCurrent()).toEqual([]);
    });

    it.each(["not-a-date", "2026-02-30T00:00:00.000Z", "2025-12-31T21:58:00-02:00"])(
      "does not count unreadable stored sample time %s as fresh", (sampledAt) => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
        try {
          insertContextUsage("unreadable", 30, sampledAt);
          expect(computeContextHealthSummary({ clock: systemClock, samples: new SqliteContextUsageSamples(db) }).byFreshness)
            .toEqual({ fresh: 0, stale: 0, none: 1 });
        } finally { vi.useRealTimers(); }
      },
    );

    it("reads SQLite datetime text as UTC when calculating freshness", () => {
      const previousTz = process.env["TZ"];
      process.env["TZ"] = "America/Los_Angeles";
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      try {
        insertContextUsage("sqlite-utc", 30, "2025-12-31 23:54:00");
        expect(computeContextHealthSummary({ clock: systemClock, samples: new SqliteContextUsageSamples(db) }).byFreshness)
          .toEqual({ fresh: 0, stale: 1, none: 0 });
      } finally {
        vi.useRealTimers();
        if (previousTz === undefined) delete process.env["TZ"];
        else process.env["TZ"] = previousTz;
      }
    });

    it("classifies invalid sample text and offsets as having no readable time", () => {
      insertContextUsage("invalid", 30, "not-a-date");
      insertContextUsage("offset", 30, "2000-01-01T00:00:00+03:00");
      const out = computeContextHealthSummary({ clock: systemClock, samples: new SqliteContextUsageSamples(db) });
      expect(out.byFreshness).toEqual({ fresh: 0, stale: 0, none: 2 });
    });

    it("classifies samples older than 300s as stale", () => {
      insertContextUsage("fresh", 50, new Date().toISOString());
      insertContextUsage("stale", 50, new Date(Date.now() - 600_000).toISOString()); // 10 minutes ago
      insertContextUsage("none", 50, null);
      const out = computeContextHealthSummary({ clock: systemClock, samples: new SqliteContextUsageSamples(db) });
      expect(out.byFreshness["fresh"]).toBe(1);
      expect(out.byFreshness["stale"]).toBe(1);
      expect(out.byFreshness["none"]).toBe(1);
      expect(out.stale).toBe(1);
    });

    it("keeps the five-minute boundary fresh", () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      try {
        insertContextUsage("boundary", 50, "2025-12-31T23:55:00.000Z");
        expect(computeContextHealthSummary({ clock: systemClock, samples: new SqliteContextUsageSamples(db) }).byFreshness)
          .toEqual({ fresh: 1, stale: 0, none: 0 });
      } finally { vi.useRealTimers(); }
    });

    it("counts a sample one second past five minutes as stale", () => {
      // Pins the boundary from above (verify-qa4 N1): with only the 300 s and 360 s rows, a threshold of 301-359 s would pass.
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      try {
        insertContextUsage("past-boundary", 50, "2025-12-31T23:54:59.000Z");
        expect(computeContextHealthSummary({ clock: systemClock, samples: new SqliteContextUsageSamples(db) }).byFreshness)
          .toEqual({ fresh: 0, stale: 1, none: 0 });
      } finally { vi.useRealTimers(); }
    });
  });
});
