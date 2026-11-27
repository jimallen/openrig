// workspaces-m56m: `rig ps` words a seat's context usage through the daemon's tiers (`@openrig/daemon/context-urgency`); it keeps no thresholds of its own.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CONTEXT_URGENCY_CRITICAL_PCT, CONTEXT_URGENCY_WARNING_PCT, contextUrgency } from "@openrig/daemon/context-urgency";

const source = readFileSync(new URL("../src/commands/ps.ts", import.meta.url), "utf8");
const code = source
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/\/\/[^\n]*/g, "")
  .replace(/`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, '""');

describe("rig ps and the daemon's context-urgency tiers (workspaces-m56m)", () => {
  it("ps.ts imports the function from the daemon surface and defines no tier of its own", () => {
    expect(source).toContain('from "@openrig/daemon/context-urgency"');
    expect(source).not.toMatch(/function deriveContextUsageState/);
    // the code only: comments and string/template text (the `--filter` syntax help names `percent>=80`) are not a tier
    expect(code).not.toMatch(/(>=?|<=?)\s*(80|60)\b|\b(80|60)\s*(<=?|>=?)/); // spacing- and order-proof: p>=80, p >= 80, 80 <= p
  });

  it("the surface ps reads says 80 critical, 60 warning", () => {
    expect([CONTEXT_URGENCY_CRITICAL_PCT, CONTEXT_URGENCY_WARNING_PCT]).toEqual([80, 60]);
    expect(contextUrgency(80)).toBe("critical");
    expect(contextUrgency(60)).toBe("warning");
    expect(contextUrgency(null)).toBe("unknown");
  });
});
