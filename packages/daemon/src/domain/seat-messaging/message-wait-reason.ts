import type { MessagePauseReason } from "./message-store.js";
import type { MessageId } from "./ports.js";

/**
 * Closed vocabulary of persisted `message_pause_reason` values owned by the seat-messaging domain.
 * Every existing `HopPause` and pump/gate pause reason stays unchanged; adapters parse stored cells
 * through `parseMessagePauseReason` rather than duplicating string lists or unchecked casts.
 */
export const MESSAGE_PAUSE_REASONS: readonly ["busy", "blocked", "guard_held", "seat_stopped", "draft", "agent_absent", "screen_unreadable", "long_no_socket", "far_not_gated", "far_unbound", "runner_held", "runner_starting", "native_queued", "target_ambiguous", "gate_unavailable", "lane_held", "far_held", "far_no_state"] = [
  "busy",
  "blocked",
  "guard_held",
  "seat_stopped",
  "draft",
  "agent_absent",
  "screen_unreadable",
  "long_no_socket",
  "far_not_gated",
  "far_unbound",
  "runner_held",
  "runner_starting",
  "native_queued",
  "target_ambiguous",
  "gate_unavailable",
  "lane_held",
  "far_held",
  "far_no_state",
] as const satisfies readonly MessagePauseReason[];

const PAUSE_REASON_BY_NAME: ReadonlyMap<string, MessagePauseReason> = new Map(
  MESSAGE_PAUSE_REASONS.map((reason) => [reason, reason]),
);

/** Parse a stored pause reason against the closed domain vocabulary (null on absent or unknown values). */
export function parseMessagePauseReason(raw: string | null | undefined): MessagePauseReason | null {
  if (typeof raw !== "string") return null;
  return PAUSE_REASON_BY_NAME.get(raw) ?? null;
}

/** Minimal head-of-queue snapshot needed to explain why a later open row is waiting in FIFO order. */
export interface OpenHeadSnapshot {
  readonly id: MessageId;
  readonly pauseReason: MessagePauseReason | null;
}

/**
 * Domain value object naming why an open pump-carried message row is currently waiting
 * (workspaces-tvpn / decision 36). Constructed only via `deriveMessageWaitReason`, never as ad-hoc
 * strings at call sites.
 *
 * - `paused`: the row itself carries a direct `MessagePauseReason` (e.g. `far_held` at the far gate).
 * - `behind_head`: the row is queued behind an earlier open head row (`headId`), carrying that head's
 *   current `headPauseReason` when paused (e.g. `far_held`, `busy`, `draft`) or `null` when actively
 *   in flight / not yet paused.
 */
export type MessageWaitReason =
  | { readonly kind: "paused"; readonly reason: MessagePauseReason }
  | { readonly kind: "behind_head"; readonly headId: MessageId; readonly headPauseReason: MessagePauseReason | null };

export interface DeriveMessageWaitReasonInput {
  readonly id: MessageId;
  readonly isOpen: boolean;
  readonly pauseReason: MessagePauseReason | null;
  readonly head: OpenHeadSnapshot | null;
}

/** Derive why a row is waiting from its openness, its own pause reason, and its seat's current open head. */
export function deriveMessageWaitReason(input: DeriveMessageWaitReasonInput): MessageWaitReason | null {
  if (!input.isOpen) return null;
  if (input.pauseReason !== null) return { kind: "paused", reason: input.pauseReason };
  if (input.head !== null && input.head.id !== input.id) {
    return { kind: "behind_head", headId: input.head.id, headPauseReason: input.head.pauseReason };
  }
  return null;
}

/** Canonical human-readable description of a `MessageWaitReason`. */
export function formatMessageWaitReason(wait: MessageWaitReason): string {
  if (wait.kind === "paused") return wait.reason;
  return wait.headPauseReason !== null
    ? `behind ${wait.headId} (${wait.headPauseReason})`
    : `behind ${wait.headId}`;
}
