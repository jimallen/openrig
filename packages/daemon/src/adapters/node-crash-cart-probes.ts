// node-crash-cart-probes.ts — crash-cart's probe I/O (workspaces-o9o.161): the daemon.json read and the process-liveness signal.
// workspaces-ca02.6: and the reading of a /healthz fetch rejection into the domain's words (healthzFetchFailureOf).
// The rules stay in the domain (domain/crash/crash-cart-probes.ts: probeResultOf, probeHealthz, parseDaemonState).
import { join } from "node:path";
import { DAEMON_STATE_POLICY } from "../domain/credential-file.js";
import type { DaemonStateFile } from "../domain/crash/crash-cart-detect.js";
import { parseDaemonState, type HealthzFetchFailure, type ProbeDeps } from "../domain/crash/crash-cart-probes.js";
import { readOwnFile } from "./node-credential-file-reader.js";
import { boundedHealthBody } from "./healthz-response-body.js";

/** Translate Fetch responses to bounded health evidence before domain classification. */
export function healthzRequestFromFetch(fetchImpl: (url: string, init?: { signal?: AbortSignal }) => Promise<Response>): ProbeDeps["requestHealth"] {
  return async (url, signal) => {
    const response = await fetchImpl(url, { signal });
    return { status: response.status, bodyText: await boundedHealthBody(response, signal) };
  };
}

/** True if `pid` is a live process. `process.kill(pid, 0)` throws ESRCH when absent, EPERM when it
 *  exists but we can't signal it (still alive). */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Read + parse `$OPENRIG_HOME/daemon.json` → the {pid,port,host} record, or undefined if absent or
 *  malformed (treated as "no state file"). Read under the credential rule (workspaces-o9o.160): a link or another user's
 *  daemon.json is not used; group/other write on our own is narrowed. */
export function readDaemonJson(openrigHome: string): DaemonStateFile | undefined {
  const read = readOwnFile(join(openrigHome, "daemon.json"), DAEMON_STATE_POLICY);
  return read.ok ? parseDaemonState(read.content) : undefined;
}

/** Collect the TERMINAL ATTEMPTS from a rejection tree — the leaf error nodes that represent an actual
 *  connect attempt. Node/Undici's global fetch wraps a refused socket as an OUTER `TypeError
 *  {message:"fetch failed", code:undefined}` → `cause` (single address), or an `AggregateError` whose
 *  `.errors[]` are the per-address attempts. A node WITH a `cause` or non-empty `errors[]` is a WRAPPER
 *  (it recurses, never counts as a terminal attempt). A node with an EMPTY `errors[]` and no `cause` is an
 *  aggregate holding no attempt at all: UNRESOLVED, whatever its own code says (workspaces-ca02.6, exec-cos
 *  ruling 2026-12-12: fail closed; Node's own NodeAggregateError([]) carries no code). A node with neither
 *  `cause` nor `errors` is a terminal attempt — which may carry a `code` (ECONNREFUSED/ETIMEDOUT/…) or NONE
 *  at all. A code-less attempt is retained here, which a flattened code-Set would erase. Depth-bounded
 *  (cycle-safe); a wrapper hit at the cap is UNRESOLVED (exhaustion is not evidence). */
const MAX_WALK_DEPTH = 10; // real Undici chains are 2–3 deep; this is generous. Beyond it = UNRESOLVED.

function collectTerminalAttempts(err: unknown): Array<{ code?: string | undefined; unresolved?: boolean }> {
  const attempts: Array<{ code?: string | undefined; unresolved?: boolean }> = [];
  const onPath = new Set<object>(); // cycle detection by IDENTITY (a back-edge cannot be resolved)
  const visit = (e: unknown, depth: number): void => {
    // A non-object rejection (string/undefined/…) is not a resolvable terminal → unknown (non-refused).
    if (!e || typeof e !== "object") {
      attempts.push({ unresolved: true });
      return;
    }
    const o = e as { code?: unknown; cause?: unknown; errors?: unknown };
    // CYCLE: this exact object is already on the current path — it cannot be fully resolved → unknown.
    if (onPath.has(o)) {
      attempts.push({ unresolved: true });
      return;
    }
    const children: unknown[] = [];
    if (o.cause) children.push(o.cause);
    if (Array.isArray(o.errors)) children.push(...(o.errors as unknown[]));
    if (children.length === 0) {
      // An aggregate with no attempts in it (errors: [], no cause) is not evidence of any attempt → unknown.
      if (Array.isArray(o.errors)) {
        attempts.push({ unresolved: true });
        return;
      }
      // A FULLY-RESOLVED terminal attempt (no cause, no errors): its own code is real evidence.
      attempts.push({ code: typeof o.code === "string" ? o.code : undefined });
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

/** Read a fetch REJECTION into the domain's words — POSITIVE FORM: `connection_refused` ONLY when (a) at
 *  least one terminal attempt exists AND (b) EVERY terminal attempt is recognizably ECONNREFUSED. Anything
 *  else — a timeout, an abort, another code, a CODE-LESS / unrecognized failure, or an unresolved node — is
 *  `unresolved`. "No known-bad sibling" (a negated code-Set) erased a code-less sibling; "ALL known-good"
 *  (this positive form) closes the whole family. */
export function healthzFetchFailureOf(rejection: unknown): HealthzFetchFailure {
  const attempts = collectTerminalAttempts(rejection);
  return attempts.length > 0 && attempts.every((a) => a.code === "ECONNREFUSED") ? "connection_refused" : "unresolved";
}
