import { describe, expect, it } from "vitest";
import { classifyAgyPaneActivity, isAgyPaneReady, parseAgyPaneComposer } from "../src/domain/provider/agy/agy-pane-patterns.js";

const reportedFooter = "? for shortcuts   Gemini 4 Neon · high · AI Credits: 16752";
const legacyFooter = "? for shortcuts   Gemini 4 Neon · high";
const frame = (prompt: string, footer: string): string => ["Antigravity CLI 1.5.30", "────────────────────", prompt, "────────────────────", footer].join("\n");

describe("agy credits footer", () => {
  it.each([reportedFooter, legacyFooter])("recognises the loaded model footer %s", (footer) => {
    expect(isAgyPaneReady(frame(">", footer))).toBe(true);
  });

  it("classifies a loaded empty credits pane as idle", () => {
    expect(classifyAgyPaneActivity(frame(">", reportedFooter))).toMatchObject({ state: "agent_idle", reason: "idle_status_bar" });
  });

  it("preserves a draft when the credits footer hides shortcuts", () => {
    const pane = frame("> keep this draft", "Gemini 4 Neon · high · AI Credits: 16752");
    expect(parseAgyPaneComposer(pane)).toEqual({ text: "> keep this draft", hasDraft: true });
    expect(classifyAgyPaneActivity(pane)).toMatchObject({ state: "attention", reason: "prompt_draft" });
  });

  it.each([
    "? for shortcuts",
    "? for shortcuts   Gemini 4 Neon · high · AI Credits: pending",
    "? for shortcuts   Gemini 4 Neon · high · AI Credits:",
    "? for shortcuts   Gemini 4 Neon · high · unrelated",
  ])("does not treat a booting or malformed footer as ready: %s", (footer) => {
    expect(isAgyPaneReady(frame(">", footer))).toBe(false);
  });
});
