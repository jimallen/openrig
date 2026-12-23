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
    expect(text).toContain("code_mode_share=unknown (>= 33.3%; rollout or transcript coverage incomplete for 1 Code Mode graph(s))");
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
    expect(parseEdgSummaryBody({ ...unread, codexNativeExecAvailability: 1 })).toBeNull();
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
  it("workspaces-vf4pb.5: Claude native Code Mode reads the same in the TUI as in the CLI: counts, a lower bound, and unknown but never 0", () => {
    const seat = rich.byRigSeat[0];
    if (seat === undefined) throw new Error("fixture has no seat bucket");
    const claude = {
      ...rich,
      claudeNativeRepl: { cells: 12, toolCalls: 40 },
      claudeNativeReplAvailability: "complete" as const,
      claudeTranscriptUncoveredSeats: 2,
      byRigSeat: [
        { ...seat, ownerSession: "a@openrig", claudeNativeRepl: { cells: 7, toolCalls: 30 }, claudeTranscriptCoverage: { status: "complete" as const, windowCovered: true } },
        { ...seat, ownerSession: "b@openrig", claudeNativeRepl: { cells: 5, toolCalls: 10 }, claudeTranscriptCoverage: { status: "truncated" as const, windowCovered: false } },
        { ...seat, ownerSession: "c@openrig", claudeNativeRepl: null, claudeTranscriptCoverage: { status: "unreadable" as const, windowCovered: false } },
        { ...seat, ownerSession: "d@openrig", claudeNativeRepl: { cells: 0, toolCalls: 0 }, claudeTranscriptCoverage: { status: "complete" as const, windowCovered: true } },
        { ...seat, ownerSession: "codex@openrig", claudeNativeRepl: null, claudeTranscriptCoverage: null },
      ],
    } satisfies FormatEdgSummaryInput;
    const cli = formatEdgSummaryLines(claude).slice(1);
    expect(tuiLines(claude)).toEqual(cli);
    const lineOf = (owner: string): string => cli.find((line) => line.includes(owner)) ?? "";
    expect(cli.find((line) => line.startsWith("code mode:"))).toContain("claude_repl: cells>=12 (tool_calls>=40; transcript not covered for 2 seat(s))");
    expect(lineOf("a@openrig")).toContain("claude_repl: cells=7 (tool_calls=30)");
    expect(lineOf("b@openrig")).toContain("claude_repl: cells>=5 (tool_calls>=10; transcript truncated)");
    expect(lineOf("c@openrig")).toContain("claude_repl: unknown (transcript unreadable)");
    expect(lineOf("d@openrig")).toContain("claude_repl: cells=0 (tool_calls=0)");
    expect(lineOf("codex@openrig")).not.toContain("claude_repl");

    expect(parseEdgSummaryBody({ ...claude, claudeNativeRepl: { cells: -1, toolCalls: 0 } })).toBeNull();
    expect(parseEdgSummaryBody({ ...claude, claudeNativeReplAvailability: null })).toBeNull();
    expect(parseEdgSummaryBody({ ...claude, claudeTranscriptUncoveredSeats: "2" })).toBeNull();
    expect(parseEdgSummaryBody({ ...claude, byRigSeat: [{ ...claude.byRigSeat[0], claudeNativeRepl: { cells: 1 } }] })).toBeNull();
    expect(parseEdgSummaryBody({ ...claude, byRigSeat: [{ ...claude.byRigSeat[0], claudeTranscriptCoverage: { status: "truncated", windowCovered: "no" } }] })).toBeNull();
  });
  it("workspaces-vf4pb.5: with no graphs, Claude cells still print, and unread transcripts print unknown with the reason", () => {
    const none = {
      ...rich, graphs: 0, executions: 0, certificates: 0, byCodeMode: [], byRigSeat: [],
      codeExec: { calls: 0, errors: 0, bridgeCalls: 0 },
      codexNativeExec: { cells: 0, batchedCells: 0, singleCells: 0, nestedUnknownCells: 0, nestedCalls: 0 },
      claudeNativeRepl: null, claudeNativeReplAvailability: "complete" as const, claudeTranscriptUncoveredSeats: 1,
    } satisfies FormatEdgSummaryInput;
    const textOf = (input: FormatEdgSummaryInput): string => {
      const cli = formatEdgSummaryLines(input).slice(1);
      expect(tuiLines(input)).toEqual(cli);
      return cli.join("\n");
    };
    expect(textOf(none)).toContain("claude_repl: unknown (transcript not covered for 1 seat(s))");
    expect(textOf({ ...none, claudeNativeReplAvailability: "unavailable", claudeTranscriptUncoveredSeats: 0 })).toContain("claude_repl: unknown (not read)");
    expect(textOf({ ...none, claudeNativeReplAvailability: "unreadable", claudeTranscriptUncoveredSeats: 0 })).toContain("claude_repl: unknown (seats could not be listed)");
    const cells = textOf({ ...none, claudeNativeRepl: { cells: 3, toolCalls: 4 }, claudeTranscriptUncoveredSeats: 0 });
    expect(cells).toContain("claude_repl: cells=3 (tool_calls=4)");
    expect(cells).not.toContain("no EDG graphs recorded");
  });

  describe("workspaces-7k6e8: totals whose reads miss the window", () => {
    const codeModeLine = (input: FormatEdgSummaryInput): string => {
      const cli = formatEdgSummaryLines(input).slice(1);
      expect(tuiLines(input)).toEqual(cli);
      return cli.find((line) => line.startsWith("code mode:")) ?? "";
    };
    const uncounted = {
      ...rich,
      codexNativeExec: { cells: 5, batchedCells: 2, singleCells: 1, nestedUnknownCells: 2, nestedCalls: 7 },
      codexNativeExecAvailability: "partial",
      claudeNativeRepl: { cells: 12, toolCalls: 40 },
      claudeNativeReplAvailability: "partial",
    } satisfies FormatEdgSummaryInput;
    const partial = { ...uncounted, codexRolloutUncoveredSeats: 2, claudeTranscriptUncoveredSeats: 1 } satisfies FormatEdgSummaryInput;

    it("both totals are lower bounds with the reason, the same in the TUI as in the CLI", () => {
      const line = codeModeLine(partial);
      expect(line).toContain("codex_exec: cells>=5 (batched>=2, single>=1, nested>=7, nested_unknown>=2; rollout not covered for 2 seat(s))");
      expect(line).toContain("claude_repl: cells>=12 (tool_calls>=40; transcript not covered for 1 seat(s))");
    });

    it("a seat whose rollout misses the window shows a lower bound, and an exact count once it is covered", () => {
      const seat = rich.byRigSeat[0];
      if (seat === undefined) throw new Error("fixture has no seat bucket");
      const lines = (windowCovered: boolean): string => {
        const input = { ...rich, byRigSeat: [{ ...seat, codexRolloutCoverage: { status: "truncated" as const, windowCovered } }] } satisfies FormatEdgSummaryInput;
        const cli = formatEdgSummaryLines(input).slice(1);
        expect(tuiLines(input)).toEqual(cli);
        return cli.find((line) => line.startsWith("  rig=")) ?? "";
      };
      expect(lines(false)).toContain("codex_exec: cells>=5 (batched>=2, single>=3, nested>=7)  codex_rollout=truncated (window not covered)");
      expect(lines(true)).toContain("codex_exec: cells=5 (batched=2, single=3, nested=7)");
    });

    it("covered totals stay exact", () => {
      const line = codeModeLine({ ...partial, codexNativeExecAvailability: "complete", codexRolloutUncoveredSeats: 0, claudeNativeReplAvailability: "complete", claudeTranscriptUncoveredSeats: 0 });
      expect(line).toContain("codex_exec: cells=5 (batched=2, single=1, nested=7, nested_unknown=2)");
      expect(line).toContain("claude_repl: cells=12 (tool_calls=40)");
    });

    it("partial with no seat count, as another version may send it, is still a lower bound", () => {
      const line = codeModeLine(uncounted);
      expect(line).toContain("codex_exec: cells>=5 (batched>=2, single>=1, nested>=7, nested_unknown>=2; partly read)");
      expect(line).toContain("claude_repl: cells>=12 (tool_calls>=40; partly read)");
    });

    it("an empty window with an unread rollout says so", () => {
      const empty = {
        ...partial, graphs: 0, executions: 0, certificates: 0, byCodeMode: [], byRigSeat: [],
        codeExec: { calls: 0, errors: 0, bridgeCalls: 0 },
        codexNativeExec: { cells: 0, batchedCells: 0, singleCells: 0, nestedUnknownCells: 0, nestedCalls: 0 },
        claudeNativeRepl: null,
      } satisfies FormatEdgSummaryInput;
      const line = codeModeLine(empty);
      expect(line).toContain("codex_exec: cells>=0 (batched>=0, single>=0, nested>=0; rollout not covered for 2 seat(s))");
      expect(line).toContain("claude_repl: unknown (transcript not covered for 1 seat(s))");
      expect(codeModeLine({ ...empty, codexNativeExecAvailability: "complete", codexRolloutUncoveredSeats: 0, claudeNativeRepl: { cells: 0, toolCalls: 0 }, claudeNativeReplAvailability: "complete", claudeTranscriptUncoveredSeats: 0 })).toBe("");
    });

    it("an availability value this version does not know is shown by name, never refused and never read as complete", () => {
      const later = { ...partial, codeExecAvailability: "sampled", codexNativeExecAvailability: "sampled", codexRolloutUncoveredSeats: 0, claudeNativeReplAvailability: "sam\u001bpled", claudeTranscriptUncoveredSeats: 0 } satisfies FormatEdgSummaryInput;
      const counted = codeModeLine(later);
      expect(counted).toContain('openrig_code_exec: calls>=4  errors>=1  bridge_calls>=9 (availability "sampled")');
      expect(counted).toContain('codex_exec: cells>=5 (batched>=2, single>=1, nested>=7, nested_unknown>=2; availability "sampled")');
      expect(counted).toContain('claude_repl: cells>=12 (tool_calls>=40; availability "sam\\u001bpled")');
      // review-360 F1: the seat count never hides the name, for counts and for a count nobody has.
      const both = codeModeLine({ ...later, codexRolloutUncoveredSeats: 2, claudeTranscriptUncoveredSeats: 1 });
      expect(both).toContain('codex_exec: cells>=5 (batched>=2, single>=1, nested>=7, nested_unknown>=2; availability "sampled"; rollout not covered for 2 seat(s))');
      expect(both).toContain('claude_repl: cells>=12 (tool_calls>=40; availability "sam\\u001bpled"; transcript not covered for 1 seat(s))');
      expect(codeModeLine({ ...later, claudeNativeRepl: null, claudeTranscriptUncoveredSeats: 1 })).toContain('claude_repl: unknown (availability "sam\\u001bpled"; transcript not covered for 1 seat(s))');
      const unknown = codeModeLine({ ...later, codeExec: null, codexNativeExec: null, claudeNativeRepl: null });
      expect(unknown).toContain('openrig_code_exec: unknown (availability "sampled")');
      expect(unknown).toContain('codex_exec: unknown (availability "sampled")');
      expect(unknown).toContain('claude_repl: unknown (availability "sam\\u001bpled")');
      expect(parseEdgSummaryBody({ ...rich, codexRolloutUncoveredSeats: "2" })).toBeNull();
      expect(parseEdgSummaryBody({ ...rich, codeExecAvailability: 1 })).toBeNull();
    });
  });
});
