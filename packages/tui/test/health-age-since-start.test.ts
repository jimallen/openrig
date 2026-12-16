import { describe, expect, it } from "vitest";
import { healthDetailLines, healthListLines } from "../src/health/health-model.js";
import { emptySnapshot } from "../src/state.js";
import type { FleetSnapshot, HealthRecord } from "../src/types.js";

// workspaces-mx3 (from workspaces-lc4; CoS ruling): the health table's AGE was freshness.ageSeconds, evaluatedAt - newestSourceAt: the
// age of the newest EVIDENCE, so a terminal lost ten minutes ago read "1s". AGE in the table is now how long the finding has stood:
// from its startedAt to the projection's own evaluatedAt (never the TUI's wall clock). The evidence's age stays in the detail view,
// labelled as such ("freshness: fresh · source age 1s").

const EVALUATED = "2026-11-20T06:14:53.000Z";

function finding(startedAt: string | null): FleetSnapshot {
  const record: HealthRecord = {
    schema: "openrig.health/v0alpha1", id: "h-lost", detector: "seat.lost-terminal", category: "process",
    scope: { type: "seat", rigId: "r", seatId: "s" }, severity: "warning", confidence: "high", status: "active",
    startedAt, lastObservedAt: "2026-11-20T06:14:52.000Z",
    window: { source: "topology-activity", startedAt: "2026-11-19T06:14:53.000Z", endedAt: EVALUATED, limit: 3, retentionSeconds: 86400 },
    freshness: { state: "fresh", evaluatedAt: EVALUATED, newestSourceAt: "2026-11-20T06:14:52.000Z", maxAgeSeconds: 600, ageSeconds: 1 },
    summary: "Seat work.worker@refused-rig lost its terminal: its agent ended and nothing restarts it.",
    evidence: [], threshold: "t", explanation: "e", suggestedInspection: "s", indeterminateReason: null,
  };
  return { ...emptySnapshot(), health: { availability: "loaded", evaluatedAt: EVALUATED, total: 1, truncated: false, records: [record] } };
}

/** The AGE cell of the finding's row, by the header's own columns. */
function ageCell(snap: FleetSnapshot, width: number): string {
  const lines = healthListLines(snap, { kind: "instance", local: true }, width);
  const headerLine = lines.find((line) => line.text.includes("SIGNAL") && line.text.includes("AGE"));
  const rowLine = lines.find((line) => line.text.startsWith("WARNING"));
  if (!headerLine || !rowLine) throw new Error("Expected health table header and WARNING row");
  const header = headerLine.text;
  const row = rowLine.text;
  const from = header.indexOf("AGE");
  const next = header.slice(from + 3).search(/\S/);
  return row.slice(from, next < 0 ? undefined : from + 3 + next).trim();
}

describe("workspaces-mx3: the health table's AGE is how long the finding has stood", () => {
  for (const width of [55, 89, 167]) {
    it(`RED: at content width ${String(width)}, a finding that started 10 minutes before evaluation with 1 s old evidence reads 10m`, () => {
      expect(ageCell(finding("2026-11-20T06:04:53.000Z"), width)).toBe("10m");
    });
  }

  it("RED: hours and days read as such (since startedAt)", () => {
    expect(ageCell(finding("2026-11-20T03:14:53.000Z"), 89)).toBe("3h");
    expect(ageCell(finding("2026-11-18T06:14:53.000Z"), 89)).toBe("2d");
  });

  it("RED: a finding with no startedAt reads — (nothing is invented)", () => {
    expect(ageCell(finding(null), 89)).toBe("—");
  });

  it("a startedAt after the evaluation (skewed clocks) reads —, never a negative age", () => {
    expect(ageCell(finding("2026-11-20T06:20:00.000Z"), 89)).toBe("—");
  });

  it("control: the detail view keeps the evidence's age, labelled source age", () => {
    const detail = healthDetailLines(finding("2026-11-20T06:04:53.000Z"), "h-lost", 100).map((line) => line.text).join("\n");
    expect(detail).toMatch(/freshness:\s+fresh · source age 1s/);
  });
});
