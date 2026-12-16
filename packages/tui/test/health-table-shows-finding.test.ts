import { describe, expect, it } from "vitest";
import { healthListLines } from "../src/health/health-model.js";
import { renderScreen } from "../src/render.js";
import { createViewState, emptySnapshot } from "../src/state.js";
import type { FleetSnapshot, HealthEvidenceReference, HealthRecord } from "../src/types.js";

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value == null) throw new Error(`Expected ${label} to be defined`);
  return value;
}

// workspaces-lc4 (build-ux's zc4 survey): the System HEALTH table clipped the finding to ~20 characters at 80 columns ("Seat
// work.worker@ref…") and still at 120, while SEV took 13 columns for "WARNING" and SCOPE showed a clipped ULID ("01M7WME026W…") at every
// width, even 200. The System page reads only the health findings, so it has no rig or seat list to name a scope from.
// The finding now wraps in its column at every width, SEV is as wide as its longest word, and SCOPE never shows a clipped id.

const SEAT_LOST = "01M7WME026WGXK55FQ0A3B7C9D", SEAT_QA = "01M7WMCXPY3SDF1J7Q0A3B7C9E", RIG = "01M7WMAAAAAAAAAAAAAAAAAAAA";
const LOST = "Seat work.worker@refused-rig lost its terminal: its agent ended and nothing restarts it.";
const STALLED = "Seat verify-qa@acme-team stalled for input 11 times in the last 24 h.";

function record(id: string, seatId: string, severity: HealthRecord["severity"], summary: string, evidence: HealthEvidenceReference[]): HealthRecord {
  return {
    schema: "openrig.health/v0alpha1", id, detector: "seat.lost-terminal", category: "process",
    scope: { type: "seat", rigId: RIG, seatId }, severity, confidence: "high", status: "active",
    startedAt: "2026-11-20T06:04:00.000Z", lastObservedAt: "2026-11-20T06:14:52.000Z",
    window: { source: "topology-activity", startedAt: "2026-11-19T06:14:53.000Z", endedAt: "2026-11-20T06:14:53.000Z", limit: 3, retentionSeconds: 86400 },
    freshness: { state: "fresh", evaluatedAt: "2026-11-20T06:14:53.000Z", newestSourceAt: "2026-11-20T06:14:52.000Z", maxAgeSeconds: 600, ageSeconds: 1 },
    summary, evidence, threshold: "t", explanation: "e", suggestedInspection: "s", indeterminateReason: null,
  };
}

/** What the System page holds: the health findings and nothing else (no rigs, no seats). */
function systemSnapshot(): FleetSnapshot {
  return {
    ...emptySnapshot(),
    health: {
      availability: "loaded", evaluatedAt: "2026-11-20T06:14:53.000Z", total: 2, truncated: false,
      records: [
        record("h-lost", SEAT_LOST, "warning", LOST, [{ type: "topology-activity", sourceOrder: 0, observedAt: "2026-11-20T06:14:52.000Z", nodeId: SEAT_LOST, sessionName: "work.worker@refused-rig", activity: "exited", activitySequence: 7 }]),
        record("h-stalled", SEAT_QA, "info", STALLED, [{ type: "telemetry-span", sourceOrder: 0, observedAt: "2026-11-20T06:14:53.000Z", detectorId: "stall", class: "input", count: 11, controlTotal: 40, population: 3, firstSeq: 1, lastSeq: 9, fingerprint: "f" }]),
      ],
    },
  };
}

/** The table's lines for one finding: its row and the lines that continue it, up to the next row or the table's end. */
function rowBlock(lines: { text: string; action?: unknown }[], severityWord: string): string[] {
  const start = lines.findIndex((line) => line.text.startsWith(severityWord));
  expect(start, `the ${severityWord} row`).toBeGreaterThanOrEqual(0);
  const block = [must(lines[start], `line ${String(start)}`).text];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.action || !/^\s/.test(line.text)) break;
    block.push(line.text);
  }
  return block;
}

/** The SIGNAL column of a finding's lines, read by the header's own column positions (the row's first line also holds SCOPE and AGE). */
function signalText(lines: { text: string }[], block: string[]): string {
  const header = must(lines.find((line) => line.text.includes("SIGNAL") && line.text.includes("SCOPE")), "table header").text;
  const from = header.indexOf("SIGNAL"), to = header.indexOf("SCOPE");
  return block.map((line, i) => (i === 0 ? line.slice(from, to) : line.slice(from))).join(" ");
}

const words = (text: string) => text.replace(/\s+/g, " ").trim();

describe("workspaces-lc4: the System HEALTH table shows the finding", () => {
  // The content pane's width at the survey's terminal widths (80, 120, 200 columns).
  for (const width of [55, 89, 167]) {
    it(`${width < 167 ? "RED: " : ""}at content width ${String(width)}, every finding is shown in full, in reading order`, () => {
      const lines = healthListLines(systemSnapshot(), { kind: "instance", local: true }, width);
      for (const [word, summary] of [["WARNING", LOST], ["INFO", STALLED]] as const) {
        const block = rowBlock(lines, word);
        expect(words(signalText(lines, block)), `${word} row:\n${block.join("\n")}`).toBe(summary);
        for (const line of block) expect(line.length, line).toBeLessThanOrEqual(width);
      }
    });

    it(`RED: at content width ${String(width)}, SCOPE never shows a clipped id`, () => {
      const rows = healthListLines(systemSnapshot(), { kind: "instance", local: true }, width).filter((line) => /^(WARNING|INFO)/.test(line.text));
      expect(rows).toHaveLength(2);
      for (const row of rows) expect(row.text).not.toMatch(/01M7WM[0-9A-Z]*/);
    });
  }

  it("RED: SCOPE names the seat when the finding's own evidence names it, and says what it is when nothing does", () => {
    const lines = healthListLines(systemSnapshot(), { kind: "instance", local: true }, 167);
    // The SCOPE cell alone, by the header's columns: the SIGNAL text names the seat too, so a whole-line match would prove nothing.
    const header = must(lines.find((line) => line.text.includes("SIGNAL") && line.text.includes("SCOPE")), "table header").text;
    const scopeCell = (word: string) => must(lines.find((line) => line.text.startsWith(word)), `${word} row`).text.slice(header.indexOf("SCOPE"), header.indexOf("AGE")).trim();
    expect(scopeCell("WARNING")).toMatch(/^work\.worker@refus/);
    expect(scopeCell("INFO")).toBe("seat");
  });

  it("RED: SEV takes no more than the longest severity word and a space", () => {
    const row = must(healthListLines(systemSnapshot(), { kind: "instance", local: true }, 89).find((line) => line.text.startsWith("WARNING")), "WARNING row").text;
    expect(row.slice(0, 9)).toBe("WARNING  ");
    expect(row.slice(9, 13)).toBe("Seat");
  });

  it("each finding is one Enter target: its continuation lines open nothing", () => {
    const lines = healthListLines(systemSnapshot(), { kind: "instance", local: true }, 55);
    const actions = lines.filter((line) => (line as { action?: { type: string } }).action?.type === "health-open");
    expect(actions).toHaveLength(2);
  });

  it("RED: the rendered System page at 80x24 shows the warning's words, not a clipped fragment", () => {
    const snap = systemSnapshot();
    const view = createViewState({ instanceId: "lc4", getSnapshot: () => snap });
    view.dispatch({ type: "jump", section: "system" });
    const text = renderScreen(view.get(), snap, { cols: 80, rows: 24 }).lines.join("\n");
    expect(text).toContain("lost its");
    expect(text).not.toContain("work.worker@ref…");
  });
});
