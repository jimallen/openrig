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

const NESTED_TOOL_CALL_RE = /\btools\.[A-Za-z_][A-Za-z0-9_]*\s*\(/g;
const PROMISE_BATCH_RE = /\bPromise\.all(?:Settled)?\s*\(/;

function toPlainRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return Object.fromEntries(Object.entries(value));
}

/** Reserved words: a `/` after one always starts a regular expression literal. */
const REGEX_AFTER_RESERVED_WORDS: ReadonlySet<string> = new Set([
  "return", "typeof", "instanceof", "in", "new", "delete", "void", "throw", "case", "do", "else",
]);

/** Contextual words that are a keyword in one place and a name in another: a `/` after one cannot be placed without a parser. */
const CONTEXTUAL_WORDS: ReadonlySet<string> = new Set(["of", "yield", "await", "let", "async", "static", "get", "set"]);

const IDENT_START_RE = /[A-Za-z_$]/;
const IDENT_PART_RE = /[A-Za-z0-9_$]/;
const NUMBER_PART_RE = /[0-9A-Za-z_.]/;
const DIGIT_RE = /[0-9]/;
const WHITESPACE_RE = /\s/;
const BACKTICK = "`";
/** Text that could be a call or a batch if it were code: a cell holding it next to an ambiguous `/` cannot be counted. */
const COUNTABLE_TEXT_RE = /\btools\.|\bPromise\.all/;

/** Text kept in place of a lexed-out span: spaces, newlines kept. */
function blankOut(text: string): string {
  return text.replace(/[^\n]/g, " ");
}

/**
 * What precedes a `/` (review-282b F1): after a value (a name, number, literal, `]`) it divides; after an operator, an opening
 * bracket, a reserved word or the start it opens a regular expression literal; after `)`, `}`, `++`/`--` or a contextual word it
 * could be either, and only a parser could tell.
 */
type SlashContext = "value" | "operator" | "ambiguous";

/** The lexed executable text of a cell, and whether it holds a `/` whose meaning the lexer could not decide. */
export interface LexedCodexExecScript {
  readonly code: string;
  readonly ambiguousSlash: boolean;
}

/**
 * Lex a JavaScript cell (review-282 F1, review-282b F1): comments, string literals, template-literal text and regular expression
 * literals are blanked to spaces, while template `${...}` expressions stay in (lexed in turn). A `/` is decided as division or
 * regex only where the grammar fixes it; an undecidable one is lexed as division and flagged `ambiguousSlash`. Returns `null`
 * when the text cannot be lexed (an unterminated string, comment, template or regex, or unbalanced braces).
 */
export function lexCodexExecScript(script: string): LexedCodexExecScript | null {
  const n = script.length;
  let out = "";
  let i = 0;
  let prev: SlashContext = "operator";
  let ambiguousSlash = false;
  // One entry per open "{": true when it opened a template "${" whose "}" resumes the template text.
  const braces: boolean[] = [];

  // From just after a backtick or a template "}", blank template text; stop after the closing backtick ("end") or "${" ("expr").
  const templateText = (): "end" | "expr" | null => {
    while (i < n) {
      const c = script.charAt(i);
      if (c === "\\") {
        out += "  ";
        i += 2;
      } else if (c === BACKTICK) {
        out += " ";
        i += 1;
        return "end";
      } else if (c === "$" && script.charAt(i + 1) === "{") {
        out += "  ";
        i += 2;
        return "expr";
      } else {
        out += c === "\n" ? "\n" : " ";
        i += 1;
      }
    }
    return null;
  };
  const enterTemplateText = (): boolean => {
    const stop = templateText();
    if (stop === null) return false;
    if (stop === "expr") braces.push(true);
    prev = stop === "end" ? "value" : "operator";
    return true;
  };

  while (i < n) {
    const c = script.charAt(i);
    const next = script.charAt(i + 1);
    if (c === "/" && next === "/") {
      const end = script.indexOf("\n", i);
      const stop = end === -1 ? n : end;
      out += blankOut(script.slice(i, stop));
      i = stop;
    } else if (c === "/" && next === "*") {
      const end = script.indexOf("*/", i + 2);
      if (end === -1) return null;
      out += blankOut(script.slice(i, end + 2));
      i = end + 2;
    } else if (c === "/" && prev === "operator") {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < n && !closed) {
        const r = script.charAt(j);
        if (r === "\n") return null;
        if (r === "\\") {
          j += 2;
          continue;
        }
        if (r === "[") inClass = true;
        else if (r === "]") inClass = false;
        else if (r === "/" && !inClass) closed = true;
        j += 1;
      }
      if (!closed) return null;
      while (j < n && IDENT_PART_RE.test(script.charAt(j))) j += 1;
      out += blankOut(script.slice(i, j));
      i = j;
      prev = "value";
    } else if (c === "/") {
      // After a value this divides; after an ambiguous token it may be a regex the lexer cannot see: keep it as code and say so.
      if (prev === "ambiguous") ambiguousSlash = true;
      out += c;
      i += 1;
      prev = "operator";
    } else if (c === "'" || c === "\"") {
      let j = i + 1;
      let closed = false;
      while (j < n && !closed) {
        const s = script.charAt(j);
        if (s === "\\") {
          j += 2;
          continue;
        }
        if (s === "\n") return null;
        if (s === c) closed = true;
        j += 1;
      }
      if (!closed) return null;
      out += blankOut(script.slice(i, j));
      i = j;
      prev = "value";
    } else if (c === BACKTICK) {
      out += " ";
      i += 1;
      if (!enterTemplateText()) return null;
    } else if (c === "{") {
      braces.push(false);
      out += c;
      i += 1;
      prev = "operator";
    } else if (c === "}") {
      if (braces.length === 0) return null;
      const resumesTemplate = braces.pop() === true;
      i += 1;
      if (resumesTemplate) {
        out += " ";
        if (!enterTemplateText()) return null;
      } else {
        out += c;
        prev = "ambiguous";
      }
    } else if (IDENT_START_RE.test(c)) {
      let j = i + 1;
      while (j < n && IDENT_PART_RE.test(script.charAt(j))) j += 1;
      const word = script.slice(i, j);
      out += word;
      i = j;
      prev = REGEX_AFTER_RESERVED_WORDS.has(word) ? "operator" : CONTEXTUAL_WORDS.has(word) ? "ambiguous" : "value";
    } else if (DIGIT_RE.test(c)) {
      let j = i + 1;
      while (j < n && NUMBER_PART_RE.test(script.charAt(j))) j += 1;
      out += script.slice(i, j);
      i = j;
      prev = "value";
    } else if ((c === "+" || c === "-") && next === c) {
      out += c + next;
      i += 2;
      prev = "ambiguous";
    } else {
      out += c;
      i += 1;
      if (c === "]") prev = "value";
      else if (c === ")") prev = "ambiguous";
      else if (!WHITESPACE_RE.test(c)) prev = "operator";
    }
  }
  return braces.length > 0 ? null : { code: out, ambiguousSlash };
}

/** The executable text of a cell (see `lexCodexExecScript`), or `null` when it cannot be lexed. */
export function executableCodeOfScript(script: string): string | null {
  return lexCodexExecScript(script)?.code ?? null;
}

/** The executable code to count in, or `null` (unknown) when the cell cannot be lexed or holds an undecidable `/` beside countable text. */
function countableCode(script: string): string | null {
  const lexed = lexCodexExecScript(script);
  if (lexed === null) return null;
  if (lexed.ambiguousSlash && COUNTABLE_TEXT_RE.test(script)) return null;
  return lexed.code;
}

/**
 * Count nested `tools.<fn>(` calls in a cell's executable code; `null` (unknown) when the cell cannot be lexed, or holds a `/` the
 * lexer cannot place beside any `tools.` or `Promise.all` text (review-282b F1).
 */
export function countCodexExecNestedToolCalls(script: string): number | null {
  if (script.length === 0) return 0;
  const code = countableCode(script);
  if (code === null) return null;
  let count = 0;
  NESTED_TOOL_CALL_RE.lastIndex = 0;
  while (NESTED_TOOL_CALL_RE.exec(code) !== null) {
    count += 1;
  }
  return count;
}

/**
 * Classify a native Codex `exec` cell as batched (>1 nested tool calls, or a real `Promise.all`/`Promise.allSettled` call in
 * its executable code) vs single; `null` when its nested calls are unknown.
 */
export function isBatchedCodexExecScript(script: string, nestedCalls: number | null): boolean | null {
  if (nestedCalls === null) return null;
  if (nestedCalls > 1) return true;
  const code = countableCode(script);
  if (code === null) return null;
  return PROMISE_BATCH_RE.test(code);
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
