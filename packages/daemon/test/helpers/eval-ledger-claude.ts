/**
 * workspaces-q0ygw.1.7.2 (U7b): Claude Code TaskTokenLedger adapter over the seat's
 * append-only session transcript JSONL (`<CLAUDE_CONFIG_DIR>/projects/.../<session>.jsonl`).
 *
 * Contract pinned against U7a fixture `packages/test-system/evals/fixtures/usage/claude-code-transcript.jsonl`:
 *   - Claude emits ONE `type: "assistant"` line per content block (`thinking`, `tool_use`, `text`),
 *     all sharing `message.id` and `requestId` and repeating `message.usage`. We deduplicate by
 *     `message.id` (preserving the latest block's usage by timestamp + `apiBlockIndex`, never
 *     letting an out-of-order earlier block clobber bounds or usage) so a multi-block call is
 *     counted ONCE.
 *   - Sidechain subagent records (`isSidechain === true`) and local synthetic error messages
 *     (`message.model === "<synthetic>"`) are excluded.
 *   - `input_tokens` is uncached input (disjoint from `cache_read_input_tokens` and
 *     `cache_creation_input_tokens`); `output_tokens` includes `thinking_tokens`.
 *   - Window boundary inside a turn:
 *       * `firstMs < startMs && lastMs > endMs` (spans entire window) -> fail closed (`unmeasuredResult`).
 *       * `firstMs < startMs && lastMs in [startMs, endMs]` (started before task window) -> exclude with warning.
 *       * `firstMs in [startMs, endMs] && lastMs > endMs` (incomplete at window end) -> fail closed (`unmeasuredResult`).
 *   - Any malformed JSONL line, non-object line, malformed assistant row, or missing/invalid usage
 *     field fails closed (`"unmeasured"`, never zero-filled).
 */

import { readFile } from "node:fs/promises";
import {
  addTokenColumn,
  parseStrictIsoTimestampMs,
  parseTaskTokenWindow,
  safeTokenCount,
  unmeasuredResult,
  type LedgerMeasureValue,
  type TaskTokenLedger,
  type TaskTokenMeasurement,
  type TaskTokenSeatRef,
  type TaskTokenWindow,
} from "./eval-ledger.js";
import { must } from "./must.js";

export const CLAUDE_LEDGER_SOURCE = "claude_transcript_jsonl";

interface ClaudeCallAggregate {
  readonly messageId: string;
  firstMs: number;
  lastMs: number;
  latestUsageMs: number;
  latestBlockIndex: number;
  model: string | null;
  usage: Record<string, unknown> | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Pure parser/aggregator over a Claude Code transcript JSONL string. */
export function measureClaudeTranscript(jsonl: string, window: TaskTokenWindow): TaskTokenMeasurement {
  const { startMs, endMs } = parseTaskTokenWindow(window);
  const warnings: string[] = [];
  const callsById: Map<string, ClaudeCallAggregate> = new Map();
  let fatalStructuralError = false;

  const lines = jsonl.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    const raw = must(lines[idx]).trim();
    if (raw.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      fatalStructuralError = true;
      warnings.push(`claude_jsonl_parse_error:line_${String(idx + 1)}`);
      continue;
    }
    const row = asRecord(parsed);
    if (!row) {
      fatalStructuralError = true;
      warnings.push(`claude_jsonl_parse_error:line_${String(idx + 1)}`);
      continue;
    }
    if (row["type"] !== "assistant") continue;
    if (row["isSidechain"] === true) continue;

    const msg = asRecord(row["message"]);
    if (!msg) {
      fatalStructuralError = true;
      warnings.push(`claude_malformed_assistant:line_${String(idx + 1)}`);
      continue;
    }
    const model = typeof msg["model"] === "string" ? msg["model"] : null;
    if (model === "<synthetic>") continue;

    const tsRaw = row["timestamp"];
    const tsMs = typeof tsRaw === "string" ? parseStrictIsoTimestampMs(tsRaw) : null;
    if (tsMs === null) {
      fatalStructuralError = true;
      warnings.push(`claude_missing_timestamp:line_${String(idx + 1)}`);
      continue;
    }

    const msgId = typeof msg["id"] === "string" && msg["id"].trim().length > 0 ? msg["id"] : null;
    if (!msgId) {
      fatalStructuralError = true;
      warnings.push(`claude_missing_message_id:line_${String(idx + 1)}`);
      continue;
    }

    const blockIndex = typeof row["apiBlockIndex"] === "number" && Number.isSafeInteger(row["apiBlockIndex"])
      ? row["apiBlockIndex"]
      : -1;
    const usage = asRecord(msg["usage"]);
    const existing = callsById.get(msgId);
    if (!existing) {
      callsById.set(msgId, {
        messageId: msgId,
        firstMs: tsMs,
        lastMs: tsMs,
        latestUsageMs: tsMs,
        latestBlockIndex: blockIndex,
        model,
        usage,
      });
    } else {
      // Update call time bounds monotonically so out-of-order blocks can never shrink [firstMs, lastMs].
      if (tsMs < existing.firstMs) existing.firstMs = tsMs;
      if (tsMs > existing.lastMs) existing.lastMs = tsMs;

      // Only promote usage/model from a strictly newer block (or equal timestamp with >= apiBlockIndex).
      const isNewerBlock = tsMs > existing.latestUsageMs
        || (tsMs === existing.latestUsageMs && blockIndex >= existing.latestBlockIndex);
      if (isNewerBlock) {
        existing.latestUsageMs = tsMs;
        existing.latestBlockIndex = blockIndex;
        if (model !== null) existing.model = model;
        if (usage !== null) existing.usage = usage;
      } else {
        if (existing.model === null && model !== null) existing.model = model;
        if (existing.usage === null && usage !== null) existing.usage = usage;
      }
    }
  }

  if (fatalStructuralError) {
    return unmeasuredResult(CLAUDE_LEDGER_SOURCE, warnings);
  }

  let uncachedInputTokens: LedgerMeasureValue = 0;
  let outputTokensIncludingReasoning: LedgerMeasureValue = 0;
  let cacheReadTokens: LedgerMeasureValue = 0;
  let cacheWriteTokens: LedgerMeasureValue = 0;
  let turns = 0;
  let fatalStraddle = false;
  const models: Set<string> = new Set();

  for (const call of callsById.values()) {
    const startsBefore = call.firstMs < startMs;
    const endsAfter = call.lastMs > endMs;
    const startsInWindow = call.firstMs >= startMs && call.firstMs <= endMs;
    const endsInWindow = call.lastMs >= startMs && call.lastMs <= endMs;

    if (startsBefore && endsAfter) {
      fatalStraddle = true;
      warnings.push(`claude_window_span_straddle:${call.messageId}`);
      continue;
    }
    if (startsBefore && endsInWindow) {
      warnings.push(`claude_window_start_straddle:${call.messageId}`);
      continue;
    }
    if (startsInWindow && endsAfter) {
      fatalStraddle = true;
      warnings.push(`claude_window_end_straddle:${call.messageId}`);
      continue;
    }
    if (!startsInWindow || !endsInWindow) continue;

    turns++;
    if (call.model !== null) models.add(call.model);
    if (!call.usage) {
      warnings.push(`claude_missing_usage:${call.messageId}`);
      uncachedInputTokens = "unmeasured";
      outputTokensIncludingReasoning = "unmeasured";
      cacheReadTokens = "unmeasured";
      cacheWriteTokens = "unmeasured";
      continue;
    }

    const inVal = safeTokenCount(call.usage["input_tokens"]);
    const outVal = safeTokenCount(call.usage["output_tokens"]);
    const readVal = safeTokenCount(call.usage["cache_read_input_tokens"]);
    const writeVal = safeTokenCount(call.usage["cache_creation_input_tokens"]);

    if (inVal === null) warnings.push(`claude_missing_field:input_tokens:${call.messageId}`);
    if (outVal === null) warnings.push(`claude_missing_field:output_tokens:${call.messageId}`);
    if (readVal === null) warnings.push(`claude_missing_field:cache_read_input_tokens:${call.messageId}`);
    if (writeVal === null) warnings.push(`claude_missing_field:cache_creation_input_tokens:${call.messageId}`);

    uncachedInputTokens = addTokenColumn(uncachedInputTokens, inVal);
    outputTokensIncludingReasoning = addTokenColumn(outputTokensIncludingReasoning, outVal);
    cacheReadTokens = addTokenColumn(cacheReadTokens, readVal);
    cacheWriteTokens = addTokenColumn(cacheWriteTokens, writeVal);
  }

  if (fatalStraddle) {
    return unmeasuredResult(CLAUDE_LEDGER_SOURCE, warnings);
  }

  return {
    uncachedInputTokens,
    outputTokensIncludingReasoning,
    cacheReadTokens,
    cacheWriteTokens,
    costTotalUsd: null,
    turns,
    source: CLAUDE_LEDGER_SOURCE,
    model: models.size === 1 ? must([...models][0]) : null,
    warnings,
  };
}

export interface ClaudeTranscriptLedgerDeps {
  /** Resolves the private-instance transcript JSONL path for a seat (configured at composition root). */
  readonly resolveRecordPath?: (seat: TaskTokenSeatRef) => Promise<string | null> | string | null;
  /** Reads UTF-8 transcript text from a resolved filesystem path (defaults to `fs/promises.readFile`). */
  readonly readText?: (filePath: string) => Promise<string>;
  /** Direct transcript reader for custom or in-memory stores (bypasses path resolution). */
  readonly readRecordText?: (seat: TaskTokenSeatRef) => Promise<string | null> | string | null;
}

export class ClaudeTranscriptLedger implements TaskTokenLedger {
  private readonly resolveRecordPath: ((seat: TaskTokenSeatRef) => Promise<string | null> | string | null) | null;
  private readonly readText: (filePath: string) => Promise<string>;
  private readonly readRecordText: ((seat: TaskTokenSeatRef) => Promise<string | null> | string | null) | null;

  constructor(deps: ClaudeTranscriptLedgerDeps) {
    this.resolveRecordPath = deps.resolveRecordPath ?? null;
    this.readText = deps.readText ?? ((filePath) => readFile(filePath, "utf8"));
    this.readRecordText = deps.readRecordText ?? null;
  }

  async measure(seat: TaskTokenSeatRef, window: TaskTokenWindow): Promise<TaskTokenMeasurement> {
    parseTaskTokenWindow(window);
    if (this.readRecordText) {
      let text: string | null;
      try {
        text = await this.readRecordText(seat);
      } catch (err) {
        const code = err instanceof Error ? err.message : String(err);
        return unmeasuredResult(CLAUDE_LEDGER_SOURCE, [`claude_read_failed:${code}`]);
      }
      if (text === null) {
        return unmeasuredResult(CLAUDE_LEDGER_SOURCE, ["claude_missing_record"]);
      }
      return measureClaudeTranscript(text, window);
    }

    const recordPath = this.resolveRecordPath ? await this.resolveRecordPath(seat) : null;
    if (!recordPath) {
      return unmeasuredResult(CLAUDE_LEDGER_SOURCE, ["claude_missing_record_path"]);
    }
    let text: string;
    try {
      text = await this.readText(recordPath);
    } catch (err) {
      const code = err instanceof Error ? err.message : String(err);
      return unmeasuredResult(CLAUDE_LEDGER_SOURCE, [`claude_read_failed:${code}`]);
    }
    return measureClaudeTranscript(text, window);
  }
}
