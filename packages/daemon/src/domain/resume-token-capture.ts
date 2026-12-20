// OPR.0.4.3.04 B2 — the PURE, reusable resume-token DERIVE helper.
//
// This is the shared derivation core behind FR-3's adoption-boundary capture
// (SessionReconciler.captureResumeTokenOnAdoption) AND the seat-handover discovered-
// mode capture. It performs REUSE-ONLY, PURE READ derivation — no pane writes,
// no launch, no persistence, no event emission. The CALLER owns persistence
// (updateResumeToken) and event emission (captured / preserved / skipped), so
// each caller keeps its own provenance + audit semantics.
//
// The derived token is credential-class: it is NEVER logged, echoed, or placed
// in any returned message/error. Only the caller's redacted persistence path
// ever touches it. Honest failure = a structured skip reason (no token), never
// a fabricated value.
//
// FR-3's scope is UNCHANGED: this helper is derive-only and does not alter
// which lifecycle ops adopt. It only removes the duplication between the two
// derive sites the ruling asked us to share.

import { ProcessTableUnavailableError } from "./native-process-lineage.js";
import { instantOfProcessStartStamp } from "./process-start-stamp.js";
import { resumeTypeForRuntime, validateResumeToken, type ResumeType } from "./resume-token-validation.js";
import type { SessionName } from "./session-name.js";

export interface ResumeTokenCaptureDeps {
  contextUsageStore?: {
    readSidecar(sessionName: string): { ok: true; data: { session_id?: string; sampled_at?: string } } | { ok: false; reason: string };
  } | null | undefined;
  /** Start time (its identity stamp, domain/process-start-stamp.ts) of the Claude process now in the seat's pane, or null when unknown. */
  claudeProcessStartedAt?: ((sessionName: string) => Promise<string | null>) | null | undefined;
  resumeTokenCapturer?: {
    captureCodexThreadId(sessionName: string): Promise<string | undefined>;
  } | null | undefined;
  /** OPR.0.4.6.PI1 FR-6 — reads the pi-runner's session-state sidecar (the
   *  runner persists sessionFile/sessionId from RPC get_state; a file read,
   *  same posture as the claude-code status-line sidecar). */
  piRunnerStateStore?: {
    readSessionFile(sessionName: string): { ok: true; sessionFile: string } | { ok: false; reason: string };
  } | null | undefined;
  /** Reads the agy seat's hook-authored status sidecar (`conversationId`). */
  agyStateStore?: {
    readConversationId(sessionName: string): { ok: true; conversationId: string } | { ok: false; reason: string };
  } | null | undefined;
}

export type ResumeTokenDeriveResult =
  /** Runtime has no resume token (terminal / unknown) — not a failure, no event. */
  | { outcome: "exempt" }
  /** A required derive dependency is absent (older wiring / test) — silent no-op. */
  | { outcome: "noop" }
  /** A live token was derived + format-validated. The caller persists it. */
  | { outcome: "captured"; resumeType: ResumeType; token: string }
  /** Derivation ran but produced no usable token — the caller emits a skip event. */
  | { outcome: "skipped"; reason: "missing_sidecar" | "parse_error" | "probe_timeout" | "invalid_token" | "stale_sidecar" | "process_table_unavailable" };

/**
 * A Claude sidecar outlives the process that wrote it (#421: a seat that keeps a user's own status
 * line never refreshes it). A sample taken before the pane's current Claude process started can
 * only come from an earlier process, so its session id is not this process's. "earlier" only when
 * both times are known; any other unknown reads "current_or_unknown" (fail-open, as before), except an
 * unreadable process table: "process_table_unavailable", where the caller writes nothing this cycle
 * (workspaces-o9o.72; CoS 2026-11-17: a wrong token opens the wrong conversation, a skipped cycle retries).
 */
/** True only when the sample is known to predate the pane's current Claude process (claudeSidecarAge "earlier"). */
export async function isClaudeSidecarFromEarlierProcess(
  sampledAt: unknown,
  sessionName: SessionName,
  claudeProcessStartedAt: ResumeTokenCaptureDeps["claudeProcessStartedAt"],
): Promise<boolean> {
  return (await claudeSidecarAge(sampledAt, sessionName, claudeProcessStartedAt)) === "earlier";
}

export async function claudeSidecarAge(
  sampledAt: unknown,
  sessionName: string,
  claudeProcessStartedAt: ResumeTokenCaptureDeps["claudeProcessStartedAt"],
): Promise<"earlier" | "current_or_unknown" | "process_table_unavailable"> {
  if (typeof sampledAt !== "string" || !claudeProcessStartedAt) return "current_or_unknown";
  const sampled = Date.parse(sampledAt);
  if (Number.isNaN(sampled)) return "current_or_unknown";
  let startedAt: string | null;
  try { startedAt = await claudeProcessStartedAt(sessionName); } catch (err) {
    return err instanceof ProcessTableUnavailableError ? "process_table_unavailable" : "current_or_unknown";
  }
  // A start stamp names its second (local time), so a sample from the current process is never earlier.
  const started = startedAt ? instantOfProcessStartStamp(startedAt) : null;
  return started !== null && sampled < started ? "earlier" : "current_or_unknown";
}

/**
 * Derive a runtime's resume token from live, read-only sources:
 *   claude-code → the status-line sidecar's session_id (a file read)
 *   codex       → the thread id derived from live pid-keyed logs
 *   pi          → the pi-runner state sidecar's sessionFile (a file read)
 * Returns a structured outcome; never throws for a missing/invalid token
 * (those are honest skips). ANY unexpected throw from a dependency is the
 * caller's to swallow (capture must never fail or block its lifecycle op).
 */
export async function deriveResumeToken(
  input: { runtime: string | null; sessionName: string },
  deps: ResumeTokenCaptureDeps,
): Promise<ResumeTokenDeriveResult> {
  const resumeType = resumeTypeForRuntime(input.runtime);
  if (!resumeType || input.runtime === null) return { outcome: "exempt" }; // terminal / unknown — exempt, not a failure

  const runtime = input.runtime;

  let token: string | undefined;
  if (runtime === "claude-code") {
    if (!deps.contextUsageStore) return { outcome: "noop" }; // dep absent — silent no-op
    const sidecar = deps.contextUsageStore.readSidecar(input.sessionName);
    if (!sidecar.ok) {
      return { outcome: "skipped", reason: sidecar.reason === "parse_error" ? "parse_error" : "missing_sidecar" };
    }
    const sid = sidecar.data.session_id;
    if (typeof sid === "string" && sid.trim().length > 0) token = sid.trim();
    else return { outcome: "skipped", reason: "missing_sidecar" };
    const age = await claudeSidecarAge(sidecar.data.sampled_at, input.sessionName, deps.claudeProcessStartedAt);
    if (age === "earlier") return { outcome: "skipped", reason: "stale_sidecar" };
    if (age === "process_table_unavailable") return { outcome: "skipped", reason: "process_table_unavailable" };
  } else if (runtime === "codex") {
    if (!deps.resumeTokenCapturer) return { outcome: "noop" }; // dep absent — silent no-op
    token = await deps.resumeTokenCapturer.captureCodexThreadId(input.sessionName);
    if (!token) return { outcome: "skipped", reason: "probe_timeout" };
  } else if (runtime === "pi") {
    const stateStore = deps.piRunnerStateStore;
    if (!stateStore) return { outcome: "noop" }; // dep absent — silent no-op
    const state = stateStore.readSessionFile(input.sessionName);
    if (!state.ok) {
      return { outcome: "skipped", reason: state.reason === "parse_error" ? "parse_error" : "missing_sidecar" };
    }
    if (state.sessionFile.trim().length > 0) token = state.sessionFile.trim();
    else return { outcome: "skipped", reason: "missing_sidecar" };
  } else if (runtime === "agy") {
    const stateStore = deps.agyStateStore;
    if (!stateStore) return { outcome: "noop" };
    const state = stateStore.readConversationId(input.sessionName);
    if (!state.ok) {
      return { outcome: "skipped", reason: state.reason === "parse_error" ? "parse_error" : "missing_sidecar" };
    }
    if (state.conversationId.trim().length > 0) token = state.conversationId.trim();
    else return { outcome: "skipped", reason: "missing_sidecar" };
  } else {
    return { outcome: "noop" }; // resumeType set but runtime is not one we derive — defensive
  }

  // Defensive format validation before the caller persists — a malformed token
  // is an honest skip, never a bad write (validity-before-rank).
  const validation = validateResumeToken(runtime, token);
  if (!validation.ok) return { outcome: "skipped", reason: "invalid_token" };

  return { outcome: "captured", resumeType: validation.resumeType, token: validation.token };
}
