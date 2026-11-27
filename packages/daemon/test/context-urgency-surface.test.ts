// workspaces-m56m: `@openrig/daemon/context-urgency` is a narrow *-surface entry. Pins the package export, the names it carries, what it imports, the tier numbers,
// and that the daemon's health summary counts seats by the same function.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as surface from "../src/context-urgency-surface.js";
import { CONTEXT_URGENCY_CRITICAL_PCT, CONTEXT_URGENCY_WARNING_PCT, contextUrgency } from "../src/domain/context-urgency.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, unknown> };
const text = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

describe("@openrig/daemon/context-urgency surface", () => {
  it("the package export points at the surface file", () => {
    expect(pkg.exports["./context-urgency"]).toEqual({ types: "./dist/context-urgency-surface.d.ts", import: "./dist/context-urgency-surface.js" });
  });

  it("carries exactly the two thresholds and the function, the domain's own values", () => {
    expect(Object.keys(surface).sort()).toEqual(["CONTEXT_URGENCY_CRITICAL_PCT", "CONTEXT_URGENCY_WARNING_PCT", "contextUrgency"]);
    expect(surface.contextUrgency).toBe(contextUrgency);
    expect(surface.CONTEXT_URGENCY_CRITICAL_PCT).toBe(CONTEXT_URGENCY_CRITICAL_PCT);
  });

  it("imports only the pure context-urgency module", () => {
    const imports = [...text("../src/context-urgency-surface.ts").matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(imports).toEqual(["./domain/context-urgency.js", "./domain/context-urgency.js"]);
  });

  it("the tiers: 80 and 60 exactly, with each boundary and a non-number", () => {
    expect([CONTEXT_URGENCY_CRITICAL_PCT, CONTEXT_URGENCY_WARNING_PCT]).toEqual([80, 60]);
    const cases: Array<[number | null | undefined, string]> = [[100, "critical"], [80, "critical"], [79.9, "warning"], [60, "warning"], [59.9, "low"], [0, "low"], [null, "unknown"], [undefined, "unknown"]];
    for (const [v, want] of cases) expect(contextUrgency(v), String(v)).toBe(want);
  });

  it("the health summary reads the tiers from the function and keeps no threshold of its own", () => {
    const src = text("../src/domain/steering/health-summary.ts");
    expect(src).toContain("contextUrgency(");
    expect(src).not.toMatch(/URGENCY_(CRITICAL|WARNING)_PCT/);
  });
});
