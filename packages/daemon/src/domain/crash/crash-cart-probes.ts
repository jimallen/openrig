// Crash-cart C3 — the probe rules: how a /healthz fetch rejection is classified (unit-tested with an injected fetch) and how
// daemon.json is parsed. Their I/O, the daemon.json read and the process-liveness signal, lives in
// src/adapters/node-crash-cart-probes.ts (workspaces-o9o.161), wired through the crash-cart surface.
import type { DaemonStateFile, HealthzProbe, HealthzProbeResult } from "./crash-cart-detect.js";

/** Collect the TERMINAL ATTEMPTS from a rejection tree — the leaf error nodes that represent an actual
 *  connect attempt. Node/Undici's global fetch wraps a refused socket as an OUTER `TypeError
 *  {message:"fetch failed", code:undefined}` → `cause` (single address), or an `AggregateError` whose
 *  `.errors[]` are the per-address attempts. A node WITH a `cause` or non-empty `errors[]` is a WRAPPER
 *  (it recurses, never counts as a terminal attempt); a node with neither is a terminal attempt — which
 *  may carry a `code` (ECONNREFUSED/ETIMEDOUT/…) or NONE at all. A code-less attempt is retained here,
 *  which a flattened code-Set would erase. Depth-bounded (cycle-safe); a node hit at the cap is treated
 *  as a terminal attempt (its code, typically absent, then counts — conservatively). */
const MAX_WALK_DEPTH = 10; // real Undici chains are 2–3 deep; this is generous. Beyond it = UNRESOLVED.

function collectTerminalAttempts(err: unknown): Array<{ code?: string | undefined; name?: string | undefined; unresolved?: boolean }> {
  const attempts: Array<{ code?: string | undefined; name?: string | undefined; unresolved?: boolean }> = [];
  const onPath = new Set<object>(); // cycle detection by IDENTITY (a back-edge cannot be resolved)
  const visit = (e: unknown, depth: number): void => {
    // A non-object rejection (string/undefined/…) is not a resolvable terminal → unknown (non-refused).
    if (!e || typeof e !== "object") {
      attempts.push({ unresolved: true });
      return;
    }
    const o = e as { code?: unknown; name?: unknown; cause?: unknown; errors?: unknown };
    // CYCLE: this exact object is already on the current path — it cannot be fully resolved → unknown.
    if (onPath.has(o)) {
      attempts.push({ unresolved: true });
      return;
    }
    const children: unknown[] = [];
    if (o.cause) children.push(o.cause);
    if (Array.isArray(o.errors)) children.push(...(o.errors as unknown[]));
    if (children.length === 0) {
      // A FULLY-RESOLVED terminal attempt (no cause, no errors): its own code is real evidence.
      attempts.push({ code: typeof o.code === "string" ? o.code : undefined, name: typeof o.name === "string" ? o.name : undefined });
      return;
    }
    // A WRAPPER (has children). If depth is exhausted, we CANNOT resolve it → record an UNKNOWN attempt;
    // NEVER reinterpret an unresolved wrapper's OWN code as terminal evidence (exhaustion is not evidence).
    if (depth >= MAX_WALK_DEPTH) {
      attempts.push({ unresolved: true });
      return;
    }
    onPath.add(o);
    for (const c of children) visit(c, depth + 1);
    onPath.delete(o);
  };
  visit(err, 0);
  return attempts;
}

/** Classify a fetch REJECTION into a probe result — POSITIVE-FORM predicate (guard/orch rail):
 *  DOWN (refused) ONLY when (a) at least one terminal attempt exists AND (b) EVERY terminal attempt is
 *  recognizably ECONNREFUSED. Anything else — a timeout, an abort, another code, or a CODE-LESS /
 *  unrecognized failure — is ambiguous evidence and stays timeout/unverified (a timeout never promotes to
 *  a confirmed down; the cart never offers RESTORE on partial evidence). "No known-bad sibling" (a negated
 *  code-Set) erased a code-less sibling; "ALL known-good" (this positive form) closes the whole family. */
export function classifyProbeError(err: unknown): HealthzProbeResult {
  const attempts = collectTerminalAttempts(err);
  const refusedUnanimous = attempts.length > 0 && attempts.every((a) => a.code === "ECONNREFUSED");
  return refusedUnanimous ? "refused" : "timeout";
}

export interface ProbeDeps {
  fetch: (url: string, init?: { signal?: AbortSignal }) => Promise<Response>;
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
    return { result: classifyProbeError(e ?? {}) };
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
