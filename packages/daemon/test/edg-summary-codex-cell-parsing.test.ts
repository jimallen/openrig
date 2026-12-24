// workspaces-3ap17: rig usage edg timed out on a busy host because every summary parsed every live Codex seat's cells again, twice each.
// A cell is parsed once for the life of the daemon, and a cell whose code does not parse is an unknown, never a failed summary.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeTranscriptReplReader, type ClaudeSeatTranscriptTarget } from "../src/adapters/claude-transcript-repl.js";
import { CodexRolloutExecCellsReader, type CodexSeatRolloutTarget } from "../src/adapters/codex-rollout-exec-cells.js";
import { RememberedCodexExecScripts } from "../src/adapters/remembered-codex-exec-scripts.js";
import { SqliteEdgGraphStore } from "../src/adapters/sqlite-edg-graph-store.js";
import { TypeScriptCodexExecScriptAnalyzer } from "../src/adapters/typescript-codex-exec-script-analyzer.js";
import type { CodexExecScriptFacts } from "../src/domain/code-mode-exec/ports.js";
import { parseInstant } from "../src/domain/time-values.js";
import { graphRoutes } from "../src/routes/graphs.js";
import { createFullTestDb } from "./helpers/test-app.js";

const RIG = "stu-sized";
const NOW = "2026-12-24T00:00:00.000Z";
const HOUR_MS = 3_600_000;
/** Half of the 5 s the CLI waits for an answer. */
const WELL_WITHIN_CLIENT_TIMEOUT_MS = 2500;

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "edg-summary-cells-")); });
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The time of item n of count, spread over the last 23 hours. */
function timeOf(n: number, count: number): string {
  return new Date(Date.parse(NOW) - 23 * HOUR_MS + (22 * HOUR_MS * n) / count).toISOString();
}
function codexCell(callId: string, input: string, timestamp = timeOf(0, 1)): string {
  return JSON.stringify({ timestamp, type: "response_item", payload: { type: "custom_tool_call", name: "exec", call_id: callId, input } }) + "\n";
}
function codexSeat(name: string, content: string): CodexSeatRolloutTarget {
  const rolloutPath = path.join(dir, name + ".jsonl");
  fs.writeFileSync(rolloutPath, content);
  return { rigId: RIG, ownerSession: name + "@" + RIG, rolloutPath, allowedRoots: [dir] };
}
function claudeSeat(name: string, cells: number): ClaudeSeatTranscriptTarget {
  const conversationId = "session-" + name;
  const transcriptPath = path.join(dir, conversationId + ".jsonl");
  fs.writeFileSync(transcriptPath, Array.from({ length: cells }, (_, n) => JSON.stringify({
    type: "assistant", sessionId: conversationId, timestamp: timeOf(n, cells),
    message: { role: "assistant", content: [{ type: "tool_use", id: name + String(n), name: "REPL", input: {} }] },
  }) + "\n").join(""));
  return { rigId: RIG, ownerSession: name + "@" + RIG, conversation: { transcriptPath, conversationId }, allowedRoots: [dir] };
}
function summaryApp(codex: readonly CodexSeatRolloutTarget[], claude: readonly ClaudeSeatTranscriptTarget[] = [], db = createFullTestDb()): () => Promise<{ readonly status: number; readonly body: unknown }> {
  const app = graphRoutes(new SqliteEdgGraphStore(db), {
    clock: { now: () => parseInstant(NOW) },
    codexNativeExecReader: new CodexRolloutExecCellsReader({ targets: () => codex }),
    claudeNativeReplReader: new ClaudeTranscriptReplReader({ targets: () => claude }),
  });
  return async () => {
    const response = await app.request("/summary?rig=" + RIG + "&window_hours=24");
    return { status: response.status, body: await response.json() };
  };
}

describe("workspaces-3ap17: a summary parses only the Codex cells no summary parsed before", () => {
  it("parses each cell once over repeated summaries, then only the cells appended since, with the same counts", async () => {
    const seat = codexSeat("codex", codexCell("a", "await tools.a(1); await tools.b(2);") + codexCell("b", "tools.c(") + codexCell("c", "text(1)"));
    const parsed = vi.spyOn(TypeScriptCodexExecScriptAnalyzer.prototype, "analyze");
    const summary = summaryApp([seat]);
    const first = await summary();
    expect(first.body).toMatchObject({ codexNativeExecAvailability: "complete", codexNativeExec: { cells: 3, batchedCells: 1, singleCells: 1, nestedUnknownCells: 1, nestedCalls: 2 } });
    expect(parsed).toHaveBeenCalledTimes(3);

    expect(await summary()).toEqual(first);
    expect(parsed).toHaveBeenCalledTimes(3);

    fs.appendFileSync(path.join(dir, "codex.jsonl"), codexCell("d", "await tools.d(3)"));
    expect((await summary()).body).toMatchObject({ codexNativeExec: { cells: 4, batchedCells: 1, singleCells: 2, nestedUnknownCells: 1, nestedCalls: 3 } });
    expect(parsed.mock.calls.map(([script]) => script)).toEqual(["await tools.a(1); await tools.b(2);", "tools.c(", "text(1)", "await tools.d(3)"]);
  });

  it("answers a 24 h window of 9 seats, 220 graphs, 2,200 Codex cells and 1,600 REPL cells well within the client's timeout, the first time too", async () => {
    const db = createFullTestDb();
    const graph = db.prepare("INSERT INTO edg_graphs (graph_id, graph_hash, scope, rig_id, owner_session, spec_json, status, created_at, updated_at) VALUES (?, 'h', 'in_seat', ?, ?, '{\"nodes\":[{}]}', 'completed', ?, ?)");
    for (let n = 0; n < 220; n += 1) graph.run("g" + String(n), RIG, "codex" + String(n % 4) + "@" + RIG, timeOf(n, 220), timeOf(n, 220));
    const step = "const found = await Promise.all(paths.map((p) => tools.exec_command({ cmd: p })));\nfor (const f of found) { text(f.output.split(sep).filter((l) => /export|import/.test(l)).join(sep)); }\n";
    const codex = Array.from({ length: 4 }, (_, s) => codexSeat("codex" + String(s), Array.from({ length: 550 }, (_cell, n) =>
      codexCell("c" + String(n), "// cell " + String(s) + "/" + String(n) + "\n" + step.repeat(5), timeOf(n, 550))).join("")));
    const claude = Array.from({ length: 5 }, (_, s) => claudeSeat("claude" + String(s), 320));
    const summary = summaryApp(codex, claude, db);
    for (const request of ["first", "repeat"]) {
      const start = performance.now();
      const { body } = await summary();
      const tookMs = performance.now() - start;
      expect(body).toMatchObject({
        graphs: 220,
        codexNativeExec: { cells: 2200, batchedCells: 2200, nestedUnknownCells: 0, nestedCalls: 11_000 }, codexNativeExecAvailability: "complete", codexRolloutUncoveredSeats: 0,
        claudeNativeRepl: { cells: 1600, toolCalls: 0 }, claudeNativeReplAvailability: "complete", claudeTranscriptUncoveredSeats: 0,
      });
      expect(tookMs, request + " request").toBeLessThan(WELL_WITHIN_CLIENT_TIMEOUT_MS);
    }
  });

  it("counts a cell TypeScript cannot emit as unknown; the summary still answers", async () => {
    const summary = summaryApp([codexSeat("codex", codexCell("a", "@dec class ") + codexCell("b", "tools.a()"))]);
    expect(await summary()).toMatchObject({ status: 200, body: { codexNativeExec: { cells: 2, singleCells: 1, nestedUnknownCells: 1, nestedCalls: 1 } } });
  });
});

describe("workspaces-3ap17: what TypeScript's parser says of a cell", () => {
  it.each<[string, CodexExecScriptFacts | null]>([
    ["", { toolCalls: 0, promiseBatchCalls: 0 }],
    ["await tools.a(1); return 2", { toolCalls: 1, promiseBatchCalls: 0 }],
    ["const { a } = await tools.b(); await Promise.all([tools.c(a), tools['d']()])", { toolCalls: 3, promiseBatchCalls: 1 }],
    ["for await (const x of tools.a()) { break; }", { toolCalls: 1, promiseBatchCalls: 0 }],
    ["const = 3", null],
    ["tools.a(", null],
    ["const x: number = tools.a()", null],
    ["interface A {}", null],
    ["let a = tools.a() as string", null],
  ])("%s", (script, facts) => {
    expect(new TypeScriptCodexExecScriptAnalyzer().analyze(script)).toEqual(facts);
  });
});

describe("workspaces-3ap17: RememberedCodexExecScripts", () => {
  function counting(limit?: number): { readonly asked: string[]; readonly subject: RememberedCodexExecScripts } {
    const asked: string[] = [];
    const analyze = (script: string): CodexExecScriptFacts | null => {
      asked.push(script);
      return script === "broken" ? null : { toolCalls: script.length, promiseBatchCalls: 0 };
    };
    return { asked, subject: new RememberedCodexExecScripts({ analyze }, limit) };
  }

  it("gives each script its own answer and asks once, for a script that does not parse too", () => {
    const { asked, subject } = counting();
    const answers = ["a", "bb", "broken", "a", "bb", "broken"].map((script) => subject.analyze(script)?.toolCalls ?? null);
    expect(answers).toEqual([1, 2, null, 1, 2, null]);
    expect(asked).toEqual(["a", "bb", "broken"]);
  });

  it("past its limit forgets the script unused the longest", () => {
    const { asked, subject } = counting(2);
    for (const script of ["a", "b", "a", "c", "a", "b"]) subject.analyze(script);
    expect(asked).toEqual(["a", "b", "c", "b"]);
  });
});
