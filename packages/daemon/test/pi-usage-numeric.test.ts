import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqlitePiUsage } from "../src/adapters/sqlite-pi-usage.js";
import { SqliteUsageSamples } from "../src/adapters/sqlite-usage-samples.js";
import { computeCostView } from "../src/domain/usage-series.js";
import type { PiLedgerFact } from "../src/domain/provider/pi/pi-usage-ledger.js";
import { parseInstant, timeTextOf } from "../src/domain/time-values.js";

const at = parseInstant("2026-10-13T10:00:00.000Z");
const fact: PiLedgerFact = {
  entryId: "first", parentEntryId: null, entryTimestamp: timeTextOf(at), kind: "assistant", usageCategory: null,
  provider: "openrouter", model: "fixture", input: 100, output: 20, cacheRead: 0, cacheWrite: 0,
  costTotal: 0.01, stopReason: "stop", origin: "own", api: "openai-completions", responseId: "gen-first",
};

describe("Pi usage numeric write boundary", () => {
  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])("refuses a non-finite cost atomically", (bad) => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const store = new SqlitePiUsage(db);
      expect(() => store.record({ seatSession: "pi@rig", nodeId: null, generation: null, piSessionId: "pi-session", facts: [fact, { ...fact, entryId: "bad", costTotal: bad }] }, at))
        .toThrow("pi_usage_numeric_invalid: costTotal");
      expect(db.prepare("SELECT count(*) AS n FROM pi_usage_entries").get()).toEqual({ n: 0 });
    } finally { db.close(); }
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])("refuses a non-finite provider charge atomically", (bad) => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const store = new SqlitePiUsage(db);
      store.record({ seatSession: "pi@rig", nodeId: null, generation: null, piSessionId: "pi-session",
        facts: [fact, { ...fact, entryId: "second", responseId: "gen-second" }] }, at);
      const charge = { entryId: "first", generationId: "gen-first", status: "charged" as const, totalCostUsd: 0.1,
        upstreamInferenceCostUsd: null, cacheDiscountUsd: null, isByok: null, providerName: null, model: null, apiType: null,
        workspaceId: null, generationCreatedAt: null, credentialSource: "fixture", reason: null };
      expect(() => store.recordCharges({ seatSession: "pi@rig", piSessionId: "pi-session", charges: [charge,
        { ...charge, entryId: "second", generationId: "gen-second", totalCostUsd: bad }] }, at)).toThrow("pi_usage_numeric_invalid: totalCostUsd");
      expect(db.prepare("SELECT count(*) AS n FROM pi_usage_charges").get()).toEqual({ n: 0 });
    } finally { db.close(); }
  });

  it("refuses a fractional token count without storing any facts", () => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const store = new SqlitePiUsage(db);
      expect(() => store.record({ seatSession: "pi@rig", nodeId: null, generation: null, piSessionId: "pi-session", facts: [fact, { ...fact, entryId: "bad", input: 1.5 }] }, at))
        .toThrow("pi_usage_numeric_invalid: input");
      expect(db.prepare("SELECT count(*) AS n FROM pi_usage_entries").get()).toEqual({ n: 0 });
    } finally { db.close(); }
  });

  it.each(["input", "output", "cacheRead", "cacheWrite"] as const)("refuses unsafe %s counts", (field) => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const store = new SqlitePiUsage(db);
      expect(() => store.record({ seatSession: "pi@rig", nodeId: null, generation: null, piSessionId: "pi-session",
        facts: [{ ...fact, [field]: Number.MAX_SAFE_INTEGER + 1 }] }, at)).toThrow(`pi_usage_numeric_invalid: ${field}`);
      expect(db.prepare("SELECT count(*) AS n FROM pi_usage_entries").get()).toEqual({ n: 0 });
    } finally { db.close(); }
  });

  it.each(["upstreamInferenceCostUsd", "cacheDiscountUsd"] as const)("refuses a non-finite optional %s charge", (field) => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const store = new SqlitePiUsage(db);
      store.record({ seatSession: "pi@rig", nodeId: null, generation: null, piSessionId: "pi-session", facts: [fact] }, at);
      const charge = { entryId: "first", generationId: "gen-first", status: "charged" as const, totalCostUsd: 0.1,
        upstreamInferenceCostUsd: null, cacheDiscountUsd: null, isByok: null, providerName: null, model: null, apiType: null,
        workspaceId: null, generationCreatedAt: null, credentialSource: "fixture", reason: null, [field]: Infinity };
      expect(() => store.recordCharges({ seatSession: "pi@rig", piSessionId: "pi-session", charges: [charge] }, at))
        .toThrow(`pi_usage_numeric_invalid: ${field}`);
      expect(db.prepare("SELECT count(*) AS n FROM pi_usage_charges").get()).toEqual({ n: 0 });
    } finally { db.close(); }
  });

  it("preserves finite fractional costs", () => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const store = new SqlitePiUsage(db);
      store.record({ seatSession: "pi@rig", nodeId: null, generation: null, piSessionId: "pi-session", facts: [fact] }, at);
      store.recordCharges({ seatSession: "pi@rig", piSessionId: "pi-session", charges: [{
        entryId: "first", generationId: "gen-first", status: "charged", totalCostUsd: 0.125,
        upstreamInferenceCostUsd: 0.25, cacheDiscountUsd: 0.0625, isByok: null, providerName: null, model: null, apiType: null,
        workspaceId: null, generationCreatedAt: null, credentialSource: "fixture", reason: null,
      }] }, at);
      expect(db.prepare("SELECT total_cost_usd, upstream_inference_cost_usd, cache_discount_usd FROM pi_usage_charges").get())
        .toEqual({ total_cost_usd: 0.125, upstream_inference_cost_usd: 0.25, cache_discount_usd: 0.0625 });
    } finally { db.close(); }
  });
});

it.each([
  ["input_tokens", "bad"], ["output_tokens", Buffer.from([1])], ["cache_read_tokens", 1.5], ["cost_total", Infinity],
] as const)("reports an invalid stored Pi %s as unavailable", (column, bad) => {
  const db = createDb();
  try {
    migrate(db, ALL_MIGRATIONS);
    const store = new SqlitePiUsage(db);
    store.record({ seatSession: "pi@rig", nodeId: null, generation: null, piSessionId: "pi-session", facts: [fact] }, at);
    // The test table is fixed; the column comes only from the closed list above.
    db.prepare(`UPDATE pi_usage_entries SET ${column} = ?`).run(bad);
    expect(computeCostView(new SqliteUsageSamples(db), store, { nowIso: at }).seats)
      .toContainEqual({ seatSession: "pi@rig", runtime: "pi", status: "unknown", reason: "stored_numeric_unavailable" });
  } finally { db.close(); }
});

it("reports a non-finite stored Pi provider charge as unavailable", () => {
  const db = createDb();
  try {
    migrate(db, ALL_MIGRATIONS);
    const store = new SqlitePiUsage(db);
    store.record({ seatSession: "pi@rig", nodeId: null, generation: null, piSessionId: "pi-session", facts: [fact] }, at);
    store.recordCharges({ seatSession: "pi@rig", piSessionId: "pi-session", charges: [{ entryId: "first", generationId: "gen-first",
      status: "charged", totalCostUsd: 0.1, upstreamInferenceCostUsd: null, cacheDiscountUsd: null, isByok: null,
      providerName: null, model: null, apiType: null, workspaceId: null, generationCreatedAt: null, credentialSource: "fixture", reason: null }] }, at);
    db.prepare("UPDATE pi_usage_charges SET total_cost_usd = ?").run(Infinity);
    expect(computeCostView(new SqliteUsageSamples(db), store, { nowIso: at }).seats)
      .toContainEqual({ seatSession: "pi@rig", runtime: "pi", status: "unknown", reason: "stored_numeric_unavailable" });
  } finally { db.close(); }
});
