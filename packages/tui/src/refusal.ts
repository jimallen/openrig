/** A daemon's refusal, translated into the TUI session's language. */
export interface DaemonRefusal {
  method: string;
  route: string;
  status: number;
  error: string;
  whatToDo: string | null;
}

export type RefusalOrigin = "ambient" | "action";
export interface RefusalSink {
  report(refusal: DaemonRefusal & { origin: RefusalOrigin; presentation: "caller" | "session" }): void;
}

/** Format a refusal with its operator guidance line when present. */
export function formatRefusalMessage(refusal: Pick<DaemonRefusal, "error" | "whatToDo">): string {
  return [refusal.error, ...(refusal.whatToDo ? [`what to do: ${refusal.whatToDo}`] : [])].join("\n");
}

/**
 * Translate a JSON refusal document emitted by a CLI child (ob79 / ob79.4 contract):
 * any JSON object carrying a top-level non-empty string `what_to_do` is a guided refusal,
 * regardless of HTTP status (including 2xx), exit code, or accompanying payload fields.
 * Non-refusal advice fields (`guidance`, `diagnosis`, `notes`) are not refusals.
 */
export function refusalDocumentOf(
  body: unknown,
  defaults: { method: string; route: string; status?: number | undefined },
): DaemonRefusal | null {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const rawTodo = "what_to_do" in body ? body.what_to_do : undefined;
  const whatToDo = typeof rawTodo === "string" && rawTodo.trim() !== "" ? rawTodo.trim() : null;
  if (whatToDo === null) return null;
  const rawStatus = "status" in body ? body.status : undefined;
  const status =
    typeof rawStatus === "number" && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599
      ? rawStatus
      : (defaults.status ?? 0);
  const rawError = "error" in body ? body.error : undefined;
  const error =
    typeof rawError === "string" && rawError.trim() !== ""
      ? rawError.trim()
      : status > 0
        ? `HTTP ${String(status)}`
        : "daemon_refusal";
  return { method: defaults.method, route: defaults.route, status, error, whatToDo };
}

/** Parse CLI `--json` stdout and return its guided refusal when it carries a top-level non-empty `what_to_do`. */
export function parseJsonRefusalDocument(
  stdout: string,
  defaults: { method: string; route: string; status?: number },
): DaemonRefusal | null {
  if (!stdout.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  return refusalDocumentOf(parsed, defaults);
}

export class DaemonRefusalError extends Error {
  readonly refusal: DaemonRefusal;
  readonly freshAllowed?: boolean | undefined;
  constructor(refusal: DaemonRefusal, freshAllowed?: boolean) {
    super(formatRefusalMessage(refusal));
    this.refusal = refusal;
    this.freshAllowed = freshAllowed;
  }
}
