// S19 MR2 — the marks are DERIVED from the web identity of record
// (RuntimeMark.tsx), never invented: the grid math is pinned against the
// transcribed rect list, the row marks against their exact cell strings.
import { describe, it, expect } from "vitest";
import { clawdGrid, clawdFaithfulRows, clawdMiniA, clawdMiniB, runtimeMarkSegs, markText } from "../src/topology/runtime-marks.js";

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value == null) throw new Error(`expected ${label} to be defined`);
  return value;
}

describe("clawd grid = the RuntimeMark.tsx rect list", () => {
  it("body, arms, legs, and eyes land exactly where the SVG rects put them", () => {
    const g = clawdGrid();
    expect(must(g[2], "row 2").slice(3, 13).every((p) => p === 1)).toBe(true); // body top row
    expect(must(g[6], "row 6")[1]).toBe(1); // left arm
    expect(must(g[6], "row 6")[14]).toBe(1); // right arm
    expect(must(g[11], "row 11")[4]).toBe(1); // leg 1
    expect(must(g[11], "row 11")[7]).toBe(1); // leg 2
    expect(must(g[11], "row 11")[10]).toBe(1); // leg 3
    expect(must(g[4], "row 4")[5]).toBe(2); // left eye (dark, over body)
    expect(must(g[5], "row 5")[10]).toBe(2); // right eye
    expect(must(g[0], "row 0").every((p) => p === 0)).toBe(true); // empty margin
    expect(must(g[15], "row 15").every((p) => p === 0)).toBe(true);
  });

  it("the faithful half-block form is 8 rows x 16 cells with eye cells carrying the eye token", () => {
    const rows = clawdFaithfulRows();
    expect(rows).toHaveLength(8);
    for (const row of rows) expect(row.reduce((n, s) => n + s.text.length, 0)).toBe(16);
    const flat = rows.flat();
    expect(flat.some((s) => s.token === "clawdEye")).toBe(true);
    expect(flat.some((s) => s.token === "clawd")).toBe(true);
  });
});

describe("row-scale mark family", () => {
  it("runtime → mark mapping: claude family = clawd cells, codex = >_, terminal = dark >_, unknown = honest ?", () => {
    expect(markText(runtimeMarkSegs("claude-code"))).toBe("><"); // picks v4 amendment 14afeb74: inward squinty eyes (supersedes the round-4 quadrant pair)
    expect(markText(runtimeMarkSegs("codex"))).toBe(">_"); // the LOCKED web token
    expect(markText(runtimeMarkSegs("terminal"))).toBe(">_");
    expect(runtimeMarkSegs("terminal").every((s) => s.bg === "markBg")).toBe(true); // the dark-cell variant
    expect(markText(runtimeMarkSegs("something-else"))).toBe("?");
    expect(must(runtimeMarkSegs(null)[0], "unknown runtime mark").token).toBe("dim"); // honest, never fabricated
  });

  it("both downscale candidates are OUTPUTS of the grid downsample (provably derived — guard finding 4)", async () => {
    const { clawdDownsample } = await import("../src/topology/runtime-marks.js");
    expect(clawdMiniA()).toEqual(clawdDownsample(2, 1)[0]);
    expect(clawdMiniB()).toEqual(clawdDownsample(3, 1)[0]);
    for (const mini of [clawdMiniA(), clawdMiniB()]) {
      expect(mini.length).toBeGreaterThanOrEqual(2);
      expect(mini.length).toBeLessThanOrEqual(3);
      expect(mini.every((s) => s.text === " " || (s.token === "clawd" && s.text.length === 1))).toBe(true);
    }
  });
});
