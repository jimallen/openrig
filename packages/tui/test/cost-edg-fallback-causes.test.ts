// workspaces-q082e: the TUI Cost view reads the summary's fallback causes when the daemon sends them, says so when an older daemon does
// not, and refuses a payload with only one of the two fields or a malformed one (like any other summary field).
import { describe, expect, it } from "vitest";
import { parseEdgSummaryBody } from "../src/cost/cost-read.js";
import { edgSummaryLines } from "../src/cost/cost-model.js";

function payload(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    graphs: 2, executions: 2, certificates: 0, fallbackGraphs: 2, resumes: 0, bypassesByBoundary: {}, jevSelectorCalls: 0,
    jevSelectorTokens: { measured: 0, unmeasuredCalls: 0 }, window: { since: null, until: null, windowHours: null },
    filters: { rig: null, seat: null, codeMode: null }, byCodeMode: [], byRigSeat: [], ...extra,
  };
}

describe("workspaces-q082e: TUI fallback causes", () => {
  it("shows every fallback by cause and only guard misses as guard_miss_fallbacks", () => {
    const body = parseEdgSummaryBody(payload({ guardMissFallbacks: 1, fallbacksByCause: { timed_out: 1, guard_miss: 1 } }));
    expect(body).not.toBeNull();
    expect(body === null ? "" : edgSummaryLines(body).join("\n")).toContain("fallbacks=2 (guard_miss=1, timed_out=1)  guard_miss_fallbacks=1");
  });

  it("says causes are not recorded when an older daemon sends neither field", () => {
    const body = parseEdgSummaryBody(payload({}));
    expect(body === null ? "" : edgSummaryLines(body).join("\n")).toContain("fallbacks=2 (causes not recorded by this daemon)  guard_miss_fallbacks=unknown");
  });

  it.each([
    ["only guardMissFallbacks", { guardMissFallbacks: 1 }],
    ["only fallbacksByCause", { fallbacksByCause: { timed_out: 2 } }],
    ["a negative count", { guardMissFallbacks: -1, fallbacksByCause: {} }],
    ["a non-numeric cause count", { guardMissFallbacks: 0, fallbacksByCause: { timed_out: "2" } }],
  ])("refuses a payload with %s", (_label, extra) => {
    expect(parseEdgSummaryBody(payload(extra))).toBeNull();
  });
});
