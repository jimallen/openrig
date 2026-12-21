import { describe, expect, it } from "vitest";
import { formatEdgGraphListLines, formatEdgSummaryLines } from "../src/commands/usage.js";

describe("workspaces-vf4pb.2 CLI formatting — truthful code_mode_share, openrig_code_exec counts, and graph shape", () => {
  it("renders honest code_mode_share=0.0% beside session_flag_share=100.0%, openrig_code_exec counts, and graph shape", () => {
    const lines = formatEdgSummaryLines({
      graphs: 3,
      executions: 6,
      certificates: 3,
      fallbackGraphs: 0,
      guardMissFallbacks: 0,
      fallbacksByCause: {},
      resumes: 0,
      bypassesByBoundary: { in_seat_turn: 3 },
      jevSelectorCalls: 0,
      jevSelectorTokens: { measured: 0, unmeasuredCalls: 0 },
      codeModeSessionFlagShare: 1,
      codeModeShare: 0,
      codeExec: { calls: 0, errors: 0, bridgeCalls: 0 },
      graphShape: {
        measuredGraphs: 3,
        unmeasuredGraphs: 0,
        singleNodeGraphs: 2,
        singleNodeGraphShare: 2 / 3,
        avgNodesPerGraph: 2,
      },
      window: { since: null, until: null, windowHours: 1 },
      filters: { rig: "openrig", seat: null, codeMode: null },
      byCodeMode: [
        {
          codeMode: "code_mode",
          graphs: 3,
          executions: 6,
          certificates: 3,
          fallbackGraphs: 0,
          guardMissFallbacks: 0,
          fallbacksByCause: {},
          resumes: 0,
          bypassesByBoundary: { in_seat_turn: 3 },
          jevSelectorCalls: 0,
          jevSelectorTokens: { measured: 0, unmeasuredCalls: 0 },
          graphShape: {
            measuredGraphs: 3,
            unmeasuredGraphs: 0,
            singleNodeGraphs: 2,
            singleNodeGraphShare: 2 / 3,
            avgNodesPerGraph: 2,
          },
        },
      ],
      byRigSeat: [
        {
          rigId: "openrig",
          ownerSession: "build-impl2@openrig",
          graphs: 3,
          executions: 6,
          certificates: 3,
          fallbackGraphs: 0,
          guardMissFallbacks: 0,
          fallbacksByCause: {},
          resumes: 0,
          bypassesByBoundary: { in_seat_turn: 3 },
          jevSelectorCalls: 0,
          jevSelectorTokens: { measured: 0, unmeasuredCalls: 0 },
          codeExec: { calls: 0, errors: 0, bridgeCalls: 0 },
          graphShape: {
            measuredGraphs: 3,
            unmeasuredGraphs: 0,
            singleNodeGraphs: 2,
            singleNodeGraphShare: 2 / 3,
            avgNodesPerGraph: 2,
          },
        },
      ],
    });

    const joined = lines.join("\n");
    expect(joined).toContain("graph shape: single_node=2/3 (66.7%)  avg_nodes=2.00");
    expect(joined).toContain("code mode: code_mode_share=0.0%  session_flag_share=100.0%  openrig_code_exec: calls=0  errors=0  bridge_calls=0");
    expect(joined).toContain("rig=openrig  seat=build-impl2@openrig");
    expect(joined).toContain("openrig_code_exec: calls=0  errors=0  bridge_calls=0");
  });

  it("still renders real openrig_code_exec calls when 0 EDG graphs ran in the window", () => {
    const lines = formatEdgSummaryLines({
      graphs: 0,
      executions: 0,
      certificates: 0,
      fallbackGraphs: 0,
      guardMissFallbacks: 0,
      fallbacksByCause: {},
      resumes: 0,
      bypassesByBoundary: {},
      jevSelectorCalls: 0,
      jevSelectorTokens: { measured: 0, unmeasuredCalls: 0 },
      codeModeSessionFlagShare: null,
      codeModeShare: null,
      codeExec: { calls: 4, errors: 1, bridgeCalls: 11 },
      graphShape: {
        measuredGraphs: 0,
        unmeasuredGraphs: 0,
        singleNodeGraphs: 0,
        singleNodeGraphShare: null,
        avgNodesPerGraph: null,
      },
      window: { since: null, until: null, windowHours: 1 },
      filters: { rig: "openrig", seat: null, codeMode: null },
      byCodeMode: [],
      byRigSeat: [
        {
          rigId: "openrig",
          ownerSession: "build-impl2@openrig",
          graphs: 0,
          executions: 0,
          certificates: 0,
          fallbackGraphs: 0,
          guardMissFallbacks: 0,
          fallbacksByCause: {},
          resumes: 0,
          bypassesByBoundary: {},
          jevSelectorCalls: 0,
          jevSelectorTokens: { measured: 0, unmeasuredCalls: 0 },
          codeExec: { calls: 4, errors: 1, bridgeCalls: 11 },
          graphShape: {
            measuredGraphs: 0,
            unmeasuredGraphs: 0,
            singleNodeGraphs: 0,
            singleNodeGraphShare: null,
            avgNodesPerGraph: null,
          },
        },
      ],
    });
    const joined = lines.join("\n");
    expect(joined).not.toContain("no EDG graphs recorded");
    expect(joined).toContain("openrig_code_exec: calls=4  errors=1  bridge_calls=11");
  });

  it("formatEdgGraphListLines displays node counts including unknown", () => {
    const lines = formatEdgGraphListLines({
      window: { since: null, until: null, windowHours: 1 },
      filters: { rig: null, seat: null, codeMode: null },
      graphs: [
        {
          graphId: "g1",
          rigId: "openrig",
          ownerSession: "build-impl2@openrig",
          scope: "in_seat",
          status: "completed",
          fallbackCause: null,
          codeMode: "code_mode",
          createdAt: "2026-12-19T14:00:00.000Z",
          updatedAt: "2026-12-19T14:00:00.000Z",
          executions: 3,
          nodeCount: 3,
        },
        {
          graphId: "g2",
          rigId: "openrig",
          ownerSession: "build-impl2@openrig",
          scope: "in_seat",
          status: "completed",
          fallbackCause: null,
          codeMode: "unrecorded",
          createdAt: "2026-12-19T14:01:00.000Z",
          updatedAt: "2026-12-19T14:01:00.000Z",
          executions: 1,
          nodeCount: null,
        },
      ],
    });
    expect(lines[0]).toContain("nodes=3");
    expect(lines[1]).toContain("nodes=unknown");
  });

  it("renders native Codex exec cells (batched vs single, nested calls) even when 0 EDG graphs ran", () => {
    const lines = formatEdgSummaryLines({
      graphs: 0,
      executions: 0,
      certificates: 0,
      fallbackGraphs: 0,
      guardMissFallbacks: 0,
      fallbacksByCause: {},
      resumes: 0,
      bypassesByBoundary: {},
      jevSelectorCalls: 0,
      jevSelectorTokens: { measured: 0, unmeasuredCalls: 0 },
      codeModeSessionFlagShare: null,
      codeModeShare: null,
      codeExec: { calls: 0, errors: 0, bridgeCalls: 0 },
      codexNativeExec: { cells: 5, batchedCells: 3, singleCells: 2, nestedUnknownCells: 0, nestedCalls: 11 },
      graphShape: {
        measuredGraphs: 0,
        unmeasuredGraphs: 0,
        singleNodeGraphs: 0,
        singleNodeGraphShare: null,
        avgNodesPerGraph: null,
      },
      window: { since: null, until: null, windowHours: 6 },
      filters: { rig: "openrig", seat: null, codeMode: null },
      byCodeMode: [],
      byRigSeat: [
        {
          rigId: "openrig",
          ownerSession: "verify-sec@openrig",
          graphs: 0,
          executions: 0,
          certificates: 0,
          fallbackGraphs: 0,
          guardMissFallbacks: 0,
          fallbacksByCause: {},
          resumes: 0,
          bypassesByBoundary: {},
          jevSelectorCalls: 0,
          jevSelectorTokens: { measured: 0, unmeasuredCalls: 0 },
          codeExec: { calls: 0, errors: 0, bridgeCalls: 0 },
          codexNativeExec: { cells: 5, batchedCells: 3, singleCells: 2, nestedUnknownCells: 0, nestedCalls: 11 },
          graphShape: {
            measuredGraphs: 0,
            unmeasuredGraphs: 0,
            singleNodeGraphs: 0,
            singleNodeGraphShare: null,
            avgNodesPerGraph: null,
          },
        },
      ],
    });
    const joined = lines.join("\n");
    expect(joined).not.toContain("no EDG graphs recorded");
    expect(joined).toContain("codex_exec: cells=5 (batched=3, single=2, nested=11)");
    expect(joined).toContain("rig=openrig  seat=verify-sec@openrig");
  });
});

describe("review-282c F2: an empty summary with sources nobody read still says unknown", () => {
  it("no graphs, no store and no native reader prints the unknown lines, not just 'no EDG graphs'", () => {
    const lines = formatEdgSummaryLines({
      graphs: 0, executions: 0, certificates: 0, fallbackGraphs: 0, guardMissFallbacks: 0, fallbacksByCause: {}, resumes: 0,
      bypassesByBoundary: {}, jevSelectorCalls: 0, jevSelectorTokens: { measured: 0, unmeasuredCalls: 0 },
      codeModeSessionFlagShare: null, codeModeShare: null, codeModeShareCoverage: { status: "complete", verifiedGraphs: 0, unverifiableGraphs: 0 },
      codeExec: null, codeExecAvailability: "unavailable", codexNativeExec: null, codexNativeExecAvailability: "unreadable",
      graphShape: { measuredGraphs: 0, unmeasuredGraphs: 0, singleNodeGraphs: 0, singleNodeGraphShare: null, avgNodesPerGraph: null },
      window: { since: null, until: null, windowHours: 6 }, filters: { rig: null, seat: null, codeMode: null }, byCodeMode: [], byRigSeat: [],
    });
    const text = lines.join("\n");
    expect(text).toContain("no EDG graphs recorded for this filter/window");
    expect(text).toContain("openrig_code_exec: unknown (not read)");
    expect(text).toContain("codex_exec: unknown (rollout targets unreadable)");
  });
});
