import type { AttentionRead } from "@openrig/daemon/attention";
import type { ViewState } from "./types.js";
import { retainAttentionSources } from "./attention/source-continuity.js";
import { isNoAnswer, noAnswerText } from "./network-words.js";
import { DaemonRefusalError } from "./refusal.js";

/** One page's successful HTTP reads; never shared between TUIs or used for effects.
 * Each source can fail without erasing siblings. */
export class PageRead {
  private now: () => number;
  private denied: (url: string) => void;
  private values: Map<string, { body: string; status: number; headers: Headers; at: number }> = new Map();
  private seen: Set<string> = new Set();
  errors: string[] = [];
  retainedAt: number | undefined;
  /** workspaces-2d1: whether any read of this pass got a response (any status), and the first read that got none. */
  private answered = false;
  private firstUnanswered: string | undefined;
  constructor(now: () => number, denied: (url: string) => void = () => { /* default no-op */ }) {
    this.now = now;
    this.denied = denied;
  }
  has(url: string): boolean { return this.values.has(url); }
  begin(): void { this.seen.clear(); this.errors = []; this.retainedAt = undefined; this.answered = false; this.firstUnanswered = undefined; }
  /** workspaces-2d1: the daemon answered none of this pass's reads: at least one got no response at all (the connection was
   *  refused or the request timed out) and none got any response. Returns that read's failure, else undefined. A daemon that
   *  answers with an error status is reachable and never counts. */
  notAnswering(): string | undefined { return this.answered ? undefined : this.firstUnanswered; }
  end(): void { for (const key of this.values.keys()) if (!this.seen.has(key)) this.values.delete(key); }
  fetch(fetchImpl: typeof fetch, signal: AbortSignal, optional = false): typeof fetch {
    return (async (input, init) => {
      if (init?.method && init.method !== "GET") throw new Error("Page reader is read-only");
      const key = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const requestSignal = init?.signal ? AbortSignal.any([signal, init.signal]) : signal;
      // Optional enrichment shares cancellation, but neither contributes page
      // failures nor retains a former owner as if it were freshly resolved.
      if (optional) return fetchImpl(input, { ...init, signal: requestSignal });
      this.seen.add(key);
      try {
        const response = await fetchImpl(input, { ...init, signal: requestSignal });
        this.answered = true;
        if (response.status >= 500) {
          // This response is discarded in favor of a failed read or cached value.
          void response.body?.cancel().catch(() => { /* ignore body cancel rejection */ });
          throw new Error(`HTTP ${String(response.status)}`);
        }
        // Absence/access refusal is a new answer; do not resurrect deleted or
        // newly forbidden content from the prior successful response.
        if (!response.ok) {
          signal.throwIfAborted();
          this.values.delete(key);
          this.denied(key);
          this.errors.push(`${new URL(key).pathname}: HTTP ${String(response.status)}`);
          return response;
        }
        let body = await response.text();
        const decoded: unknown = JSON.parse(body); // all page reads are JSON; a broken body is a failed read
        signal.throwIfAborted();
        let at = this.now();
        // Attention declares independent source outages inside HTTP 200. Keep
        // those contributions in this same page/URL cache, alongside fresh siblings.
        if (new URL(key).pathname === "/api/attention") {
          const prior = this.values.get(key);
          const merged = retainAttentionSources(decoded as AttentionRead, prior ? JSON.parse(prior.body) as AttentionRead : undefined);
          body = JSON.stringify(merged.read);
          this.errors.push(...merged.errors);
          if (merged.retained && prior) {
            at = prior.at; // conservative time basis until the whole read succeeds
            this.retainedAt = Math.min(this.retainedAt ?? at, at);
          }
        }
        const value = { body, status: response.status, headers: response.headers, at };
        this.values.set(key, value);
        return new Response(body, value);
      } catch (error) {
        if (error instanceof DaemonRefusalError) throw error;
        signal.throwIfAborted();
        // workspaces-yl3/nrxj: a read that got no answer says so in the one form, words first; any other failure keeps "route: message"
        const route = new URL(key).pathname;
        const text = isNoAnswer(error) ? noAnswerText("GET", `${route}${new URL(key).search}`, error) : `${route}: ${error instanceof Error ? error.message : String(error)}`;
        this.errors.push(text);
        this.firstUnanswered ??= text;
        const prior = this.values.get(key);
        if (!prior) throw error;
        this.retainedAt = Math.min(this.retainedAt ?? prior.at, prior.at);
        return new Response(prior.body, prior);
      }
    });
  }
}

/** Data coordinates only; scrolling, selection, filters and Help never evict a read. */
export function pageReadKey(s: ViewState): string {
  return JSON.stringify([s.section, s.viewTab, s.drill, s.project, s.scopesMission,
    s.scopesSelected, s.executionOpen, s.file && [s.file.root, s.file.path],
    s.externalUrl, s.terminalView, s.attentionOpen, s.pendingDrill]);
}
