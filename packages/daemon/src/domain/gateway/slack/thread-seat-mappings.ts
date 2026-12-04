import type { Instant, StoredTime } from "../../time-values.js";

/** A thread root's persisted mapping; a stored time keeps unreadable historical text. */
export interface StoredThreadMapping {
  threadTs: string;
  channel: string;
  human: string;
  seat: string;
  conversationId: string;
  state: "open" | "closed";
  openedAt: StoredTime;
  /** SQLite may hold a non-text value in a damaged row; retain it for the legacy reader. */
  closedAt: StoredTime | { readonly nonText: unknown } | null;
}

export interface NewThreadMapping {
  threadTs: string;
  channel: string;
  human: string;
  seat: string;
  conversationId: string;
}

export interface ThreadPartMapping {
  messageTs: string;
  channel: string;
  threadTs: string;
  seat: string;
  conversationId: string;
}

/** Slack thread and posted-part mapping questions. Each write is a single store operation. */
export interface ThreadSeatMappings {
  open(mapping: NewThreadMapping, openedAt: Instant): void;
  byThread(threadTs: string): StoredThreadMapping | null;
  openForPair(human: string, seat: string): StoredThreadMapping | null;
  openForConversation(human: string, seat: string, conversationId: string): StoredThreadMapping | null;
  byConversation(conversationId: string): StoredThreadMapping | null;
  hasThread(threadTs: string): boolean;
  recordPart(mapping: ThreadPartMapping): void;
  partOf(messageTs: string, channel: string): { threadTs: string; seat: string; conversationId: string } | null;
  close(threadTs: string, closedAt: Instant): void;
}
