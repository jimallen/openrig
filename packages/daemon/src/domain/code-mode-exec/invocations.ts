// workspaces-vf4pb.2: pure domain model, port, and strict input parser for real
// `openrig_code_exec` invocation records — counted separately from `sessions.code_mode`.
// Zero I/O, zero node:* imports, zero ambient clock reads.
import { instantOf, timeTextOf, type TimeText } from "../time-values.js";
import { CODE_MODE_LIMITS } from "./policy.js";

export const OPENRIG_CODE_EXEC_TOOL_NAME = "openrig_code_exec";

/** Closed domain set of structured error codes accepted on failed `openrig_code_exec` telemetry records. */
export const CODE_MODE_EXEC_ERROR_CODES = [
  "ast_guard_blocked",
  "invalid_workspace",
  "permission_model_inactive",
  "timeout",
  "runtime_error",
  "worker_failed",
] as const;

export type CodeModeExecErrorCode = (typeof CODE_MODE_EXEC_ERROR_CODES)[number];

const ALLOWED_ERROR_CODES: ReadonlySet<string> = new Set(CODE_MODE_EXEC_ERROR_CODES);

/** Domain-sized upper bounds for numeric telemetry fields (derived from CODE_MODE_LIMITS). */
export const CODE_MODE_EXEC_MAX_BRIDGE_CALLS: number = CODE_MODE_LIMITS.maxBridgeCalls;
export const CODE_MODE_EXEC_MAX_DURATION_MS: number = CODE_MODE_LIMITS.maxTimeoutMs * 2;

/** Runtimes whose Code Mode surface exposes `openrig_code_exec` (MCP for Agy, Pi extension for Pi). */
export const OPENRIG_CODE_EXEC_RUNTIMES: readonly string[] = ["pi", "agy"];

export function usesOpenRigCodeExec(runtime: string | null | undefined): boolean {
  if (typeof runtime !== "string") return false;
  return OPENRIG_CODE_EXEC_RUNTIMES.includes(runtime);
}

/** Runtime whose Code Mode surface uses Codex's native `exec` cells (`--enable code_mode_host`, vf4pb.4). */
export function usesNativeCodexCodeMode(runtime: string | null | undefined): boolean {
  return runtime === "codex";
}

/** Runtime whose Code Mode surface is Claude Code's native `REPL` tool (workspaces-vf4pb.5). */
export function usesNativeClaudeCodeMode(runtime: string | null | undefined): boolean {
  return runtime === "claude-code";
}

/** Runtimes whose Code Mode invocation activity is factually measured (either `openrig_code_exec` or native Codex `exec`). */
export function isMeasuredCodeModeRuntime(runtime: string | null | undefined): boolean {
  return usesOpenRigCodeExec(runtime) || usesNativeCodexCodeMode(runtime);
}

/** Max body bytes accepted by `POST /api/graphs/code-exec`. */
export const CODE_MODE_EXEC_BODY_MAX_BYTES: number = 64 * 1024;

const MAX_ID_CHARS = 128;
const MAX_LABEL_CHARS = 160;
const STRICT_ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;

export interface AuthenticatedCodeModeSeat {
  readonly ownerSession: string;
  readonly rigId: string | null;
  readonly runtime: string | null;
}

export interface StoredCodeModeExecInvocation {
  readonly invocationId: string;
  readonly rigId: string | null;
  readonly ownerSession: string | null;
  readonly runtime: string | null;
  readonly toolName: string;
  readonly ok: boolean;
  readonly errorCode: CodeModeExecErrorCode | null;
  readonly bridgeCalls: number;
  readonly durationMs: number;
  readonly createdAt: TimeText;
}

export interface CodeModeExecStore {
  recordInvocation(invocation: StoredCodeModeExecInvocation): "inserted" | "duplicate";
  listInvocations(): StoredCodeModeExecInvocation[];
}

export class InMemoryCodeModeExecStore implements CodeModeExecStore {
  private readonly rows: Map<string, StoredCodeModeExecInvocation> = new Map();

  recordInvocation(invocation: StoredCodeModeExecInvocation): "inserted" | "duplicate" {
    if (this.rows.has(invocation.invocationId)) return "duplicate";
    this.rows.set(invocation.invocationId, invocation);
    return "inserted";
  }

  listInvocations(): StoredCodeModeExecInvocation[] {
    return [...this.rows.values()];
  }
}

export class CodeModeExecInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CodeModeExecInputError";
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalBoundedText(raw: unknown, field: string, maxChars: number): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new CodeModeExecInputError(`${field} must be a string or null`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > maxChars) {
    throw new CodeModeExecInputError(`${field} exceeds ${String(maxChars)} characters`);
  }
  return trimmed;
}

function optionalBoundedNonNegativeInt(raw: unknown, field: string, fallback: number, max: number): number {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
    throw new CodeModeExecInputError(`${field} must be a non-negative integer`);
  }
  if (raw > max) {
    throw new CodeModeExecInputError(`${field} exceeds maximum allowed value (${String(max)})`);
  }
  return raw;
}

function isCodeModeExecErrorCode(value: string): value is CodeModeExecErrorCode {
  return ALLOWED_ERROR_CODES.has(value);
}

function parseOptionalErrorCode(raw: unknown, ok: boolean): CodeModeExecErrorCode | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new CodeModeExecInputError("errorCode must be a string or null");
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (ok) {
    throw new CodeModeExecInputError("errorCode must be null when ok is true");
  }
  if (!isCodeModeExecErrorCode(trimmed)) {
    throw new CodeModeExecInputError(
      `unsupported errorCode — expected one of: ${CODE_MODE_EXEC_ERROR_CODES.join(", ")}`,
    );
  }
  return trimmed;
}

function parseStrictIso(raw: string, field: string): TimeText {
  const m = STRICT_ISO_TIMESTAMP_RE.exec(raw);
  const tz = m?.[8];
  if (!m || tz === undefined) {
    throw new CodeModeExecInputError(`${field} must be an ISO-8601 timestamp with explicit timezone`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const fracRaw = m[7] ?? "";
  const offsetSign = m[9] === "-" ? -1 : 1;
  const offHour = m[10] !== undefined ? Number(m[10]) : 0;
  const offMinute = m[11] !== undefined ? Number(m[11]) : 0;
  if (
    month < 1 || month > 12 || day < 1 || day > 31 ||
    hour > 23 || minute > 59 || second > 59 ||
    (tz !== "Z" && (offHour > 23 || offMinute > 59))
  ) {
    throw new CodeModeExecInputError(`${field} has an out-of-range calendar or time component`);
  }
  const ms = fracRaw.length > 0 ? Number(fracRaw.slice(0, 3).padEnd(3, "0")) : 0;
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms));
  if (
    !Number.isFinite(check.getTime()) ||
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    throw new CodeModeExecInputError(`${field} calendar date does not exist`);
  }
  const offsetMs = tz === "Z" ? 0 : offsetSign * (offHour * 60 + offMinute) * 60_000;
  const normalized = new Date(check.getTime() - offsetMs);
  if (!Number.isFinite(normalized.getTime())) {
    throw new CodeModeExecInputError(`${field} timestamp is out of range`);
  }
  return timeTextOf(instantOf(normalized));
}

export function parseCodeModeExecInvocationInput(
  raw: unknown,
  opts: {
    readonly nowIso: string;
    readonly authenticated: AuthenticatedCodeModeSeat;
    readonly mintId: () => string;
  },
): StoredCodeModeExecInvocation {
  if (!isPlainRecord(raw)) {
    throw new CodeModeExecInputError("Request body must be a JSON object");
  }
  const providedId = optionalBoundedText(raw["invocationId"], "invocationId", MAX_ID_CHARS);
  const invocationId = providedId ?? opts.mintId();
  if (invocationId.trim().length === 0 || invocationId.length > MAX_ID_CHARS) {
    throw new CodeModeExecInputError(`invocationId must be a non-empty string up to ${String(MAX_ID_CHARS)} characters`);
  }
  // review-262 F1: seat identity (ownerSession, rigId, runtime) is derived exclusively from the verified seat credential.
  const ownerSession = opts.authenticated.ownerSession;
  const rigId = opts.authenticated.rigId;
  const runtime = opts.authenticated.runtime;
  const toolName = optionalBoundedText(raw["toolName"], "toolName", MAX_LABEL_CHARS) ?? OPENRIG_CODE_EXEC_TOOL_NAME;
  if (toolName !== OPENRIG_CODE_EXEC_TOOL_NAME) {
    throw new CodeModeExecInputError(`unsupported toolName "${toolName}" — expected "${OPENRIG_CODE_EXEC_TOOL_NAME}"`);
  }
  if (typeof raw["ok"] !== "boolean") {
    throw new CodeModeExecInputError("ok must be a boolean");
  }
  const ok = raw["ok"];
  const errorCode = parseOptionalErrorCode(raw["errorCode"], ok);
  const bridgeCalls = optionalBoundedNonNegativeInt(raw["bridgeCalls"], "bridgeCalls", 0, CODE_MODE_EXEC_MAX_BRIDGE_CALLS);
  const durationMs = optionalBoundedNonNegativeInt(raw["durationMs"], "durationMs", 0, CODE_MODE_EXEC_MAX_DURATION_MS);
  const createdAtRaw = raw["createdAt"];
  let createdAt: TimeText;
  if (createdAtRaw === undefined || createdAtRaw === null) {
    createdAt = parseStrictIso(opts.nowIso, "nowIso");
  } else if (typeof createdAtRaw === "string") {
    createdAt = parseStrictIso(createdAtRaw, "createdAt");
  } else {
    throw new CodeModeExecInputError("createdAt must be an ISO-8601 string");
  }
  return {
    invocationId,
    rigId,
    ownerSession,
    runtime,
    toolName,
    ok,
    errorCode,
    bridgeCalls,
    durationMs,
    createdAt,
  };
}
