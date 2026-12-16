/**
 * workspaces-q0ygw.1.7.2 (U7b): Pi TaskTokenLedger adapter over SQLite `pi_usage_entries`
 * (primary, migrations 107/108) and persisted Pi session v3 JSONL (parity reader).
 *
 * Contract pinned against U7a fixtures `packages/test-system/evals/fixtures/usage/pi-usage-entries.json`
 * and `packages/test-system/evals/fixtures/usage/pi-session.jsonl`:
 *   - `pi_usage_entries` stores one row per persisted usage-bearing Pi entry, deduplicated by
 *     `(pi_session_id, entry_id)`.
 *   - Filter strictly to `origin === "own"` so forked/branched `"inherited"` history is never
 *     attributed to the occupant; `"unknown"` origin inside the window triggers a fail-closed
 *     warning + `"unmeasured"` so provenance ambiguity is never silently ignored.
 *   - Window filtering uses `entry_timestamp` (Pi's own persisted timestamp, NOT `recorded_at`
 *     which reflects asynchronous HTTP POST arrival).
 *   - `input_tokens` excludes `cache_read_tokens` and `cache_write_tokens`; `output_tokens`
 *     includes reasoning tokens.
 *   - `cost_total`: stays `null` whenever absent/null on any counted row (never zero-filled);
 *     explicit numeric `0` (e.g. local `omlx` model) sums to `0`.
 *   - JSONL parity reader delegates header parsing, entry classification, `responseModel ?? model`,
 *     cost extraction, and fork provenance directly to the daemon domain module
 *     `src/domain/provider/pi/pi-usage-facts.ts` (`parsePiSessionHeader`, `extractPiUsageFacts`).
 */

import { readFile } from "node:fs/promises";
import Database from "better-sqlite3";
import {
  extractPiUsageFacts,
  parsePiSessionHeader,
} from "../../src/domain/provider/pi/pi-usage-facts.js";
import {
  addCostUsd,
  addTokenColumn,
  parseStrictIsoTimestampMs,
  parseTaskTokenWindow,
  safeCostUsd,
  safeTokenCount,
  unmeasuredResult,
  type LedgerMeasureValue,
  type TaskTokenLedger,
  type TaskTokenMeasurement,
  type TaskTokenSeatRef,
  type TaskTokenWindow,
} from "./eval-ledger.js";
import { must } from "./must.js";

export const PI_SQLITE_LEDGER_SOURCE = "pi_usage_entries_sqlite";
export const PI_SESSION_LEDGER_SOURCE = "pi_session_jsonl";

/** Row shape matching `pi_usage_entries` (migrations 107 & 108); loose field types let tests inject missing/null fields. */
export interface PiUsageEntryRow {
  readonly pi_session_id?: unknown;
  readonly entry_id?: unknown;
  readonly entry_timestamp?: unknown;
  readonly kind?: unknown;
  readonly provider?: unknown;
  readonly model?: unknown;
  readonly input_tokens?: unknown;
  readonly output_tokens?: unknown;
  readonly cache_read_tokens?: unknown;
  readonly cache_write_tokens?: unknown;
  readonly cost_total?: unknown;
  readonly origin?: unknown;
  readonly seat_session?: unknown;
  readonly occupant_generation?: unknown;
}

export interface PiEntriesFilter {
  readonly seatSession?: string;
  readonly piSessionId?: string;
  readonly occupantGeneration?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function rawUsageObjectOf(entry: Record<string, unknown>): Record<string, unknown> | null {
  const msg = asRecord(entry["message"]);
  if (entry["type"] === "message" && msg) {
    return asRecord(msg["usage"]);
  }
  return asRecord(entry["usage"]);
}

/** Pure aggregator over `pi_usage_entries` rows inside `[window.startIso, window.endIso]`. */
export function measurePiUsageEntries(
  rows: readonly PiUsageEntryRow[],
  window: TaskTokenWindow,
  filter: PiEntriesFilter = {},
): TaskTokenMeasurement {
  const { startMs, endMs } = parseTaskTokenWindow(window);
  const warnings: string[] = [];
  const seenKeys: Set<string> = new Set();
  const models: Set<string> = new Set();

  let uncachedInputTokens: LedgerMeasureValue = 0;
  let outputTokensIncludingReasoning: LedgerMeasureValue = 0;
  let cacheReadTokens: LedgerMeasureValue = 0;
  let cacheWriteTokens: LedgerMeasureValue = 0;
  let costTotalUsd: number | null = 0;
  let turns = 0;
  let unknownOriginInWindow = false;

  for (let idx = 0; idx < rows.length; idx++) {
    const row = must(rows[idx]);
    if (filter.seatSession !== undefined && row.seat_session !== filter.seatSession) continue;
    if (filter.piSessionId !== undefined && row.pi_session_id !== filter.piSessionId) continue;
    if (filter.occupantGeneration !== undefined && row.occupant_generation !== filter.occupantGeneration) continue;

    const tsRaw = row.entry_timestamp;
    const tsMs = typeof tsRaw === "string" ? parseStrictIsoTimestampMs(tsRaw) : null;
    if (tsMs === null) {
      warnings.push(`pi_missing_timestamp:row_${String(idx + 1)}`);
      return unmeasuredResult(PI_SQLITE_LEDGER_SOURCE, warnings);
    }
    if (tsMs < startMs || tsMs > endMs) continue;

    if (row.origin === "inherited") continue;
    if (row.origin !== "own") {
      unknownOriginInWindow = true;
      const originLabel = typeof row.origin === "string" ? row.origin : row.origin == null ? "missing" : "invalid";
      warnings.push(`pi_unproven_origin:${originLabel}:row_${String(idx + 1)}`);
      continue;
    }

    const sessionId = typeof row.pi_session_id === "string" && row.pi_session_id.length > 0 ? row.pi_session_id : null;
    const entryId = typeof row.entry_id === "string" && row.entry_id.length > 0 ? row.entry_id : null;
    if (!sessionId || !entryId) {
      warnings.push(`pi_missing_entry_key:row_${String(idx + 1)}`);
      return unmeasuredResult(PI_SQLITE_LEDGER_SOURCE, warnings);
    }
    const dedupKey = `${sessionId}:${entryId}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);

    turns++;
    const model = typeof row.model === "string" && row.model.length > 0 ? row.model : null;
    const provider = typeof row.provider === "string" && row.provider.length > 0 ? row.provider : null;
    if (model !== null) models.add(provider ? `${provider}/${model}` : model);

    const inVal = safeTokenCount(row.input_tokens);
    const outVal = safeTokenCount(row.output_tokens);
    const readVal = safeTokenCount(row.cache_read_tokens);
    const writeVal = safeTokenCount(row.cache_write_tokens);
    const costVal = safeCostUsd(row.cost_total);

    if (inVal === null) warnings.push(`pi_missing_field:input_tokens:${entryId}`);
    if (outVal === null) warnings.push(`pi_missing_field:output_tokens:${entryId}`);
    if (readVal === null) warnings.push(`pi_missing_field:cache_read_tokens:${entryId}`);
    if (writeVal === null) warnings.push(`pi_missing_field:cache_write_tokens:${entryId}`);

    uncachedInputTokens = addTokenColumn(uncachedInputTokens, inVal);
    outputTokensIncludingReasoning = addTokenColumn(outputTokensIncludingReasoning, outVal);
    cacheReadTokens = addTokenColumn(cacheReadTokens, readVal);
    cacheWriteTokens = addTokenColumn(cacheWriteTokens, writeVal);
    costTotalUsd = addCostUsd(costTotalUsd, costVal);
  }

  if (unknownOriginInWindow) {
    return unmeasuredResult(PI_SQLITE_LEDGER_SOURCE, warnings);
  }

  return {
    uncachedInputTokens,
    outputTokensIncludingReasoning,
    cacheReadTokens,
    cacheWriteTokens,
    costTotalUsd: turns === 0 ? null : costTotalUsd,
    turns,
    source: PI_SQLITE_LEDGER_SOURCE,
    model: models.size === 1 ? must([...models][0]) : null,
    warnings,
  };
}

/**
 * Parity reader directly over a persisted Pi session v3 JSONL file (`pi-session.jsonl`).
 * Delegates header boundary parsing, usage-bearing entry extraction, `responseModel ?? model`,
 * cost extraction, and fork provenance to `src/domain/provider/pi/pi-usage-facts.ts`.
 */
export function measurePiSessionJsonl(
  jsonl: string,
  window: TaskTokenWindow,
  filter: Pick<PiEntriesFilter, "piSessionId"> = {},
): TaskTokenMeasurement {
  const { startMs, endMs } = parseTaskTokenWindow(window);
  const warnings: string[] = [];

  const nonEmptyLines: { lineNo: number; raw: string; record: Record<string, unknown> }[] = [];
  const lines = jsonl.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    const raw = must(lines[idx]).trim();
    if (raw.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      warnings.push(`pi_jsonl_parse_error:line_${String(idx + 1)}`);
      return unmeasuredResult(PI_SESSION_LEDGER_SOURCE, warnings);
    }
    const record = asRecord(parsed);
    if (!record) {
      warnings.push(`pi_jsonl_parse_error:line_${String(idx + 1)}`);
      return unmeasuredResult(PI_SESSION_LEDGER_SOURCE, warnings);
    }
    nonEmptyLines.push({ lineNo: idx + 1, raw, record });
  }

  if (nonEmptyLines.length === 0) {
    return {
      uncachedInputTokens: 0,
      outputTokensIncludingReasoning: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costTotalUsd: null,
      turns: 0,
      source: PI_SESSION_LEDGER_SOURCE,
      model: null,
      warnings,
    };
  }

  // Delegate session-header boundary parsing to the authoritative domain policy.
  // A missing or corrupt header yields `null` (origin unknown, never assumed own) -> fail closed.
  const first = must(nonEmptyLines[0]);
  const boundary = parsePiSessionHeader(first.raw);
  const sessionId = typeof first.record["id"] === "string" && first.record["id"].trim().length > 0
    ? first.record["id"].trim()
    : null;
  if (!boundary || !sessionId) {
    warnings.push("pi_missing_or_corrupt_header");
    return unmeasuredResult(PI_SESSION_LEDGER_SOURCE, warnings);
  }

  const nonHeaderRecords = nonEmptyLines.slice(1).map((item) => item.record);
  const rawByEntryId: Map<string, Record<string, unknown>> = new Map();
  for (const rec of nonHeaderRecords) {
    if (typeof rec["id"] === "string" && rec["id"].trim().length > 0 && !rawByEntryId.has(rec["id"])) {
      rawByEntryId.set(rec["id"], rec);
    }
  }

  const extracted = extractPiUsageFacts(nonHeaderRecords, boundary);
  if (extracted.malformed > 0 || extracted.unsafeCountEntryIds.length > 0) {
    warnings.push(`pi_malformed_usage_entries:${String(extracted.malformed)}`);
    for (const badId of extracted.unsafeCountEntryIds) {
      warnings.push(`pi_unsafe_token_count:${badId}`);
    }
    return unmeasuredResult(PI_SESSION_LEDGER_SOURCE, warnings);
  }

  const rows: PiUsageEntryRow[] = [];
  for (const fact of extracted.facts) {
    const rawEntry = rawByEntryId.get(fact.entryId);
    const rawMsg = rawEntry ? asRecord(rawEntry["message"]) : null;
    const rawUsage = rawEntry ? rawUsageObjectOf(rawEntry) : null;
    const entryMs = parseStrictIsoTimestampMs(fact.entryTimestamp);

    // Window boundary inside a Pi turn: compare `message.timestamp` (turn start ms) against
    // persisted `entry.timestamp` across all three straddle orientations.
    const msgStartMs = typeof rawMsg?.["timestamp"] === "number" && Number.isFinite(rawMsg["timestamp"])
      ? rawMsg["timestamp"]
      : null;
    if (msgStartMs !== null && entryMs !== null) {
      if (msgStartMs < startMs && entryMs > endMs) {
        warnings.push(`pi_window_span_straddle:${fact.entryId}`);
        return unmeasuredResult(PI_SESSION_LEDGER_SOURCE, warnings);
      }
      if (msgStartMs < startMs && entryMs >= startMs && entryMs <= endMs) {
        warnings.push(`pi_window_start_straddle:${fact.entryId}`);
        continue;
      }
      if (msgStartMs >= startMs && msgStartMs <= endMs && entryMs > endMs) {
        warnings.push(`pi_window_end_straddle:${fact.entryId}`);
        return unmeasuredResult(PI_SESSION_LEDGER_SOURCE, warnings);
      }
    }

    // Preserve strict U7b missing-column semantics: never zero-fill absent/null cacheRead/cacheWrite.
    const cacheReadVal = rawUsage && (rawUsage["cacheRead"] === undefined || rawUsage["cacheRead"] === null)
      ? null
      : fact.cacheRead;
    const cacheWriteVal = rawUsage && (rawUsage["cacheWrite"] === undefined || rawUsage["cacheWrite"] === null)
      ? null
      : fact.cacheWrite;

    rows.push({
      pi_session_id: sessionId,
      entry_id: fact.entryId,
      entry_timestamp: fact.entryTimestamp,
      kind: fact.kind,
      provider: fact.provider,
      model: fact.model,
      input_tokens: fact.input,
      output_tokens: fact.output,
      cache_read_tokens: cacheReadVal,
      cache_write_tokens: cacheWriteVal,
      cost_total: fact.costTotal,
      origin: fact.origin,
    });
  }

  const measured = measurePiUsageEntries(rows, window, filter);
  return {
    ...measured,
    source: PI_SESSION_LEDGER_SOURCE,
    warnings: [...warnings, ...measured.warnings],
  };
}

/** Reads `pi_usage_entries` from a private OpenRig instance's SQLite DB (read-only). */
export function readPiUsageEntriesFromSqlite(
  dbPath: string,
  filter: PiEntriesFilter = {},
): PiUsageEntryRow[] {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.seatSession !== undefined) {
      clauses.push("seat_session = ?");
      params.push(filter.seatSession);
    }
    if (filter.piSessionId !== undefined) {
      clauses.push("pi_session_id = ?");
      params.push(filter.piSessionId);
    }
    if (filter.occupantGeneration !== undefined) {
      clauses.push("occupant_generation = ?");
      params.push(filter.occupantGeneration);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    const sql =
      `SELECT pi_session_id, entry_id, entry_timestamp, kind, provider, model, `
      + `input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_total, `
      + `origin, seat_session, occupant_generation `
      + `FROM pi_usage_entries${where} ORDER BY entry_timestamp ASC, id ASC`;
    return db.prepare(sql).all(...params) as PiUsageEntryRow[];
  } finally {
    db.close();
  }
}

export type PiUsageLedgerConfig =
  | {
      readonly kind: "sqlite";
      readonly dbPath: string;
      readonly resolveSessionId?: (seat: TaskTokenSeatRef) => string | undefined;
      readonly readRows?: (dbPath: string, filter: PiEntriesFilter) => Promise<readonly PiUsageEntryRow[]> | readonly PiUsageEntryRow[];
    }
  | {
      readonly kind: "jsonl";
      readonly resolveRecordPath?: (seat: TaskTokenSeatRef) => Promise<string | null> | string | null;
      readonly readText?: (filePath: string) => Promise<string>;
      readonly readRecordText?: (seat: TaskTokenSeatRef) => Promise<string | null> | string | null;
      readonly resolveSessionId?: (seat: TaskTokenSeatRef) => string | undefined;
    };

export class PiUsageLedger implements TaskTokenLedger {
  private readonly config: PiUsageLedgerConfig;

  constructor(config: PiUsageLedgerConfig) {
    this.config = config;
  }

  async measure(seat: TaskTokenSeatRef, window: TaskTokenWindow): Promise<TaskTokenMeasurement> {
    parseTaskTokenWindow(window);
    const piSessionId = this.config.resolveSessionId?.(seat);

    if (this.config.kind === "sqlite") {
      const filter: PiEntriesFilter = {
        seatSession: seat.sessionName,
        ...(piSessionId !== undefined ? { piSessionId } : {}),
        ...(seat.occupantGeneration !== undefined ? { occupantGeneration: seat.occupantGeneration } : {}),
      };
      const readRows = this.config.readRows ?? ((p, f) => readPiUsageEntriesFromSqlite(p, f));
      let rows: readonly PiUsageEntryRow[];
      try {
        rows = await readRows(this.config.dbPath, filter);
      } catch (err) {
        const code = err instanceof Error ? err.message : String(err);
        return unmeasuredResult(PI_SQLITE_LEDGER_SOURCE, [`pi_db_read_failed:${code}`]);
      }
      return measurePiUsageEntries(rows, window, filter);
    }

    const jsonlFilter = piSessionId !== undefined ? { piSessionId } : {};
    if (this.config.readRecordText) {
      let text: string | null;
      try {
        text = await this.config.readRecordText(seat);
      } catch (err) {
        const code = err instanceof Error ? err.message : String(err);
        return unmeasuredResult(PI_SESSION_LEDGER_SOURCE, [`pi_read_failed:${code}`]);
      }
      if (text === null) {
        return unmeasuredResult(PI_SESSION_LEDGER_SOURCE, ["pi_missing_record"]);
      }
      return measurePiSessionJsonl(text, window, jsonlFilter);
    }

    const recordPath = this.config.resolveRecordPath ? await this.config.resolveRecordPath(seat) : null;
    if (!recordPath) {
      return unmeasuredResult(PI_SESSION_LEDGER_SOURCE, ["pi_missing_record_path"]);
    }
    const readText = this.config.readText ?? ((p) => readFile(p, "utf8"));
    let text: string;
    try {
      text = await readText(recordPath);
    } catch (err) {
      const code = err instanceof Error ? err.message : String(err);
      return unmeasuredResult(PI_SESSION_LEDGER_SOURCE, [`pi_read_failed:${code}`]);
    }
    return measurePiSessionJsonl(text, window, jsonlFilter);
  }
}
