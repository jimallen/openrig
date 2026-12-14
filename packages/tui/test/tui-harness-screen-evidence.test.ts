// workspaces-n12k: what the TUI harness's screen wait records when it gives up. A real-TUI row once failed with a blank screen at load 47 and the
// evidence could not say whether the TUI drew nothing or drew and stalled. These rows pin the text built from the wait's own counters (pure: no TUI, no load).
import { describe, expect, it } from "vitest";
import { ScreenWatch, screenWaitEvidence } from "./helpers/tui-harness.js";

const draw = (...lines: string[]) => lines.join("\n");

describe("screenWaitEvidence", () => {
  it("a screen that never changed from the first read says so, and says it was blank", () => {
    const text = screenWaitEvidence({ reads: 700, changes: 0, lastChangeAgoMs: null, screen: draw("", "   ", "") });
    expect(text).toMatch(/^700 screen read\(s\), 0 change\(s\): it never changed from the first read; the screen was blank at the end/);
  });

  it("a screen that kept changing says how many times and how long before the end the last change was", () => {
    const text = screenWaitEvidence({ reads: 320, changes: 12, lastChangeAgoMs: 4_200, screen: draw("scopes", "rig stream: no items yet") });
    expect(text).toMatch(/^320 screen read\(s\), 12 change\(s\): the last 4200 ms before the end; the screen showed:\nscopes\nrig stream: no items yet$/);
  });

  it("only the last 12 lines of the screen are kept, after the counters", () => {
    const lines = Array.from({ length: 30 }, (_, n) => `row ${String(n + 1)}`);
    const text = screenWaitEvidence({ reads: 5, changes: 1, lastChangeAgoMs: 10, screen: draw(...lines) });
    expect(text).toContain("row 30");
    expect(text).toContain("row 19");
    expect(text).not.toContain("row 18\n");
  });

  it("a screen that has content but never changed says it was not blank", () => {
    const text = screenWaitEvidence({ reads: 9, changes: 0, lastChangeAgoMs: null, screen: draw("loading") });
    expect(text).toContain("it never changed from the first read; the screen showed:\nloading");
    expect(text).not.toContain("blank");
  });
});

describe("ScreenWatch", () => {
  it("counts every read and only the reads that differ from the one before, and times the last difference", () => {
    const w = new ScreenWatch("a");
    w.read("a", 100);
    w.read("b", 200);
    w.read("b", 300);
    w.read("c", 400);
    w.read("c", 500);
    expect(w.evidence(900, "c")).toEqual({ reads: 6, changes: 2, lastChangeAgoMs: 500, screen: "c" });
  });

  it("a screen that goes back to an earlier frame is a change each way (the comparison is with the previous read, not with the first)", () => {
    const w = new ScreenWatch("a");
    w.read("b", 10);
    w.read("a", 20);
    expect(w.evidence(30, "a")).toMatchObject({ reads: 3, changes: 2, lastChangeAgoMs: 10 });
  });

  it("with no difference seen there is no last-change time", () => {
    const w = new ScreenWatch("a");
    w.read("a", 10);
    expect(w.evidence(99, "a")).toMatchObject({ reads: 2, changes: 0, lastChangeAgoMs: null });
  });
});
