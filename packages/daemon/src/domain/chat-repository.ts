import type { RigId } from "./rig-id.js";
import type { ChatSearchResult } from "./history-query.js";
import type { StoredTime, TimeText } from "./time-values.js";

export interface ChatMessage {
  id: string;
  rigId: RigId;
  sender: string;
  kind: string;
  body: string;
  topic: string | null;
  createdAt: StoredTime;
}

export interface HistoryOptions {
  topic?: string | undefined;
  limit?: number | undefined;
  after?: string | undefined;
  since?: TimeText | undefined;
  sender?: string | undefined;
}

/** The chat aggregate's persistence and query contract. */
export interface ChatMessages {
  send(rigId: RigId, sender: string, body: string): ChatMessage;
  sendTopic(rigId: RigId, sender: string, topic: string, body?: string): ChatMessage;
  topicStarted(rigId: RigId, topic: string): boolean;
  history(rigId: RigId, opts?: HistoryOptions): ChatMessage[];
  /** Uses the same timestamp validity rules as history's since filter. */
  timestampParses(value: string): boolean;
  latest(rigId: RigId, count: number): ChatMessage[];
  searchChat(rigId: RigId, pattern: string): ChatMessage[];
  clear(rigId: RigId): { deleted: number };
}

/** The history query's view of chat results. */
export function chatSearch(messages: ChatMessages): (rigId: RigId, pattern: string) => ChatSearchResult[] {
  return (rigId: RigId, pattern: string) => messages.searchChat(rigId, pattern).map((m) => ({
    sender: m.sender, body: m.body, createdAt: m.createdAt.text,
  }));
}
