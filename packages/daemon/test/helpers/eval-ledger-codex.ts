/**
 * workspaces-q0ygw.1.7.2 (U7b): Codex TaskTokenLedger adapter over the seat's
 * append-only rollout JSONL (`<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-*.jsonl`).
 *
 * Contract pinned against U7a fixture `packages/test-system/evals/fixtures/usage/codex-rollout.jsonl`:
 *   - Codex emits `type: "event_msg"` with `payload.type === "token_count"` whose
 *     `payload.info.total_token_usage` is CUMULATIVE across the rollout thread.
 *   - CRITICAL unit semantics measured in U7a: Codex `input_tokens` INCLUDES `cached_input_tokens`
 *     (`input_tokens + output_tokens === total_tokens`). Therefore normalized
 *     `uncachedInputTokens = delta(input_tokens) - delta(cached_input_tokens)`. If either
 *     `input_tokens` or `cached_input_tokens` is missing/invalid, `uncachedInputTokens` becomes
 *     `"unmeasured"` (never zero-filled).
 *   - Window delta: `endEvent.total_token_usage - baseline.total_token_usage`, where `baseline` is
 *     the last `token_count` strictly before `startMs` (or zero if the rollout had no prior calls)
 *     and `endEvent` is the last `token_count` in `[startMs, endMs]`.
 *   - Counterexamples handled fail-closed (`unmeasuredResult` across all four columns):
 *       1. Window boundary inside a turn: tracked via `event_msg:task_started` / `task_complete`
 *          and `token_usage_record.payload.turn_id` — including pre-window turns still uncompleted
 *          when in-window samples arrive, turns spanning `[startMs, endMs]`, and turns incomplete
 *          at `endMs`.
 *       2. Resumed session / cumulative counter reset: monotonicity is checked across every
 *          consecutive pair in `[baseline, ...inWindow]` (including `baseline -> inWindow[0]`,
 *          preventing reset-and-rebound bypasses); any decrease fails closed across all 4 columns.
 *       3. Missing/null `info`, missing/invalid integer field, orphan in-window `token_usage_record`
 *          with no `token_count`, corrupt/non-object JSONL line, or invalid timestamp -> `"unmeasured"`.
 */

import { readFile } from "node:fs/promises";
import {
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

export const CODEX_LEDGER_SOURCE = "codex_rollout_jsonl";

interface CodexCumulativeSample {
  readonly tsMs: number;
  readonly lineNo: number;
  readonly rawInput: number | null;
  readonly cachedInput: number | null;
  readonly cacheWrite: number | null;
  readonly output: number | null;
  readonly infoMissing: boolean;
}

interface CodexTurnSpan {
  readonly turnId: string;
  startMs: number | null;
  completeMs: number | null;
  firstUsageMs: number | null;
  lastUsageMs: number | null;
}

const COUNTER_FIELDS: readonly [keyof Pick<CodexCumulativeSample, "rawInput" | "cachedInput" | "cacheWrite" | "output">, string][] = [
  ["rawInput", "input_tokens"],
  ["cachedInput", "cached_input_tokens"],
  ["cacheWrite", "cache_write_input_tokens"],
  ["output", "output_tokens"],
];

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function samplesHaveIdenticalTotals(a: CodexCumulativeSample, b: CodexCumulativeSample): boolean {
  return (
    !a.infoMissing
    && !b.infoMissing
    && a.rawInput === b.rawInput
    && a.cachedInput === b.cachedInput
    && a.cacheWrite === b.cacheWrite
    && a.output === b.output
  );
}

function diffCumulative(
  endVal: number | null,
  baseVal: number | null,
  field: string,
  warnings: string[],
): LedgerMeasureValue {
  if (endVal === null || baseVal === null) {
    warnings.push(`codex_missing_field:${field}`);
    return "unmeasured";
  }
  const delta = endVal - baseVal;
  if (!Number.isSafeInteger(delta) || delta < 0) {
    warnings.push(`codex_cumulative_counter_reset:${field}`);
    return "unmeasured";
  }
  return delta;
}

function getOrCreateTurn(turns: Map<string, CodexTurnSpan>, turnId: string): CodexTurnSpan {
  let span = turns.get(turnId);
  if (!span) {
    span = { turnId, startMs: null, completeMs: null, firstUsageMs: null, lastUsageMs: null };
    turns.set(turnId, span);
  }
  return span;
}

/** Pure parser/aggregator over a Codex rollout JSONL string. */
export function measureCodexRollout(jsonl: string, window: TaskTokenWindow): TaskTokenMeasurement {
  const { startMs, endMs } = parseTaskTokenWindow(window);
  const warnings: string[] = [];
  const samples: CodexCumulativeSample[] = [];
  const turnContexts: { tsMs: number | null; lineNo: number; model: string }[] = [];
  const turnSpans: Map<string, CodexTurnSpan> = new Map();
  const inWindowModels: Set<string> = new Set();
  let inWindowUsageRecordCount = 0;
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
      warnings.push(`codex_jsonl_parse_error:line_${String(idx + 1)}`);
      continue;
    }
    const row = asRecord(parsed);
    if (!row) {
      fatalStructuralError = true;
      warnings.push(`codex_jsonl_parse_error:line_${String(idx + 1)}`);
      continue;
    }

    const tsRaw = row["timestamp"];
    const tsMs = typeof tsRaw === "string" ? parseStrictIsoTimestampMs(tsRaw) : null;
    const type = row["type"];
    const payload = asRecord(row["payload"]);
    if (!payload) continue;

    if (type === "turn_context") {
      const m = typeof payload["model"] === "string" ? payload["model"] : null;
      if (m !== null) {
        if (tsMs !== null && tsMs >= startMs && tsMs <= endMs) inWindowModels.add(m);
        if (tsMs === null || tsMs <= endMs) {
          turnContexts.push({ tsMs, lineNo: idx + 1, model: m });
        }
      }
      continue;
    }

    if (type === "token_usage_record") {
      if (tsMs === null) {
        fatalStructuralError = true;
        warnings.push(`codex_missing_timestamp:line_${String(idx + 1)}`);
        continue;
      }
      const turnId = typeof payload["turn_id"] === "string" ? payload["turn_id"] : null;
      const m = typeof payload["model"] === "string" ? payload["model"] : null;
      if (tsMs >= startMs && tsMs <= endMs) {
        inWindowUsageRecordCount++;
        if (m !== null) inWindowModels.add(m);
      }
      if (turnId) {
        const span = getOrCreateTurn(turnSpans, turnId);
        if (span.firstUsageMs === null || tsMs < span.firstUsageMs) span.firstUsageMs = tsMs;
        if (span.lastUsageMs === null || tsMs > span.lastUsageMs) span.lastUsageMs = tsMs;
      }
      continue;
    }

    if (type === "event_msg") {
      const evType = payload["type"];
      if (evType === "task_started") {
        if (tsMs === null) {
          fatalStructuralError = true;
          warnings.push(`codex_missing_timestamp:line_${String(idx + 1)}`);
          continue;
        }
        const turnId = typeof payload["turn_id"] === "string" ? payload["turn_id"] : null;
        if (turnId) {
          const span = getOrCreateTurn(turnSpans, turnId);
          if (span.startMs === null || tsMs < span.startMs) span.startMs = tsMs;
        }
        continue;
      }
      if (evType === "task_complete") {
        if (tsMs === null) {
          fatalStructuralError = true;
          warnings.push(`codex_missing_timestamp:line_${String(idx + 1)}`);
          continue;
        }
        const turnId = typeof payload["turn_id"] === "string" ? payload["turn_id"] : null;
        if (turnId) {
          const span = getOrCreateTurn(turnSpans, turnId);
          if (span.completeMs === null || tsMs > span.completeMs) span.completeMs = tsMs;
        }
        continue;
      }
      if (evType === "token_count") {
        if (tsMs === null) {
          fatalStructuralError = true;
          warnings.push(`codex_missing_timestamp:line_${String(idx + 1)}`);
          continue;
        }
        const info = asRecord(payload["info"]);
        const total = info ? asRecord(info["total_token_usage"]) : null;
        if (!info || !total) {
          samples.push({
            tsMs,
            lineNo: idx + 1,
            rawInput: null,
            cachedInput: null,
            cacheWrite: null,
            output: null,
            infoMissing: true,
          });
          continue;
        }
        samples.push({
          tsMs,
          lineNo: idx + 1,
          rawInput: safeTokenCount(total["input_tokens"]),
          cachedInput: safeTokenCount(total["cached_input_tokens"]),
          cacheWrite: safeTokenCount(total["cache_write_input_tokens"]),
          output: safeTokenCount(total["output_tokens"]),
          infoMissing: false,
        });
      }
    }
  }

  if (fatalStructuralError) {
    return unmeasuredResult(CODEX_LEDGER_SOURCE, warnings);
  }

  // Sort token_count samples and turn_context records chronologically by (tsMs, lineNo)
  // before partitioning, baseline selection, monotonicity checks, and delta computation.
  samples.sort((a, b) => a.tsMs - b.tsMs || a.lineNo - b.lineNo);
  turnContexts.sort((a, b) => {
    if (a.tsMs === null && b.tsMs === null) return a.lineNo - b.lineNo;
    if (a.tsMs === null) return -1;
    if (b.tsMs === null) return 1;
    return a.tsMs - b.tsMs || a.lineNo - b.lineNo;
  });
  const lastTurnContextModel = turnContexts.length > 0 ? must(turnContexts[turnContexts.length - 1]).model : null;

  const preWindow: CodexCumulativeSample[] = [];
  const inWindow: CodexCumulativeSample[] = [];
  for (const s of samples) {
    if (s.tsMs < startMs) preWindow.push(s);
    else if (s.tsMs <= endMs) inWindow.push(s);
  }

  // Detect window boundary cutting through an active turn (fail closed across all four columns).
  for (const span of turnSpans.values()) {
    const turnStart = span.startMs ?? span.firstUsageMs;
    const turnEnd = span.completeMs ?? span.lastUsageMs;
    if (turnStart !== null && turnStart < startMs && turnEnd !== null && turnEnd > endMs) {
      warnings.push(`codex_window_span_straddle:${span.turnId}`);
      return unmeasuredResult(CODEX_LEDGER_SOURCE, warnings);
    }
    if (
      turnStart !== null
      && turnStart < startMs
      && (
        (turnEnd !== null && turnEnd >= startMs)
        || (span.startMs !== null && span.completeMs === null && (inWindow.length > 0 || inWindowUsageRecordCount > 0))
      )
    ) {
      warnings.push(`codex_window_start_straddle:${span.turnId}`);
      return unmeasuredResult(CODEX_LEDGER_SOURCE, warnings);
    }
    if (
      turnStart !== null
      && turnStart >= startMs
      && turnStart <= endMs
      && (
        (span.startMs !== null && span.completeMs === null)
        || (turnEnd !== null && turnEnd > endMs)
        || (span.lastUsageMs !== null && span.lastUsageMs > endMs)
      )
    ) {
      warnings.push(`codex_window_end_straddle:${span.turnId}`);
      return unmeasuredResult(CODEX_LEDGER_SOURCE, warnings);
    }
  }

  if (inWindow.length === 0) {
    if (inWindowUsageRecordCount > 0) {
      warnings.push("codex_missing_token_count");
      return unmeasuredResult(CODEX_LEDGER_SOURCE, warnings);
    }
    return {
      uncachedInputTokens: 0,
      outputTokensIncludingReasoning: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costTotalUsd: null,
      turns: 0,
      source: CODEX_LEDGER_SOURCE,
      model: null,
      warnings,
    };
  }

  const baselineSample = preWindow.length > 0 ? must(preWindow[preWindow.length - 1]) : null;
  if (baselineSample?.infoMissing) {
    warnings.push(`codex_missing_baseline_info:line_${String(baselineSample.lineNo)}`);
    return unmeasuredResult(CODEX_LEDGER_SOURCE, warnings);
  }

  // Check for missing info and monotonic non-decrease across [baselineSample, ...inWindow].
  // Track the last seen non-null value per counter (high-water mark) so an intermediate
  // token_count with null/omitted fields can never break the monotonicity chain, and any
  // reset fails closed across all four columns consistently.
  const sequence = baselineSample ? [baselineSample, ...inWindow] : inWindow;
  const lastSeen: Record<keyof Pick<CodexCumulativeSample, "rawInput" | "cachedInput" | "cacheWrite" | "output">, number | null> = {
    rawInput: null,
    cachedInput: null,
    cacheWrite: null,
    output: null,
  };
  for (const cur of sequence) {
    if (cur.infoMissing) {
      warnings.push(`codex_missing_info:line_${String(cur.lineNo)}`);
      return unmeasuredResult(CODEX_LEDGER_SOURCE, warnings);
    }
    for (const [key, label] of COUNTER_FIELDS) {
      const c = cur[key];
      if (c === null) continue;
      const prev = lastSeen[key];
      if (prev !== null && c < prev) {
        warnings.push(`codex_cumulative_counter_reset:${label}:line_${String(cur.lineNo)}`);
        return unmeasuredResult(CODEX_LEDGER_SOURCE, warnings);
      }
      lastSeen[key] = c;
    }
  }

  const baseRawInput = baselineSample ? baselineSample.rawInput : 0;
  const baseCached = baselineSample ? baselineSample.cachedInput : 0;
  const baseCacheWrite = baselineSample ? baselineSample.cacheWrite : 0;
  const baseOutput = baselineSample ? baselineSample.output : 0;

  const endSample = must(inWindow[inWindow.length - 1]);
  const deltaRawInput = diffCumulative(endSample.rawInput, baseRawInput, "input_tokens", warnings);
  const deltaCached = diffCumulative(endSample.cachedInput, baseCached, "cached_input_tokens", warnings);
  const deltaCacheWrite = diffCumulative(endSample.cacheWrite, baseCacheWrite, "cache_write_input_tokens", warnings);
  const deltaOutput = diffCumulative(endSample.output, baseOutput, "output_tokens", warnings);

  // Normalize Codex inclusive `input_tokens` into uncached `uncachedInputTokens = rawInput - cachedInput`.
  let uncachedInputTokens: LedgerMeasureValue;
  if (deltaRawInput === "unmeasured" || deltaCached === "unmeasured") {
    uncachedInputTokens = "unmeasured";
  } else if (deltaRawInput < deltaCached) {
    warnings.push("codex_cached_exceeds_input");
    uncachedInputTokens = "unmeasured";
  } else {
    uncachedInputTokens = deltaRawInput - deltaCached;
  }

  // Deduplicate consecutive identical token_count emissions (e.g. rate-limit-only updates).
  let distinctCalls = 0;
  let prevCallSample: CodexCumulativeSample | null = baselineSample;
  for (const s of inWindow) {
    if (prevCallSample && samplesHaveIdenticalTotals(prevCallSample, s)) continue;
    distinctCalls++;
    prevCallSample = s;
  }

  const model = distinctCalls === 0
    ? null
    : inWindowModels.size === 1
      ? must([...inWindowModels][0])
      : inWindowModels.size === 0
        ? lastTurnContextModel
        : null;

  return {
    uncachedInputTokens,
    outputTokensIncludingReasoning: deltaOutput,
    cacheReadTokens: deltaCached,
    cacheWriteTokens: deltaCacheWrite,
    costTotalUsd: null,
    turns: distinctCalls,
    source: CODEX_LEDGER_SOURCE,
    model,
    warnings,
  };
}

export interface CodexRolloutLedgerDeps {
  /** Resolves the private-instance Codex rollout JSONL path for a seat (configured at composition root). */
  readonly resolveRecordPath?: (seat: TaskTokenSeatRef) => Promise<string | null> | string | null;
  /** Reads UTF-8 rollout text from a resolved filesystem path (defaults to `fs/promises.readFile`). */
  readonly readText?: (filePath: string) => Promise<string>;
  /** Direct rollout reader for custom or in-memory stores (bypasses path resolution). */
  readonly readRecordText?: (seat: TaskTokenSeatRef) => Promise<string | null> | string | null;
}

export class CodexRolloutLedger implements TaskTokenLedger {
  private readonly resolveRecordPath: ((seat: TaskTokenSeatRef) => Promise<string | null> | string | null) | null;
  private readonly readText: (filePath: string) => Promise<string>;
  private readonly readRecordText: ((seat: TaskTokenSeatRef) => Promise<string | null> | string | null) | null;

  constructor(deps: CodexRolloutLedgerDeps) {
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
        return unmeasuredResult(CODEX_LEDGER_SOURCE, [`codex_read_failed:${code}`]);
      }
      if (text === null) {
        return unmeasuredResult(CODEX_LEDGER_SOURCE, ["codex_missing_record"]);
      }
      return measureCodexRollout(text, window);
    }

    const recordPath = this.resolveRecordPath ? await this.resolveRecordPath(seat) : null;
    if (!recordPath) {
      return unmeasuredResult(CODEX_LEDGER_SOURCE, ["codex_missing_record_path"]);
    }
    let text: string;
    try {
      text = await this.readText(recordPath);
    } catch (err) {
      const code = err instanceof Error ? err.message : String(err);
      return unmeasuredResult(CODEX_LEDGER_SOURCE, [`codex_read_failed:${code}`]);
    }
    return measureCodexRollout(text, window);
  }
}
