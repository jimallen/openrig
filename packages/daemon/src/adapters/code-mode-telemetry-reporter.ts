// workspaces-vf4pb.2: best-effort fire-and-forget HTTP telemetry reporter for real
// `openrig_code_exec` invocations. Lives in adapters/ (zero I/O in domain).
// Authenticates with the seat's live OPENRIG_SEAT_CREDENTIAL (`X-OpenRig-Seat-Credential`);
// the daemon derives ownerSession, rigId, and runtime from that credential.
// Never throws and never delays tool execution past its short timeout.
import { randomUUID } from "node:crypto";
import { OPENRIG_CODE_EXEC_TOOL_NAME, type CodeModeExecResult } from "../domain/code-mode-exec/ports.js";
import { SEAT_CREDENTIAL_ENV, SEAT_CREDENTIAL_HEADER } from "../domain/seat-identity/seat-credential.js";

export interface CodeModeTelemetryContext {
  readonly daemonUrl: string | null;
  readonly rigId: string | null;
  readonly ownerSession: string | null;
  readonly runtime: string | null;
  readonly seatCredential: string | null;
}

export function codeModeTelemetryContextFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): CodeModeTelemetryContext {
  const clean = (value: string | undefined): string | null => {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  };
  const rawUrl = clean(env["OPENRIG_DAEMON_URL"]) ?? clean(env["OPENRIG_URL"]);
  const daemonUrl = rawUrl ? rawUrl.replace(/\/+$/, "") : null;
  return {
    daemonUrl,
    rigId: clean(env["OPENRIG_RIG"]),
    ownerSession: clean(env["OPENRIG_SESSION"]),
    runtime: clean(env["OPENRIG_RUNTIME"]),
    seatCredential: clean(env[SEAT_CREDENTIAL_ENV]),
  };
}

export interface ReportCodeModeExecInput {
  readonly result: CodeModeExecResult;
  readonly bridgeCalls?: number | undefined;
  readonly runtime?: string | null | undefined;
  readonly invocationId?: string | undefined;
}

export interface ReportCodeModeExecOpts {
  readonly context: CodeModeTelemetryContext;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly timeoutMs?: number | undefined;
}

const DEFAULT_REPORT_TIMEOUT_MS = 1_500;

/**
 * Posts one factual `openrig_code_exec` invocation record to `POST /api/graphs/code-exec`
 * authenticated with the seat's live credential header (`X-OpenRig-Seat-Credential`).
 * Returns true if the daemon returned 2xx, false otherwise; never throws.
 */
export async function reportCodeModeExecInvocation(
  input: ReportCodeModeExecInput,
  opts: ReportCodeModeExecOpts,
): Promise<boolean> {
  const { context } = opts;
  if (!context.daemonUrl || !context.seatCredential) return false;
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") return false;

  const bridgeCalls = Math.max(0, Math.trunc(input.bridgeCalls ?? input.result.bridgeCalls ?? 0));
  const payload = {
    invocationId: input.invocationId ?? randomUUID(),
    toolName: OPENRIG_CODE_EXEC_TOOL_NAME,
    ok: input.result.ok,
    errorCode: input.result.ok ? null : input.result.code,
    bridgeCalls,
    durationMs: Math.max(0, Math.trunc(input.result.durationMs)),
  };
  const headers: Record<string, string> = {
    "content-type": "application/json",
    [SEAT_CREDENTIAL_HEADER]: context.seatCredential,
  };

  try {
    const res = await fetchFn(`${context.daemonUrl}/api/graphs/code-exec`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_REPORT_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}
