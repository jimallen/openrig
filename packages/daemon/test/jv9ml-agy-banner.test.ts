import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { classifyAgyReadinessTimeout, isAgyPaneReady, parseAgyPaneComposer } from "../src/domain/provider/agy/agy-pane-patterns.js";

// Captured 2026-12-12 20:56:24Z from verify-qa7@dobby-backend with `rig capture | tail -25`,
// copied from the coordinator transcript: earlier lines were truncated; account and cwd are anonymized.
const capturedTail = readFileSync(new URL("./fixtures/jv9ml-agy-1530-banner-tail.txt", import.meta.url), "utf8");

describe("agy 1.5.30 banner readiness", () => {
  it("classifies timeout screens with bounded, non-text evidence", () => {
    expect(classifyAgyReadinessTimeout("", false)).toBe("check=footer_unrecognised screen=empty composer=unrecognised agy_version=unknown");
    expect(classifyAgyReadinessTimeout("", null)).toBe("check=process_unobserved screen=empty composer=unrecognised agy_version=unknown");
    expect(classifyAgyReadinessTimeout("Antigravity CLI 1.5.30\nGemini 4 Neon · high", false))
      .toBe("check=prompt_unrecognised screen=agy_header composer=unrecognised agy_version=1.5.30");
    expect(classifyAgyReadinessTimeout("sensitive text", true)).toBe("check=last_process_at_shell screen=unrecognised composer=unrecognised agy_version=unknown");
    expect(classifyAgyReadinessTimeout("Authentication required. secret", false))
      .toBe("check=attention_required screen=login_required composer=unrecognised agy_version=unknown");
    expect(classifyAgyReadinessTimeout(capturedTail.replace(/^>$/m, "> secret draft"), false))
      .toBe("check=readiness_now_satisfied screen=agy_header composer=draft agy_version=1.5.30");
    expect(classifyAgyReadinessTimeout(capturedTail, false))
      .toBe("check=readiness_now_satisfied screen=agy_header composer=empty agy_version=1.5.30");
    expect(classifyAgyReadinessTimeout("Antigravity CLI 1234.5.6 secret", false))
      .toBe("check=footer_unrecognised screen=unrecognised composer=unrecognised agy_version=unknown");
  });

  it("recognises the captured idle composer and loaded footer", () => {
    expect(parseAgyPaneComposer(capturedTail)).toEqual({ text: ">", hasDraft: false });
    expect(isAgyPaneReady(capturedTail)).toBe(true);
  });
});
