/** A record's size is never inferred when its path or metadata is unavailable. */
export type ConversationSize =
  | { state: "known"; bytes: number }
  | { state: "unknown"; reason: string };

export interface SeatConversationRecord {
  sizeOf(seat: { nodeId: import("./node-id.js").NodeId; runtime: string | null; sessionName: string | null }): ConversationSize;
}

export function conversationSizeHealth(size: ConversationSize, threshold: number): ConversationSize | { state: "known"; bytes: number; large: boolean } {
  return size.state === "unknown" ? size : { ...size, large: size.bytes >= threshold };
}
