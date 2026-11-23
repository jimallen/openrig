// workspaces-pocg.9 U6a: the burn and cost projections ask the UsageSamples port, not SQLite. These rows drive the domain over an in-memory
// series (helpers/usage-samples-fake.ts): no database, no SQL. The adapter's own answers are checked against real SQLite in
// usage-samples-store.test.ts (the writer and the reads).
import BetterSqlite3 from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { computeCostView, computeTopBurn } from "../src/domain/usage-series.js";
import type { ContextCostSample, UsageSeriesRow } from "../src/domain/usage-samples.js";
import { fakeUsageSamples } from "./helpers/usage-samples-fake.js";

const NOW = "2026-08-07T12:00:00.000Z";
const at = (minutes: number) => new Date(Date.parse("2026-08-07T11:00:00.000Z") + minutes * 60_000).toISOString();

const row = (id: number, seat: string, lane: "context" | "provider_window", minutes: number, extra: Partial<UsageSeriesRow>): UsageSeriesRow => ({
  id, lane, seatSession: seat, nodeId: "n", source: "fixture", sampledAt: at(minutes), capturedAt: at(minutes),
  totalInputTokens: null, totalOutputTokens: null, usedPercentage: null, window: null, windowUsedPercent: null, resetsAt: null, ...extra,
});

describe("computeTopBurn asks the usage series port (workspaces-pocg.9 U6a)", () => {
  it("asks which seats left samples, then each seat's context lane and provider-window lane in full, bounded by the window", () => {
    const samples = fakeUsageSamples({ rows: [
      row(1, "a@r", "context", 0, { totalInputTokens: 100, totalOutputTokens: 0 }), row(2, "a@r", "context", 30, { totalInputTokens: 400, totalOutputTokens: 0 }),
    ] });
    computeTopBurn(samples, { windowHours: 1, nowIso: NOW });
    expect(samples.asked).toEqual([
      "seatsWithSamples",
      `completeSeries a@r context ${at(0)}..${new Date(Date.parse(NOW) + 1).toISOString()}`,
      `completeSeries a@r provider_window ${at(0)}..${new Date(Date.parse(NOW) + 1).toISOString()}`,
    ]);
  });

  it("burn is the positive token movement between the seat's context samples, never the capped series", () => {
    const samples = fakeUsageSamples({ rows: [
      row(1, "a@r", "context", 0, { totalInputTokens: 100, totalOutputTokens: 0 }),
      row(2, "a@r", "context", 15, { totalInputTokens: 400, totalOutputTokens: 100 }),
      row(3, "a@r", "context", 30, { totalInputTokens: 50, totalOutputTokens: 0 }),   // a restart: a reset, not negative burn
      row(4, "a@r", "context", 45, { totalInputTokens: 150, totalOutputTokens: 0 }),
    ] });
    const result = computeTopBurn(samples, { windowHours: 1, nowIso: NOW });
    expect(result.ranked.map((r) => [r.seatSession, r.tokensDelta, r.resets, r.samples])).toEqual([["a@r", 400 + 100, 1, 4]]);
    expect(samples.asked.some((q) => q.startsWith("series "))).toBe(false);
  });

  it("a counter a sample did not report is an unknown observation, not a restart to zero: too few usable samples is said, not guessed", () => {
    const samples = fakeUsageSamples({ rows: [row(1, "m@r", "context", 0, { totalInputTokens: 100 }), row(2, "m@r", "context", 30, { totalInputTokens: 400 })] });
    expect(computeTopBurn(samples, { windowHours: 1, nowIso: NOW }).unknown).toEqual([{ seatSession: "m@r", reason: "insufficient_samples" }]);
  });

  it("a seat the census sees whose context lane answers nothing is unknown (no fresh samples), never a zero row", () => {
    const only = fakeUsageSamples({ rows: [row(1, "x@r", "provider_window", 0, { window: "five_hour", windowUsedPercent: 5 })] });
    expect(computeTopBurn(only, { windowHours: 1, nowIso: NOW }).unknown).toEqual([{ seatSession: "x@r", reason: "no_fresh_samples" }]);
  });
});

describe("computeCostView asks the usage series port (workspaces-pocg.9 U6a)", () => {
  const cost = (id: number, seat: string, source: string, minutes: number, native: string | null, usd: number | null): ContextCostSample => ({
    id, seatSession: seat, source, sampledAt: at(minutes), capturedAt: at(minutes), totalInputTokens: 10, totalOutputTokens: 5,
    nativeSessionId: native, clientCostEstimateUsd: usd,
  });
  // the pi and pda halves still read their own tables (U6b): an empty database has neither, so they add nothing
  const empty = () => new BetterSqlite3(":memory:");

  it("a Claude seat with estimates in its latest native session reports the last one and counts a drop as a reset", () => {
    const samples = fakeUsageSamples({ costSamples: [
      cost(1, "c@r", "claude_statusline_json", 0, "s1", 1.0), cost(2, "c@r", "claude_statusline_json", 5, "s1", 2.5),
      cost(3, "c@r", "claude_statusline_json", 10, "s1", 0.4), cost(4, "c@r", "claude_statusline_json", 15, "s1", 0.9),
    ] });
    const db = empty();
    try {
      const view = computeCostView(db, samples, { nowIso: NOW });
      expect(view.seats).toMatchObject([{ seatSession: "c@r", runtime: "claude-code", status: "reported", costUsd: 0.9, resets: 1 }]);
      expect(samples.asked).toEqual(["recordsCostEstimates", "contextCostSamples *"]);
    } finally { db.close(); }
  });

  it("a Codex seat has no cost method, and a seat from another source is unknown, each saying so", () => {
    const samples = fakeUsageSamples({ costSamples: [cost(1, "x@r", "codex_token_count_jsonl", 0, null, null), cost(2, "y@r", "other", 0, null, null)] });
    const db = empty();
    try {
      expect(computeCostView(db, samples, { nowIso: NOW }).seats).toMatchObject([
        { seatSession: "x@r", runtime: "codex", status: "no-cost-method" },
        { seatSession: "y@r", status: "unknown", reason: "samples from source other carry no cost" },
      ]);
    } finally { db.close(); }
  });

  it("with no cost columns recorded, a Claude seat's absence says this daemon's series has none yet; with them, it names the missing estimate", () => {
    const rows = [cost(1, "c@r", "claude_statusline_json", 0, "s1", null)];
    const db = empty();
    try {
      expect(computeCostView(db, fakeUsageSamples({ costSamples: rows, recordsCost: false }), { nowIso: NOW }).seats[0])
        .toMatchObject({ status: "absent", reason: "this daemon's usage series has no cost columns yet" });
      expect(computeCostView(db, fakeUsageSamples({ costSamples: rows, recordsCost: true }), { nowIso: NOW }).seats[0])
        .toMatchObject({ status: "absent", reason: "Claude's statusline has reported no cost for this session" });
    } finally { db.close(); }
  });

  it("one seat is asked for by name, and only that seat's samples are read", () => {
    const samples = fakeUsageSamples({ costSamples: [cost(1, "a@r", "claude_statusline_json", 0, "s", 1), cost(2, "b@r", "claude_statusline_json", 0, "s", 2)] });
    const db = empty();
    try {
      expect(computeCostView(db, samples, { nowIso: NOW, seatSession: "b@r" }).seats.map((s) => s.seatSession)).toEqual(["b@r"]);
      expect(samples.asked).toContain("contextCostSamples b@r");
    } finally { db.close(); }
  });
});
