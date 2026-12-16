/**
 * workspaces-q0ygw.1.7.2 (U7b):
 *   1. Domain unit tests on in-memory `TaskTokenLedger` fakes (zero filesystem, zero SQLite).
 *   2. Adapter contract tests & counterexamples (Claude Code transcript, Codex rollout, Pi SQLite/JSONL)
 *      pinned directly against the U7a measured private-instance fixtures under
 *      `packages/test-system/evals/fixtures/usage/`.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import {
  addCostUsd,
  addTokenColumn,
  CompositeTaskTokenLedger,
  parseStrictIsoTimestampMs,
  parseTaskTokenWindow,
  safeCostUsd,
  safeTokenCount,
  unmeasuredResult,
  type TaskTokenLedger,
  type TaskTokenMeasurement,
  type TaskTokenSeatRef,
  type TaskTokenWindow,
} from "./helpers/eval-ledger.js";
import {
  CLAUDE_LEDGER_SOURCE,
  ClaudeTranscriptLedger,
  measureClaudeTranscript,
} from "./helpers/eval-ledger-claude.js";
import {
  CODEX_LEDGER_SOURCE,
  CodexRolloutLedger,
  measureCodexRollout,
} from "./helpers/eval-ledger-codex.js";
import {
  measurePiSessionJsonl,
  measurePiUsageEntries,
  PI_SESSION_LEDGER_SOURCE,
  PI_SQLITE_LEDGER_SOURCE,
  PiUsageLedger,
  type PiUsageEntryRow,
} from "./helpers/eval-ledger-pi.js";
import { must } from "./helpers/must.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(HERE, "../../test-system/evals/fixtures/usage");
const CLAUDE_FIXTURE_PATH = path.join(FIXTURES_DIR, "claude-code-transcript.jsonl");
const CODEX_FIXTURE_PATH = path.join(FIXTURES_DIR, "codex-rollout.jsonl");
const PI_SESSION_FIXTURE_PATH = path.join(FIXTURES_DIR, "pi-session.jsonl");
const PI_ENTRIES_FIXTURE_PATH = path.join(FIXTURES_DIR, "pi-usage-entries.json");

const claudeFixture = readFileSync(CLAUDE_FIXTURE_PATH, "utf8");
const codexFixture = readFileSync(CODEX_FIXTURE_PATH, "utf8");
const piSessionFixture = readFileSync(PI_SESSION_FIXTURE_PATH, "utf8");
const piEntriesFixture = JSON.parse(readFileSync(PI_ENTRIES_FIXTURE_PATH, "utf8")) as PiUsageEntryRow[];

function makeFakeLedger(
  source: string,
  measurement: Partial<TaskTokenMeasurement>,
  calls: { seat: TaskTokenSeatRef; window: TaskTokenWindow }[],
): TaskTokenLedger {
  return {
    measure(seat, window) {
      calls.push({ seat, window });
      return Promise.resolve({
        uncachedInputTokens: 10,
        outputTokensIncludingReasoning: 20,
        cacheReadTokens: 30,
        cacheWriteTokens: 40,
        costTotalUsd: null,
        turns: 1,
        source,
        model: "fake-model",
        warnings: [],
        ...measurement,
      });
    },
  };
}

describe("workspaces-q0ygw.1.7.2 (U7b): domain unit tests on in-memory TaskTokenLedger fakes", () => {
  it("enforces strict ISO-8601 UTC/offset window bounds and rejects naive, non-ISO, overflow, or inverted windows", () => {
    expect(parseStrictIsoTimestampMs("2026-12-14T12:48:30.000Z")).toBe(Date.UTC(2026, 11, 14, 12, 48, 30));
    expect(parseStrictIsoTimestampMs("2026-12-14T13:48:30.000+01:00")).toBe(Date.UTC(2026, 11, 14, 12, 48, 30));
    expect(parseStrictIsoTimestampMs("2026-12-14T12:48:30.000")).toBeNull(); // timezone-naive rejected
    expect(parseStrictIsoTimestampMs("1")).toBeNull(); // non-ISO rejected
    expect(parseStrictIsoTimestampMs("2026-02-30T12:00:00.000Z")).toBeNull(); // calendar overflow rejected

    expect(() => parseTaskTokenWindow({ startIso: "2026-12-14T12:48:30.000", endIso: "2026-12-14T12:50:00.000Z" })).toThrow(/invalid window\.startIso/);
    expect(() => parseTaskTokenWindow({ startIso: "1", endIso: "2" })).toThrow(/invalid window\.startIso/);
    expect(() => parseTaskTokenWindow({ startIso: "2026-12-14T12:40:00.000Z", endIso: "nope" })).toThrow(/invalid window\.endIso/);
    expect(() => parseTaskTokenWindow({ startIso: "2026-12-14T12:50:00.000Z", endIso: "2026-12-14T12:40:00.000Z" })).toThrow(/inverted window/);
  });

  it("preserves unmeasured tainting on token columns and null tainting on USD cost (never zero-fills)", () => {
    expect(safeTokenCount(0)).toBe(0);
    expect(safeTokenCount(-1)).toBeNull();
    expect(safeTokenCount(1.5)).toBeNull();
    expect(safeTokenCount(Number.NaN)).toBeNull();
    expect(safeTokenCount(null)).toBeNull();

    expect(addTokenColumn(10, 5)).toBe(15);
    expect(addTokenColumn(10, null)).toBe("unmeasured");
    expect(addTokenColumn("unmeasured", 5)).toBe("unmeasured");

    expect(safeCostUsd(0)).toBe(0);
    expect(safeCostUsd(0.025)).toBe(0.025);
    expect(safeCostUsd(-0.01)).toBeNull();
    expect(safeCostUsd(null)).toBeNull();
    expect(safeCostUsd(undefined)).toBeNull();

    expect(addCostUsd(0.02, 0.03)).toBeCloseTo(0.05);
    expect(addCostUsd(0.02, null)).toBeNull();
    expect(addCostUsd(null, 0.03)).toBeNull();

    expect(unmeasuredResult("fake_src", ["w1"])).toEqual({
      uncachedInputTokens: "unmeasured",
      outputTokensIncludingReasoning: "unmeasured",
      cacheReadTokens: "unmeasured",
      cacheWriteTokens: "unmeasured",
      costTotalUsd: null,
      turns: 0,
      source: "fake_src",
      model: null,
      warnings: ["w1"],
    });
  });

  it("routes pure domain TaskTokenSeatRef through CompositeTaskTokenLedger to in-memory fakes and refuses unsupported runtimes", async () => {
    const calls: { seat: TaskTokenSeatRef; window: TaskTokenWindow }[] = [];
    const ledger = new CompositeTaskTokenLedger({
      "claude-code": makeFakeLedger("fake_claude", { uncachedInputTokens: 1, costTotalUsd: null }, calls),
      codex: makeFakeLedger("fake_codex", { uncachedInputTokens: 2, costTotalUsd: null }, calls),
      pi: makeFakeLedger("fake_pi", { uncachedInputTokens: 3, costTotalUsd: 0.01 }, calls),
    });
    const win: TaskTokenWindow = { startIso: "2026-12-14T12:00:00.000Z", endIso: "2026-12-14T12:05:00.000Z" };

    const cc = await ledger.measure({ runtime: "claude-code", sessionName: "s-cc@rig" }, win);
    const cx = await ledger.measure({ runtime: "codex", sessionName: "s-cx@rig" }, win);
    const pi = await ledger.measure({ runtime: "pi", sessionName: "s-pi@rig", occupantGeneration: "gen-1" }, win);

    expect(cc.source).toBe("fake_claude");
    expect(cx.source).toBe("fake_codex");
    expect(pi.source).toBe("fake_pi");
    expect(pi.costTotalUsd).toBe(0.01);
    expect(calls).toHaveLength(3);
    expect(must(calls[2]).seat).toEqual({ runtime: "pi", sessionName: "s-pi@rig", occupantGeneration: "gen-1" });

    await expect(ledger.measure({ runtime: "agy", sessionName: "s-agy@rig" }, win)).rejects.toThrow(/unsupported runtime "agy"/);
    await expect(
      ledger.measure({ runtime: "claude-code", sessionName: "s-cc@rig" }, { startIso: "2026-12-14T12:05:00.000Z", endIso: "2026-12-14T12:00:00.000Z" }),
    ).rejects.toThrow(/inverted window/);
  });
});

describe("workspaces-q0ygw.1.7.2 (U7b): CompositeTaskTokenLedger composition over all 3 runtime adapters on U7a fixtures", () => {
  it("routes pure seat identity to storage-configured adapters and produces normalized token shapes", async () => {
    const ledger = new CompositeTaskTokenLedger({
      "claude-code": new ClaudeTranscriptLedger({ resolveRecordPath: () => CLAUDE_FIXTURE_PATH }),
      codex: new CodexRolloutLedger({ resolveRecordPath: () => CODEX_FIXTURE_PATH }),
      pi: new PiUsageLedger({ kind: "sqlite", dbPath: "/virtual/private.sqlite", readRows: () => piEntriesFixture }),
    });

    const cc = await ledger.measure(
      { runtime: "claude-code", sessionName: "p-s@u7aclaude" },
      { startIso: "2026-12-14T12:48:30.000Z", endIso: "2026-12-14T12:49:00.000Z" },
    );
    expect(cc).toEqual({
      uncachedInputTokens: 4,
      outputTokensIncludingReasoning: 37,
      cacheReadTokens: 61_871,
      cacheWriteTokens: 560,
      costTotalUsd: null,
      turns: 1,
      source: CLAUDE_LEDGER_SOURCE,
      model: "claude-opus-5-5",
      warnings: [],
    });

    const cx = await ledger.measure(
      { runtime: "codex", sessionName: "p-s@u7acodex" },
      { startIso: "2026-12-14T12:41:42.000Z", endIso: "2026-12-14T12:42:00.000Z" },
    );
    expect(cx).toEqual({
      uncachedInputTokens: 144,
      outputTokensIncludingReasoning: 5,
      cacheReadTokens: 18_492,
      cacheWriteTokens: 0,
      costTotalUsd: null,
      turns: 1,
      source: CODEX_LEDGER_SOURCE,
      model: "gpt-6.3-astra",
      warnings: [],
    });

    const pi = await ledger.measure(
      { runtime: "pi", sessionName: "p-s@u7api" },
      { startIso: "2026-12-14T12:45:00.000Z", endIso: "2026-12-14T12:46:00.000Z" },
    );
    expect(pi).toEqual({
      uncachedInputTokens: 417,
      outputTokensIncludingReasoning: 56,
      cacheReadTokens: 6_428,
      cacheWriteTokens: 0,
      costTotalUsd: 0,
      turns: 1,
      source: PI_SQLITE_LEDGER_SOURCE,
      model: "omlx/Qwen4-35B-A3B-oQ4e-mtp",
      warnings: [],
    });
  });
});

describe("workspaces-q0ygw.1.7.2 (U7b): ClaudeTranscriptLedger on U7a fixture + counterexamples", () => {
  it("deduplicates multi-block assistant lines by message.id on full boot+task and task-only windows", () => {
    const full = measureClaudeTranscript(claudeFixture, {
      startIso: "2026-12-14T12:48:00.000Z",
      endIso: "2026-12-14T12:49:00.000Z",
    });
    expect(full).toEqual({
      uncachedInputTokens: 8,
      outputTokensIncludingReasoning: 393,
      cacheReadTokens: 108_513,
      cacheWriteTokens: 43_359,
      costTotalUsd: null,
      turns: 3,
      source: CLAUDE_LEDGER_SOURCE,
      model: "claude-opus-5-5",
      warnings: [],
    });

    const taskOnly = measureClaudeTranscript(claudeFixture, {
      startIso: "2026-12-14T12:48:30.000Z",
      endIso: "2026-12-14T12:49:00.000Z",
    });
    expect(taskOnly).toEqual({
      uncachedInputTokens: 4,
      outputTokensIncludingReasoning: 37,
      cacheReadTokens: 61_871,
      cacheWriteTokens: 560,
      costTotalUsd: null,
      turns: 1,
      source: CLAUDE_LEDGER_SOURCE,
      model: "claude-opus-5-5",
      warnings: [],
    });
  });

  it("counterexample — window boundaries inside a turn (start straddle, end straddle, full span straddle, out-of-order block)", () => {
    // msg_redacted_01 spans 12:48:18.026Z (thinking) .. 12:48:18.226Z (tool_use)
    const straddlesStart = measureClaudeTranscript(claudeFixture, {
      startIso: "2026-12-14T12:48:18.100Z",
      endIso: "2026-12-14T12:49:00.000Z",
    });
    expect(straddlesStart.warnings).toEqual(["claude_window_start_straddle:msg_redacted_01"]);
    expect(straddlesStart.turns).toBe(2);
    expect(straddlesStart.uncachedInputTokens).toBe(6);
    expect(straddlesStart.outputTokensIncludingReasoning).toBe(299);

    const straddlesEnd = measureClaudeTranscript(claudeFixture, {
      startIso: "2026-12-14T12:48:00.000Z",
      endIso: "2026-12-14T12:48:18.100Z",
    });
    expect(straddlesEnd).toEqual(unmeasuredResult(CLAUDE_LEDGER_SOURCE, ["claude_window_end_straddle:msg_redacted_01"]));

    // Call spanning both boundaries (firstMs < startMs && lastMs > endMs) must fail closed.
    const spansBoth = measureClaudeTranscript(claudeFixture, {
      startIso: "2026-12-14T12:48:18.050Z",
      endIso: "2026-12-14T12:48:18.150Z",
    });
    expect(spansBoth).toEqual(unmeasuredResult(CLAUDE_LEDGER_SOURCE, ["claude_window_span_straddle:msg_redacted_01"]));

    // Out-of-order earlier block arriving after a later block must NOT shrink lastMs or clobber latest usage.
    const outOfOrder = [
      JSON.stringify({
        type: "assistant", isSidechain: false, timestamp: "2026-12-14T12:48:18.100Z", apiBlockIndex: 0,
        message: { id: "msg_ooo", model: "claude-opus-5-5", usage: { input_tokens: 1, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
      }),
      JSON.stringify({
        type: "assistant", isSidechain: false, timestamp: "2026-12-14T12:48:19.000Z", apiBlockIndex: 2,
        message: { id: "msg_ooo", model: "claude-opus-5-5", usage: { input_tokens: 1, output_tokens: 99, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
      }),
      JSON.stringify({
        type: "assistant", isSidechain: false, timestamp: "2026-12-14T12:48:18.300Z", apiBlockIndex: 1,
        message: { id: "msg_ooo", model: "claude-opus-5-5", usage: { input_tokens: 1, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
      }),
    ].join("\n");
    const oooStraddle = measureClaudeTranscript(outOfOrder, {
      startIso: "2026-12-14T12:48:18.000Z",
      endIso: "2026-12-14T12:48:18.500Z",
    });
    expect(oooStraddle).toEqual(unmeasuredResult(CLAUDE_LEDGER_SOURCE, ["claude_window_end_straddle:msg_ooo"]));

    const oooFull = measureClaudeTranscript(outOfOrder, {
      startIso: "2026-12-14T12:48:18.000Z",
      endIso: "2026-12-14T12:48:20.000Z",
    });
    expect(oooFull.outputTokensIncludingReasoning).toBe(99);
  });

  it("counterexample — missing field becomes 'unmeasured' for that column only (never zero-filled)", () => {
    const missingCacheWrite = JSON.stringify({
      type: "assistant",
      isSidechain: false,
      timestamp: "2026-12-14T12:50:01.000Z",
      requestId: "req_1",
      message: {
        id: "msg_1",
        model: "claude-opus-5-5",
        usage: {
          input_tokens: 12,
          output_tokens: 34,
          cache_read_input_tokens: 560,
          // cache_creation_input_tokens deliberately omitted
        },
      },
    });
    const result = measureClaudeTranscript(missingCacheWrite, {
      startIso: "2026-12-14T12:50:00.000Z",
      endIso: "2026-12-14T12:51:00.000Z",
    });
    expect(result.uncachedInputTokens).toBe(12);
    expect(result.outputTokensIncludingReasoning).toBe(34);
    expect(result.cacheReadTokens).toBe(560);
    expect(result.cacheWriteTokens).toBe("unmeasured");
    expect(result.turns).toBe(1);
    expect(result.warnings).toContain("claude_missing_field:cache_creation_input_tokens:msg_1");
  });

  it("counterexample — resumed session ignores pre-window history, sidechains, and <synthetic> turns", () => {
    const syntheticLine = JSON.stringify({
      type: "assistant",
      isSidechain: false,
      timestamp: "2026-12-14T12:48:35.000Z",
      message: {
        id: "msg_synth",
        model: "<synthetic>",
        usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    });
    const sidechainLine = JSON.stringify({
      type: "assistant",
      isSidechain: true,
      timestamp: "2026-12-14T12:48:36.000Z",
      requestId: "req_side",
      message: {
        id: "msg_side",
        model: "claude-opus-5-5",
        usage: { input_tokens: 999, output_tokens: 999, cache_read_input_tokens: 999, cache_creation_input_tokens: 999 },
      },
    });
    const resumed = `${claudeFixture}\n${syntheticLine}\n${sidechainLine}\n`;
    const result = measureClaudeTranscript(resumed, {
      startIso: "2026-12-14T12:48:30.000Z",
      endIso: "2026-12-14T12:49:00.000Z",
    });
    expect(result.turns).toBe(1);
    expect(result.uncachedInputTokens).toBe(4);
    expect(result.outputTokensIncludingReasoning).toBe(37);
    expect(result.cacheReadTokens).toBe(61_871);
    expect(result.cacheWriteTokens).toBe(560);
  });

  it("fails closed to unmeasured on corrupt/non-object JSONL, malformed assistant row, or unreadable file", async () => {
    const corrupt = measureClaudeTranscript(`${claudeFixture}\n{not valid json`, {
      startIso: "2026-12-14T12:48:30.000Z",
      endIso: "2026-12-14T12:49:00.000Z",
    });
    expect(corrupt.uncachedInputTokens).toBe("unmeasured");
    expect(corrupt.warnings.some((w) => w.startsWith("claude_jsonl_parse_error:"))).toBe(true);

    const nonObject = measureClaudeTranscript(`${claudeFixture}\n[1,2,3]\n`, {
      startIso: "2026-12-14T12:48:30.000Z",
      endIso: "2026-12-14T12:49:00.000Z",
    });
    expect(nonObject.uncachedInputTokens).toBe("unmeasured");

    const badAssistant = measureClaudeTranscript(JSON.stringify({ type: "assistant", timestamp: "2026-12-14T12:48:35.000Z" }), {
      startIso: "2026-12-14T12:48:30.000Z",
      endIso: "2026-12-14T12:49:00.000Z",
    });
    expect(badAssistant).toEqual(unmeasuredResult(CLAUDE_LEDGER_SOURCE, ["claude_malformed_assistant:line_1"]));

    const adapter = new ClaudeTranscriptLedger({
      resolveRecordPath: () => "/no/such/file.jsonl",
      readText: () => Promise.reject(new Error("ENOENT")),
    });
    const missing = await adapter.measure(
      { runtime: "claude-code", sessionName: "s@r" },
      { startIso: "2026-12-14T12:48:30.000Z", endIso: "2026-12-14T12:49:00.000Z" },
    );
    expect(missing).toEqual(unmeasuredResult(CLAUDE_LEDGER_SOURCE, ["claude_read_failed:ENOENT"]));
  });
});

describe("workspaces-q0ygw.1.7.2 (U7b): CodexRolloutLedger on U7a fixture + counterexamples", () => {
  it("computes cumulative delta, normalizes inclusive input_tokens (rawInput - cachedInput), and returns model=null on empty window", () => {
    const full = measureCodexRollout(codexFixture, {
      startIso: "2026-12-14T12:40:00.000Z",
      endIso: "2026-12-14T12:42:00.000Z",
    });
    expect(full).toEqual({
      uncachedInputTokens: 9_304, // 90433 - 81129
      outputTokensIncludingReasoning: 202,
      cacheReadTokens: 81_129,
      cacheWriteTokens: 0,
      costTotalUsd: null,
      turns: 5,
      source: CODEX_LEDGER_SOURCE,
      model: "gpt-6.3-astra",
      warnings: [],
    });

    const taskOnly = measureCodexRollout(codexFixture, {
      startIso: "2026-12-14T12:41:42.000Z",
      endIso: "2026-12-14T12:42:00.000Z",
    });
    expect(taskOnly).toEqual({
      uncachedInputTokens: 144, // (90433 - 71797) - (81129 - 62637) = 18636 - 18492
      outputTokensIncludingReasoning: 5,
      cacheReadTokens: 18_492,
      cacheWriteTokens: 0,
      costTotalUsd: null,
      turns: 1,
      source: CODEX_LEDGER_SOURCE,
      model: "gpt-6.3-astra",
      warnings: [],
    });

    // Empty window after prior turns must return turns=0 AND model=null (never pre-window turn_context model).
    const empty = measureCodexRollout(codexFixture, {
      startIso: "2026-12-14T12:45:00.000Z",
      endIso: "2026-12-14T12:46:00.000Z",
    });
    expect(empty).toEqual({
      uncachedInputTokens: 0,
      outputTokensIncludingReasoning: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costTotalUsd: null,
      turns: 0,
      source: CODEX_LEDGER_SOURCE,
      model: null,
      warnings: [],
    });
  });

  it("counterexample — window boundary inside a multi-call or uncompleted pre-window Codex turn fails closed", () => {
    // Turn 1 starts at 12:40:26.069Z and completes at 12:40:40.338Z (4 API calls inside turn 1)
    const straddlesStart = measureCodexRollout(codexFixture, {
      startIso: "2026-12-14T12:40:31.000Z",
      endIso: "2026-12-14T12:42:00.000Z",
    });
    expect(straddlesStart).toEqual(unmeasuredResult(CODEX_LEDGER_SOURCE, ["codex_window_start_straddle:22222222-2222-7222-9222-000000000001"]));

    const straddlesEnd = measureCodexRollout(codexFixture, {
      startIso: "2026-12-14T12:40:00.000Z",
      endIso: "2026-12-14T12:40:35.000Z",
    });
    expect(straddlesEnd).toEqual(unmeasuredResult(CODEX_LEDGER_SOURCE, ["codex_window_end_straddle:22222222-2222-7222-9222-000000000001"]));

    // Uncompleted pre-window task_started + in-window token_count must fail closed.
    const openPreTurn = [
      JSON.stringify({ timestamp: "2026-12-14T12:50:00.000Z", type: "event_msg", payload: { type: "task_started", turn_id: "turn_open" } }),
      JSON.stringify({
        timestamp: "2026-12-14T12:50:05.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, cache_write_input_tokens: 0, output_tokens: 50 } },
        },
      }),
    ].join("\n");
    const openResult = measureCodexRollout(openPreTurn, {
      startIso: "2026-12-14T12:50:02.000Z",
      endIso: "2026-12-14T12:51:00.000Z",
    });
    expect(openResult).toEqual(unmeasuredResult(CODEX_LEDGER_SOURCE, ["codex_window_start_straddle:turn_open"]));
  });

  it("counterexample — missing field becomes 'unmeasured' without zero-filling (including uncached input when cached is missing)", () => {
    const rollout = [
      JSON.stringify({
        timestamp: "2026-12-14T12:50:05.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 1000,
              // cached_input_tokens omitted -> both cacheReadTokens and uncachedInputTokens MUST be "unmeasured"
              cache_write_input_tokens: 0,
              output_tokens: 25,
            },
          },
        },
      }),
    ].join("\n");
    const result = measureCodexRollout(rollout, {
      startIso: "2026-12-14T12:50:00.000Z",
      endIso: "2026-12-14T12:51:00.000Z",
    });
    expect(result.uncachedInputTokens).toBe("unmeasured");
    expect(result.cacheReadTokens).toBe("unmeasured");
    expect(result.cacheWriteTokens).toBe(0);
    expect(result.outputTokensIncludingReasoning).toBe(25);
    expect(result.warnings).toContain("codex_missing_field:cached_input_tokens");
  });

  it("counterexample — resumed session counter reset (single reset AND baseline->inWindow[0] reset-and-rebound) fails closed across all 4 columns", () => {
    const resetEvent = JSON.stringify({
      timestamp: "2026-12-14T12:42:10.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: 500, // dropped below baseline 90433 after resume reset
            cached_input_tokens: 200,
            cache_write_input_tokens: 0,
            output_tokens: 10,
          },
        },
      },
    });
    const singleReset = measureCodexRollout(`${codexFixture}\n${resetEvent}\n`, {
      startIso: "2026-12-14T12:42:00.000Z",
      endIso: "2026-12-14T12:43:00.000Z",
    });
    expect(singleReset.uncachedInputTokens).toBe("unmeasured");
    expect(singleReset.outputTokensIncludingReasoning).toBe("unmeasured");
    expect(singleReset.cacheReadTokens).toBe("unmeasured");
    expect(singleReset.cacheWriteTokens).toBe("unmeasured"); // never leaked as 0
    expect(singleReset.warnings.some((w) => w.startsWith("codex_cumulative_counter_reset:input_tokens"))).toBe(true);

    // Reset-and-rebound: baseline=90433 -> inWindow[0]=500 -> inWindow[1]=120000 MUST STILL fail closed!
    const reboundEvent = JSON.stringify({
      timestamp: "2026-12-14T12:42:20.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: 120_000,
            cached_input_tokens: 100_000,
            cache_write_input_tokens: 0,
            output_tokens: 300,
          },
        },
      },
    });
    const resetAndRebound = measureCodexRollout(`${codexFixture}\n${resetEvent}\n${reboundEvent}\n`, {
      startIso: "2026-12-14T12:42:00.000Z",
      endIso: "2026-12-14T12:43:00.000Z",
    });
    expect(resetAndRebound.uncachedInputTokens).toBe("unmeasured");
    expect(resetAndRebound.outputTokensIncludingReasoning).toBe("unmeasured");
    expect(resetAndRebound.cacheReadTokens).toBe("unmeasured");
    expect(resetAndRebound.cacheWriteTokens).toBe("unmeasured");
    expect(resetAndRebound.warnings.some((w) => w.startsWith("codex_cumulative_counter_reset:input_tokens"))).toBe(true);

    // Intermediate empty/null-field total_token_usage must NOT break monotonicity chain (with or without baseline).
    const emptyUsage = JSON.stringify({
      timestamp: "2026-12-14T12:42:05.000Z",
      type: "event_msg",
      payload: { type: "token_count", info: { total_token_usage: {} } },
    });
    const throughEmptyWithBaseline = measureCodexRollout(`${codexFixture}\n${emptyUsage}\n${resetEvent}\n`, {
      startIso: "2026-12-14T12:42:00.000Z",
      endIso: "2026-12-14T12:43:00.000Z",
    });
    expect(throughEmptyWithBaseline).toEqual(
      unmeasuredResult(CODEX_LEDGER_SOURCE, throughEmptyWithBaseline.warnings),
    );
    expect(throughEmptyWithBaseline.warnings.some((w) => w.startsWith("codex_cumulative_counter_reset:input_tokens"))).toBe(true);

    const noBaselineThroughEmpty = [
      JSON.stringify({
        timestamp: "2026-12-14T12:50:01.000Z",
        type: "event_msg",
        payload: { type: "token_count", info: { total_token_usage: { input_tokens: 10_000, cached_input_tokens: 8_000, cache_write_input_tokens: 0, output_tokens: 100 } } },
      }),
      JSON.stringify({
        timestamp: "2026-12-14T12:50:02.000Z",
        type: "event_msg",
        payload: { type: "token_count", info: { total_token_usage: {} } },
      }),
      JSON.stringify({
        timestamp: "2026-12-14T12:50:03.000Z",
        type: "event_msg",
        payload: { type: "token_count", info: { total_token_usage: { input_tokens: 500, cached_input_tokens: 200, cache_write_input_tokens: 0, output_tokens: 10 } } },
      }),
    ].join("\n");
    const throughEmptyNoBaseline = measureCodexRollout(noBaselineThroughEmpty, {
      startIso: "2026-12-14T12:50:00.000Z",
      endIso: "2026-12-14T12:51:00.000Z",
    });
    expect(throughEmptyNoBaseline).toEqual(
      unmeasuredResult(CODEX_LEDGER_SOURCE, throughEmptyNoBaseline.warnings),
    );
    expect(throughEmptyNoBaseline.warnings.some((w) => w.startsWith("codex_cumulative_counter_reset:input_tokens"))).toBe(true);
  });

  it("counterexample — orphan token_usage_record without token_count fails closed and duplicate rate-limit token_count does not overcount turns", () => {
    const orphan = JSON.stringify({
      timestamp: "2026-12-14T12:50:05.000Z",
      type: "token_usage_record",
      payload: { turn_id: "t1", model: "gpt-6.3-astra", usage: { input_tokens: 100 } },
    });
    expect(
      measureCodexRollout(orphan, { startIso: "2026-12-14T12:50:00.000Z", endIso: "2026-12-14T12:51:00.000Z" }),
    ).toEqual(unmeasuredResult(CODEX_LEDGER_SOURCE, ["codex_missing_token_count"]));

    const dupTokenCount = JSON.stringify({
      timestamp: "2026-12-14T12:41:50.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: 90_433,
            cached_input_tokens: 81_129,
            cache_write_input_tokens: 0,
            output_tokens: 202,
          },
        },
      },
    });
    const dedup = measureCodexRollout(`${codexFixture}\n${dupTokenCount}\n`, {
      startIso: "2026-12-14T12:41:42.000Z",
      endIso: "2026-12-14T12:42:00.000Z",
    });
    expect(dedup.turns).toBe(1);
    expect(dedup.uncachedInputTokens).toBe(144);

    // Rate-limit-only duplicate token_count in an otherwise empty post-turn window yields turns=0 AND model=null.
    const postTurnDup = JSON.stringify({
      timestamp: "2026-12-14T12:45:10.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: 90_433,
            cached_input_tokens: 81_129,
            cache_write_input_tokens: 0,
            output_tokens: 202,
          },
        },
      },
    });
    const zeroCallsWithDup = measureCodexRollout(`${codexFixture}\n${postTurnDup}\n`, {
      startIso: "2026-12-14T12:45:00.000Z",
      endIso: "2026-12-14T12:46:00.000Z",
    });
    expect(zeroCallsWithDup.turns).toBe(0);
    expect(zeroCallsWithDup.model).toBeNull();
  });

  it("counterexample (U7b F1) — sorts out-of-order pre-window, in-window token_count, and turn_context records chronologically", () => {
    const lines = codexFixture.trimEnd().split("\n");
    // Swap two pre-window token_count lines (indices 8 and 10 -> 1-based lines 9 and 11).
    const swappedPre = [...lines];
    [swappedPre[8], swappedPre[10]] = [must(swappedPre[10]), must(swappedPre[8])];
    const preOut = measureCodexRollout(`${swappedPre.join("\n")}\n`, {
      startIso: "2026-12-14T12:41:42.000Z",
      endIso: "2026-12-14T12:42:00.000Z",
    });
    expect(preOut).toEqual({
      uncachedInputTokens: 144,
      outputTokensIncludingReasoning: 5,
      cacheReadTokens: 18_492,
      cacheWriteTokens: 0,
      costTotalUsd: null,
      turns: 1,
      source: CODEX_LEDGER_SOURCE,
      model: "gpt-6.3-astra",
      warnings: [],
    });

    // Swap two in-window token_count lines (indices 4 and 6 -> 1-based lines 5 and 7).
    const swappedIn = [...lines];
    [swappedIn[4], swappedIn[6]] = [must(swappedIn[6]), must(swappedIn[4])];
    const inOut = measureCodexRollout(`${swappedIn.join("\n")}\n`, {
      startIso: "2026-12-14T12:40:00.000Z",
      endIso: "2026-12-14T12:42:00.000Z",
    });
    expect(inOut).toEqual({
      uncachedInputTokens: 9_304,
      outputTokensIncludingReasoning: 202,
      cacheReadTokens: 81_129,
      cacheWriteTokens: 0,
      costTotalUsd: null,
      turns: 5,
      source: CODEX_LEDGER_SOURCE,
      model: "gpt-6.3-astra",
      warnings: [],
    });

    // Out-of-order pre-window turn_context records pick the chronologically latest model <= endMs.
    const oooTurnContext = [
      JSON.stringify({ timestamp: "2026-12-14T12:49:50.000Z", type: "turn_context", payload: { model: "gpt-newer" } }),
      JSON.stringify({ timestamp: "2026-12-14T12:49:10.000Z", type: "turn_context", payload: { model: "gpt-older" } }),
      JSON.stringify({
        timestamp: "2026-12-14T12:50:05.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 40, cache_write_input_tokens: 0, output_tokens: 10 } },
        },
      }),
    ].join("\n");
    const tcOut = measureCodexRollout(oooTurnContext, {
      startIso: "2026-12-14T12:50:00.000Z",
      endIso: "2026-12-14T12:51:00.000Z",
    });
    expect(tcOut.model).toBe("gpt-newer");
    expect(tcOut.turns).toBe(1);
  });
});

describe("workspaces-q0ygw.1.7.2 (U7b): PiUsageLedger on U7a fixtures, SQLite DB, and counterexamples", () => {
  it("matches 1:1 between SQLite pi_usage_entries fixture and Pi session v3 JSONL fixture (including explicit cost_total=0)", () => {
    const windows = [
      { startIso: "2026-12-14T12:43:00.000Z", endIso: "2026-12-14T12:46:00.000Z" }, // full boot + task
      { startIso: "2026-12-14T12:45:00.000Z", endIso: "2026-12-14T12:46:00.000Z" }, // task only
    ] as const;

    const fullSqlite = measurePiUsageEntries(piEntriesFixture, windows[0], { seatSession: "p-s@u7api" });
    const fullJsonl = measurePiSessionJsonl(piSessionFixture, windows[0]);
    expect(fullSqlite).toEqual({
      uncachedInputTokens: 6_853,
      outputTokensIncludingReasoning: 529,
      cacheReadTokens: 12_173,
      cacheWriteTokens: 0,
      costTotalUsd: 0,
      turns: 3,
      source: PI_SQLITE_LEDGER_SOURCE,
      model: "omlx/Qwen4-35B-A3B-oQ4e-mtp",
      warnings: [],
    });
    expect(fullJsonl).toEqual({ ...fullSqlite, source: PI_SESSION_LEDGER_SOURCE });

    const taskSqlite = measurePiUsageEntries(piEntriesFixture, windows[1], { seatSession: "p-s@u7api" });
    const taskJsonl = measurePiSessionJsonl(piSessionFixture, windows[1]);
    expect(taskSqlite).toEqual({
      uncachedInputTokens: 417,
      outputTokensIncludingReasoning: 56,
      cacheReadTokens: 6_428,
      cacheWriteTokens: 0,
      costTotalUsd: 0,
      turns: 1,
      source: PI_SQLITE_LEDGER_SOURCE,
      model: "omlx/Qwen4-35B-A3B-oQ4e-mtp",
      warnings: [],
    });
    expect(taskJsonl).toEqual({ ...taskSqlite, source: PI_SESSION_LEDGER_SOURCE });
  });

  it("reads real SQLite pi_usage_entries rows from a migrated private DB (read-only)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "u7b-pi-db-"));
    try {
      const dbPath = path.join(dir, "private.sqlite");
      const db = createDb(dbPath);
      try {
        migrate(db, ALL_MIGRATIONS);
        const insert = db.prepare(
          `INSERT INTO pi_usage_entries (
            pi_session_id, entry_id, parent_entry_id, entry_timestamp, kind, usage_category,
            provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
            cost_total, stop_reason, origin, seat_session, node_id, occupant_generation,
            recorded_at, api, response_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const r of piEntriesFixture) {
          insert.run(
            r.pi_session_id, r.entry_id, "parent", r.entry_timestamp, r.kind, null,
            r.provider, r.model, r.input_tokens, r.output_tokens, r.cache_read_tokens, r.cache_write_tokens,
            r.cost_total, "stop", r.origin, r.seat_session, "node1", r.occupant_generation,
            r.entry_timestamp, "openai-completions", "chatcmpl-1",
          );
        }
        // Inherited row inside window (e.g., from a forked session) must be excluded.
        insert.run(
          "33333333-3333-7333-8333-333333333333", "entry_inherited", "parent", "2026-12-14T12:45:02.000Z", "assistant", null,
          "omlx", "Qwen4-35B-A3B-oQ4e-mtp", 99_999, 999, 99_999, 0,
          0, "stop", "inherited", "p-s@u7api", "node1", "44444444-4444-4444-8444-444444444444",
          "2026-12-14T12:45:02.500Z", "openai-completions", "chatcmpl-inh",
        );
      } finally {
        db.close();
      }

      const ledger = new PiUsageLedger({ kind: "sqlite", dbPath });
      const measured = await ledger.measure(
        {
          runtime: "pi",
          sessionName: "p-s@u7api",
          occupantGeneration: "44444444-4444-4444-8444-444444444444",
        },
        { startIso: "2026-12-14T12:45:00.000Z", endIso: "2026-12-14T12:46:00.000Z" },
      );
      expect(measured).toEqual({
        uncachedInputTokens: 417,
        outputTokensIncludingReasoning: 56,
        cacheReadTokens: 6_428,
        cacheWriteTokens: 0,
        costTotalUsd: 0,
        turns: 1,
        source: PI_SQLITE_LEDGER_SOURCE,
        model: "omlx/Qwen4-35B-A3B-oQ4e-mtp",
        warnings: [],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("counterexample — Pi null cost_total stays null (never zero-filled), while priced rows sum accurately", () => {
    const nullCostRow = measurePiUsageEntries(
      [{ ...must(piEntriesFixture[2]), cost_total: null }],
      { startIso: "2026-12-14T12:45:00.000Z", endIso: "2026-12-14T12:46:00.000Z" },
    );
    expect(nullCostRow.turns).toBe(1);
    expect(nullCostRow.uncachedInputTokens).toBe(417);
    expect(nullCostRow.costTotalUsd).toBeNull();

    // Mixed priced + null cost rows must NOT zero-fill the null row into a partial sum.
    const mixedCostRows = measurePiUsageEntries(
      [
        { ...must(piEntriesFixture[0]), entry_timestamp: "2026-12-14T12:45:01.000Z", cost_total: 0.02 },
        { ...must(piEntriesFixture[1]), entry_timestamp: "2026-12-14T12:45:02.000Z", cost_total: null },
      ],
      { startIso: "2026-12-14T12:45:00.000Z", endIso: "2026-12-14T12:46:00.000Z" },
    );
    expect(mixedCostRows.turns).toBe(2);
    expect(mixedCostRows.costTotalUsd).toBeNull();

    const pricedRows = measurePiUsageEntries(
      [
        { ...must(piEntriesFixture[0]), entry_timestamp: "2026-12-14T12:45:01.000Z", cost_total: 0.02 },
        { ...must(piEntriesFixture[1]), entry_timestamp: "2026-12-14T12:45:02.000Z", cost_total: 0.03 },
      ],
      { startIso: "2026-12-14T12:45:00.000Z", endIso: "2026-12-14T12:46:00.000Z" },
    );
    expect(pricedRows.costTotalUsd).toBeCloseTo(0.05);
  });

  it("counterexample — Pi JSONL delegates to domain pi-usage-facts (missing header, omitted usage, responseModel, span straddle)", () => {
    // 1. Missing session header must fail closed (never assume origin="own").
    const withoutHeader = piSessionFixture.split("\n").slice(1).join("\n");
    const noHeader = measurePiSessionJsonl(withoutHeader, {
      startIso: "2026-12-14T12:45:00.000Z",
      endIso: "2026-12-14T12:46:00.000Z",
    });
    expect(noHeader).toEqual(unmeasuredResult(PI_SESSION_LEDGER_SOURCE, ["pi_missing_or_corrupt_header"]));

    // 2. Assistant entry missing message.usage must fail closed (never silently skipped as 0 turns).
    const header = JSON.stringify({ type: "session", version: 3, id: "sess-1", timestamp: "2026-12-14T12:44:00.000Z", cwd: "/workspace" });
    const omittedUsage = [
      header,
      JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "2026-12-14T12:45:01.000Z", message: { role: "assistant", content: [] } }),
    ].join("\n");
    expect(
      measurePiSessionJsonl(omittedUsage, { startIso: "2026-12-14T12:45:00.000Z", endIso: "2026-12-14T12:46:00.000Z" }),
    ).toEqual(unmeasuredResult(PI_SESSION_LEDGER_SOURCE, ["pi_malformed_usage_entries:1"]));

    // 3. responseModel overrides model (parity with pi-usage-facts.ts) and absent cost stays null.
    const withResponseModel = [
      header,
      JSON.stringify({
        type: "message",
        id: "e2",
        parentId: null,
        timestamp: "2026-12-14T12:45:05.000Z",
        message: {
          role: "assistant",
          provider: "openrouter",
          model: "auto",
          responseModel: "claude-opus-5-5",
          usage: { input: 100, output: 20, cacheRead: 50, cacheWrite: 0 },
        },
      }),
    ].join("\n");
    const rm = measurePiSessionJsonl(withResponseModel, {
      startIso: "2026-12-14T12:45:00.000Z",
      endIso: "2026-12-14T12:46:00.000Z",
    });
    expect(rm.model).toBe("openrouter/claude-opus-5-5");
    expect(rm.costTotalUsd).toBeNull();

    // 4. Pi turn straddles (start, end, and full span).
    // In pi-session.jsonl line 11: message.timestamp=1797252302376 (12:45:02.376Z), entry.timestamp=12:45:03.354Z
    const straddleStart = measurePiSessionJsonl(piSessionFixture, {
      startIso: "2026-12-14T12:45:02.900Z",
      endIso: "2026-12-14T12:46:00.000Z",
    });
    expect(straddleStart.turns).toBe(0);
    expect(straddleStart.warnings).toEqual(["pi_window_start_straddle:entry_11"]);

    const straddleEnd = measurePiSessionJsonl(piSessionFixture, {
      startIso: "2026-12-14T12:45:00.000Z",
      endIso: "2026-12-14T12:45:02.900Z",
    });
    expect(straddleEnd).toEqual(unmeasuredResult(PI_SESSION_LEDGER_SOURCE, ["pi_window_end_straddle:entry_11"]));

    const straddleSpan = measurePiSessionJsonl(piSessionFixture, {
      startIso: "2026-12-14T12:45:02.600Z",
      endIso: "2026-12-14T12:45:03.000Z",
    });
    expect(straddleSpan).toEqual(unmeasuredResult(PI_SESSION_LEDGER_SOURCE, ["pi_window_span_straddle:entry_11"]));
  });

  it("counterexample — missing field -> unmeasured, duplicate entry_id deduplicated, and unknown origin fails closed", () => {
    const rows: PiUsageEntryRow[] = [
      { ...must(piEntriesFixture[2]), cache_write_tokens: null },
      { ...must(piEntriesFixture[2]), cache_write_tokens: null }, // exact duplicate replay
    ];
    const missingField = measurePiUsageEntries(rows, {
      startIso: "2026-12-14T12:45:00.000Z",
      endIso: "2026-12-14T12:46:00.000Z",
    });
    expect(missingField.turns).toBe(1);
    expect(missingField.uncachedInputTokens).toBe(417);
    expect(missingField.outputTokensIncludingReasoning).toBe(56);
    expect(missingField.cacheReadTokens).toBe(6_428);
    expect(missingField.cacheWriteTokens).toBe("unmeasured");
    expect(missingField.warnings).toContain("pi_missing_field:cache_write_tokens:entry_11");

    const unknownOrigin = measurePiUsageEntries(
      [{ ...must(piEntriesFixture[2]), origin: "unknown" }],
      { startIso: "2026-12-14T12:45:00.000Z", endIso: "2026-12-14T12:46:00.000Z" },
    );
    expect(unknownOrigin).toEqual(unmeasuredResult(PI_SQLITE_LEDGER_SOURCE, ["pi_unproven_origin:unknown:row_1"]));
  });
});
