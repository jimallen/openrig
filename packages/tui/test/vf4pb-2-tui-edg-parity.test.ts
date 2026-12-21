// workspaces-vf4pb.2: System > Cost shows the same honest Code Mode and graph-shape lines as `rig usage edg`, for payloads the
// workspaces-8fw0g parity fixture does not reach (real calls, native Codex cells, unmeasured graphs, calls with no graphs, an older
// daemon without the fields), and refuses a malformed one.
import { describe, expect, it } from "vitest";
import { formatEdgSummaryLines, type FormatEdgSummaryInput } from "../../cli/src/commands/usage.js";
import { parseEdgSummaryBody } from "../src/cost/cost-read.js";
import { edgSummaryLines } from "../src/cost/cost-model.js";

const counts = {
  executions: 3,
  certificates: 0,
  fallbackGraphs: 0,
  guardMissFallbacks: 0,
  fallbacksByCause: {},
  resumes: 0,
  bypassesByBoundary: {},
  jevSelectorCalls: 0,
  jevSelectorTokens: { measured: 0, unmeasuredCalls: 0 },
};

const rich = {
  graphs: 3,
  ...counts,
  codeModeSessionFlagShare: 1,
  codeModeShare: 2 / 3,
  codeExec: { calls: 4, errors: 1, bridgeCalls: 9 },
  codexNativeExec: { cells: 5, batchedCells: 2, singleCells: 3, nestedUnknownCells: 0, nestedCalls: 7 },
  graphShape: { measuredGraphs: 2, unmeasuredGraphs: 1, singleNodeGraphs: 1, singleNodeGraphShare: 0.5, avgNodesPerGraph: 2.5 },
  window: { since: null, until: null, windowHours: 6 },
  filters: { rig: null, seat: null, codeMode: null },
  byCodeMode: [
    { codeMode: "code_mode" as const, graphs: 3, ...counts, graphShape: { measuredGraphs: 2, unmeasuredGraphs: 1, singleNodeGraphs: 1, singleNodeGraphShare: 0.5, avgNodesPerGraph: 2.5 } },
  ],
  byRigSeat: [
    {
      rigId: "openrig",
      ownerSession: "build-impl2@openrig",
      graphs: 3,
      ...counts,
      codeExec: { calls: 4, errors: 1, bridgeCalls: 9 },
      codexNativeExec: { cells: 5, batchedCells: 2, singleCells: 3, nestedUnknownCells: 0, nestedCalls: 7 },
      graphShape: { measuredGraphs: 0, unmeasuredGraphs: 3, singleNodeGraphs: 0, singleNodeGraphShare: null, avgNodesPerGraph: null },
    },
  ],
} satisfies FormatEdgSummaryInput;

function tuiLines(payload: unknown): string[] {
  const parsed = parseEdgSummaryBody(JSON.parse(JSON.stringify(payload)));
  if (!parsed) throw new Error("payload refused");
  return edgSummaryLines(parsed);
}

describe("vf4pb.2 TUI EDG lines match rig usage edg", () => {
  it("real calls, native Codex cells, the honest share and graph shape read the same in the TUI as in the CLI", () => {
    const cli = formatEdgSummaryLines(rich).slice(1);
    expect(tuiLines(rich)).toEqual(cli);
    expect(cli).toContain("graph shape: single_node=1/2 (50.0%)  avg_nodes=2.50 unmeasured=1");
    expect(cli).toContain("code mode: code_mode_share=66.7%  session_flag_share=100.0%  openrig_code_exec: calls=4  errors=1  bridge_calls=9  codex_exec: cells=5 (batched=2, single=3, nested=7)");
  });

  it("real calls with no graph in the window still show, not 'no EDG graphs recorded'", () => {
    const callsOnly = { ...rich, graphs: 0, executions: 0, certificates: 0, byCodeMode: [], byRigSeat: [], codexNativeExec: { cells: 0, batchedCells: 0, singleCells: 0, nestedUnknownCells: 0, nestedCalls: 0 } } satisfies FormatEdgSummaryInput;
    const cli = formatEdgSummaryLines(callsOnly).slice(1);
    expect(tuiLines(callsOnly)).toEqual(cli);
    expect(cli).not.toContain("no EDG graphs recorded for this filter/window");
  });

  it("an older daemon without the new fields prints the lines it printed before", () => {
    const olderPayload = { graphs: rich.graphs, ...counts, window: rich.window, filters: rich.filters, byCodeMode: [{ codeMode: "code_mode" as const, graphs: 3, ...counts }], byRigSeat: [{ rigId: "openrig", ownerSession: "build-impl2@openrig", graphs: 3, ...counts }] };
    const lines = tuiLines(olderPayload);
    expect(lines).toEqual(formatEdgSummaryLines(olderPayload).slice(1));
    expect(lines.some((line) => line.startsWith("graph shape:") || line.startsWith("code mode:"))).toBe(false);
  });

  it("a present but malformed Code Mode field refuses the payload rather than printing a guess", () => {
    expect(parseEdgSummaryBody({ ...rich, codeExec: { calls: -1, errors: 0, bridgeCalls: 0 } })).toBeNull();
    expect(parseEdgSummaryBody({ ...rich, codeModeShare: "66%" })).toBeNull();
    expect(parseEdgSummaryBody({ ...rich, graphShape: { ...rich.graphShape, avgNodesPerGraph: "2.5" } })).toBeNull();
    expect(parseEdgSummaryBody({ ...rich, byRigSeat: [{ ...rich.byRigSeat[0], codexNativeExec: { cells: 1 } }] })).toBeNull();
    expect(parseEdgSummaryBody({ ...rich, byCodeMode: [{ ...rich.byCodeMode[0], graphShape: null }] })).toBeNull();
  });
  it("review-282: unlexable cells, an unknown share and a rollout that misses the window read the same in the TUI as in the CLI", () => {
    const seat = rich.byRigSeat[0];
    if (seat === undefined) throw new Error("fixture has no seat bucket");
    const partial = {
      ...rich,
      codeModeShare: null,
      codeModeShareCoverage: { status: "partial" as const, verifiedGraphs: 1, unverifiableGraphs: 1 },
      codexNativeExec: { cells: 5, batchedCells: 2, singleCells: 1, nestedUnknownCells: 2, nestedCalls: 4 },
      byRigSeat: [{ ...seat, codexRolloutCoverage: { status: "truncated" as const, windowCovered: false } }],
    } satisfies FormatEdgSummaryInput;
    const cli = formatEdgSummaryLines(partial).slice(1);
    expect(tuiLines(partial)).toEqual(cli);
    const text = cli.join("\n");
    expect(text).toContain("code_mode_share=unknown (>= 33.3%; rollout coverage incomplete for 1 Code Mode graph(s))");
    expect(text).toContain("nested=4, nested_unknown=2)");
    expect(text).toContain("codex_rollout=truncated (window not covered)");

    const covered = { ...partial, byRigSeat: [{ ...seat, codexRolloutCoverage: { status: "complete" as const, windowCovered: true } }] } satisfies FormatEdgSummaryInput;
    expect(tuiLines(covered)).toEqual(formatEdgSummaryLines(covered).slice(1));
    expect(formatEdgSummaryLines(covered).join("\n")).not.toContain("codex_rollout=");

    expect(parseEdgSummaryBody({ ...partial, codeModeShareCoverage: { status: "maybe", verifiedGraphs: 1, unverifiableGraphs: 1 } })).toBeNull();
    expect(parseEdgSummaryBody({ ...partial, byRigSeat: [{ ...partial.byRigSeat[0], codexRolloutCoverage: { status: "truncated", windowCovered: "no" } }] })).toBeNull();
    expect(parseEdgSummaryBody({ ...partial, codexNativeExec: { ...partial.codexNativeExec, nestedUnknownCells: -1 } })).toBeNull();
  });
  it("review-282b census: counts the daemon could not read print unknown with the reason, the same in the TUI as in the CLI", () => {
    const seat = rich.byRigSeat[0];
    if (seat === undefined) throw new Error("fixture has no seat bucket");
    const unread = {
      ...rich,
      codeExec: null,
      codeExecAvailability: "unavailable" as const,
      codexNativeExec: null,
      codexNativeExecAvailability: "unreadable" as const,
      byRigSeat: [{ ...seat, codeExec: null, codexNativeExec: null }],
    } satisfies FormatEdgSummaryInput;
    const cli = formatEdgSummaryLines(unread).slice(1);
    expect(tuiLines(unread)).toEqual(cli);
    const text = cli.join("\n");
    expect(text).toContain("openrig_code_exec: unknown (not read)");
    expect(text).toContain("codex_exec: unknown (rollout targets unreadable)");
    expect(text).not.toContain("openrig_code_exec: calls=");
    expect(text).not.toContain("codex_exec: cells=");
    expect(parseEdgSummaryBody({ ...unread, codexNativeExecAvailability: "partly" })).toBeNull();
  });
  it("review-282c F2: an empty summary whose sources were not read prints the same unknown lines in the TUI as in the CLI", () => {
    const empty = {
      ...rich,
      graphs: 0, executions: 0, certificates: 0,
      codeExec: null, codeExecAvailability: "unavailable" as const,
      codexNativeExec: null, codexNativeExecAvailability: "unavailable" as const,
      byCodeMode: [], byRigSeat: [],
    } satisfies FormatEdgSummaryInput;
    const cli = formatEdgSummaryLines(empty).slice(1);
    expect(tuiLines(empty)).toEqual(cli);
    expect(cli.join("\n")).toContain("openrig_code_exec: unknown (not read)");
    expect(cli.join("\n")).toContain("codex_exec: unknown (not read)");
  });
});
