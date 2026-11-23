// workspaces-pocg.9 U6b: the cost view asks the Pi and pda usage ledger ports, not SQLite. These rows drive computeCostView over in-memory ledgers
// (helpers/usage-ledgers-fake.ts): no database, no SQL. The adapters' own answers are checked over real SQLite in pi-usage-cost.test.ts,
// pi-openrouter-charge.test.ts and pda-usage.test.ts.
import { describe, expect, it } from "vitest";
import { computeCostView, pdaSeatCosts, type PiProviderChargeView, type PiSeatCost, type SeatCost } from "../src/domain/usage-series.js";
import type { PdaUsageEntry } from "../src/domain/pda-usage-ledger.js";
import type { PiOpenRouterRequest, PiUsageEntry } from "../src/domain/pi-usage-ledger.js";
import { fakeUsageSamples } from "./helpers/usage-samples-fake.js";
import { fakePdaUsage, fakePiUsage, noPda, noPi } from "./helpers/usage-ledgers-fake.js";

const NOW = "2026-08-07T12:00:00.000Z";
const at = (minutes: number) => new Date(Date.parse("2026-08-07T11:00:00.000Z") + minutes * 60_000).toISOString();

const piEntry = (id: number, seat: string, session: string, minutes: number, extra: Partial<PiUsageEntry>): PiUsageEntry => ({
  id, seatSession: seat, piSessionId: session, entryTimestamp: at(minutes), kind: "assistant", inputTokens: 10, outputTokens: 5,
  cacheReadTokens: 0, cacheWriteTokens: 0, costTotal: null, stopReason: null, origin: "own", ...extra,
});
const pdaEntry = (seat: string, conversation: string, minutes: number, extra: Partial<PdaUsageEntry>): PdaUsageEntry => ({
  seatSession: seat, conversationId: conversation, agent: "research", entryTimestamp: at(minutes), inputTokens: 10, outputTokens: 5,
  cacheReadTokens: 2, cacheWriteTokens: 1, costTotal: null, costBasis: "absent", stopReason: null, origin: "own", ...extra,
});
/** The Pi seat of a cost view, as the typed view the route serves; anything else is a failure of the row, not a cast. */
function piSeat(seat: SeatCost | undefined): PiSeatCost & { providerCharge: PiProviderChargeView } {
  if (!seat || seat.runtime !== "pi" || !seat.providerCharge) throw new Error(`expected a Pi seat with a provider charge view, got ${JSON.stringify(seat)}`);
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
    const seat = computeCostView(fakeUsageSamples({}), pi, noPda(), { nowIso: NOW }).seats[0]!;
    expect(seat).toMatchObject({
      seatSession: "p@r", runtime: "pi", status: "reported", costUsd: 0.75,
      window: { piSessionId: "s1", since: at(0), asOf: at(1) },
      kinds: { assistant: 1, usage: 1 },
      entries: { own: 2, ownWithoutCost: 0, inherited: { count: 1, costUsd: 1 }, unknownOrigin: { count: 1, costUsd: 2 } },
    });
    expect(pi.asked).toEqual(["latestSessions *", "sessionEntries p@r s1", "hasChargeOutcome s1"]);
    expect((seat as { providerCharge?: unknown }).providerCharge).toBeUndefined();
  });

  it("a session with no costed own entry is absent, naming why: none stored, or none priced", () => {
    const none = computeCostView(fakeUsageSamples({}), fakePiUsage({ entries: [piEntry(1, "a@r", "s", 0, { origin: "inherited", costTotal: 1 })] }), noPda(), { nowIso: NOW }).seats[0];
    expect(none).toMatchObject({ status: "absent", reason: "no own entries with usage are stored for this Pi session yet" });
    const unpriced = computeCostView(fakeUsageSamples({}), fakePiUsage({ entries: [piEntry(1, "a@r", "s", 0, {})] }), noPda(), { nowIso: NOW }).seats[0];
    expect(unpriced).toMatchObject({ status: "absent", reason: "Pi recorded no cost on this session's own entries" });
  });

  it("a recorded OpenRouter charge outcome adds the provider charge view and asks for the session's requests; without one the view is absent", () => {
    const entries = [piEntry(1, "p@r", "s1", 0, { costTotal: 0.25 })];
    const charged = fakePiUsage({ entries, chargedSessions: ["s1"], requests: [request({ status: "charged", totalCostUsd: 0.3, generationId: "gen-1" })] });
    const seat = piSeat(computeCostView(fakeUsageSamples({}), charged, noPda(), { nowIso: NOW }).seats[0]);
    expect(seat.providerCharge).toMatchObject({ status: "reported", costUsd: 0.3, requests: { charged: 1 } });
    expect(charged.asked).toContain("openRouterRequests p@r s1");
  });

  it("a charge for another generation than the request recorded does not count as charged: the request stays pending", () => {
    const pi = fakePiUsage({ entries: [piEntry(1, "p@r", "s1", 0, { costTotal: 0.25 })], chargedSessions: ["s1"],
      requests: [request({ responseId: "gen-1", status: "charged", totalCostUsd: 0.3, generationId: "gen-OTHER" })] });
    const seat = piSeat(computeCostView(fakeUsageSamples({}), pi, noPda(), { nowIso: NOW }).seats[0]);
    expect(seat.providerCharge).toMatchObject({ status: "pending", requests: { charged: 0, pending: 1 } });
  });

  it("an unavailable outcome is counted with its reason, and one seat is asked for by name", () => {
    const pi = fakePiUsage({ entries: [piEntry(1, "p@r", "s1", 0, { costTotal: 0.25 })], chargedSessions: ["s1"],
      requests: [request({ status: "unavailable", reason: "rate limited" })] });
    const seat = piSeat(computeCostView(fakeUsageSamples({}), pi, noPda(), { nowIso: NOW, seatSession: "p@r" }).seats[0]);
    expect(seat.providerCharge).toMatchObject({ status: "unavailable", requests: { unavailable: { count: 1, reasons: { "rate limited": 1 } } } });
    expect(pi.asked[0]).toBe("latestSessions p@r");
  });

  it("a Pi seat replaces the sample-derived row of the same seat in the list", () => {
    const samples = fakeUsageSamples({ costSamples: [{ id: 1, seatSession: "p@r", source: "codex_token_count_jsonl", sampledAt: at(0), capturedAt: at(0),
      totalInputTokens: 1, totalOutputTokens: 1, nativeSessionId: null, clientCostEstimateUsd: null }] });
    const pi = fakePiUsage({ entries: [piEntry(1, "p@r", "s1", 0, { costTotal: 0.25 })] });
    expect(computeCostView(samples, pi, noPda(), { nowIso: NOW }).seats.map((s) => [s.seatSession, s.runtime])).toEqual([["p@r", "pi"]]);
  });
});

describe("a pda seat's cost comes from the pda ledger port (workspaces-pocg.9 U6b)", () => {
  it("asks for the latest conversation, then its entries; own entries carry the cost and the tokens, other and unknown are counted apart", () => {
    const pda = fakePdaUsage({ entries: [
      pdaEntry("d@r", "c1", 0, { costTotal: 0.1, costBasis: "reported" }), pdaEntry("d@r", "c1", 1, { costTotal: 0.2, costBasis: "reported" }),
      pdaEntry("d@r", "c1", 2, { origin: "other", costTotal: 5 }), pdaEntry("d@r", "c1", 3, { origin: "unknown", costTotal: 7 }),
    ] });
    const [seat] = pdaSeatCosts(pda);
    expect(seat).toMatchObject({
      seatSession: "d@r", runtime: "pda", status: "reported", window: { conversationId: "c1", agent: "research", since: at(0), asOf: at(1) },
      entries: { own: 2, other: { count: 1, costUsd: 5 }, unknownOrigin: { count: 1, costUsd: 7 } },
      tokens: { input: 20, output: 10, cacheRead: 4, cacheWrite: 2 },
    });
    expect(seat!.costUsd).toBeCloseTo(0.3);
    expect(pda.asked).toEqual(["latestConversations *", "conversationEntries d@r c1"]);
  });

  it("no costed own entry: a zero price table says so and shows tokens; otherwise the cost is absent for no recorded cost", () => {
    const zero = pdaSeatCosts(fakePdaUsage({ entries: [pdaEntry("z@r", "c", 0, { costBasis: "declared_zero_price" })] }))[0];
    expect(zero).toMatchObject({ status: "absent", reason: "pda's provider declares a zero price table, so its entries carry no cost (tokens are shown)",
      entries: { ownWithoutCost: { declaredZeroPrice: 1, absent: 0 } } });
    const absent = pdaSeatCosts(fakePdaUsage({ entries: [pdaEntry("z@r", "c", 0, { costBasis: "absent" })] }))[0];
    expect(absent).toMatchObject({ status: "absent", reason: "pda recorded no cost on this conversation's own entries" });
    const none = pdaSeatCosts(fakePdaUsage({ entries: [pdaEntry("z@r", "c", 0, { origin: "other" })] }))[0];
    expect(none).toMatchObject({ status: "absent", reason: "no own entries with usage are stored for this pda conversation yet" });
  });

  it("an errored or aborted own entry is counted, and one seat is asked for by name", () => {
    const pda = fakePdaUsage({ entries: [pdaEntry("e@r", "c", 0, { stopReason: "error" }), pdaEntry("e@r", "c", 1, { stopReason: "aborted" }), pdaEntry("e@r", "c", 2, { costTotal: 1, costBasis: "reported" })] });
    expect(pdaSeatCosts(pda, "e@r")[0]).toMatchObject({ entries: { errorOrAborted: 2 } });
    expect(pda.asked[0]).toBe("latestConversations e@r");
  });

  it("the cost view unions a pda seat into the list; with no ledger entries it adds nothing", () => {
    const pda = fakePdaUsage({ entries: [pdaEntry("d@r", "c", 0, { costTotal: 1, costBasis: "reported" })] });
    expect(computeCostView(fakeUsageSamples({}), noPi(), pda, { nowIso: NOW }).seats.map((s) => [s.seatSession, s.runtime])).toEqual([["d@r", "pda"]]);
    expect(computeCostView(fakeUsageSamples({}), noPi(), noPda(), { nowIso: NOW }).seats).toEqual([]);
  });
});
