/**
 * workspaces-cmkn: a refusal the daemon explains. Its three-part error body (the peer-trust gate's 403 since workspaces-06u5: `error`,
 * `message`, `what_failed`, `why_it_matters`, `what_to_do`) names the next step in `what_to_do`, and `--json` prints
 * that body as it came. Human output printed only `error` ("unauthorized"), which says nothing of what to do; this is
 * the line a human-output refusal adds below its own. Keyed on the field, not on the status or the route, so any
 * refusal that carries one gets it.
 */

/** The `what to do:` line for a daemon body that carries a non-empty string `what_to_do`; otherwise null. */
export function refusalHintLine(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const todo = (body as Record<string, unknown>)["what_to_do"];
  return typeof todo === "string" && todo.trim() !== "" ? `what to do: ${todo.trim()}` : null;
}

/** Prints the body's `what to do:` line to stderr, under the refusal the caller already printed; nothing when it has none. */
export function printRefusalHint(body: unknown): void {
  const line = refusalHintLine(body);
  if (line !== null) console.error(line);
  if (typeof body === "object" && body !== null && (body as Record<string, unknown>)["withheld_reason"] === "cross-origin-redirect") {
    console.error("The credential was not sent after a redirect to a different origin.");
  }
}

/** The shared JSON-mode refusal contract; other response fields may accompany it. */
export interface JsonRefusalDocument {
  ok: false;
  error: string;
  what_to_do: string;
  [key: string]: unknown;
}

/** Emit the JSON-mode guided refusal once; callers return when this reports a refusal. */
export function printJsonRefusal(body: unknown, partial: Record<string, unknown> = {}): boolean {
  if (refusalHintLine(body) === null) return false;
  const refusal = body as Record<string, unknown>;
  const error = typeof refusal["error"] === "string" && refusal["error"].trim() !== ""
    ? refusal["error"] : "daemon_refusal";
  const document: JsonRefusalDocument = { ...partial, ...refusal, ok: false, error, what_to_do: refusal["what_to_do"] as string };
  console.log(JSON.stringify(document));
  printRefusalHint(body);
  process.exitCode = 1;
  return true;
}
