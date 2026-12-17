/**
 * workspaces-cmkn: a refusal the daemon explains. Its three-part error body (the peer-trust gate's 403 since workspaces-06u5: `error`,
 * `message`, `what_failed`, `why_it_matters`, `what_to_do`) names the next step in `what_to_do`, and `--json` prints
 * that body as it came. Human output printed only `error` ("unauthorized"), which says nothing of what to do; this is
 * the line a human-output refusal adds below its own. Keyed on the field, not on the status or the route, so any
 * refusal that carries one gets it.
 */

/** Human explanation for a seat credential withheld across an origin-changing redirect (workspaces-clkz). */
export const WITHHELD_CROSS_ORIGIN_SENTENCE = "The credential was not sent after a redirect to a different origin.";

/** All shared refusal explanation lines (`what to do:` and transport credential withholding), each at most once. */
export function refusalHintLines(body: unknown): string[] {
  const payload = decodeRefusalPayload(body);
  if (typeof payload !== "object" || payload === null) return [];
  const lines: string[] = [];
  const todo: unknown = Reflect.get(payload, "what_to_do");
  if (typeof todo === "string" && todo.trim() !== "") {
    lines.push(`what to do: ${todo.trim()}`);
  }
  if (Reflect.get(payload, "withheld_reason") === "cross-origin-redirect") {
    lines.push(WITHHELD_CROSS_ORIGIN_SENTENCE);
  }
  return lines;
}

/** The first refusal guidance line (`what to do:` or credential-withholding explanation); otherwise null. */
export function refusalHintLine(body: unknown): string | null {
  return refusalHintLines(body)[0] ?? null;
}

/** Strips a leading `what to do:` label while keeping any other guidance sentence (such as credential withholding) intact. */
export function stripRefusalHintPrefix(hint: string): string {
  return hint.replace(/^what to do:\s*/, "");
}

/** Prints the body's refusal guidance lines to stderr once, under the refusal the caller already printed; nothing when it has none. */
export function printRefusalHint(
  body: unknown,
  writeErr: (line: string) => void = (line) => { console.error(line); },
): void {
  for (const line of refusalHintLines(body)) writeErr(line);
}

/** The shared JSON-mode refusal contract; other response fields may accompany it. */
export interface JsonRefusalDocument {
  ok: false;
  error: string;
  what_to_do?: string;
  withheld_reason?: string;
  [key: string]: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimmedField(body: unknown, key: string): string | null {
  if (!isRecord(body)) return null;
  const value = body[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** Format a daemon refusal for human stderr, preserving what_failed, message, and error. */
export function formatHumanRefusal(body: unknown, status: number): string {
  const whatFailed = trimmedField(body, "what_failed");
  const message = trimmedField(body, "message");
  const error = trimmedField(body, "error");
  const detail = whatFailed ?? message;
  if (detail !== null && error !== null && !detail.includes(error)) {
    return `Daemon refused the request (HTTP ${String(status)}, ${error}): ${detail}`;
  }
  if (detail !== null) {
    return `Daemon refused the request (HTTP ${String(status)}): ${detail}`;
  }
  if (error !== null) {
    return `Daemon refused the request (HTTP ${String(status)}): ${error}`;
  }
  return `Daemon refused the request (HTTP ${String(status)}).`;
}

/** Classification of a daemon HTTP response for CLI command adapters (workspaces-g2ss.1). */
export type DaemonResponseClass =
  | { kind: "ok"; status: number }
  | { kind: "guided_redirect"; status: number; hint: string }
  | { kind: "client_error"; status: number; hint: string | null }
  | { kind: "server_error"; status: number; hint: string | null };

export function decodeRefusalPayload(data: unknown): unknown {
  if (typeof data !== "string") return data;
  const trimmed = data.trim();
  if (!trimmed.startsWith("{")) return data;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed;
  } catch {
    return data;
  }
}

/**
 * The ONE shared CLI response classifier (workspaces-g2ss.1):
 * - HTTP 300..399 carrying a non-empty `what_to_do` -> `guided_redirect` (always a refusal, never success).
 * - HTTP 500+ -> `server_error`.
 * - HTTP 400..499 -> `client_error`.
 * - Otherwise -> `ok`.
 */
export function classifyDaemonResponse(response: { status: number; data: unknown }): DaemonResponseClass {
  const payload = decodeRefusalPayload(response.data);
  const hint = refusalHintLine(payload);
  if (response.status >= 300 && response.status < 400 && hint !== null) {
    return { kind: "guided_redirect", status: response.status, hint };
  }
  if (response.status >= 500) {
    return { kind: "server_error", status: response.status, hint };
  }
  if (response.status >= 400) {
    return { kind: "client_error", status: response.status, hint };
  }
  return { kind: "ok", status: response.status };
}

/** True when the daemon response is a guided HTTP 3xx refusal. */
export function isGuidedRedirect(response: { status: number; data: unknown }): boolean {
  return classifyDaemonResponse(response).kind === "guided_redirect";
}

/** True when the daemon response is a refusal or error (guided 3xx, 4xx, or 5xx). */
export function isDaemonResponseError(response: { status: number; data: unknown }): boolean {
  return classifyDaemonResponse(response).kind !== "ok";
}

/** True when the daemon response is not a guided 3xx, 4xx, or 5xx error. */
export function isDaemonResponseOk(response: { status: number; data: unknown }): boolean {
  return classifyDaemonResponse(response).kind === "ok";
}

/** True when the daemon response is a 5xx server error. */
export function isDaemonServerError(response: { status: number; data: unknown }): boolean {
  return classifyDaemonResponse(response).kind === "server_error";
}

/** True when an HTTP status code is outside 2xx (used for non-2xx refusal checks). */
export function isNonSuccessStatus(status: number): boolean {
  return status < 200 || status >= 300;
}

/** A guided response stops regardless of status; transport withholding remains a refusal on error responses. */
export function isDaemonRefusal(response: { status: number; data: unknown }): boolean {
  const payload = decodeRefusalPayload(response.data);
  if (typeof payload === "object" && payload !== null) {
    const todo: unknown = Reflect.get(payload, "what_to_do");
    if (typeof todo === "string" && todo.trim() !== "") return true;
  }
  return (response.status < 200 || response.status >= 300) && refusalHintLines(payload).length > 0;
}

/** A guided successful HTTP response is a refusal, never a result document. */
export function isGuidedSuccess(response: { status: number; data: unknown }): boolean {
  return response.status >= 200 && response.status < 300 && isDaemonRefusal(response);
}

/** 43k2.54: a send the daemon accepted but cannot confirm (HTTP 2xx whose body says `ok: false`: `delivery_outcome_unknown`,
 *  `waiting_on_person`). Never success: the text may have landed, so the caller reports it unconfirmed and never resends.
 *  A retained answer is its own outcome, handled before this. */
export function isUnconfirmedAcceptance(response: { status: number; data: unknown }): boolean {
  if (response.status < 200 || response.status >= 300) return false;
  const payload = decodeRefusalPayload(response.data);
  return typeof payload === "object" && payload !== null && Reflect.get(payload, "ok") === false && Reflect.get(payload, "outcome") !== "retained";
}

/** A refusal already explained at the shared spec-resolution boundary. */
export class DaemonRefusalError extends Error {}

/** Standard CLI exit code for a classified daemon response: 0 on ok, 2 on 5xx, 1 on guided 3xx or 4xx. */
export function daemonResponseExitCode(response: { status: number; data: unknown }): 0 | 1 | 2 {
  const kind = classifyDaemonResponse(response).kind;
  if (kind === "ok") return 0;
  return kind === "server_error" ? 2 : 1;
}

/** Report a guided HTTP 3xx refusal (JSON or human stderr) and set exitCode=1; returns true when handled. */
export function reportGuidedRedirect(
  response: { status: number; data: unknown },
  json: boolean,
  partial?: Record<string, unknown>,
): boolean {
  if (classifyDaemonResponse(response).kind !== "guided_redirect") return false;
  const payload = decodeRefusalPayload(response.data);
  if (json) return printJsonRefusal(payload, partial);
  console.error(formatHumanRefusal(payload, response.status));
  printRefusalHint(payload);
  process.exitCode = 1;
  return true;
}

/** Narrows an unknown value to a plain object record without type assertions. */
export function asPlainRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return Object.fromEntries(Object.entries(value));
}

/** Extract a guided refusal body from a CLI subprocess's stdout JSON or stderr `what to do:` line. */
export function parseSubprocessGuidedRefusal(stdout: string, stderr: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (refusalHintLine(parsed) !== null) {
      const rec = asPlainRecord(parsed);
      if (rec !== null) return rec;
    }
  } catch { /* non-JSON stdout */ }
  const match = /^what to do:\s*(.+)$/m.exec(stderr);
  if (match?.[1]?.trim()) {
    const firstLine = stderr.split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("what to do:"));
    return { error: firstLine ?? "daemon_refusal", what_to_do: match[1].trim() };
  }
  if (stderr.includes(WITHHELD_CROSS_ORIGIN_SENTENCE)) {
    const firstLine = stderr.split("\n").map((l) => l.trim()).find((l) => l && l !== WITHHELD_CROSS_ORIGIN_SENTENCE && !l.startsWith("what to do:"));
    return { error: firstLine ?? "daemon_refusal", withheld_reason: "cross-origin-redirect" };
  }
  return undefined;
}

/** Emit the JSON-mode guided refusal once; callers return when this reports a refusal. */
export function printJsonRefusal(
  body: unknown,
  partial: Record<string, unknown> = {},
  write: (line: string) => void = (line) => { console.log(line); },
  writeErr: (line: string) => void = (line) => { console.error(line); },
): boolean {
  const payload = decodeRefusalPayload(body);
  if (!isRecord(payload)) return false;
  const hints = refusalHintLines(payload);
  if (hints.length === 0) return false;
  const error = typeof payload["error"] === "string" && payload["error"].trim() !== ""
    ? payload["error"] : "daemon_refusal";
  const whatToDo = typeof payload["what_to_do"] === "string" && payload["what_to_do"].trim() !== ""
    ? payload["what_to_do"] : undefined;
  const document: JsonRefusalDocument = {
    ...partial,
    ...payload,
    ok: false,
    error,
    ...(whatToDo !== undefined ? { what_to_do: whatToDo } : {}),
  };
  write(JSON.stringify(document));
  printRefusalHint(payload, writeErr);
  process.exitCode = 1;
  return true;
}

/** Typed error carrying a guided `/healthz` refusal from a throw-based `getDaemonStatus` helper (workspaces-ob79.5). */
export class GuidedHealthRefusalError extends Error {
  readonly refusal: Record<string, unknown>;
  constructor(refusal: Record<string, unknown>, message: string) {
    super(message);
    this.refusal = refusal;
    this.name = "GuidedHealthRefusalError";
  }
}

/**
 * Emit a guided `/healthz` refusal in human mode on stderr (error line + `what to do:` hint) and set exitCode=1.
 * Shared by `daemonStatusGuard` (workspaces-0c8n) and `rig daemon status` (workspaces-omdx).
 * Returns `true` iff `status.healthRefusal` carries guidance (`what_to_do`).
 */
export function printHumanHealthRefusal(
  status: { port?: number; pid?: number; healthRefusal?: Record<string, unknown> },
): boolean {
  if (status.healthRefusal === undefined || refusalHintLine(status.healthRefusal) === null) return false;
  const errorText = trimmedField(status.healthRefusal, "error") ?? "daemon_refusal";
  const detail = trimmedField(status.healthRefusal, "what_failed") ?? trimmedField(status.healthRefusal, "message");
  const summary = detail !== null && !detail.includes(errorText) ? `${errorText}: ${detail}` : (detail ?? errorText);
  const pidSuffix = status.pid !== undefined ? ` (pid ${String(status.pid)})` : "";
  const prefix = status.port !== undefined
    ? `Daemon running on port ${String(status.port)}${pidSuffix} — healthz refused:`
    : "Daemon healthz refused:";
  console.error(`${prefix} ${summary}`);
  printRefusalHint(status.healthRefusal);
  process.exitCode = 1;
  return true;
}

/**
 * Emit a guided `/healthz` refusal in `--json` mode via ob79's shared `printJsonRefusal`.
 * Returns `true` iff `--json` is enabled and `status.healthRefusal` carries guidance (`what_to_do`).
 */
export function reportGuidedHealthRefusal(
  status: { healthRefusal?: Record<string, unknown> },
  json?: boolean,
): boolean {
  return Boolean(json) && status.healthRefusal !== undefined && printJsonRefusal(status.healthRefusal);
}

/**
 * Emit a guided `/healthz` refusal carried on a `GuidedHealthRefusalError` in `--json` mode.
 * Returns `true` iff `--json` is enabled and `err` carries a guided refusal (`what_to_do`).
 */
export function reportGuidedHealthRefusalError(err: unknown, json?: boolean): boolean {
  return Boolean(json) && err instanceof GuidedHealthRefusalError && printJsonRefusal(err.refusal);
}
