import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { daemonEndpoint } from "@openrig/daemon/daemon-endpoint";
import type { PageRead } from "./page-read.js";
import type { ProjectSelection } from "./types.js";
import { DaemonUnreachableError, isNoAnswer, noAnswerText, publicTransportError } from "./network-words.js";
import { DaemonRefusalError, type DaemonRefusal, type RefusalOrigin, type RefusalSink } from "./refusal.js";
import type { ConfigRead } from "./config/config-model.js";
import { parseEdgSummaryBody, type EdgSummaryStatus } from "./cost/cost-read.js";
// The TUI's ONLY daemon surface — thin typed fetch wrappers over the §4.A
// endpoint table, ONE module by design: the R7 no-new-data source-check is a
// one-file read (every route below is an EXISTING, web-consumed daemon read).
// Daemon-direct, never via the Studio serve-shell (FR-9). Phase 1 ships the
// wrappers; Phase 2 binds the three sections to them.

/** Usage across hosts: the daemon answers by its 15 s view deadline; 15 s + 5 s for its own read and the transfer. */
export const USAGE_HOSTS_VIEW_WAIT_MS = 20_000;
/** Time and size limits for inspecting a non-stream event response. */
export const REFUSAL_BODY_READ_MS = 250;
const REFUSAL_BODY_MAX_BYTES = 64 * 1024;

type RefusalResponse = Record<string, unknown> & Partial<Record<"what_to_do" | "error", unknown>>;
type StartupResponse = Record<string, unknown> & Partial<Record<"message" | "error" | "guidance" | "warnings" | "freshAllowed" | "ok", unknown>>;
type FileReadResponse = Record<string, unknown> & Partial<Record<
  "error" | "message" | "content" | "absolutePath" | "mtime" | "contentHash" | "truncated" |
  "size" | "root" | "path" | "resolvedPath" | "truncatedAtBytes" | "totalBytes" | "binary", unknown
>>;

export interface DaemonClientOptions {
  baseUrl?: string | undefined;
  fetchImpl?: typeof fetch;
  headers?: Record<string, string> | ((method?: string) => Record<string, string>);
  refusalSink?: RefusalSink | undefined;
  origin?: RefusalOrigin;
  presentation?: "caller" | "session";
  session?: { refusal?: DaemonRefusal; controller: AbortController };
  refusalBodyReadMs?: number;
}

async function eventRefusalBody(response: Response, timeoutMs: number): Promise<unknown> {
  if (!response.body) return null;
  const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => { void reader.cancel().catch(() => { /* ignore reader cancel rejection */ }); };
  const read = async (): Promise<unknown> => {
    let size = 0;
    let text = "";
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > REFUSAL_BODY_MAX_BYTES) { cancel(); return null; }
        text += decoder.decode(chunk.value, { stream: true });
      }
      text += decoder.decode();
      return JSON.parse(text) as unknown;
    } catch { return null; }
  };
  const timeout: Promise<null> = new Promise(resolve => { timer = setTimeout(() => { cancel(); resolve(null); }, timeoutMs); });
  try { return await Promise.race([read(), timeout]); }
  finally { if (timer) clearTimeout(timer); }
}

/** Translate a daemon answer before any caller interprets it as success. */
export function refusalOf(method: string, route: string, status: number, body: unknown): DaemonRefusal | null {
  const record: RefusalResponse | null = body !== null && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
  const whatToDo = typeof record?.what_to_do === "string" && record.what_to_do.trim() ? record.what_to_do.trim() : null;
  if (whatToDo === null && (typeof status !== "number" || (status >= 200 && status < 300))) return null;
  const error = typeof record?.error === "string" ? record.error : `HTTP ${String(status)}`;
  return { method, route, status, error, whatToDo };
}

function unknownToText(value: unknown): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || typeof value === "bigint" || value === null || value === undefined) {
    return String(value);
  }
  return JSON.stringify(value);
}

export class StartupRequestError extends Error {
  readonly status: number;
  readonly result: StartupResponse;
  constructor(status: number, result: StartupResponse) {
    // OF-38: a refusal's `guidance` is the operator's next step (for a refused fresh re-read, the CLI command that starts
    // the seat on its saved startup files); the notice shows it with the message, as it shows the warnings.
    super([unknownToText(result.message ?? result.error ?? `Startup request returned HTTP ${String(status)}`),
      ...(typeof result.guidance === "string" && result.guidance !== "" ? [result.guidance] : []),
      ...(Array.isArray(result.warnings) ? result.warnings.filter((w): w is string => typeof w === "string") : []),
    ].join("\n"));
    this.status = status;
    this.result = result;
  }
}

/** One poll of a fleet-restore attempt (the daemon's GET status shape). The verdict is
 *  derived server-side from the rollup counts (never a stored field). */
export interface RestoreFleetStatus {
  done: boolean;
  cancelled: boolean;
  verdict: string;
  rollup: {
    counts: { fully_restored: number; partially_restored: number; failed: number; not_attempted: number };
    // workspaces-vvpq: rigName is the rig's name as the daemon built it; absent from an older daemon, so the id then stands in
    sequence: { rigId: string; rigName?: string; outcome: string; reason?: string; remediation?: string }[];
    attention_required: { rigId: string; rigName?: string; seat: string; need: string }[];
  };
}

export interface TerminalOpenResult {
  provider: string;
  ok: boolean;
  opened: string[];
  absent: { seat: string; reason: string }[];
  degraded: { seat: string; reason: string }[];
  pages: number;
  error?: string;
  code?: string;
  notes?: string[];
}

export interface LaunchNodeResult {
  ok: boolean;
  code?: string;
  launched?: { logicalId?: string }[];
  alreadyRunning?: { logicalId?: string }[];
  warnings?: string[];
}

export function launchNodeNotice(agent: string, result: LaunchNodeResult): string {
  const notice = result.code === "already_running"
    ? `agent already running: ${agent}`
    : `agent run requested: ${agent}`;
  return [notice, ...(result.warnings ?? [])].join("\n");
}

/** The address no daemon answers at, for a host with no tailnet address: it never resolves, and its name says why. */
export const NO_TAILNET_DAEMON_URL = "http://no-tailnet-address-on-this-host.invalid";

/**
 * workspaces-06u5: the daemon a TUI with no --url, no OPENRIG_URL and no CLI resolver reaches: this host's daemon, which listens
 * only on its tailnet address, at the default port. With no tailnet address there is no daemon listening, and the address is one
 * that names that instead of a loopback one that would be refused. The TUI's own start asks the CLI's resolver first (main.ts).
 */
export function defaultDaemonUrl(interfaces: readonly { address: string; internal: boolean }[] = Object.values(networkInterfaces()).flatMap((a) => a ?? [])): string {
  const endpoint = daemonEndpoint({ interfaces, port: 7433 });
  return endpoint.kind === "none" ? NO_TAILNET_DAEMON_URL : endpoint.url;
}

export class DaemonClient {
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private optionalFetchImpl: typeof fetch;
  private readonly headerSource: Record<string, string> | ((method?: string) => Record<string, string>);
  private readonly refusalSink?: RefusalSink | undefined;
  private readonly origin: RefusalOrigin;
  private readonly presentation: "caller" | "session";
  private readonly session: { refusal?: DaemonRefusal; controller: AbortController };
  private readonly refusalBodyReadMs: number;

  constructor(options: DaemonClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? process.env["OPENRIG_URL"] ?? defaultDaemonUrl()).replace(/\/$/, "");
    this.session = options.session ?? { controller: new AbortController() };
    const fetchImpl = options.fetchImpl ?? fetch;
    this.fetchImpl = (input, init) => {
      if (this.session.refusal) return Promise.reject(new DaemonRefusalError(this.session.refusal));
      const signal = init?.signal ? AbortSignal.any([init.signal, this.session.controller.signal]) : this.session.controller.signal;
      return fetchImpl(input, { ...init, signal }).then(response => {
        if (this.session.refusal) throw new DaemonRefusalError(this.session.refusal);
        return response;
      }).catch((error: unknown) => {
        throw publicTransportError(error, this.baseUrl);
      });
    };
    this.optionalFetchImpl = this.fetchImpl;
    this.headerSource = options.headers ?? {};
    this.refusalSink = options.refusalSink;
    this.origin = options.origin ?? "ambient";
    this.presentation = options.presentation ?? "caller";
    this.refusalBodyReadMs = options.refusalBodyReadMs ?? REFUSAL_BODY_READ_MS;
  }

  forPage(page: PageRead, signal: AbortSignal): DaemonClient {
    const fetchForPage: typeof fetch = async (input, init) => {
      const response = await this.fetchImpl(input, init);
      if (response.status >= 500) {
        const body: unknown = await response.clone().json().catch(() => null);
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        this.checkRefusal(init?.method ?? "GET", `${url.pathname}${url.search}`, response.status, body);
      }
      return response;
    };
    const client = new DaemonClient({ baseUrl: this.baseUrl, headers: this.headerSource,
      fetchImpl: page.fetch(fetchForPage, signal), refusalSink: this.refusalSink, origin: this.origin, presentation: this.presentation, session: this.session, refusalBodyReadMs: this.refusalBodyReadMs });
    client.optionalFetchImpl = page.fetch(this.fetchImpl, signal, true);
    return client;
  }

  forAction(presentation: "caller" | "session" = "caller"): DaemonClient {
    return new DaemonClient({ baseUrl: this.baseUrl, headers: this.headerSource, fetchImpl: this.fetchImpl,
      refusalSink: this.refusalSink, origin: "action", presentation, session: this.session, refusalBodyReadMs: this.refusalBodyReadMs });
  }

  /** Report a refusal detected by a recovery probe, using the same session stop as HTTP reads. */
  reportProbeRefusal(refusal: DaemonRefusal): never {
    if (this.session.refusal) throw new DaemonRefusalError(this.session.refusal);
    this.session.refusal = refusal;
    this.session.controller.abort();
    this.refusalSink?.report({ ...refusal, origin: this.origin, presentation: "session" });
    throw new DaemonRefusalError(refusal);
  }

  private checkRefusal(method: string, route: string, status: number, body: unknown, required = false): void {
    if (this.session.refusal) throw new DaemonRefusalError(this.session.refusal);
    const refusal = refusalOf(method, route, status, body);
    if (!refusal) return;
    if (refusal.whatToDo !== null || required) {
      const origin = this.origin;
      if (origin === "ambient") {
        this.session.refusal = refusal;
        this.session.controller.abort();
      }
      this.refusalSink?.report({ ...refusal, origin, presentation: this.presentation });
    }
    if (refusal.whatToDo !== null || required) {
      const freshAllowed = body !== null && typeof body === "object" && "freshAllowed" in body && body.freshAllowed === false ? false : undefined;
      throw new DaemonRefusalError(refusal, freshAllowed);
    }
  }

  private failRequiredRead(method: string, route: string, status: number, error: string): never {
    if (this.session.refusal) throw new DaemonRefusalError(this.session.refusal);
    const refusal: DaemonRefusal = { method, route, status, error, whatToDo: null };
    if (this.origin === "ambient") {
      this.session.refusal = refusal;
      this.session.controller.abort();
    }
    this.refusalSink?.report({ ...refusal, origin: this.origin, presentation: this.presentation });
    throw new DaemonRefusalError(refusal);
  }

  private get headers(): Record<string, string> {
    return typeof this.headerSource === "function" ? this.headerSource() : this.headerSource;
  }

  private headersFor(method: string): Record<string, string> {
    return typeof this.headerSource === "function" ? this.headerSource(method) : this.headerSource;
  }

  /** workspaces-di2: open the daemon's durable change stream, `/api/events` (global, every rig). With no `lastEventId`
   *  (a first connect) it asks for no history (`since=latest`): the stream starts at the log's newest event and says so in its
   *  first frame. A reconnect sends `Last-Event-ID`, and the daemon replays what the TUI missed while it was gone. Feature-
   *  detected: null for a non-OK or non-event-stream answer (an older daemon, a foreign server), and the caller disables the
   *  leg; opening timeouts and network errors reject, so the subscriber backs off and retries. */
  async openFleetEvents(lastEventId: string | null): Promise<Response | null> {
    const controller = new AbortController();
    const deadline = setTimeout(() => { controller.abort(); }, 5_000);
    deadline.unref();
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/api/events${lastEventId === null ? "?since=latest" : ""}`, {
        headers: { ...this.headers, accept: "text/event-stream", ...(lastEventId === null ? {} : { "last-event-id": lastEventId }) },
        signal: controller.signal,
      });
      const contentType = res.headers.get("content-type") ?? "";
      if (!res.ok || !contentType.includes("text/event-stream")) {
        if (contentType.includes("application/json")) {
          const body = await eventRefusalBody(res, this.refusalBodyReadMs);
          try { this.checkRefusal("GET", "/api/events", res.status, body); }
          catch (error) { if (!(error instanceof DaemonRefusalError)) throw error; }
        } else {
          void res.body?.cancel().catch(() => { /* ignore body cancel rejection */ });
        }
        return null;
      }
      return res;
    } finally {
      clearTimeout(deadline);
    }
  }

  private async get(route: string, fetchImpl = this.fetchImpl, required = false, valid?: (value: unknown) => boolean): Promise<unknown> {
    let res: Response;
    try {
      res = await fetchImpl(`${this.baseUrl}${route}`, { headers: this.headers, signal: AbortSignal.timeout(5_000) });
    } catch (error) {
      // workspaces-yl3: fetch's own message is only "fetch failed"; the route and the cause go with it.
      if (isNoAnswer(error)) throw new DaemonUnreachableError("GET", route, `${this.baseUrl}${route}`, error);
      throw error;
    }
    const parsed: unknown = await res.json().catch((error: unknown) => {
      if (required) return this.failRequiredRead("GET", route, res.status, `Invalid JSON in required daemon read: GET ${route} (HTTP ${String(res.status)})`);
      if (res.ok) throw error;
      return null;
    });
    this.checkRefusal("GET", route, res.status, parsed, required);
    if (required && valid && !valid(parsed)) this.failRequiredRead("GET", route, res.status, `The daemon did not return a usable rig list. (GET ${route})`);
    if (!res.ok) {
      const detail = parsed && typeof parsed === "object" && "error" in parsed ? ` — ${unknownToText(parsed.error)}` : "";
      throw new Error(`daemon read failed: GET ${route} → ${String(res.status)}${detail}`);
    }
    return parsed;
  }

  private async post(route: string, body: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${route}`, {
        method: "POST",
        headers: { ...this.headersFor("POST"), "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (error) {
      // workspaces-nrxj: a write that got no answer says so in the one form, never "fetch failed"
      if (isNoAnswer(error)) throw new DaemonUnreachableError("POST", route, `${this.baseUrl}${route}`, error);
      throw error;
    }
    const parsed = await res.json().catch(() => null);
    this.checkRefusal("POST", route, res.status, parsed);
    if (!res.ok) {
      const detail = parsed && typeof parsed === "object" && "error" in parsed ? ` — ${unknownToText(parsed.error)}` : "";
      throw new Error(`daemon write failed: POST ${route} → ${String(res.status)}${detail}`);
    }
    return parsed;
  }

  /** Running daemon identity. `selfHostId` may be absent on an older daemon. */
  async configBrowser(): Promise<Partial<ConfigRead>> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/api/config?view=browser`, { headers: this.headers, signal: AbortSignal.timeout(5_000) });
    } catch (error) {
      const cause = error !== null && typeof error === "object" && "cause" in error ? error.cause : undefined;
      const code = cause !== null && typeof cause === "object" && "code" in cause && typeof cause.code === "string" ? cause.code : undefined;
      const reason = error instanceof Error && error.name === "TimeoutError" ? "Read timed out after 5 seconds."
        : code === "ECONNREFUSED" ? "Connection refused by the displayed daemon target."
        : code === "ENOTFOUND" ? "The displayed daemon hostname could not be resolved."
        : "Read failed; the cause was not identified.";
      throw new Error(reason, { cause: error });
    }
    const data = await res.json().catch(() => null) as Partial<import("./config/config-model.js").ConfigRead> | null;
    this.checkRefusal("GET", "/api/config?view=browser", res.status, data);
    if (!res.ok) throw new Error(`HTTP ${String(res.status)} · ${res.status === 401 || res.status === 403 ? "Access denied by the displayed daemon."
      : res.status === 404 ? "CONFIG browser endpoint was not found; version compatibility is unverified."
      : "CONFIG could not be read; the cause was not identified."}`);
    // Older daemons ignore the view query and return raw settings; never render that response.
    if (!data || data.readOnly !== true || !Array.isArray(data.entries) || !Array.isArray(data.sources) || !Array.isArray(data.exclusions)) {
      throw new Error("Response did not contain the CONFIG browser contract; compatibility is unverified.");
    }
    return data;
  }

  humanUpdates(): Promise<unknown> { return this.get("/api/queue/human-updates?limit=20"); }
  connections(): Promise<unknown> { return this.get("/api/gateway/connections"); }
  slackManifest(): Promise<unknown> { return this.get("/api/gateway/slack/manifest"); }

  fileRoots() { return this.get("/api/files/roots") as Promise<{ roots: import("./reading.js").FileRoot[]; hint?: string }>; }

  async readFile(target: import("./reading.js").FileTarget): Promise<import("./reading.js").FileReadResult> {
    if (!target.root) return { error: "root_unknown", message: "Source is outside the configured readable roots. No other root was searched." };
    const query = new URLSearchParams({ root: target.root, path: target.path });
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/api/files/read?${query.toString()}`, { headers: this.headers, signal: AbortSignal.timeout(5_000) });
      const data: FileReadResponse | null = await response.json() as Record<string, unknown> | null;
      this.checkRefusal("GET", "/api/files/read", response.status, data);
      if (!response.ok) return { error: unknownToText(data?.error ?? `HTTP ${String(response.status)}`), message: unknownToText(data?.message ?? "Current file could not be read") };
      if (!data || typeof data.content !== "string" || typeof data.absolutePath !== "string" || typeof data.mtime !== "string" || typeof data.contentHash !== "string" || typeof data.truncated !== "boolean") {
        return { error: "invalid_file_response", message: "Reader did not serve current-file content and metadata" };
      }
      const size = typeof data.size === "number" ? data.size : data.content.length;
      return {
        root: typeof data.root === "string" ? data.root : target.root,
        path: typeof data.path === "string" ? data.path : target.path,
        absolutePath: data.absolutePath,
        ...(typeof data.resolvedPath === "string" ? { resolvedPath: data.resolvedPath } : {}),
        content: data.content,
        mtime: data.mtime,
        contentHash: data.contentHash,
        size,
        truncated: data.truncated,
        truncatedAtBytes: typeof data.truncatedAtBytes === "number" ? data.truncatedAtBytes : null,
        totalBytes: typeof data.totalBytes === "number" ? data.totalBytes : size,
        ...(typeof data.binary === "boolean" ? { binary: data.binary } : {}),
      };
    } catch (error) { if (error instanceof DaemonRefusalError) throw error; return { error: "read_unavailable", message: noAnswerText("GET", "/api/files/read", error) }; }
  }

  health(): Promise<unknown> {
    return this.get("/healthz");
  }

  /** Slice 01 — the provider read model, as `rig provider status --json` prints it. GET only: the daemon answers it
   *  from memory and never starts a native read for it; this client never calls the refresh route. A failed or
   *  absent route resolves to its status (404: a daemon without provider routes) instead of throwing. */
  async providerStatus(): Promise<import("./usage/usage-model.js").UsageRead["status"]> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/api/provider/status`, { headers: this.headers, signal: AbortSignal.timeout(5_000) });
    } catch (error) {
      return { status: null, error: error instanceof Error ? noAnswerText("GET", "/api/provider/status", error) : "Read failed; the cause was not identified." };
    }
    const data = await res.json().catch(() => null) as Record<string, unknown> | null;
    this.checkRefusal("GET", "/api/provider/status", res.status, data);
    if (!res.ok) return { status: res.status, error: typeof data?.["error"] === "string" ? data["error"] : `HTTP ${String(res.status)}` };
    if (!data || typeof data !== "object" || Array.isArray(data)) return { status: res.status, error: "the response was not a provider read model" };
    return { model: data };
  }

  /** Slice 01 — usage windows across registered hosts, as `rig provider status --all-hosts --json` prints them. GET
   *  only: the daemon and every host answer from memory, and this client has no method for the refresh route. A
   *  failed or absent route resolves to its status, with the daemon's own message (409: usage windows off here). */
  async usageAcrossHosts(): Promise<import("./usage/usage-hosts-model.js").UsageHostsRead["status"]> {
    let res: Response;
    try {
      // 20 s, not the usual 5 s: the daemon answers this view within its own 15 s deadline whatever the registry's
      // size (hosts it hasn't heard from by then are listed as such), plus 5 s for its own read and the transfer. The
      // page reader is per page, so a slow read here holds up neither other sections nor the live refresh of other pages.
      res = await this.fetchImpl(`${this.baseUrl}/api/provider/usage/hosts`, { headers: this.headers, signal: AbortSignal.timeout(USAGE_HOSTS_VIEW_WAIT_MS) });
    } catch (error) {
      return { status: null, error: error instanceof Error ? noAnswerText("GET", "/api/provider/usage/hosts", error) : "Read failed; the cause was not identified." };
    }
    const data = await res.json().catch(() => null) as Record<string, unknown> | null;
    this.checkRefusal("GET", "/api/provider/usage/hosts", res.status, data);
    if (!res.ok) {
      return {
        status: res.status,
        error: typeof data?.["error"] === "string" ? data["error"] : `HTTP ${String(res.status)}`,
        ...(typeof data?.["message"] === "string" ? { message: data["message"] } : {}),
      };
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) return { status: res.status, error: "the response was not a usage-across-hosts view" };
    return { view: data };
  }

  /** Slice 02 — the cost view, as `rig usage cost --json` prints it. GET only, computed from what the daemon already
   *  stores: no provider lookup, native read or charge lookup. A failed or absent route resolves to its status. */
  async usageCost(): Promise<import("./cost/cost-read.js").CostRead["status"]> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/api/telemetry/usage/cost`, { headers: this.headers, signal: AbortSignal.timeout(5_000) });
    } catch (error) {
      return { status: null, error: error instanceof Error ? noAnswerText("GET", "/api/telemetry/usage/cost", error) : "Read failed; the cause was not identified." };
    }
    const data = await res.json().catch(() => null) as Record<string, unknown> | null;
    this.checkRefusal("GET", "/api/telemetry/usage/cost", res.status, data);
    if (!res.ok) return { status: res.status, error: typeof data?.["error"] === "string" ? data["error"] : `HTTP ${String(res.status)}` };
    // Every seat must be an object naming its seat and status, or the whole body isn't a cost view: a malformed
    // member reads as unavailable, never as a partial view or a render failure.
    const isSeat = (s: unknown) => !!s && typeof s === "object" && !Array.isArray(s)
      && typeof (s as Record<string, unknown>)["seatSession"] === "string" && typeof (s as Record<string, unknown>)["status"] === "string";
    if (!data || typeof data !== "object" || Array.isArray(data) || !Array.isArray(data["seats"]) || !data["seats"].every(isSeat)) {
      return { status: res.status, error: "the response was not a cost view" };
    }
    return { body: { seats: data["seats"] as import("./cost/cost-read.js").CostBody["seats"], note: typeof data["note"] === "string" ? data["note"] : "" } };
  }

  /** workspaces-8fw0g (EDG RFC §6.2) — factual EDG bypass/fallback/resume/selector counts from GET /api/graphs/summary,
   *  the same route `rig usage edg` reads. Optional read-only enrichment so an older daemon (404) does not degrade Cost. */
  async graphsSummary(): Promise<EdgSummaryStatus> {
    let res: Response;
    try {
      res = await this.optionalFetchImpl(`${this.baseUrl}/api/graphs/summary`, { headers: this.headers, signal: AbortSignal.timeout(5_000) });
    } catch (error) {
      return { status: null, error: error instanceof Error ? noAnswerText("GET", "/api/graphs/summary", error) : "Read failed; the cause was not identified." };
    }
    const data = await res.json().catch(() => null) as Record<string, unknown> | null;
    this.checkRefusal("GET", "/api/graphs/summary", res.status, data);
    if (!res.ok) return { status: res.status, error: typeof data?.["error"] === "string" ? data["error"] : `HTTP ${String(res.status)}` };
    const summary = parseEdgSummaryBody(data);
    if (!summary) return { status: res.status, error: "the response was not an EDG graph summary" };
    return { summary };
  }

  /** Bounded canonical findings; the TUI filters this one record set by scope. */
  healthFindings(limit = 200): Promise<unknown> {
    return this.get(`/api/health?limit=${String(limit)}`);
  }

  // --- Crash-cart fleet restore (B1 conductor — the TUI OWNS the kick/poll/cancel
  //     lifecycle so it can retain the attempt id, render progress from the poll stream,
  //     and reach the cancel endpoint; it no longer delegates blind to a buffered child) ---
  /** Kick the async fleet restore; the daemon answers on-commit with a fleet-attempt handle. */
  restoreFleet(): Promise<{ fleetAttemptId: string; status: string }> {
    return this.post("/api/crash-cart/restore-fleet", {}) as Promise<{ fleetAttemptId: string; status: string }>;
  }
  /** Poll one fleet-attempt's progress + rollup + derived verdict. */
  restoreFleetStatus(id: string): Promise<RestoreFleetStatus> {
    return this.get(`/api/crash-cart/restore-fleet/${encodeURIComponent(id)}`) as Promise<RestoreFleetStatus>;
  }
  /** Request stop-before-next-rig cancel on a running fleet attempt. */
  cancelRestoreFleet(id: string): Promise<{ ok: boolean; cancelled: boolean }> {
    return this.post(`/api/crash-cart/restore-fleet/${encodeURIComponent(id)}/cancel`, {}) as Promise<{
      ok: boolean;
      cancelled: boolean;
    }>;
  }

  // --- Topology (§4.A rows 1–3) ---
  rigGraph(rigId: string): Promise<unknown> {
    return this.get(`/api/rigs/${encodeURIComponent(rigId)}/graph`);
  }
  ps(): Promise<unknown> {
    return this.get(`/api/ps`);
  }
  rigsSummary(options: { required?: boolean } = {}): Promise<unknown> {
    return this.get(`/api/rigs/summary`, this.fetchImpl, options.required === true,
      options.required ? value => Array.isArray(value) && value.every((r: unknown) => !!r && typeof r === "object" && "id" in r && typeof r.id === "string" && "name" in r && typeof r.name === "string") : undefined);
  }
  rigNodes(rigId: string): Promise<unknown> {
    return this.get(`/api/rigs/${encodeURIComponent(rigId)}/nodes`);
  }
  reviewAgents(scope: "rig" | "fleet" = "rig"): Promise<unknown> {
    return this.get(`/api/review/agents?scope=${scope}`);
  }

  // --- Specs (§4.A row 4) ---
  specsLibrary(kind?: string): Promise<unknown> {
    return this.get(`/api/specs/library${kind ? `?kind=${encodeURIComponent(kind)}` : ""}`);
  }
  rigSpec(rigId: string): Promise<unknown> {
    return this.get(`/api/rigs/${encodeURIComponent(rigId)}/spec.json`);
  }
  /** structured spec detail (spec-library.ts /:id/review — the live route;
   * the spec's §4.A cite `GET /api/specs/review` 404s at tip, QA-found) */
  specLibraryReview(id: string): Promise<unknown> {
    return this.get(`/api/specs/library/${encodeURIComponent(id)}/review`);
  }

  // --- Needs-You (§4.A rows 5–6): composeNeedsYou legs + host/rig-down beside ---
  /** SCOPES view (d64d2f5c): the store-direct one-read hydrate. */
  projects(): Promise<unknown> { return this.get("/api/scopes/projects"); }
  private projectQuery(project?: ProjectSelection | null): string {
    return project ? `&project=${encodeURIComponent(project.id)}&projectRoot=${encodeURIComponent(project.root)}` : "";
  }
  scopesDetailed(project?: ProjectSelection | null): Promise<unknown> {
    return this.get(`/api/scopes?detail=1${this.projectQuery(project)}`);
  }

  /** EXECUTION view via the shipped generic view route; no new endpoint. */
  execution(mission?: string, project?: ProjectSelection | null): Promise<unknown> {
    const query = `${mission ? `&mission=${encodeURIComponent(mission)}` : ""}${this.projectQuery(project)}`;
    return this.get(`/api/views/execution${query ? "?" + query.slice(1) : ""}`);
  }
  /** Existing six-tab slice payload; read only for the opened slice. */
  sliceDetail(directory: string, mission?: string | null, project?: ProjectSelection | null): Promise<unknown> {
    const query = `${mission ? `&mission=${encodeURIComponent(mission)}` : ""}${this.projectQuery(project)}`;
    return this.get(`/api/slices/${encodeURIComponent(directory)}${query ? "?" + query.slice(1) : ""}`);
  }

  /** One bounded typed queue chronology for the current topology scope. */
  queueRecentTransitions(scope: { kind: "instance" } | { kind: "rig"; rig: string }, limit = 20): Promise<unknown> {
    const query = scope.kind === "instance"
      ? "scope=instance"
      : `scope=rig&rig=${encodeURIComponent(scope.rig)}`;
    return this.get(`/api/queue/recent-transitions?${query}&limit=${String(limit)}`);
  }

  queueAttention(): Promise<unknown> {
    return this.get(`/api/queue/list?attention=1`);
  }
  /** ALL blocked qitems via the SAME shipped /list route with ?state=blocked
   * (queue.ts reads c.req.query("state") and filters). Mirror of queueAttention
   * — a client-method addition on an existing route, NOT a new endpoint.
   * The PULSE render filters these to NON-human blockedOn. */
  queueBlocked(): Promise<unknown> {
    return this.get(`/api/queue/list?state=blocked`);
  }
  /** ALL in-progress qitems via the SAME shipped /list route with ?state=in-progress
   * (queue.ts reads c.req.query("state") and filters). Mirror of queueBlocked — a
   * client-method addition on an existing route, NOT a new endpoint. The PULSE
   * PARKED join keeps only idle, un-handed-off owners. */
  queueInProgress(): Promise<unknown> {
    return this.get(`/api/queue/list?state=in-progress`);
  }
  /** ALL unclaimed pending qitems via the SAME shipped /list route with
   * ?state=pending (the UP NEXT backlog). Mirror of queueInProgress — a
   * client-method addition on an existing route, NOT a new endpoint. The daemon
   * serves ts_created DESC; the PULSE render keeps only unclaimed + caps display.
   * Bounded so a huge backlog can't unbound the frame. */
  queuePending(limit = 50): Promise<unknown> {
    return this.get(`/api/queue/list?state=pending&limit=${String(limit)}`);
  }
  /** Recent terminal transitions (JUST FINISHED) via the SAME shipped /list
   * route with a COMMA multi-state ?state=done,handed-off (queue.ts splits
   * stateRaw on ","). No fleet-wide finish-time transitions endpoint exists, so
   * this is a bounded RECENT WINDOW fetched in ts_created order; the PULSE render
   * re-sorts by tsUpdated DESC (finish time) for newest-first. NOT a new endpoint. */
  queueRecentlyFinished(limit = 20): Promise<unknown> {
    return this.get(`/api/queue/list?state=done,handed-off&limit=${String(limit)}`);
  }
  /** A single qitem by id via the shipped GET /api/queue/:qitemId (queue.ts:864,
   * returns the QueueItem or 404). Used for the BLOCKED ON AGENTS bounded per-row
   * lookup: blockedOn is a qitem POINTER, so the blocking agent is that qitem's
   * owner (destinationSession). NOT a new endpoint. */
  humanAttention(item?: string | null): Promise<unknown> {
    return this.get(`/api/attention${item ? `?item=${encodeURIComponent(item)}` : ""}`);
  }
  queueItem(qitemId: string, options: { optional?: boolean } = {}): Promise<unknown> {
    return this.get(`/api/queue/${encodeURIComponent(qitemId)}`, options.optional ? this.optionalFetchImpl : this.fetchImpl);
  }
  reviewRig(): Promise<unknown> {
    return this.get(`/api/review/rig`);
  }
  reviewFleet(): Promise<unknown> {
    return this.get(`/api/review/fleet`);
  }
  attentionAggregate(): Promise<unknown> {
    return this.get(`/api/queue/attention-aggregate`);
  }
  /** The daemon's parked diagnosis for one rig (workspaces-egy6.7): a verdict per running seat, rig-scoped by name. */
  parkedDiagnosis(rigName: string): Promise<unknown> {
    return this.get(`/api/activity/parked?rig=${encodeURIComponent(rigName)}`);
  }
  rigStatus(rigId: string): Promise<unknown> {
    return this.get(`/api/rigs/${encodeURIComponent(rigId)}/status`);
  }

  // --- rig-stream footer (§4.A row 7: the rig stream read surface) ---
  /** legacy chronological page contract, retained for additive API compatibility */
  streamList(limit = 100, afterSortKey?: string): Promise<unknown> {
    return this.get(`/api/stream/list?limit=${String(limit)}${afterSortKey ? `&afterSortKey=${encodeURIComponent(afterSortKey)}` : ""}`);
  }
  /** newest bounded page of the maintained active stream, returned oldest→newest */
  streamLatest(limit = 5): Promise<unknown> {
    return this.get(`/api/stream/list?limit=${String(limit)}&direction=latest`);
  }

  // --- drive-structure writes (BR-8: EXISTING contracts only; the ONLY two) ---
  /** the web's TerminalLauncher contract: POST /api/terminal/open {view} */
  async terminalViews(): Promise<{ saved: { id: string; name: string; members: { seat: string }[] }[]; rigs: string[] }> {
    return await this.get("/api/terminal/views") as { saved: { id: string; name: string; members: { seat: string }[] }[]; rigs: string[] };
  }
  /** The preview behind "Open terminals". That action opens through `rig terminal open --window`, which composes with
   *  Herdr's layout (without Herdr it stops: the tmux viewer is gone), so preview the same composition: its planId is the
   *  window opener's expected plan. */
  async previewTerminal(view: string): Promise<import("./terminals/terminal-model.js").TerminalPreview> {
    // The interactive TUI has a TTY; measure each preview again after a resize. Unknown stays narrow.
    const columns = process.stdout.isTTY ? process.stdout.columns : undefined;
    const viewport = columns !== undefined && Number.isSafeInteger(columns) && columns > 0 ? `&viewportColumns=${String(columns)}` : "";
    return await this.get(`/api/terminal/preview?view=${encodeURIComponent(view)}&provider=herdr${viewport}`) as import("./terminals/terminal-model.js").TerminalPreview;
  }
  async openTerminal(view: string, expectedPlan?: string): Promise<TerminalOpenResult> {
    const result = (await this.post(`/api/terminal/open`, { view, ...(expectedPlan !== undefined ? { expectedPlan } : {}) })) as TerminalOpenResult;
    if (!Array.isArray(result.opened) || result.opened.length === 0) {
      throw new Error(`terminal open failed: ${result.error ?? result.code ?? ([...new Set(Array.isArray(result.degraded) ? result.degraded.map(m => m.reason) : [])].join("; ") || "no tiles opened")}`);
    }
    return result;
  }
  /** the `rig launch` per-seat contract */
  async launchNode(rigId: string, logicalId: string): Promise<LaunchNodeResult> {
    return (await this.post(`/api/rigs/${encodeURIComponent(rigId)}/nodes/${encodeURIComponent(logicalId)}/launch`, {})) as LaunchNodeResult;
  }

  async startupRequest<T>(route: string, body?: unknown, valid?: (value: unknown) => boolean): Promise<T> {
    const method = body === undefined ? "GET" : "POST";
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/api/startup${route}`, {
        method,
        headers: { ...this.headersFor(method), "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(body === undefined ? 15_000 : 120_000),
      });
    } catch (error) {
      if (isNoAnswer(error)) throw new DaemonUnreachableError(method, `/api/startup${route}`, `${this.baseUrl}/api/startup${route}`, error);
      throw error;
    }
    const result: unknown = await response.json().catch((error: unknown) => {
      if (method === "GET") return this.failRequiredRead(method, `/api/startup${route}`, response.status, `Invalid JSON in required daemon read: GET /api/startup${route}`);
      throw error;
    });
    this.checkRefusal(method, `/api/startup${route}`, response.status, result, method === "GET");
    if (method === "GET" && (!result || typeof result !== "object" || Array.isArray(result) || (valid && !valid(result)) || ("ok" in result && result.ok === false))) {
      this.failRequiredRead(method, `/api/startup${route}`, response.status, `Invalid response to required daemon read: GET /api/startup${route}`);
    }
    const startupResult: StartupResponse = result as Record<string, unknown>;
    if (!response.ok || startupResult.ok === false) throw new StartupRequestError(response.status, startupResult);
    return result as T;
  }
}

/** workspaces-8m9u: the CLI's DaemonClient.homeFetch as the TUI uses it (its origin check and verified transport), for the address the
 *  TUI client resolved. workspaces-06u5: it carries no token. */
export interface HomeTokenTransport {
  fetchFor(resolvedBaseUrl: string): typeof fetch;
  /** The address the CLI's DaemonClient means when given none: this home's daemon (OPENRIG_URL, its recorded endpoint, its
   *  configured target, or the daemon's own endpoint), the one resolver every rig command uses. */
  homeUrl?(): string;
  /** workspaces-06u5 F2: an OPENRIG_URL as the CLI's resolver means it: a pre-upgrade seat's loopback address on this home's daemon
   *  port is that daemon's endpoint, and another loopback address is refused with the cause. Absent (an older CLI): as given. */
  resolveExplicit?(given: string): { url: string } | { refusal: string };
}

/**
 * workspaces-8m9u F3: the CLI's chokepoint, loaded from the CLI entry this TUI runs with (OPENRIG_TUI_CLI_ENTRY, or the bundled one). A
 * CLI without DaemonClient.homeFetch (an older CLI) is refused at start, naming the entry and what it lacks. A mixed CLI and TUI through
 * the override is not a supported mode (CoS ruling, 2026-12-02).
 */
export async function cliHomeTokenTransport(cliEntry: string, load: (moduleUrl: string) => Promise<unknown>): Promise<HomeTokenTransport> {
  const moduleUrl = pathToFileURL(join(dirname(cliEntry), "client.js")).href;
  let cli: { DaemonClient?: unknown; resolveExplicitDaemonUrl?: unknown };
  try {
    cli = (await load(moduleUrl)) as { DaemonClient?: unknown; resolveExplicitDaemonUrl?: unknown };
  } catch (err) {
    throw new Error(`rig tui: cannot load the CLI client beside ${cliEntry} (${err instanceof Error ? err.message : String(err)}). The TUI asks its daemon only through that CLI's DaemonClient.homeFetch, so it will not start without it.`, { cause: err });
  }
  const CliClient = cli.DaemonClient as (new (baseUrl?: string) => { readonly baseUrl: string; homeFetch(): typeof fetch }) | undefined;
  if (typeof CliClient !== "function" || typeof (CliClient.prototype as { homeFetch?: unknown } | undefined)?.homeFetch !== "function") {
    throw new Error(`rig tui: the CLI at ${cliEntry} lacks DaemonClient.homeFetch (an older CLI?). The TUI asks its daemon only through that CLI's chokepoint, so it will not start against it. Point OPENRIG_TUI_CLI_ENTRY at a CLI of the same version, or unset it.`);
  }
  const resolveExplicit = cli.resolveExplicitDaemonUrl as ((given: string) => { url: string } | { refusal: string }) | undefined;
  return {
    fetchFor: (baseUrl) => new CliClient(baseUrl).homeFetch(),
    homeUrl: () => new CliClient().baseUrl,
    ...(typeof resolveExplicit === "function" ? { resolveExplicit: (given: string) => resolveExplicit(given) } : {}),
  };
}

/**
 * workspaces-glpc, workspaces-8m9u: the TUI's client. Every request goes through the CLI's DaemonClient (`home`, for the address this
 * client resolved: --url, then OPENRIG_URL, then the CLI's own home resolver), which owns the origin check and the verified transport;
 * the TUI adds no Authorization of its own. Without the CLI's chokepoint (`home` null) the client uses the plain transport and the
 * default address (defaultDaemonUrl). workspaces-06u5: no token, and no loopback default.
 */
export function homeTokenDaemonClient(baseUrl: string | undefined, home: HomeTokenTransport | null, fetchImpl?: typeof fetch, refusalSink?: RefusalSink): DaemonClient {
  let send: typeof fetch = fetchImpl ?? fetch;
  const transport: typeof fetch = (input, init) => send(input, init);
  // workspaces-06u5 F2: OPENRIG_URL goes through the CLI's resolver when it offers one; a refused address stops the TUI with the cause.
  const envUrl = process.env["OPENRIG_URL"];
  const explicit = baseUrl === undefined && envUrl ? home?.resolveExplicit?.(envUrl) : undefined;
  if (explicit && "refusal" in explicit) throw new Error(`rig tui: ${explicit.refusal}`);
  const resolved = baseUrl ?? explicit?.url ?? envUrl ?? home?.homeUrl?.();
  const client = new DaemonClient({ baseUrl: resolved, fetchImpl: transport, refusalSink });
  if (home) send = home.fetchFor(client.baseUrl);
  return client;
}
