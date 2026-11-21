// workspaces-yl3: a request to the daemon that got no answer, in words. Node's fetch rejects a refused connection as
// TypeError("fetch failed") and keeps the reason in error.cause ("connect ECONNREFUSED 127.0.0.1:7433", code ECONNREFUSED); a
// deadline rejects as a TimeoutError. A screen shows neither "fetch failed" nor an empty "{}": it shows what happened, and the
// cause the system reported. One module, so every read (the client's get(), its direct reads, the page reader) says it alike.

/** The request got no answer at all (refused, unreachable, timed out), as opposed to an answer that was an error. */
export function isNoAnswer(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || (error instanceof TypeError && error.message === "fetch failed"));
}

/** "connection refused (connect ECONNREFUSED 127.0.0.1:7433)", "timed out", "hostname not found (...)", or "no answer". An
 * error that is not a missing answer keeps its own message. */
export function networkFailureWords(error: unknown): string {
  if (!isNoAnswer(error)) return error instanceof Error ? error.message : String(error);
  if ((error as Error).name === "TimeoutError") return "timed out";
  const cause = (error as Error).cause;
  const code = cause instanceof Error ? (cause as Error & { code?: unknown }).code : undefined;
  const what = code === "ECONNREFUSED" ? "connection refused" : code === "ENOTFOUND" ? "hostname not found" : "no answer";
  return cause instanceof Error && cause.message ? `${what} (${cause.message})` : what;
}

/** A daemon read that got no answer. Its message names the route ("GET /api/terminal/views: connection refused (...)"), short
 * enough for the status line, which shows the address already; `withAddress` names the full URL, for the startup details. */
export class DaemonUnreachableError extends Error {
  constructor(readonly method: string, readonly route: string, readonly url: string, cause: unknown) {
    super(`${method} ${route}: ${networkFailureWords(cause)}`, { cause });
    this.name = "DaemonUnreachableError";
  }
  get withAddress(): string {
    return `${this.method} ${this.url}: ${networkFailureWords(this.cause)}`;
  }
}
