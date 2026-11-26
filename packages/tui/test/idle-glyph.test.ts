// workspaces-5ny: the GRAPH tab drew a working seat and an idle seat with the same ● and told them apart by colour
// only (actActive green vs actIdle blue-gray), so with --no-color, or for a colour-blind operator, they were identical;
// the Explorer tree did the same. The rig table already marks them apart: working ● (the spinner, ● under reduced
// motion) and idle ·. Jim, 2026-11-20 (option A, via the CoS): graph cards and Explorer rows use the table's marks
// without motion, working ● and idle ·, colours unchanged.
import { describe, it, expect } from "vitest";
import { createViewState } from "../src/state.js";
import { renderScreen } from "../src/render.js";
import { demoSnapshot } from "../src/demo-data.js";
import { renderGraphStyle } from "../src/topology/render-graph.js";
import { rowStatusGlyph, statusGlyph } from "../src/topology/glyphs.js";
import type { RigGraph } from "../src/topology/graph-types.js";
import { servedGraph, servedGraphData } from "./helpers/served-seat-status.js";

function seat(id: string, logicalId: string, activity: string, terminalActive: boolean) {
  return {
    id,
    type: "rigNode",
    parentId: "pod-build",
    data: {
      logicalId, podNamespace: "build", runtime: "claude-code", model: null, status: "running",
      nodeKind: "agent" as const, startupStatus: "ready" as const, contextUsedPercentage: null,
      agentActivity: { state: activity }, terminalActive, canonicalSessionName: `${logicalId}@acme-team`,
    },
  };
}

const unserved: RigGraph = {
  nodes: [
    { id: "pod-build", type: "podGroup", data: { logicalId: "build", podNamespace: "build", runtime: null, model: null, status: null, nodeKind: "agent", startupStatus: null, contextUsedPercentage: null } },
    seat("n-arch", "build.arch", "running", true),
    seat("n-ux", "build.ux", "idle", false),
  ],
  edges: [],
};
const graph: RigGraph = servedGraph(unserved);

describe("workspaces-5ny: working and idle seats are told apart without colour", () => {
  it("graph cards: a working seat reads ● and an idle seat reads ·, in plain text (no colour)", () => {
    const plain = renderGraphStyle("hatchet", graph, { host: "h", rig: "acme-team", selected: null }, 120).plainLines();
    const row = (name: string) => plain.find((l) => l.includes(` ${name} `)) ?? "";
    expect(row("arch"), plain.join("\n")).toContain("│ ● arch");
    expect(row("ux"), plain.join("\n")).toContain("│ · ux");
  });

  it("the colour roles are unchanged: working actActive, idle actIdle", () => {
    expect(statusGlyph(servedGraphData(seat("a", "x", "running", true).data))).toMatchObject({ glyph: "●", token: "actActive" });
    expect(statusGlyph(servedGraphData(seat("b", "y", "idle", false).data))).toMatchObject({ glyph: "·", token: "actIdle" });
    expect(rowStatusGlyph({ status: "active" })).toEqual({ glyph: "●", token: "actActive" });
    expect(rowStatusGlyph({ status: "idle" })).toEqual({ glyph: "·", token: "actIdle" });
  });

  it("Explorer rows: an active seat reads ● and an idle seat reads ·, the same mark the rig table gives idle", () => {
    const snap = demoSnapshot();
    const view = createViewState({ instanceId: "idle-glyph", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "pod", name: "dev50", target: { host: "vm-host", rig: "openrig-build" } });
    const lines = renderScreen(view.get(), snap, { cols: 140, rows: 36 }).lines;
    const explorer = (name: string) => lines.find((l) => l.slice(0, 30).includes(name))?.slice(0, 30) ?? "";
    expect(explorer("driver"), lines.join("\n")).toMatch(/● driver/);
    expect(explorer("guard"), lines.join("\n")).toMatch(/· guard/);
    // the rig table, in the same screen, marks the same idle seat · (before its name; its STATE column says idle)
    const table = lines.find((l) => l.slice(30).includes("guard"))?.slice(30) ?? "";
    expect(table, lines.join("\n")).toMatch(/· guard\b.*\bidle\b/);
  });
});
