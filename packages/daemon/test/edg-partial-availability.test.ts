// workspaces-7k6e8: a count whose read did not reach back over the window is called partial, for Claude and for Codex, at the top of
// GET /api/graphs/summary. The seats having been listed is not the same as their history having been read.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { ClaudeTranscriptReplReader } from "../src/adapters/claude-transcript-repl.js";
import { SqliteEdgGraphStore } from "../src/adapters/sqlite-edg-graph-store.js";
import type { ClaudeNativeReplReader, ClaudeTranscriptCoverage, CodexNativeExecReader, CodexRolloutCoverage, NativeClaudeReplRead, NativeCodexExecRead } from "../src/domain/code-mode-exec/ports.js";
import { parseInstant, timeTextOf } from "../src/domain/time-values.js";
import { graphRoutes } from "../src/routes/graphs.js";
import { createFullTestDb } from "./helpers/test-app.js";

const NOW = "2026-12-23T12:00:00.000Z";
const EARLY = "2026-12-20T00:00:00.000Z";
const LATE = "2026-12-23T11:00:00.000Z";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function summary(readers: { readonly claude?: ClaudeNativeReplReader; readonly codex?: CodexNativeExecReader }, query = ""): Promise<Record<string, unknown>> {
  const db = createFullTestDb();
  try {
    const app = new Hono();
    app.route("/api/graphs", graphRoutes(new SqliteEdgGraphStore(db), {
      clock: { now: () => parseInstant(NOW) },
      claudeNativeReplReader: readers.claude,
      codexNativeExecReader: readers.codex,
      resolveSessionRuntime: (owner) => (owner.startsWith("claude") ? "claude-code" : "codex"),
    }));
    const response = await app.request("/api/graphs/summary" + query);
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    if (!isRecord(body)) throw new Error("summary is not an object");
    return body;
  } finally {
    db.close();
  }
}

type Extent = readonly [status: CodexRolloutCoverage["status"], coveredSince: string | null];
const coverageOf = (rig: string, member: string, [status, coveredSince]: Extent): CodexRolloutCoverage & ClaudeTranscriptCoverage => ({
  rigId: rig, ownerSession: member + "@" + rig, status, coveredSince: coveredSince === null ? null : timeTextOf(coveredSince),
});
const codex = (coverage: readonly CodexRolloutCoverage[], enumeration: NativeCodexExecRead["enumeration"] = "complete"): CodexNativeExecReader => ({
  readNativeExec: () => ({
    cells: coverage.map((seat) => ({ callId: seat.ownerSession, rigId: seat.rigId, ownerSession: seat.ownerSession, batched: true, nestedCalls: 2, createdAt: timeTextOf(LATE) })),
    coverage,
    enumeration,
  }),
});
const claude = (coverage: readonly ClaudeTranscriptCoverage[], enumeration: NativeClaudeReplRead["enumeration"] = "complete"): ClaudeNativeReplReader => ({
  readNativeRepl: () => Promise.resolve({ facts: [], coverage, enumeration }),
});

const claudeClaim = (body: Record<string, unknown>): unknown[] => [body["claudeNativeReplAvailability"], body["claudeTranscriptUncoveredSeats"]];
const codexClaim = (body: Record<string, unknown>): unknown[] => [body["codexNativeExecAvailability"], body["codexRolloutUncoveredSeats"]];
const seatNames = (body: Record<string, unknown>): unknown[] => (Array.isArray(body["byRigSeat"]) ? body["byRigSeat"].filter(isRecord).map((row) => row["ownerSession"]) : []);

const FULL: Extent = ["complete", null];
const TAIL: Extent = ["truncated", LATE];

describe("the summary calls a count partial when a read misses the window (workspaces-7k6e8)", () => {
  it("one truncated Claude transcript makes the Claude total partial; every transcript read makes it complete", async () => {
    expect(claudeClaim(await summary({ claude: claude([coverageOf("a", "claude1", FULL), coverageOf("a", "claude2", TAIL)]) }))).toEqual(["partial", 1]);
    expect(claudeClaim(await summary({ claude: claude([coverageOf("a", "claude1", FULL), coverageOf("a", "claude2", FULL)]) }))).toEqual(["complete", 0]);
  });

  it.each([TAIL, ["missing", null], ["unreadable", null]] satisfies Extent[])("a Codex rollout that is %s makes the Codex total partial and lists the seat", async (...extent) => {
    const body = await summary({ codex: codex([coverageOf("a", "codex1", FULL), coverageOf("a", "codex2", extent)]) });
    expect(codexClaim(body)).toEqual(["partial", 1]);
    expect(body["codexNativeExec"]).toMatchObject({ cells: 2 });
    expect(seatNames(body)).toContain("codex2@a");
  });

  it("every Codex rollout read makes the Codex total complete", async () => {
    expect(codexClaim(await summary({ codex: codex([coverageOf("a", "codex1", FULL)]) }))).toEqual(["complete", 0]);
  });

  it("a Codex seat that did nothing in a rollout nobody could read is listed, not left out", async () => {
    const body = await summary({ codex: { readNativeExec: () => ({ cells: [], coverage: [coverageOf("a", "codex1", ["missing", null])], enumeration: "complete" }) } });
    expect(codexClaim(body)).toEqual(["partial", 1]);
    expect(seatNames(body)).toEqual(["codex1@a"]);
  });

  it("only the seats the filter selects count", async () => {
    const readers = { codex: codex([coverageOf("a", "codex1", FULL), coverageOf("b", "codex2", TAIL), coverageOf("b", "codex3", FULL)]) };
    expect(codexClaim(await summary(readers, "?rig=a"))).toEqual(["complete", 0]);
    expect(codexClaim(await summary(readers, "?rig=b"))).toEqual(["partial", 1]);
    expect(codexClaim(await summary(readers, "?seat=codex3@b"))).toEqual(["complete", 0]);
    expect(codexClaim(await summary(readers, "?code_mode=standard"))).toEqual(["complete", 0]);
  });

  it("a truncated read that reaches back past the window is complete for it", async () => {
    const reach = coverageOf("a", "codex1", ["truncated", EARLY]);
    expect(codexClaim(await summary({ codex: codex([reach]) }, "?window_hours=24"))).toEqual(["complete", 0]);
    expect(codexClaim(await summary({ codex: codex([reach]) }))).toEqual(["partial", 1]);
  });

  it("no reader and seats that could not be listed keep their own names", async () => {
    const none = await summary({});
    expect([claudeClaim(none), codexClaim(none)]).toEqual([["unavailable", 0], ["unavailable", 0]]);
    const unlisted = await summary({ claude: claude([], "unreadable"), codex: codex([], "unreadable") });
    expect([claudeClaim(unlisted), codexClaim(unlisted)]).toEqual([["unreadable", 0], ["unreadable", 0]]);
  });

  it("the reported case: an all-time count read before a 24h one is smaller, and says partial until the transcript is read", async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "edg-partial-")));
    try {
      const conversationId = "11111111-1111-4111-8111-111111111111";
      const transcriptPath = path.join(dir, conversationId + ".jsonl");
      const records = Array.from({ length: 400 }, (_, i) => JSON.stringify({
        type: "assistant", sessionId: conversationId, uuid: "u" + String(i), timestamp: new Date(Date.parse(NOW) - (400 - i) * 600_000).toISOString(),
        message: { id: "m" + String(i), role: "assistant", content: [{ type: "tool_use", id: "t" + String(i), name: "REPL", input: { code: "1" } }] }, pad: "x".repeat(500),
      }));
      fs.writeFileSync(transcriptPath, records.join("\n") + "\n");
      const reader = new ClaudeTranscriptReplReader({
        targets: () => [{ rigId: "a", ownerSession: "claude1@a", conversation: { conversationId, transcriptPath }, allowedRoots: [dir] }],
        requestBytes: 60_000, chunkBytes: 20_000, requestMs: 60_000,
      });
      const cellsOf = (body: Record<string, unknown>): number => (isRecord(body["claudeNativeRepl"]) ? Number(body["claudeNativeRepl"]["cells"]) : -1);
      const allTime = await summary({ claude: reader });
      const day = await summary({ claude: reader }, "?window_hours=24");
      expect(cellsOf(allTime)).toBeGreaterThan(0);
      expect(cellsOf(allTime)).toBeLessThan(cellsOf(day));
      expect(claudeClaim(allTime)).toEqual(["partial", 1]);
      let last = allTime;
      for (let request = 0; request < 10 && last["claudeTranscriptUncoveredSeats"] !== 0; request++) last = await summary({ claude: reader });
      expect([cellsOf(last), ...claudeClaim(last)]).toEqual([400, "complete", 0]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
