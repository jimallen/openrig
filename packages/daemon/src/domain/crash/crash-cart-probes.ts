// Crash-cart C3 — the probe rules: what a failed /healthz fetch means (unit-tested with an injected fetch) and how
// daemon.json is parsed. Their I/O, the daemon.json read, the process-liveness signal and the reading of a fetch
// rejection (workspaces-ca02.6), lives in src/adapters/node-crash-cart-probes.ts (workspaces-o9o.161), wired through the crash-cart surface.
import type { DaemonStateFile, HealthzProbe, HealthzProbeResult } from "./crash-cart-detect.js";

/** How a /healthz fetch failed, in the domain's words (workspaces-ca02.6). The node adapter
 *  (adapters/node-crash-cart-probes.ts: healthzFetchFailureOf) reads the platform's rejection once:
 *  `connection_refused` only when every connect attempt in it was refused; anything else — a timeout, an
 *  abort, another code, no code, or a rejection it cannot resolve — is `unresolved`. */
export type HealthzFetchFailure = "connection_refused" | "unresolved";

/** The probe result of a failed fetch — POSITIVE FORM (guard/orch rail): DOWN (refused) ONLY on a refused
 *  connection. Unresolved evidence stays timeout/unverified: a timeout never promotes to a confirmed down, and the
 *  cart never offers RESTORE on partial evidence. */
export function probeResultOf(failure: HealthzFetchFailure): HealthzProbeResult {
  return failure === "connection_refused" ? "refused" : "timeout";
}

export interface ProbeDeps {
  fetch: (url: string, init?: { signal?: AbortSignal }) => Promise<Response>;
  /** Reads the fetch's rejection into the domain's words (the node adapter: healthzFetchFailureOf). */
  fetchFailureOf: (rejection: unknown) => HealthzFetchFailure;
  timeoutMs?: number;
}

export const MAX_HEALTH_BODY_BYTES: number = 16 * 1024;

/** Translate a bounded health response before interpreting its HTTP status. */
export function healthzAnswerOf(status: number, bodyText: string | null): HealthzProbe {
  try {
    const parsed: unknown = bodyText === null || new TextEncoder().encode(bodyText).byteLength > MAX_HEALTH_BODY_BYTES ? null : JSON.parse(bodyText);
    const body = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    const whatToDo = typeof body?.["what_to_do"] === "string" ? body["what_to_do"].trim() : "";
    if (whatToDo) return { result: "guided", guidance: { status, error: typeof body?.["error"] === "string" ? body["error"] : `HTTP ${status}`, whatToDo }, status };
  } catch { /* Invalid JSON is unguided. */ }
  return { result: status >= 200 && status < 300 ? "answered" : "not-openrig", status };
}

/** Read at most the configured byte cap while the probe's original deadline is active. */
export async function boundedHealthBody(response: Pick<Response, "body">, signal: AbortSignal): Promise<string | null> {
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    if (!response.body) return null;
    reader = response.body.getReader();
  } catch { return null; }
  const chunks: Uint8Array[] = [];
  let size = 0;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error("health body deadline exceeded"));
    if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    while (true) {
      const part = await Promise.race([reader.read(), aborted]);
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_HEALTH_BODY_BYTES) return null;
      chunks.push(part.value);
    }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return new TextDecoder().decode(bytes);
  } catch { return null; }
  finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
    void reader.cancel().catch(() => {});
  }
}

/** Probe one daemon health response within one deadline; refusal guidance is decisive. */
export async function probeHealthz(url: string, deps: ProbeDeps): Promise<HealthzProbe> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? 800);
  try {
    const res = await deps.fetch(url, { signal: controller.signal });
    return healthzAnswerOf(res.status, await boundedHealthBody(res, controller.signal));
  } catch (e) {
    return { result: probeResultOf(deps.fetchFailureOf(e ?? {})) };
  } finally { clearTimeout(timer); }
}

/** Parse daemon.json's text into the {pid,port,host} record, or undefined when it is malformed (treated as "no state file"). */
export function parseDaemonState(content: string): DaemonStateFile | undefined {
  try {
    const j = JSON.parse(content) as { pid?: unknown; port?: unknown; host?: unknown };
    if (typeof j.pid === "number" && typeof j.port === "number") {
      return { pid: j.pid, port: j.port, host: typeof j.host === "string" ? j.host : undefined };
    }
    return undefined;
  } catch {
    return undefined;
  }
}
