// 51-08 A1 (plan-lock 2026-08-07, PM rev-1: README d606b9cbe2e5f4e8) — the append-only
// per-seat usage series. RED-first: this file imported the migration + store before they
// existed. Locked decisions bound here: dedicated table (not events), advance-only rows
// (zero idle growth), Option-A bar (no account identity anywhere in the new lane).
import { describe, it, expect, beforeEach } from "vitest";
import BetterSqlite3, { type Database } from "better-sqlite3";
import { usageSamplesSchema } from "../src/db/migrations/062_usage_samples.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import type { ContextSampleInput, ProviderWindowSampleInput } from "../src/domain/usage-samples.js";
import { SqliteUsageSamples } from "../src/adapters/sqlite-usage-samples.js";
import { computeTopBurn } from "../src/domain/usage-series.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { instantOf, parseInstant, storedTimeOf, timeTextOf, type Instant } from "../src/domain/time-values.js";

const T1 = parseInstant("2026-08-07T09:00:01.000Z");
const T2 = parseInstant("2026-08-07T09:00:02.000Z");
const T3 = parseInstant("2026-08-07T09:05:01.000Z");
const T4 = parseInstant("2026-08-07T09:05:02.000Z");

function freshDb(): Database {
  const db = new BetterSqlite3(":memory:");
  db.exec(usageSamplesSchema.sql);
  return db;
}

const ctx = (over: Partial<ContextSampleInput> = {}): ContextSampleInput => ({
  nodeId: mintNodeId("node-1"),
  seatSession: "dev50-qa@v-openrig-build",
  source: "claude_statusline_json",
  sampledAt: timeTextOf("2026-08-07T09:00:00.000Z"),
  totalInputTokens: 1000,
  totalOutputTokens: 200,
  usedPercentage: 12.5,
  ...over,
});

const win = (over: Partial<ProviderWindowSampleInput> = {}): ProviderWindowSampleInput => ({
  seatSession: "dev50-qa@v-openrig-build",
  window: "five_hour",
  usedPercent: 40,
  resetsAt: timeTextOf("2026-08-07T12:00:00.000Z"),
  asOf: "2026-08-07T09:00:00.000Z",
  ...over,
});

describe("062 usage_samples — append-only series (contract item 1)", () => {
  let db: Database;
  let store: SqliteUsageSamples;
  beforeEach(() => {
    db = freshDb();
    store = new SqliteUsageSamples(db);
  });

  const count = () => (db.prepare("SELECT COUNT(*) AS n FROM usage_samples").get() as { n: number }).n;

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])("refuses non-finite context and window writes without appending", (bad) => {
    expect(() => store.appendContextSample(ctx({ usedPercentage: bad }), T1)).toThrow("usage_sample_numeric_invalid: usedPercentage");
    expect(() => store.appendContextSample(ctx({ clientCostEstimateUsd: bad }), T1)).toThrow("usage_sample_numeric_invalid: clientCostEstimateUsd");
    expect(() => store.appendProviderWindowSample(win({ usedPercent: bad }), T1)).toThrow("usage_sample_numeric_invalid: usedPercent");
    expect(count()).toBe(0);
  });

  it("refuses a fractional token count without appending", () => {
    expect(() => store.appendContextSample(ctx({ totalInputTokens: 1.5 }), T1)).toThrow("usage_sample_numeric_invalid: totalInputTokens");
    expect(count()).toBe(0);
  });

  it("two ADVANCED context samples append two rows; an unchanged sample appends none (zero idle growth)", () => {
    expect(store.appendContextSample(ctx(), parseInstant("2026-08-07T09:00:01.000Z"))).toBe(true);
    // identical sample re-observed on the next tick — the idle seat
    expect(store.appendContextSample(ctx(), parseInstant("2026-08-07T09:00:31.000Z"))).toBe(false);
    expect(count()).toBe(1);
    // the sample ADVANCED (new sampled_at + token movement)
    expect(
      store.appendContextSample(
        ctx({ sampledAt: timeTextOf("2026-08-07T09:00:30.000Z"), totalInputTokens: 5000, usedPercentage: 14.1 }),
        parseInstant("2026-08-07T09:01:01.000Z"),
      ),
    ).toBe(true);
    expect(count()).toBe(2);
  });

  it.each([
    ["BLOB", Buffer.from("bad")], ["TEXT", "bad"], ["REAL", 1.5], ["unsafe INTEGER", 9_007_199_254_740_992n],
  ])("reports an unavailable stored %s token count instead of ranking burn", (_kind, bad) => {
    store.appendContextSample(ctx(), T1);
    store.appendContextSample(ctx({ totalInputTokens: 2000 }), T2);
    db.prepare("UPDATE usage_samples SET total_input_tokens = ? WHERE id = (SELECT min(id) FROM usage_samples)").run(bad);
    expect(store.completeSeries({ lane: "context" })[0]?.totalInputTokens).toEqual({ kind: "unavailable", reason: "stored usage number is invalid" });
    const result = computeTopBurn(store, { windowHours: 1, nowIso: "2026-08-07T09:05:00.000Z" });
    expect(result.ranked).toEqual([]);
    expect(result.unknown).toContainEqual({ seatSession: "dev50-qa@v-openrig-build", reason: "stored_numeric_unavailable" });
  });

  it.each(["bad", Buffer.from([1]), Infinity])("marks invalid series percentages unavailable", (bad) => {
    store.appendContextSample(ctx(), T1);
    store.appendProviderWindowSample(win(), T2);
    db.prepare("UPDATE usage_samples SET used_percentage = ? WHERE lane = 'context'").run(bad);
    db.prepare("UPDATE usage_samples SET window_used_percent = ? WHERE lane = 'provider_window'").run(bad);
    const rows = store.completeSeries({});
    const unavailable = { kind: "unavailable", reason: "stored usage number is invalid" };
    expect(rows.find(row => row.lane === "context")?.usedPercentage).toEqual(unavailable);
    expect(rows.find(row => row.lane === "provider_window")?.windowUsedPercent).toEqual(unavailable);
  });

  it("does not rank burn using an invalid provider window percentage", () => {
    store.appendContextSample(ctx(), T1);
    store.appendContextSample(ctx({ totalInputTokens: 2000 }), T2);
    store.appendProviderWindowSample(win(), T1);
    db.prepare("UPDATE usage_samples SET window_used_percent = ? WHERE lane = 'provider_window'").run(Buffer.from([1]));
    const result = computeTopBurn(store, { windowHours: 1, nowIso: "2026-08-07T09:05:00.000Z" });
    expect(result.ranked).toEqual([]);
    expect(result.unknown).toContainEqual({ seatSession: "dev50-qa@v-openrig-build", reason: "stored_numeric_unavailable" });
  });

  it("a value change with an unmoved sampled_at still appends (values are part of advancement)", () => {
    store.appendContextSample(ctx(), T1);
    expect(store.appendContextSample(ctx({ totalOutputTokens: 900 }), T2)).toBe(true);
    expect(count()).toBe(2);
  });

  it("advance detection is per SEAT: another seat's identical values append independently", () => {
    store.appendContextSample(ctx(), T1);
    expect(store.appendContextSample(ctx({ seatSession: "dev-qa@v-openrig-build", nodeId: mintNodeId("node-2") }), T1)).toBe(true);
    expect(count()).toBe(2);
    // and the first seat's unchanged sample still refuses growth
    expect(store.appendContextSample(ctx(), T2)).toBe(false);
  });

  it("rows are APPEND-only: a new sample never mutates the prior row (unlike context_usage's upsert)", () => {
    store.appendContextSample(ctx(), T1);
    store.appendContextSample(ctx({ sampledAt: timeTextOf("2026-08-07T09:00:30.000Z"), totalInputTokens: 9999 }), T2);
    const rows = db
      .prepare("SELECT total_input_tokens AS tin FROM usage_samples ORDER BY id")
      .all() as { tin: number }[];
    expect(rows.map((r) => r.tin)).toEqual([1000, 9999]); // history preserved, not overwritten
  });
});

describe("062 usage_samples — provider rate-limit windows (contract item 2)", () => {
  let db: Database;
  let store: SqliteUsageSamples;
  beforeEach(() => {
    db = freshDb();
    store = new SqliteUsageSamples(db);
  });

  const count = () => (db.prepare("SELECT COUNT(*) AS n FROM usage_samples").get() as { n: number }).n;

  it("five_hour and weekly windows accrue per-seat series rows carrying usedPercent + resetsAt", () => {
    expect(store.appendProviderWindowSample(win(), T1)).toBe(true);
    expect(store.appendProviderWindowSample(win({ window: "weekly", usedPercent: 12 }), T1)).toBe(true);
    expect(count()).toBe(2);
    const row = db
      .prepare("SELECT window, window_used_percent AS up, resets_at AS ra FROM usage_samples WHERE window = 'five_hour'")
      .get() as { window: string; up: number; ra: string };
    expect(row.up).toBe(40);
    expect(row.ra).toBe("2026-08-07T12:00:00.000Z");
  });

  it("advance-only holds per (seat, window): unchanged asOf+values append none; movement appends", () => {
    store.appendProviderWindowSample(win(), T1);
    expect(store.appendProviderWindowSample(win(), T2)).toBe(false);
    expect(store.appendProviderWindowSample(win({ asOf: "2026-08-07T09:05:00.000Z", usedPercent: 43 }), T3)).toBe(true);
    // the sibling window's advancement is independent
    store.appendProviderWindowSample(win({ window: "weekly", usedPercent: 12 }), T3);
    expect(store.appendProviderWindowSample(win({ window: "weekly", usedPercent: 12 }), T4)).toBe(false);
    expect(count()).toBe(3);
  });

  it("OPTION-A PIN (negative): the table carries NO account identity column, and no row can smuggle one", () => {
    const cols = (db.prepare("PRAGMA table_info(usage_samples)").all() as { name: string }[]).map((c) => c.name);
    for (const col of cols) {
      expect(col.toLowerCase()).not.toMatch(/account/);
    }
    // seat identity is the ONLY identity: the row's identity columns are seat/node
    expect(cols).toContain("seat_session");
    expect(cols).toContain("node_id");
  });
});


describe("context identity across same-name rig histories", () => {
  it("deduplicates idle samples independently for each node sharing a seat name", () => {
    const db = new BetterSqlite3(":memory:");
    try {
      db.exec(usageSamplesSchema.sql);
      const store = new SqliteUsageSamples(db);
      const sample = {
        seatSession: "dev.qa@reused-rig", source: "codex_token_count_jsonl",
        sampledAt: timeTextOf("2026-08-07T10:00:00.000Z"), totalInputTokens: 1000,
        totalOutputTokens: 100, usedPercentage: 10,
      };
      expect(store.appendContextSample({ ...sample, nodeId: mintNodeId("archived-node") }, parseInstant("2026-08-07T10:00:00.000Z"))).toBe(true);
      expect(store.appendContextSample({ ...sample, nodeId: mintNodeId("current-node"), totalInputTokens: 100000 }, parseInstant("2026-08-07T10:00:00.000Z"))).toBe(true);
      for (const capturedAt of [parseInstant("2026-08-07T11:00:00.000Z"), parseInstant("2026-08-07T12:00:00.000Z")]) {
        expect(store.appendContextSample({ ...sample, nodeId: mintNodeId("archived-node") }, capturedAt)).toBe(false);
        expect(store.appendContextSample({ ...sample, nodeId: mintNodeId("current-node"), totalInputTokens: 100000 }, capturedAt)).toBe(false);
      }
      expect(db.prepare("SELECT COUNT(*) AS n FROM usage_samples").get()).toEqual({ n: 2 });
    } finally { db.close(); }
  });
});

// workspaces-pocg.9 U6a: the adapter's read questions (moved verbatim from usage-series.ts and claude-usage-windows.ts), over real SQLite.
describe("SqliteUsageSamples read questions (workspaces-pocg.9 U6a)", () => {
  const full = (): Database => { const db = createDb(":memory:"); migrate(db, ALL_MIGRATIONS); return db; };
  const at = (n: number) => instantOf(new Date(Date.parse("2026-08-07T10:00:00.000Z") + n * 1000));
  const ctx = (seat: string, n: number, input: number, extra: Partial<ContextSampleInput> = {}): [ContextSampleInput, Instant] =>
    [{ nodeId: mintNodeId("n1"), seatSession: seat, source: "claude_statusline_json", sampledAt: timeTextOf(at(n)), totalInputTokens: input, totalOutputTokens: 0, usedPercentage: 1, ...extra }, at(n)];

  it("series: since is inclusive, until exclusive, oldest first, capped by the limit; completeSeries ignores the cap", () => {
    const db = full();
    try {
      const store = new SqliteUsageSamples(db);
      for (let n = 0; n < 5; n++) store.appendContextSample(...ctx("a@r", n, n * 10));
      expect(store.series({ seatSession: "a@r", sinceIso: timeTextOf(at(1)), untilIso: timeTextOf(at(4)) }).map((r) => r.totalInputTokens)).toEqual([10, 20, 30]);
      expect(store.series({ seatSession: "a@r", limit: 2 })).toHaveLength(2);
      expect(store.completeSeries({ seatSession: "a@r", limit: 2 })).toHaveLength(5);
      expect(store.series({ seatSession: "a@r", lane: "provider_window" })).toEqual([]);
    } finally { db.close(); }
  });

  // workspaces-pocg.15: each time is written without milliseconds, so its parsed instant ("...00.000Z") differs from its text; the column and
  // every read hand back the text as written.
  it("writes each sample's times as their text and reads them back as that text, from every read (workspaces-pocg.15)", () => {
    const db = full();
    try {
      const store = new SqliteUsageSamples(db);
      store.appendContextSample({ nodeId: mintNodeId("n1"), seatSession: "t@r", source: "claude_statusline_json", sampledAt: timeTextOf("2026-08-07T10:00:00Z"),
        totalInputTokens: 1, totalOutputTokens: 0, usedPercentage: 1 }, parseInstant("2026-08-07T10:00:01.000Z"));
      store.appendProviderWindowSample({ seatSession: "t@r", window: "weekly", usedPercent: 3, resetsAt: timeTextOf("2026-08-14T00:00:00Z"), asOf: "2026-08-07T10:00:02Z" }, parseInstant("2026-08-07T10:00:03.000Z"));
      const ids = db.prepare("SELECT id FROM usage_samples ORDER BY id").pluck().all();
      db.prepare("UPDATE usage_samples SET captured_at = ? WHERE id = ?").run("2026-08-07T10:00:01Z", ids[0]);
      db.prepare("UPDATE usage_samples SET captured_at = ? WHERE id = ?").run("2026-08-07T10:00:03Z", ids[1]);
      expect(db.prepare("SELECT sampled_at, captured_at, resets_at FROM usage_samples ORDER BY id").all()).toEqual([
        { sampled_at: "2026-08-07T10:00:00Z", captured_at: "2026-08-07T10:00:01Z", resets_at: null },
        { sampled_at: "2026-08-07T10:00:02Z", captured_at: "2026-08-07T10:00:03Z", resets_at: "2026-08-14T00:00:00Z" },
      ]);
      expect(store.completeSeries({ seatSession: "t@r" }).map((r) => [r.sampledAt?.text, r.capturedAt.text, r.resetsAt?.text ?? null])).toEqual([
        ["2026-08-07T10:00:00Z", "2026-08-07T10:00:01Z", null], ["2026-08-07T10:00:02Z", "2026-08-07T10:00:03Z", "2026-08-14T00:00:00Z"],
      ]);
      expect(store.contextCostSamples("t@r").map((r) => [r.sampledAt?.text, r.capturedAt.text])).toEqual([["2026-08-07T10:00:00Z", "2026-08-07T10:00:01Z"]]);
      expect(store.latestWindowSamples().map((r) => [r.sampledAt.text, r.resetsAt?.text])).toEqual([["2026-08-07T10:00:02Z", "2026-08-14T00:00:00Z"]]);
    } finally { db.close(); }
  });

  it("seatsWithSamples names each seat once, whichever lane it left samples in", () => {
    const db = full();
    try {
      const store = new SqliteUsageSamples(db);
      store.appendContextSample(...ctx("a@r", 0, 1)); store.appendContextSample(...ctx("a@r", 1, 2));
      store.appendProviderWindowSample({ seatSession: "b@r", window: "weekly", usedPercent: 3, resetsAt: null, asOf: at(2) }, at(2));
      expect(store.seatsWithSamples().sort()).toEqual(["a@r", "b@r"]);
    } finally { db.close(); }
  });

  it("contextCostSamples: only the context lane, by seat then arrival, one seat when named; the estimate and native session come with them", () => {
    const db = full();
    try {
      const store = new SqliteUsageSamples(db);
      store.appendContextSample(...ctx("b@r", 0, 5, { nativeSessionId: "s9", clientCostEstimateUsd: 0.5 }));
      store.appendContextSample(...ctx("a@r", 1, 7));
      store.appendContextSample(...ctx("a@r", 2, 8, { nativeSessionId: "s1", clientCostEstimateUsd: 1.25 }));
      store.appendProviderWindowSample({ seatSession: "a@r", window: "weekly", usedPercent: 3, resetsAt: null, asOf: at(3) }, at(3));
      expect(store.contextCostSamples().map((s) => [s.seatSession, s.totalInputTokens, s.nativeSessionId, s.clientCostEstimateUsd]))
        .toEqual([["a@r", 7, null, null], ["a@r", 8, "s1", 1.25], ["b@r", 5, "s9", 0.5]]);
      expect(store.contextCostSamples("b@r").map((s) => s.seatSession)).toEqual(["b@r"]);
    } finally { db.close(); }
  });

  it("a database built from 062 alone records no cost estimates, and says so; one with migration 105 does", () => {
    const old = new BetterSqlite3(":memory:");
    old.exec(usageSamplesSchema.sql);
    const current = full();
    try {
      expect(new SqliteUsageSamples(old).recordsCostEstimates()).toBe(false);
      expect(new SqliteUsageSamples(current).recordsCostEstimates()).toBe(true);
      const oldStore = new SqliteUsageSamples(old);
      oldStore.appendContextSample(...ctx("a@r", 0, 1));
      expect(oldStore.contextCostSamples()).toMatchObject([{ seatSession: "a@r", nativeSessionId: null, clientCostEstimateUsd: null }]);
    } finally { old.close(); current.close(); }
  });

  it("latestWindowSamples: each seat's newest sample per window, nothing for a window it never reported", () => {
    const db = full();
    try {
      const store = new SqliteUsageSamples(db);
      store.appendProviderWindowSample({ seatSession: "a@r", window: "five_hour", usedPercent: 10, resetsAt: null, asOf: at(0) }, at(0));
      store.appendProviderWindowSample({ seatSession: "a@r", window: "five_hour", usedPercent: 20, resetsAt: null, asOf: at(1) }, at(1));
      store.appendProviderWindowSample({ seatSession: "b@r", window: "weekly", usedPercent: 30, resetsAt: timeTextOf("2026-08-14T00:00:00.000Z"), asOf: at(2) }, at(2));
      expect(store.latestWindowSamples().sort((x, y) => x.seatSession.localeCompare(y.seatSession))).toEqual([
        { seatSession: "a@r", window: "five_hour", usedPercent: 20, resetsAt: null, sampledAt: storedTimeOf(at(1)) },
        { seatSession: "b@r", window: "weekly", usedPercent: 30, resetsAt: storedTimeOf("2026-08-14T00:00:00.000Z"), sampledAt: storedTimeOf(at(2)) },
      ]);
    } finally { db.close(); }
  });

  it.each(["broken", Buffer.from([1]), Infinity])("refuses an invalid stored latest window percentage", (bad) => {
    const db = full();
    try {
      const store = new SqliteUsageSamples(db);
      store.appendProviderWindowSample({ seatSession: "a@r", window: "weekly", usedPercent: 30, resetsAt: null, asOf: at(2) }, at(2));
      db.prepare("UPDATE usage_samples SET window_used_percent = ? WHERE seat_session = ?").run(bad, "a@r");
      expect(() => store.latestWindowSamples()).toThrow("stored_numeric_unavailable");
    } finally { db.close(); }
  });
});
