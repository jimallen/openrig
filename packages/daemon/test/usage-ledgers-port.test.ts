// workspaces-pocg.9 U6b: the cost view asks the Pi usage ledger port, not SQLite. These rows drive computeCostView over in-memory ledgers
// (helpers/usage-ledgers-fake.ts): no database, no SQL. The adapters' own answers are checked over real SQLite in pi-usage-cost.test.ts,
// pi-openrouter-charge.test.ts.
import { describe, expect, it } from "vitest";
import { computeCostView, type PiProviderChargeView, type PiSeatCost, type SeatCost } from "../src/domain/usage-series.js";
import type { PiOpenRouterRequest, PiUsageEntry } from "../src/domain/provider/pi/pi-usage-ledger.js";
import { fakeUsageSamples } from "./helpers/usage-samples-fake.js";
import { fakePiUsage } from "./helpers/usage-ledgers-fake.js";
import { storedTimeOf } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

const NOW = "2026-08-07T12:00:00.000Z";
const at = (minutes: number) => new Date(Date.parse("2026-08-07T11:00:00.000Z") + minutes * 60_000).toISOString();

const piEntry = (id: number, seat: string, session: string, minutes: number, extra: Partial<PiUsageEntry>): PiUsageEntry => ({
  id, seatSession: seat, piSessionId: session, entryTimestamp: storedTimeOf(at(minutes)), kind: "assistant", inputTokens: 10, outputTokens: 5,
  cacheReadTokens: 0, cacheWriteTokens: 0, costTotal: null, stopReason: null, origin: "own", ...extra,
});
/** The Pi seat of a cost view, as the typed view the route serves; anything else is a failure of the row, not a cast. */
function piSeat(seat: SeatCost | undefined): PiSeatCost & { providerCharge: PiProviderChargeView } {
  if (!seat || seat.runtime !== "pi" || seat.status === "unknown" || !seat.providerCharge) throw new Error(`expected a Pi seat with a provider charge view, got ${JSON.stringify(seat)}`);
  return { ...seat, providerCharge: seat.providerCharge };
}
const request = (extra: Partial<PiOpenRouterRequest>): PiOpenRouterRequest => ({
  kind: "assistant", provider: "openrouter", api: "openai-completions", responseId: "gen-1", costTotal: 0.1, status: null, totalCostUsd: null,
  reason: null, credentialSource: "env", workspaceId: null, isByok: null, generationId: null, ...extra,
});

describe("a Pi seat's cost comes from the Pi ledger port (workspaces-pocg.9 U6b)", () => {
  it("asks for the seat's latest session, then that session's entries, then whether a charge outcome is recorded; own entries carry the cost, the others are counted apart", () => {
    const pi = fakePiUsage({ entries: [
      piEntry(1, "p@r", "s1", 0, { costTotal: 0.25 }), piEntry(2, "p@r", "s1", 1, { costTotal: 0.5, kind: "usage" }),
      piEntry(3, "p@r", "s1", 2, { costTotal: 1, origin: "inherited" }), piEntry(4, "p@r", "s1", 3, { costTotal: 2, origin: "unknown" }),
    ] });
    const seat = must(computeCostView(fakeUsageSamples({}), pi, { nowIso: NOW }).seats[0]);
    expect(seat).toMatchObject({
      seatSession: "p@r", runtime: "pi", status: "reported", costUsd: 0.75,
      window: { piSessionId: "s1", since: at(0), asOf: at(1) },
      kinds: { assistant: 1, usage: 1 },
      entries: { own: 2, ownWithoutCost: 0, inherited: { count: 1, costUsd: 1 }, unknownOrigin: { count: 1, costUsd: 2 } },
    });
    expect(pi.asked).toEqual(["latestSessions *", "sessionEntries p@r s1", "hasChargeOutcome s1"]);
    expect((seat as { providerCharge?: unknown }).providerCharge).toBeUndefined();
  });

  // workspaces-pocg.15: the entries' times are stored without milliseconds; only a reader that re-writes them could serve "...00.000Z".
  it("the session window's since and as-of are the text the ledger holds (workspaces-pocg.15)", () => {
    const pi = fakePiUsage({ entries: [
      piEntry(1, "p@r", "s1", 0, { costTotal: 0.25, entryTimestamp: storedTimeOf("2026-08-07T11:00:00Z") }),
      piEntry(2, "p@r", "s1", 1, { costTotal: 0.5, entryTimestamp: storedTimeOf("2026-08-07T11:01:00Z") }),
    ] });
    const seat = must(computeCostView(fakeUsageSamples({}), pi, { nowIso: NOW }).seats[0]);
    expect(seat).toMatchObject({ window: { piSessionId: "s1", since: "2026-08-07T11:00:00Z", asOf: "2026-08-07T11:01:00Z" } });
  });

  it("a session with no costed own entry is absent, naming why: none stored, or none priced", () => {
    const none = computeCostView(fakeUsageSamples({}), fakePiUsage({ entries: [piEntry(1, "a@r", "s", 0, { origin: "inherited", costTotal: 1 })] }), { nowIso: NOW }).seats[0];
    expect(none).toMatchObject({ status: "absent", reason: "no own entries with usage are stored for this Pi session yet" });
    const unpriced = computeCostView(fakeUsageSamples({}), fakePiUsage({ entries: [piEntry(1, "a@r", "s", 0, {})] }), { nowIso: NOW }).seats[0];
    expect(unpriced).toMatchObject({ status: "absent", reason: "Pi recorded no cost on this session's own entries" });
  });

  it("a recorded OpenRouter charge outcome adds the provider charge view and asks for the session's requests; without one the view is absent", () => {
    const entries = [piEntry(1, "p@r", "s1", 0, { costTotal: 0.25 })];
    const charged = fakePiUsage({ entries, chargedSessions: ["s1"], requests: [request({ status: "charged", totalCostUsd: 0.3, generationId: "gen-1" })] });
    const seat = piSeat(computeCostView(fakeUsageSamples({}), charged, { nowIso: NOW }).seats[0]);
    expect(seat.providerCharge).toMatchObject({ status: "reported", costUsd: 0.3, requests: { charged: 1 } });
    expect(charged.asked).toContain("openRouterRequests p@r s1");
  });

  it("a charge for another generation than the request recorded does not count as charged: the request stays pending", () => {
    const pi = fakePiUsage({ entries: [piEntry(1, "p@r", "s1", 0, { costTotal: 0.25 })], chargedSessions: ["s1"],
      requests: [request({ responseId: "gen-1", status: "charged", totalCostUsd: 0.3, generationId: "gen-OTHER" })] });
    const seat = piSeat(computeCostView(fakeUsageSamples({}), pi, { nowIso: NOW }).seats[0]);
    expect(seat.providerCharge).toMatchObject({ status: "pending", requests: { charged: 0, pending: 1 } });
  });

  it("an unavailable outcome is counted with its reason, and one seat is asked for by name", () => {
    const pi = fakePiUsage({ entries: [piEntry(1, "p@r", "s1", 0, { costTotal: 0.25 })], chargedSessions: ["s1"],
      requests: [request({ status: "unavailable", reason: "rate limited" })] });
    const seat = piSeat(computeCostView(fakeUsageSamples({}), pi, { nowIso: NOW, seatSession: "p@r" }).seats[0]);
    expect(seat.providerCharge).toMatchObject({ status: "unavailable", requests: { unavailable: { count: 1, reasons: { "rate limited": 1 } } } });
    expect(pi.asked[0]).toBe("latestSessions p@r");
  });

  it("a Pi seat replaces the sample-derived row of the same seat in the list", () => {
    const samples = fakeUsageSamples({ costSamples: [{ id: 1, seatSession: "p@r", source: "codex_token_count_jsonl", sampledAt: storedTimeOf(at(0)), capturedAt: storedTimeOf(at(0)),
      totalInputTokens: 1, totalOutputTokens: 1, nativeSessionId: null, clientCostEstimateUsd: null }] });
    const pi = fakePiUsage({ entries: [piEntry(1, "p@r", "s1", 0, { costTotal: 0.25 })] });
    expect(computeCostView(samples, pi, { nowIso: NOW }).seats.map((s) => [s.seatSession, s.runtime])).toEqual([["p@r", "pi"]]);
  });
});
