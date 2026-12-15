// workspaces-pocg.9 U6a: an in-memory usage series for the domain tests of the burn and cost projections. It answers the UsageSamples questions
// from a description, runs no SQL, and records every question asked (so a row can say which was put, and with what).
import type { ClaudeWindowSample } from "../../src/domain/provider/claude-usage-windows.js";
import { assertValidContextSample, assertValidProviderWindowSample, type ContextCostSample, type UsageSamples, type UsageSeriesQuery, type UsageSeriesRow } from "../../src/domain/usage-samples.js";

export interface FakeUsage {
  /** Rows the series questions answer from, oldest first (the fake applies the lane and seat of the query, not the time bounds). */
  rows?: UsageSeriesRow[];
  /** The context-lane samples of the cost view, by seat then arrival. */
  costSamples?: ContextCostSample[];
  /** Whether this database records cost estimates (migration 105). */
  recordsCost?: boolean;
  windows?: ClaudeWindowSample[];
}

export function fakeUsageSamples(fake: FakeUsage): UsageSamples & { asked: string[] } {
  const asked: string[] = [];
  const answer = (q: UsageSeriesQuery): UsageSeriesRow[] =>
    (fake.rows ?? []).filter((r) => (!q.seatSession || r.seatSession === q.seatSession) && (!q.lane || r.lane === q.lane));
  const describe = (q: UsageSeriesQuery) => `${q.seatSession ?? "*"} ${q.lane ?? "*"} ${q.sinceIso ?? ""}..${q.untilIso ?? ""}`;
  return {
    asked,
    appendContextSample: (sample) => { assertValidContextSample(sample); asked.push("appendContextSample"); return true; },
    appendProviderWindowSample: (sample) => { assertValidProviderWindowSample(sample); asked.push("appendProviderWindowSample"); return true; },
    series: (q) => { asked.push(`series ${describe(q)}`); return answer(q); },
    completeSeries: (q) => { asked.push(`completeSeries ${describe(q)}`); return answer(q); },
    seatsWithSamples: () => { asked.push("seatsWithSamples"); return [...new Set((fake.rows ?? []).map((r) => r.seatSession))]; },
    contextCostSamples: (seat) => { asked.push(`contextCostSamples ${seat ?? "*"}`); return (fake.costSamples ?? []).filter((s) => !seat || s.seatSession === seat); },
    recordsCostEstimates: () => { asked.push("recordsCostEstimates"); return fake.recordsCost ?? true; },
    latestWindowSamples: () => { asked.push("latestWindowSamples"); return fake.windows ?? []; },
  };
}
