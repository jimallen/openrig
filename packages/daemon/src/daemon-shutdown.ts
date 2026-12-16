import { writeFileSync, renameSync } from "node:fs";

export const DAEMON_SHUTDOWN_TIMEOUT_MS = 10_000;
export const DAEMON_STOP_WAIT_MS: number = DAEMON_SHUTDOWN_TIMEOUT_MS + 2_000;
export const DAEMON_HTTP_CONNECTION_GRACE_MS = 250;
export const DAEMON_SHUTDOWN_RECEIPT = "daemon-shutdown.json";
export interface DaemonShutdownReceipt {
  schema: "openrig.daemon-shutdown/v1";
  pid: number;
  startedAt: string;
  completedAt: string;
  outcome: "clean" | "failed" | "timed-out";
  phase: string;
  failures: { phase: string; error: string }[];
}

interface ServerShutdownHandle {
  close(callback: (error?: Error) => void): unknown;
  closeIdleConnections?: () => void;
}

interface StreamResponse {
  getHeader(name: string): number | string | string[] | undefined;
  writeHead(statusCode: number, ...args: unknown[]): unknown;
  end(): unknown;
  once(event: "close" | "finish", listener: () => void): unknown;
}

/** What a request is, for a receipt: its method and path only (a query can carry a token). */
interface RequestLabel { method: string; path: string; sinceMs: number }

interface UpgradedSocket {
  destroy(): unknown;
  once(event: "close", listener: () => void): unknown;
}

const activeResponses: WeakMap<object, {
  responses: Set<{ response: StreamResponse; contentType?: string; label: RequestLabel }>;
  upgrades: Set<{ socket: UpgradedSocket; label: RequestLabel }>;
  endLateStream?: (response: StreamResponse) => void;
  endLateUpgrade?: (socket: UpgradedSocket) => void;
}> = new WeakMap();

function pathOf(target: string): string {
  try { return new URL(target, "http://request.invalid").pathname; } catch { return "?"; }
}

function mediaTypeOf(contentType: string): string {
  const semi = contentType.indexOf(";");
  return (semi === -1 ? contentType : contentType.slice(0, semi)).trim().toLowerCase();
}

function labelOf(request: unknown): RequestLabel {
  const { method, url } = (request ?? {}) as { method?: unknown; url?: unknown };
  // The path only: no query, no fragment, and for an absolute-form target (wcwk N1) no scheme, host or userinfo.
  const path = typeof url === "string" ? pathOf(url) : "?";
  return { method: typeof method === "string" ? method : "?", path: path || "/", sinceMs: Date.now() };
}

/** Register before requests arrive so shutdown can end SSE and upgraded connections without cutting ordinary requests. */
export function trackHttpServerResponses(server: {
  prependListener(event: "request", listener: (request: unknown, response: StreamResponse) => void): unknown;
  prependListener(event: "upgrade", listener: (request: unknown, socket: UpgradedSocket) => void): unknown;
}, observeRequest?: (request: unknown, response: unknown) => void): void {
  if (activeResponses.has(server)) return;
  const responses: Set<{ response: StreamResponse; contentType?: string; label: RequestLabel }> = new Set();
  const upgrades: Set<{ socket: UpgradedSocket; label: RequestLabel }> = new Set();
  const state: NonNullable<ReturnType<typeof activeResponses.get>> = { responses, upgrades };
  activeResponses.set(server, state);
  // An upgraded connection (the terminal WebSocket) is a stream like SSE: server.close() waits for its socket, so shutdown
  // ends it after the grace period (workspaces-wcwk: an open one held phase=connections until the budget ran out).
  server.prependListener("upgrade", (request, socket) => {
    const tracked = { socket, label: labelOf(request) };
    upgrades.add(tracked);
    socket.once("close", () => upgrades.delete(tracked));
    if (state.endLateUpgrade) setImmediate(() => state.endLateUpgrade?.(socket));
  });
  server.prependListener("request", (_request, response) => {
    try { observeRequest?.(_request, response); } catch { /* Observation cannot change HTTP/shutdown. */ }
    const tracked: { response: StreamResponse; contentType?: string; label: RequestLabel } = { response, label: labelOf(_request) };
    responses.add(tracked);
    const writeHead = response.writeHead.bind(response);
    response.writeHead = function (statusCode, ...args) {
      // writeHead's direct headers are not cached by getHeader (including Hono's adapter).
      const headers = typeof args[0] === "string" ? args[1] : args[0];
      const entries: [string, unknown][] = Array.isArray(headers)
        ? headers.flatMap((name, index) => index % 2 === 0 ? [[String(name), headers[index + 1]] as [string, unknown]] : [])
        : headers && typeof headers === "object" ? Object.entries(headers) : [];
      const directType = entries.find(([name]) => name.toLowerCase() === "content-type")?.[1];
      const rawType = directType ?? response.getHeader("content-type");
      tracked.contentType = Array.isArray(rawType)
        ? rawType.join(", ")
        : typeof rawType === "string" || typeof rawType === "number" ? String(rawType) : "";
      const result = writeHead(statusCode, ...args);
      if (state.endLateStream && mediaTypeOf(tracked.contentType) === "text/event-stream") {
        // Let the handler finish its current synchronous writes before ending it.
        setImmediate(() => state.endLateStream?.(response));
      }
      return result;
    };
    response.once("close", () => responses.delete(tracked));
  });
}

/** The requests and upgraded connections a tracked server still has open, oldest first, as "GET /api/x (1.2 s)". */
export function openHttpRequests(server: object, nowMs: number = Date.now()): string[] {
  const state = activeResponses.get(server);
  if (!state) return [];
  const age = (label: RequestLabel) => `(${(Math.max(0, nowMs - label.sinceMs) / 1000).toFixed(1)} s)`;
  return [
    ...[...state.responses].map(({ label }) => ({ label, text: `${label.method} ${label.path} ${age(label)}` })),
    ...[...state.upgrades].map(({ label }) => ({ label, text: `upgrade ${label.method} ${label.path} ${age(label)}` })),
  ].sort((a, b) => a.label.sinceMs - b.label.sinceMs).map(({ text }) => text);
}

/** Stop accepting requests and end SSE and upgraded connections after the grace period. Ordinary requests
 * keep the existing whole-shutdown budget and cannot produce a premature clean stop. */
export function closeHttpServer(server: ServerShutdownHandle, graceMs: number = DAEMON_HTTP_CONNECTION_GRACE_MS): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const forceCloseTimer = setTimeout(() => {
      try {
        const state = activeResponses.get(server);
        if (state) state.endLateStream = (response) => {
          try { response.end(); } catch (error) { finish(error as Error); }
        };
        if (state) state.endLateUpgrade = (socket) => {
          try { socket.destroy(); } catch (error) { finish(error as Error); }
        };
        for (const { response, contentType: observedType } of state?.responses ?? []) {
          const contentType = mediaTypeOf(String(observedType ?? response.getHeader("content-type") ?? ""));
          if (contentType === "text/event-stream") response.end();
        }
        for (const { socket } of state?.upgrades ?? []) socket.destroy();
        server.closeIdleConnections?.();
      } catch (error) { finish(error as Error); }
    }, graceMs);
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(forceCloseTimer);
      if (error) reject(error);
      else resolve();
    };
    try {
      for (const { response } of activeResponses.get(server)?.responses ?? []) {
        response.once("finish", () => setImmediate(() => server.closeIdleConnections?.()));
      }
      server.close(finish);
      server.closeIdleConnections?.();
    } catch (error) {
      finish(error as Error);
    }
  });
}

/** One budget for the existing sequential cleanup, including its first await.
 * ponytail: this bounds asynchronous shutdown only; a synchronous event-loop
 * wedge still needs identity-checked operator recovery, not another supervisor. */
export function createDaemonShutdown(options: {
  phases: [string, () => unknown][];
  markClean: () => void;
  receiptPath: string;
  timeoutMs?: number | undefined;
  exit?: (code: number) => void;
  log?: (message: string) => void;
  /** What a phase still has open, named in the receipt when the budget runs out during it (method and path, never a query). */
  openWork?: (phase: string) => string[];
}): (signal: string) => void {
  let started = false;
  return (signal) => {
    if (started) return;
    started = true;
    const shutdownState = { finished: false };
    let phase = "starting";
    const startedAt = new Date().toISOString();
    const failures: DaemonShutdownReceipt["failures"] = [];
    const timeoutMs = options.timeoutMs ?? DAEMON_SHUTDOWN_TIMEOUT_MS;
    const log = options.log ?? console.error;
    const exit = options.exit ?? ((code) => process.exit(code));
    const fail = (error: unknown) => {
      failures.push({ phase, error: String(error) });
      log(`[shutdown] ${phase} failed: ${String(error)}`);
    };
    const finish = (outcome: DaemonShutdownReceipt["outcome"]) => {
      if (shutdownState.finished) return;
      shutdownState.finished = true;
      clearTimeout(timer);
      let code = outcome === "clean" ? 0 : 1;
      const receipt: DaemonShutdownReceipt = {
        schema: "openrig.daemon-shutdown/v1", pid: process.pid, startedAt,
        completedAt: new Date().toISOString(), outcome,
        phase: outcome === "clean" ? "complete" : phase, failures,
      };
      try {
        const temp = `${options.receiptPath}.${String(process.pid)}.tmp`;
        writeFileSync(temp, JSON.stringify(receipt) + "\n");
        renameSync(temp, options.receiptPath);
      } catch (error) {
        log(`[shutdown] outcome receipt unavailable: ${String(error)}`);
        code = 1;
      }
      log(`[shutdown] ${outcome}; phase=${receipt.phase}; budget=${String(timeoutMs)}ms; exit=${String(code)}`);
      exit(code);
    };
    // Referenced deliberately: this must also enforce the bound with no servers.
    const timer = setTimeout(() => {
      let open: string[] = [];
      try { open = options.openWork?.(phase) ?? []; } catch { /* The receipt must still be written. */ }
      fail(`whole-shutdown budget exhausted (${String(timeoutMs)}ms); pending effects are unverified${open.length ? `; still open: ${open.join(", ")}` : ""}`);
      finish("timed-out");
    }, timeoutMs);
    log(`OpenRig daemon received ${signal}; shutting down (budget ${String(timeoutMs)}ms)`);
    const isFinished = (): boolean => shutdownState.finished;
    void (async () => {
      for (const [name, run] of options.phases) {
        if (isFinished()) return;
        phase = name;
        try { await run(); } catch (error) { if (!isFinished()) fail(error); }
      }
      if (isFinished()) return;
      if (failures.length === 0) {
        phase = "lifecycle-stop";
        try { options.markClean(); } catch (error) { fail(error); }
      }
      const firstFailure = failures[0];
      if (firstFailure) phase = firstFailure.phase;
      finish(firstFailure ? "failed" : "clean");
    })();
  };
}
