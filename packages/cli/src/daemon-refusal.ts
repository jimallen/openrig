/**
 * workspaces-cmkn: a refusal the daemon explains. Its three-part error body (the auth middleware's 401: `error`,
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
}
