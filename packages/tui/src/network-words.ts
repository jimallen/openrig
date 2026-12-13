// workspaces-yl3: a request to the daemon that got no answer, in words. Node's fetch rejects a refused connection as
// TypeError("fetch failed") and keeps the reason in error.cause ("connect ECONNREFUSED 127.0.0.1:7433", code ECONNREFUSED); a
// deadline rejects as a TimeoutError. A screen shows neither "fetch failed" nor an empty "{}": it shows what happened, and the
// cause the system reported. One module, so every read (the client's get(), its direct reads, the page reader) says it alike.
import { displayHostUrl, redactHostUrlInText } from "@openrig/daemon/host-url-display";

/** Scrub a transport's echoed address before any TUI reader can surface its error. */
export function publicTransportError(error: unknown, rawUrl: string): unknown {
  if (!(error instanceof Error)) return error;
  const message = redactHostUrlInText(error.message, rawUrl);
  const cause = error.cause instanceof Error ? error.cause : null;
  const causeMessage = cause ? redactHostUrlInText(cause.message, rawUrl) : null;
  if (message === error.message && (cause === null || causeMessage === cause.message)) return error;
  const shown = error instanceof TypeError ? new TypeError(message) : new Error(message);
  shown.name = error.name;
  if (cause !== null && causeMessage !== null) {
    const shownCause = new Error(causeMessage);
    const code = (cause as Error & { code?: unknown }).code;
    if (typeof code === "string") (shownCause as Error & { code?: string }).code = code;
    (shown as Error & { cause?: unknown }).cause = shownCause;
  }
  return shown;
}

/** The request got no answer at all (refused, unreachable, timed out), as opposed to an answer that was an error. */
export function isNoAnswer(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || (error instanceof TypeError && error.message === "fetch failed"));
}

/** What happened to a request that got no answer ("connection refused", "timed out", "hostname not found", "no answer"), and
 * the cause the system reported, if any. */
function noAnswerParts(error: Error): { what: string; cause?: string } {
  if (error.name === "TimeoutError") return { what: "timed out" };
  const cause = error.cause;
  const code = cause instanceof Error ? (cause as Error & { code?: unknown }).code : undefined;
  const what = code === "ECONNREFUSED" ? "connection refused" : code === "ENOTFOUND" ? "hostname not found" : "no answer";
  return cause instanceof Error && cause.message ? { what, cause: redactHostUrlInText(cause.message, "") } : { what };
}

/** "connection refused (connect ECONNREFUSED 127.0.0.1:7433)", "timed out", "hostname not found (...)", or "no answer". An
 * error that is not a missing answer keeps its own message. */
export function networkFailureWords(error: unknown): string {
  if (!isNoAnswer(error)) return redactHostUrlInText(error instanceof Error ? error.message : String(error), "");
  const { what, cause } = noAnswerParts(error as Error);
  return cause ? `${what} (${cause})` : what;
}

/** workspaces-nrxj: the one form of a read or write that got no answer, words first so an 80-column line shows them:
 * "connection refused · GET /api/health?limit=200 (connect ECONNREFUSED 127.0.0.1:7433)". An error that is not a missing
 * answer keeps its own message. */
export function noAnswerText(method: string, target: string, error: unknown): string {
  if (!isNoAnswer(error)) return redactHostUrlInText(error instanceof Error ? error.message : String(error), "");
  const { what, cause } = noAnswerParts(error as Error);
  return `${what} · ${method} ${redactHostUrlInText(target, "")}${cause ? ` (${cause})` : ""}`;
}

/** A daemon request that got no answer. Its message names the route in the one form (noAnswerText), short enough for the
 * status line, which shows the address already; `withAddress` names the full URL, for the startup details. */
export class DaemonUnreachableError extends Error {
  readonly method: string;
  readonly route: string;
  readonly url: string;
  constructor(method: string, route: string, url: string, cause: unknown) {
    super(noAnswerText(method, route, cause), { cause });
    this.method = method;
    this.route = route;
    this.url = displayHostUrl(url);
    this.name = "DaemonUnreachableError";
  }
  get withAddress(): string {
    return noAnswerText(this.method, this.url, this.cause);
  }
}
