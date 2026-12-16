// workspaces-dcz8: the seat detail's activity line reads the activity oracle's values in words. The oracle serves
// working | idle-at-prompt | unknown (activity-taxonomy ActivityValue), and the hydrate fallbacks can hand over the served
// display (needs-input) or the hook's state. The line had read them through the rig table's state words (operationalState,
// workspaces-m4z), which do not know idle-at-prompt: every seat the oracle arbitrated idle read "activity: unknown".
import { describe, expect, it } from "vitest";
import { demoSnapshot } from "../src/demo-data.js";
import { renderScreen } from "../src/render.js";
import { createViewState } from "../src/state.js";
import type { AgentRow } from "../src/types.js";

function activityLine(edit: (agent: AgentRow) => void): string {
  const snap = demoSnapshot();
  const agent = snap.hosts.flatMap((h) => h.rigs).flatMap((r) => r.pods).flatMap((p) => p.agents).find((a) => a.name === "dev50.driver");
  if (!agent) throw new Error("expected dev50.driver in demoSnapshot");
  edit(agent);
  const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
  view.dispatch({ type: "drill", resource: "agent", name: "dev50.driver", target: { host: "vm-host", rig: "openrig-build", pod: "dev50" } });
  const lines = renderScreen(view.get(), snap, { cols: 160, rows: 120 }).lines;
  return (lines.find((l) => /\bactivity:/.test(l)) ?? "(no activity line)").trim();
}

const oracle = (activity: string | null, hook: string | null = null): AgentRow["activity"] => ({
  activity, needsInput: { count: 0, reason: null }, decidedBy: activity === "unknown" ? null : "lifecycle-hooks",
  signalReason: null, signalSource: hook ? "runtime_hook" : null, signalState: hook, eventAt: null,
});

describe("workspaces-dcz8: the seat detail names the oracle's activity in words", () => {
  it.each([
    ["idle-at-prompt", "idle"],
    ["working", "working"],
    ["needs-input", "needs you"],
    ["unknown", "unknown"],
  ])("served %s reads 'activity: %s'", (served, word) => {
    const line = activityLine((a) => { a.status = "idle"; a.activity = oracle(served); });
    expect(line).toMatch(new RegExp(`activity:\\s+${word}$`));
  });

  it("a seat the oracle arbitrates idle is not shown unknown (the m4z regression)", () => {
    expect(activityLine((a) => { a.status = "idle"; a.activity = oracle("idle-at-prompt", "idle"); })).not.toMatch(/unknown/);
  });

  it("control: the oracle with no evidence still names the hook's state as the source (workspaces-2dr)", () => {
    expect(activityLine((a) => { a.status = "idle"; a.activity = oracle("unknown", "idle"); }))
      .toMatch(/activity:\s+idle \(runtime hook; the activity oracle has no evidence\)$/);
  });

  it("control: with no served activity the line falls back to the table's state", () => {
    expect(activityLine((a) => { a.status = "active"; a.activity = oracle(null); })).toMatch(/activity:\s+working$/);
  });
});
