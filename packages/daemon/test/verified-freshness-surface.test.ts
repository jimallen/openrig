// workspaces-m56m: `@openrig/daemon/verified-freshness` is a narrow *-surface entry. Pins the package export, the names it carries, what it imports, the
// 90-day window and its boundary, and that the skill audit ages a date by the same function.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as surface from "../src/verified-freshness-surface.js";
import { FRESHNESS_WINDOW_DAYS, isPastFreshnessWindow } from "../src/domain/verified-freshness.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, unknown> };
const text = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const DAY = 24 * 60 * 60 * 1000;

describe("@openrig/daemon/verified-freshness surface", () => {
  it("the package export points at the surface file", () => {
    expect(pkg.exports["./verified-freshness"]).toEqual({ types: "./dist/verified-freshness-surface.d.ts", import: "./dist/verified-freshness-surface.js" });
  });

  it("carries exactly the window and the age test, the domain's own values", () => {
    expect(Object.keys(surface).sort()).toEqual(["FRESHNESS_WINDOW_DAYS", "isPastFreshnessWindow"]);
    expect(surface.isPastFreshnessWindow).toBe(isPastFreshnessWindow);
  });

  it("imports only the pure verified-freshness module", () => {
    const imports = [...text("../src/verified-freshness-surface.ts").matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(imports).toEqual(["./domain/verified-freshness.js"]);
  });

  it("the window is 90 days; exactly 90 is fresh, one day more is stale", () => {
    const now = new Date("2026-11-27T00:00:00Z");
    expect(FRESHNESS_WINDOW_DAYS).toBe(90);
    expect(isPastFreshnessWindow(new Date(now.getTime() - 90 * DAY), now)).toBe(false);
    expect(isPastFreshnessWindow(new Date(now.getTime() - 91 * DAY), now)).toBe(true);
    expect(isPastFreshnessWindow(new Date(now.getTime() + DAY), now)).toBe(false);
  });

  it("the skill audit keeps no window of its own", () => {
    const src = text("../src/domain/skill/skill-audit.ts");
    expect(src).not.toMatch(/FRESHNESS_WINDOW_DAYS\s*=/);
    expect(src).toContain("isPastFreshnessWindow(");
  });
});
