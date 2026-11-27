// workspaces-m56m: `rig scope` ages a `verified:` date by the daemon's window (`@openrig/daemon/verified-freshness`); it keeps no copy of the number.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FRESHNESS_WINDOW_DAYS as DAEMON_WINDOW } from "@openrig/daemon/verified-freshness";
import { FRESHNESS_WINDOW_DAYS, deriveVerifiedTrust } from "../src/lib/scope/trust.js";

const source = readFileSync(new URL("../src/lib/scope/trust.ts", import.meta.url), "utf8");
const DAY = 24 * 60 * 60 * 1000;

describe("rig scope trust and the daemon's freshness window (workspaces-m56m)", () => {
  it("trust.ts imports the window and the age test from the daemon surface and holds no number of its own", () => {
    expect(source).toContain('from "@openrig/daemon/verified-freshness"');
    expect(source).not.toMatch(/FRESHNESS_WINDOW_DAYS\s*=/);
    expect(source).toMatch(/import \{[^}]*isPastFreshnessWindow[^}]*\} from "@openrig\/daemon\/verified-freshness"/);
    expect(source).not.toMatch(/86400000|1000 \* 60 \* 60 \* 24/);
    expect(source).toContain("isPastFreshnessWindow(");
    // the window is named only in the import and the re-export, never in arithmetic of this file
    expect(source.split("\n").filter((l) => l.includes("FRESHNESS_WINDOW_DAYS") && !/^\s*(import|export)\b/.test(l) && !/^\s*\/\//.test(l))).toEqual([]);
    expect(FRESHNESS_WINDOW_DAYS).toBe(DAEMON_WINDOW);
  });

  it("the derivation turns stale exactly past the daemon's window", () => {
    const now = new Date("2026-11-27T00:00:00Z");
    const on = (daysAgo: number) => new Date(now.getTime() - daysAgo * DAY).toISOString().slice(0, 10);
    expect(deriveVerifiedTrust(`${on(DAEMON_WINDOW)} against founder review`, now).status).toBe("verified");
    expect(deriveVerifiedTrust(`${on(DAEMON_WINDOW + 1)} against founder review`, now).status).toBe("stale_verified");
  });
});
