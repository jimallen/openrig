// workspaces-vf4pb.2: pure domain model, port, and rollout line parser for native Codex
// Code Mode `exec` cells (`--enable code_mode_host`). Zero I/O, zero ambient clock reads.
import { instantOf, timeTextOf, type TimeText } from "../time-values.js";

/** Native Codex Code Mode tool name (`custom_tool_call` / `function_call` with `name === "exec"`). */
export const NATIVE_CODEX_EXEC_TOOL_NAME = "exec";

/**
 * One factual native Codex Code Mode `exec` cell parsed from a Codex rollout JSONL. `nestedCalls` and `batched` count only
 * real `tools.*(` calls in the cell's code (comments, string literals and template text excluded, review-282 F1); both are
 * `null` when the cell's code could not be lexed: the cell still counts once, its nested calls are unknown, never guessed.
 */
export interface NativeCodexExecCell {
  readonly callId: string;
  readonly rigId: string | null;
  readonly ownerSession: string;
  readonly batched: boolean | null;
  readonly nestedCalls: number | null;
  readonly createdAt: TimeText;
}

/**
 * How much of a Codex seat's current rollout was read (review-282 F2): `complete` (the whole file), `truncated` (only the
 * bounded tail; `coveredSince` is the earliest record timestamp in what was read), `unreadable` (refused or failed) or
 * `missing` (no rollout path, or no file there).
 */
export type CodexRolloutCoverageStatus = "complete" | "truncated" | "unreadable" | "missing";

export interface CodexRolloutCoverage {
  readonly rigId: string | null;
  readonly ownerSession: string;
  readonly status: CodexRolloutCoverageStatus;
  readonly coveredSince: TimeText | null;
}

/**
 * One read of every live Codex seat's native `exec` cells, with how completely each seat's rollout was read. `enumeration` is
 * `unreadable` when the live Codex seats could not be listed at all (review-282b F2): no row then means no evidence, never zero.
 */
export interface NativeCodexExecRead {
  readonly cells: readonly NativeCodexExecCell[];
  readonly coverage: readonly CodexRolloutCoverage[];
  readonly enumeration: "complete" | "unreadable";
}

/** Outbound port reading native Codex `exec` cells for live Codex seats. */
export interface CodexNativeExecReader {
  readNativeExec(): NativeCodexExecRead;
}

export const EMPTY_CODEX_NATIVE_EXEC_READER: CodexNativeExecReader = {
  readNativeExec: () => ({ cells: [], coverage: [], enumeration: "complete" }),
};

/**
 * Whether a seat's rollout read covers activity since `sinceIso`: a complete read does; a truncated read does only when its
 * earliest read record is at or before `sinceIso`; an unbounded window (`null`), an unreadable or a missing rollout does not.
 */
export function rolloutCoversWindow(coverage: Pick<CodexRolloutCoverage, "status" | "coveredSince">, sinceIso: string | null): boolean {
  if (coverage.status === "complete") return true;
  if (coverage.status !== "truncated" || sinceIso === null || coverage.coveredSince === null) return false;
  const since = Date.parse(sinceIso);
  const covered = Date.parse(coverage.coveredSince);
  return Number.isFinite(since) && Number.isFinite(covered) && covered <= since;
}

/** The earliest record timestamp among rollout JSONL lines (what a truncated tail read still covers), or `null`. */
export function earliestRolloutRecordTime(lines: readonly string[]): TimeText | null {
  let earliest: number | null = null;
  for (const line of lines) {
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const raw = toPlainRecord(parsed)?.["timestamp"];
    if (typeof raw !== "string") continue;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms) && (earliest === null || ms < earliest)) earliest = ms;
  }
  return earliest === null ? null : timeTextOf(instantOf(new Date(earliest)));
}


function toPlainRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return Object.fromEntries(Object.entries(value));
}

/**
 * What a cell's syntax tree says about its real Code Mode work (review-282c, Jim: "Real JS parser"): `toolCalls` is the number of
 * calls whose callee is a member of the identifier `tools` (`tools.x(...)`, `tools["x"](...)`), `promiseBatchCalls` the number of
 * `Promise.all(...)` / `Promise.allSettled(...)` calls. Read from the tree, never from text: strings, comments, template text and
 * regular expression literals hold no calls.
 */
export interface CodexExecScriptFacts {
  readonly toolCalls: number;
  readonly promiseBatchCalls: number;
}

/** Outbound port: parse one cell's code; `null` when it does not parse (any syntax diagnostic). */
export interface CodexExecScriptAnalyzer {
  analyze(script: string): CodexExecScriptFacts | null;
}

/**
 * The counting rule: a parsed cell's nested calls are its tools calls, and it is batched when it makes more than one or a real
 * Promise.all / allSettled call; a cell that does not parse counts once with both unknown (`null`), never a guess.
 */
export function codexExecCellCounts(facts: CodexExecScriptFacts | null): { readonly nestedCalls: number | null; readonly batched: boolean | null } {
  if (facts === null) return { nestedCalls: null, batched: null };
  return { nestedCalls: facts.toolCalls, batched: facts.toolCalls > 1 || facts.promiseBatchCalls > 0 };
}

function extractCodexExecScript(payload: Record<string, unknown>, kind: string): string {
  if (kind === "custom_tool_call") {
    return typeof payload["input"] === "string" ? payload["input"] : "";
  }
  const rawArgs = payload["arguments"];
  if (typeof rawArgs !== "string") return "";
  try {
    const parsed: unknown = JSON.parse(rawArgs);
    const obj = toPlainRecord(parsed);
    if (obj) {
      if (typeof obj["code"] === "string") return obj["code"];
      if (typeof obj["input"] === "string") return obj["input"];
    }
  } catch {
    // Raw non-JSON script argument fallback.
  }
  return rawArgs;
}

/**
 * Pure parser for one Codex rollout JSONL line into a factual native Codex `exec` cell,
 * or `null` for non-exec items, outputs, events, or malformed/truncated lines.
 */
export function parseCodexRolloutExecCellLine(
  line: string,
  meta: { readonly rigId: string | null; readonly ownerSession: string },
  analyzer: CodexExecScriptAnalyzer,
): NativeCodexExecCell | null {
  if (line.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  const record = toPlainRecord(parsed);
  if (record?.["type"] !== "response_item") return null;
  const payload = toPlainRecord(record["payload"]);
  if (!payload) return null;
  const kind = payload["type"];
  if (kind !== "custom_tool_call" && kind !== "function_call") return null;
  if (payload["name"] !== NATIVE_CODEX_EXEC_TOOL_NAME) return null;
  const callId = payload["call_id"];
  if (typeof callId !== "string" || callId.length === 0) return null;
  const rawTimestamp = record["timestamp"];
  if (typeof rawTimestamp !== "string" || rawTimestamp.length === 0) return null;
  const ms = Date.parse(rawTimestamp);
  if (!Number.isFinite(ms)) return null;

  const script = extractCodexExecScript(payload, kind);
  const { nestedCalls, batched } = script.length === 0
    ? { nestedCalls: 0, batched: false }
    : codexExecCellCounts(analyzer.analyze(script));
  return {
    callId,
    rigId: meta.rigId,
    ownerSession: meta.ownerSession,
    batched,
    nestedCalls,
    createdAt: timeTextOf(instantOf(new Date(ms))),
  };
}

/**
 * Parse a sequence of Codex rollout JSONL lines into deduplicated native Codex `exec` cells.
 * Duplicate `callId` entries keep their first occurrence; invalid/non-exec lines are ignored.
 */
export function parseCodexRolloutExecCells(
  lines: readonly string[],
  meta: { readonly rigId: string | null; readonly ownerSession: string },
  analyzer: CodexExecScriptAnalyzer,
): NativeCodexExecCell[] {
  const seen: Set<string> = new Set();
  const cells: NativeCodexExecCell[] = [];
  for (const line of lines) {
    const cell = parseCodexRolloutExecCellLine(line, meta, analyzer);
    if (!cell || seen.has(cell.callId)) continue;
    seen.add(cell.callId);
    cells.push(cell);
  }
  return cells;
}
