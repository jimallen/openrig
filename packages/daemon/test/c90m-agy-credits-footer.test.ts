import { describe, expect, it } from "vitest";
import { classifyAgyPaneActivity, isAgyPaneReady, parseAgyPaneComposer } from "../src/domain/provider/agy/agy-pane-patterns.js";

const reportedFooter = "? for shortcuts   Gemini 4 Neon · high · AI Credits: 16752";
const legacyFooter = "? for shortcuts   Gemini 4 Neon · high";
const frame = (prompt: string, footer: string): string => ["Antigravity CLI 1.5.30", "────────────────────", prompt, "────────────────────", footer].join("\n");

describe("agy credits footer", () => {
  it.each([reportedFooter, legacyFooter])("recognises the loaded model footer %s", (footer) => {
    expect(isAgyPaneReady(frame(">", footer))).toBe(true);
  });

  it.each(["", " · 1 task(s) · /tasks"])('accepts model footers with tasks "%s" and optional credits', (task) => {
    for (const credits of ["", " · AI Credits: 16752"]) {
      const label = `Gemini 4 Neon · high${task}${credits}`;
      expect(isAgyPaneReady(frame(">", `? for shortcuts   ${label}`))).toBe(true);
      expect(parseAgyPaneComposer(frame("> draft", label))).toEqual({ text: "> draft", hasDraft: true });
    }
  });

  it("classifies a loaded empty credits pane as idle", () => {
    expect(classifyAgyPaneActivity(frame(">", reportedFooter))).toMatchObject({ state: "agent_idle", reason: "idle_status_bar" });
  });

  it("preserves a draft when the credits footer hides shortcuts", () => {
    const pane = frame("> keep this draft", "Gemini 4 Neon · high · AI Credits: 16752");
    expect(parseAgyPaneComposer(pane)).toEqual({ text: "> keep this draft", hasDraft: true });
    expect(classifyAgyPaneActivity(pane)).toMatchObject({ state: "attention", reason: "prompt_draft" });
  });

  it.each(["1 task(s) · /tasks", "1 task(s) · /tasks · AI Credits: 16752"])(
    "preserves a draft above a standalone task footer: %s", (footer) => {
      expect(parseAgyPaneComposer(frame("> keep this draft", footer))).toEqual({ text: "> keep this draft", hasDraft: true });
    },
  );
  it("rejects malformed credits on a standalone task footer", () => {
    expect(parseAgyPaneComposer(frame("> keep this draft", "1 task(s) · /tasks · AI Credits: pending"))).toBeNull();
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

describe("Orchestrator footers with tasks and credits", () => {
  it("does not report readiness from an empty or unframed Orchestrator composer", () => {
    expect(isAgyPaneReady(frame(">", "Orchestrator (Neon)"))).toBe(false);
    expect(isAgyPaneReady(["Antigravity CLI 1.5.30", ">", "Orchestrator (Neon)"].join("\n"))).toBe(false);
  });
  it("rejects credits without the required colon and space", () => {
    for (const footer of ["Orchestrator (Neon) · AI Credits 16752", "Orchestrator (Neon) · AI Credits:16752"]) {
      expect(parseAgyPaneComposer(frame("> unsent draft", footer))).toBeNull();
    }
  });
  it("rejects credits joined tightly to the Orchestrator label", () => {
    expect(parseAgyPaneComposer(frame("> unsent draft", "Orchestrator (Neon)·AI Credits: 16752"))).toBeNull();
  });
  const taskSuffixes = ["", " · 1 task(s) · /tasks"];
  const creditSuffixes = ["", " · AI Credits: 16752"];
  for (const task of taskSuffixes) {
    for (const credits of creditSuffixes) {
      const label = `Orchestrator (Neon)${task}${credits}`;
      it(`recognises idle and active readiness for ${label}`, () => {
        expect(isAgyPaneReady(frame(">", `? for shortcuts   ${label}`))).toBe(true);
        expect(classifyAgyPaneActivity(frame(">", `? for shortcuts   ${label}`))).toMatchObject({ state: "agent_idle" });
        expect(isAgyPaneReady(frame(">", `esc to cancel   ${label}`))).toBe(true);
        expect(classifyAgyPaneActivity(frame(">", `esc to cancel   ${label}`))).toMatchObject({ state: "agent_active" });
      });
      it(`keeps a framed draft for ${label}`, () => {
        const pane = frame("> unsent draft", label);
        expect(parseAgyPaneComposer(pane)).toEqual({ text: "> unsent draft", hasDraft: true });
        expect(classifyAgyPaneActivity(pane)).toMatchObject({ state: "attention", reason: "prompt_draft" });
      });
    }
  }
  it("keeps the composer draft above a task tray and credits footer", () => {
    const pane = ["Antigravity CLI 1.5.30", "────────────────────", "> unsent draft", "────────────────────",
      "  ● [00:01:23] background task running", "────────────────────", "Orchestrator (Neon) · 1 task(s) · /tasks · AI Credits: 16752"].join("\n");
    expect(parseAgyPaneComposer(pane)).toEqual({ text: "> unsent draft", hasDraft: true });
  });
  it.each(["Orchestrator (Neon) · AI Credits: pending", "Orchestrator (Neon) · AI Credits:"])(
    "rejects malformed Orchestrator credits in readiness and draft: %s", (label) => {
      expect(isAgyPaneReady(frame(">", `? for shortcuts   ${label}`))).toBe(false);
      expect(parseAgyPaneComposer(frame("> unsent draft", label))).toBeNull();
    },
  );
});
