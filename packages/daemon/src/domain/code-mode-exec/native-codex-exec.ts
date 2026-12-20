// workspaces-vf4pb.2: pure domain model, port, and rollout line parser for native Codex
// Code Mode `exec` cells (`--enable code_mode_host`). Zero I/O, zero ambient clock reads.
import { instantOf, timeTextOf, type TimeText } from "../time-values.js";

/** Native Codex Code Mode tool name (`custom_tool_call` / `function_call` with `name === "exec"`). */
export const NATIVE_CODEX_EXEC_TOOL_NAME = "exec";

/** One factual native Codex Code Mode `exec` cell parsed from a Codex rollout JSONL. */
export interface NativeCodexExecCell {
  readonly callId: string;
  readonly rigId: string | null;
  readonly ownerSession: string;
  readonly batched: boolean;
  readonly nestedCalls: number;
  readonly createdAt: TimeText;
}

/** Outbound port reading native Codex `exec` cells for live Codex seats. */
export interface CodexNativeExecReader {
  listNativeExecCells(): readonly NativeCodexExecCell[];
}

export const EMPTY_CODEX_NATIVE_EXEC_READER: CodexNativeExecReader = {
  listNativeExecCells: () => [],
};

const NESTED_TOOL_CALL_RE = /\btools\.[A-Za-z_][A-Za-z0-9_]*\s*\(/g;
const PROMISE_BATCH_RE = /\bPromise\.all(?:Settled)?\s*\(/;

function toPlainRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return Object.fromEntries(Object.entries(value));
}

/** Count nested `tools.<fn>(` invocations inside a native Codex `exec` cell body. */
export function countCodexExecNestedToolCalls(script: string): number {
  if (script.length === 0) return 0;
  let count = 0;
  NESTED_TOOL_CALL_RE.lastIndex = 0;
  while (NESTED_TOOL_CALL_RE.exec(script) !== null) {
    count += 1;
  }
  return count;
}

/** Classify a native Codex `exec` cell as batched (>1 nested tool calls or `Promise.all`/`Promise.allSettled`) vs single. */
export function isBatchedCodexExecScript(script: string, nestedCalls: number): boolean {
  return nestedCalls > 1 || PROMISE_BATCH_RE.test(script);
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
  const nestedCalls = countCodexExecNestedToolCalls(script);
  const batched = isBatchedCodexExecScript(script, nestedCalls);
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
): NativeCodexExecCell[] {
  const seen: Set<string> = new Set();
  const cells: NativeCodexExecCell[] = [];
  for (const line of lines) {
    const cell = parseCodexRolloutExecCellLine(line, meta);
    if (!cell || seen.has(cell.callId)) continue;
    seen.add(cell.callId);
    cells.push(cell);
  }
  return cells;
}
