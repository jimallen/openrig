import { trailingMarkers } from "../seat-gate-marker.js";

/** Conversation and turn identifiers belong to the seat's own server. */
export type ConversationId = string & { readonly __conversationId: unique symbol };
export type TurnId = string & { readonly __turnId: unique symbol };
export function conversationId(value: string): ConversationId { return value as ConversationId; }
export function turnId(value: string): TurnId { return value as TurnId; }

export interface CodexConversation {
  readonly id: ConversationId;
  readonly runningTurn: TurnId | null;
  readonly queued: readonly string[];
  /** The conversation is idle and its queue is empty: an input point after an earlier write. */
  readonly atInputPoint: boolean;
}
export type SocketWrite = "written" | "nothing_written" | "outcome_unknown" | "target_changed";
/** Called synchronously after connection setup and immediately before sending text. */
export type SocketWriteGuard = () => boolean;
export interface CodexSeatServer {
  look: (seat: string) => Promise<{ kind: "open"; conversation: CodexConversation } | { kind: "unreachable"; reason: string }>;
  enqueue: (seat: string, conversation: ConversationId, text: string, beforeWrite?: SocketWriteGuard) => Promise<SocketWrite>;
  steer: (seat: string, conversation: ConversationId, turn: TurnId, text: string, beforeWrite?: SocketWriteGuard) => Promise<SocketWrite>;
}

/** Only trailing marker lines are delivery markers; a quoted line in a body is ordinary text. */
function containsQueuedMarker(text: string, marker: string): boolean {
  const expected = trailingMarkers(marker)[0];
  return expected !== undefined && trailingMarkers(text).some((m) => m.id === expected.id && m.nonce === expected.nonce);
}

/** A message may have at most one live copy in the seat's server. */
export function decideCodexSocketAttempt(input: {
  conversation: CodexConversation | null;
  marker: string;
  inRollout: boolean | null;
  urgency: "routine" | "urgent";
  steerPending?: boolean;
  enqueuePending?: boolean;
}): { kind: "already_there"; queuedBehindTurn?: boolean } | { kind: "wait" } | { kind: "enqueue" } | { kind: "steer"; turn: TurnId } | { kind: "fallback" } {
  if (input.inRollout === true) return { kind: "already_there" };
  if (input.conversation?.queued.some((text) => containsQueuedMarker(text, input.marker))) {
    return input.conversation.runningTurn !== null ? { kind: "already_there", queuedBehindTurn: true } : { kind: "already_there" };
  }
  if (input.steerPending === true) return { kind: "wait" };
  if (input.enqueuePending === true && (input.conversation?.atInputPoint !== true || input.inRollout === null)) return { kind: "wait" };
  if (input.conversation === null || input.inRollout === null) return { kind: "fallback" };
  if (input.urgency === "urgent" && input.conversation.runningTurn !== null) return { kind: "steer", turn: input.conversation.runningTurn };
  return { kind: "enqueue" };
}
