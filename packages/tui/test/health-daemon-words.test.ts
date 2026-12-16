// workspaces-5n0: the System HEALTH page's 9 daemon-served sites (m4z class E) read in the operator's words. A coverage reason
// the daemon serves as a bare snake_case code reads with spaces; a prose reason is kept verbatim (a config key inside it is
// the key the operator types); the posture source reads "product default". Identifiers stay as served (CoS ruling
// 2026-11-21): detector, class, ceremony stage and evidence-type ids are what an operator searches for.
import { describe, expect, it } from "vitest";
import { demoSnapshot } from "../src/demo-data.js";
import { healthDetailLines, healthListLines, healthSummaryLine } from "../src/health/health-model.js";
import type { FleetSnapshot, HealthRecord } from "../src/types.js";

const SNAKE = /\b[a-z0-9]+(?:_[a-z0-9]+)+\b/g;
// The one snake_case token this fixture puts on screen on purpose: a config key inside a prose reason.
const KEPT_KEY = "usage.pi_openrouter_charge";

function finding(): HealthRecord {
  return {
    schema: "openrig.health/v0alpha1",
    id: "health-words",
    detector: "context.pressure",
    category: "context",
    scope: { type: "seat", rigId: "openrig-build", seatId: "node-guard" },
    severity: "warning",
    confidence: "high",
    status: "active",
    startedAt: "2026-09-05T11:30:00.000Z",
    lastObservedAt: "2026-09-05T11:59:00.000Z",
    window: { source: "context-usage", startedAt: "2026-09-04T12:00:00.000Z", endedAt: "2026-09-05T12:00:00.000Z", limit: 3, retentionSeconds: 86400 },
    freshness: { state: "stale", evaluatedAt: "2026-09-05T12:00:00.000Z", newestSourceAt: "2026-09-05T11:59:00.000Z", maxAgeSeconds: 600, ageSeconds: 60 },
    summary: "Guard context pressure needs continuity action.",
    evidence: [],
    threshold: "fresh context utilization >= 95%",
    explanation: "The latest source sample reports sustained context pressure.",
    suggestedInspection: "Inspect the seat's context source.",
    indeterminateReason: null,
    operatingPosture: {
      posture: "human-led",
      source: "product-default",
      context: { rigId: "openrig-build", phase: { value: "planning", source: "mission.yaml" }, sources: ["mission.yaml"] },
      binding: { id: "binding-7", scope: "rig", setAt: "2026-09-05T11:00:00.000Z", evidence: "set by the operator" },
      reason: "Process-only interruptions are quiet.",
      grantsAuthority: false,
    },
    ceremony: {
      stage: "needs-diagnosis",
      basis: "one handoff family stalled",
      context: [{ path: "SPEC.md", state: "available", role: "project authority / selected SDLC" }],
    },
  };
}

function snapshot(): FleetSnapshot {
  const snap = demoSnapshot();
  const firstRig = snap.hosts[0]?.rigs[0];
  if (!firstRig) throw new Error("Expected first rig");
  const agents = firstRig.pods.flatMap((pod) => pod.agents);
  const guard = agents.find((agent) => agent.name === "dev50.guard");
  if (!guard) throw new Error("Expected dev50.guard agent");
  Object.assign(guard, { nodeId: "node-guard" });
  Object.assign(snap, {
    health: {
      availability: "loaded",
      evaluatedAt: "2026-09-05T12:00:00.000Z",
      total: 1,
      truncated: false,
      records: [finding()],
      coverage: [
        { source: "passive-ceremony", status: "unavailable", partial: true, reason: "health_passive_queue_window_truncated" },
        { source: "rsi-slow-op-file", status: "unavailable", partial: true, reason: `config ${KEPT_KEY} unreadable: not a boolean` },
        { source: "rsi-telemetry", unit: "events", limit: 10, total: 25, evaluated: 10, omitted: 15, partial: true, order: "seq" },
      ],
    },
  });
  return snap;
}

const text = (lines: { text: string }[]) => lines.map((line) => line.text).join("\n");

describe("workspaces-5n0: System HEALTH prints no daemon snake_case token", () => {
  it.each([70, 120])("every HEALTH page at width %i shows exactly the one kept key as snake_case", (width) => {
    const snap = snapshot();
    const instance = { kind: "instance", local: true } as const;
    const screens = [
      healthSummaryLine(snap, instance, width),
      ...healthListLines(snap, instance, width),
      ...healthDetailLines(snap, "health-words", width, "UTC"),
      ...healthDetailLines(snap, "health-gone", width, "UTC"),
      ...healthListLines(snap, { kind: "instance", local: false }, width),
      ...healthListLines({ ...snap, health: undefined }, instance, width),
      ...healthListLines(snap, { kind: "seat", rigId: "openrig-build", seatId: null, seatName: "dev50.guard", local: true }, width),
    ];
    const all = text(screens);
    // Exact count: the kept config key, once (unbroken by the wrap at both widths); nothing else.
    expect(all.replaceAll("\n", " ").match(SNAKE) ?? []).toEqual(["pi_openrouter_charge"]);
    expect(all).toContain(KEPT_KEY);
  });

  it("a bare snake_case coverage reason reads with spaces; the source name stays as served", () => {
    const list = text(healthListLines(snapshot(), { kind: "instance", local: true }, 200));
    expect(list).toContain("UNAVAILABLE · passive-ceremony: health passive queue window truncated.");
    expect(list).not.toContain("health_passive_queue_window_truncated");
    expect(list).toContain(`UNAVAILABLE · rsi-slow-op-file: config ${KEPT_KEY} unreadable: not a boolean.`);
    expect(list).toContain("PARTIAL · rsi-telemetry evaluated 10 of 25 events; 15 omitted");
  });

  it("a code followed by detail is prose, not a bare code: it stays verbatim, a key inside it included (workspaces-2q81)", () => {
    const snap = snapshot();
    if (!snap.health) throw new Error("Expected health snapshot");
    snap.health.coverage = [{ source: "passive-ceremony", status: "unavailable", partial: true,
      reason: `health_window_truncated: limit 2000 rows, see ${KEPT_KEY}` }];
    const list = text(healthListLines(snap, { kind: "instance", local: true }, 200));
    expect(list).toContain(`UNAVAILABLE · passive-ceremony: health_window_truncated: limit 2000 rows, see ${KEPT_KEY}.`);
  });

  it("the posture source reads 'product default'; posture, binding id, phase and ceremony stage stay as served", () => {
    const detail = text(healthDetailLines(snapshot(), "health-words", 200, "UTC"));
    expect(detail).toContain("posture:     human-led · product default · binding-7");
    expect(detail).not.toContain("product-default");
    expect(detail).toContain("work phase:  planning · mission.yaml");
    expect(detail).toContain("diagnosis stage: needs-diagnosis");
    expect(detail).toContain("freshness:   stale · source age 1m");
    expect(detail).toContain("SPEC.md (available)");
  });
});
