import type { DeliveryOutcome } from "./watchdog-policy-engine.js";
import { isUnconfirmedHcSend, type OutboxCustody } from "./outbox-handler.js";
import type { ObligationCheck } from "./seat-messaging/ports.js";
import { HANDED_TO_PUMP } from "./session-transport.js";

/** The part of a transport send's result a watchdog wake reads. */
export interface WatchdogSendResult {
  ok: boolean;
  sent?: boolean;
  outcome?: string;
  reason?: string;
  error?: string;
  outboxIds?: string[];
}

/**
 * A watchdog wake's delivery status from the transport's result. A send to an hc seat the core may still deliver (or whose reply
 * was lost) is `unconfirmed`, never `failed`: the engine leaves a failed wake's receipt unbanked so the next scan sends it again,
 * and the wake's delivery id gives the same token on every attempt, which only finds a copy already on the screen, not one the core
 * is still holding for a person who is typing. A second send would queue the wake twice.
 *
 * A wake the pump took is `ok`: its row is committed, so the pump carries it until the gate records it, and the receipt banks at commit.
 * A later scan of the same occurrence is the same id, so a resend adds no row.
 */
export function watchdogDeliveryOutcome(result: WatchdogSendResult, continuityActionCompleted: boolean): DeliveryOutcome {
  const details = { ...(result.reason !== undefined ? { reason: result.reason } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}), continuityActionCompleted };
  if (result.reason === HANDED_TO_PUMP) return { status: "ok", ...details };
  if (result.outcome === "retained") return { status: "retained", ...(result.outboxIds ? { outboxIds: result.outboxIds } : {}), ...details };
  if (result.ok) return { status: "ok", ...details };
  // This invocation's sent:false does not rule out an earlier or concurrent delivery.
  if (isUnconfirmedHcSend(result) || result.sent === true) return { status: "unconfirmed", ...details };
  if (result.reason !== undefined && DEFINITELY_UNSENT_REASONS.has(result.reason)) return { status: "failed", ...details };
  return { status: "unconfirmed", ...details };
}

/**
 * Only reasons proving that no attempt under this delivery id could have delivered; unknown reasons remain unconfirmed.
 * Pinned by `watchdog-pre-attempt-refusal-census.test.ts`: no listed reason is ever returned with `sent: true` or after
 * a socket write, paste, or Enter (except `send_failed` inside `!textResult.ok` per A2), and deterministic bad-payload
 * refusals (`empty_message`, `message_too_large`) stay excluded to avoid retry spam.
 */
export const DEFINITELY_UNSENT_REASONS: ReadonlySet<string> = new Set([
  // Original 4 (xlcs A3):
  "message_not_recorded", "replace_key_unsupported", "seat_identity_ambiguous", "send_failed",
  // Verified transient pre-attempt seat/transport/guard refusals (workspaces-40fq):
  "session_missing", "tmux_unavailable", "transport_unavailable", "target_needs_input",
  "target_runtime_not_running", "target_runtime_unverified", "target_runner_unverified",
  "guard_target_changed", "guard_target_unknown", "guard_unavailable",
]);

/** Once send was entered, an exception cannot prove that the seat saw nothing. */
export function watchdogThrownOutcome(stage: "before-send" | "in-send", error: unknown, continuityActionCompleted: boolean): DeliveryOutcome {
  return { status: stage === "before-send" ? "failed" : "unconfirmed", reason: stage === "before-send" ? "thrown_before_send" : "thrown_in_send",
    error: error instanceof Error ? error.message : String(error), continuityActionCompleted };
}

/**
 * Whether a wake's row is still wanted, read by the pump at every attempt (`guard-watchdog-`, with the job in `auditPointer`). Two rules:
 * a newer occurrence of the job ends an older row that never went out, so a stopped or busy seat does not stack reminders (design S4, M7);
 * and a generation-bound job's wake stops at a target that has handed over, the engine's fire-time gate held at attempt time, which is later (N5).
 * An unknown live generation fails open, as that gate does. Anything else goes on, labelled if the seat changed hands.
 */
export function watchdogWakeObligation(deps: { outbox: OutboxCustody; targetGenerationOf: (jobId: string) => string | null; liveGenerationOf: (seat: string) => string | null }): ObligationCheck {
  return (message) => {
    const jobId = message.auditPointer;
    if (jobId === null) return null;
    const target = deps.targetGenerationOf(jobId);
    const live = target === null ? null : deps.liveGenerationOf(message.seat);
    if (target !== null && live !== null && live !== target) return `watchdog job ${jobId} is bound to generation ${target}, and ${message.seat} is now ${live}`;
    if (message.attempts === 0 && deps.outbox.hasNewerOpenWatchdogWake(message.id, jobId)) return `a newer occurrence of watchdog job ${jobId} replaces this one`;
    return null;
  };
}
