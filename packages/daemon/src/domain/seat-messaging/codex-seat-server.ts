/** Conversation and turn identifiers belong to the seat's own server. */
export type ConversationId = string & { readonly __conversationId: unique symbol };
export type TurnId = string & { readonly __turnId: unique symbol };
export function conversationId(value: string): ConversationId { return value as ConversationId; }
export function turnId(value: string): TurnId { return value as TurnId; }

export interface CodexConversation {
  readonly id: ConversationId;
  readonly runningTurn: TurnId | null;
  readonly queued: readonly string[];
}
export type SocketWrite = "written" | "nothing_written" | "outcome_unknown";
export interface CodexSeatServer {
  look(seat: string): Promise<{ kind: "open"; conversation: CodexConversation } | { kind: "unreachable"; reason: string }>;
  enqueue(seat: string, conversation: ConversationId, text: string): Promise<SocketWrite>;
  steer(seat: string, conversation: ConversationId, turn: TurnId, text: string): Promise<SocketWrite>;
}

/** Only trailing marker lines are delivery markers; a quoted line in a body is ordinary text. */
function containsQueuedMarker(text: string, marker: string): boolean {
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  let end = lines.length;
  while (end > 0 && (lines[end - 1] === "" || /^<\/(?:cross-session-message|pasted_content(?: id="[^"]*")?)>$/.test(lines[end - 1]!))) end--;
  while (end > 0 && /^\[openrig-msg [A-Za-z0-9._:-]+:[a-f0-9]{16,64}\]$/.test(lines[end - 1]!)) {
    if (lines[--end] === marker) return true;
  }
  return false;
}

/** A message may have at most one live copy in the seat's server. */
export function decideCodexSocketAttempt(input: {
  conversation: CodexConversation | null;
  marker: string;
  inRollout: boolean | null;
  urgency: "routine" | "urgent";
  steerPending?: boolean;
}): { kind: "already_there" } | { kind: "wait" } | { kind: "enqueue" } | { kind: "steer"; turn: TurnId } | { kind: "fallback" } {
  if (input.inRollout === true || input.conversation?.queued.some((text) => containsQueuedMarker(text, input.marker))) return { kind: "already_there" };
  if (input.steerPending === true) return { kind: "wait" };
  if (input.conversation === null || input.inRollout === null) return { kind: "fallback" };
  if (input.urgency === "urgent" && input.conversation.runningTurn !== null) return { kind: "steer", turn: input.conversation.runningTurn };
  return { kind: "enqueue" };
}
