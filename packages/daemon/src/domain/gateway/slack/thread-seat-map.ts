// S10 — the thread↔seat MAP (FROM-SCRATCH §4.4): deterministic thread routing state.
// One mapping per Slack thread root: thread, channel, human, seat, conversation and state.
// Zero LLM inference anywhere near routing — a reply routes by exact thread_ts lookup or it is
// UNMAPPED (and unmapped is a first-class outcome routed to the orchestrator's unrouted-signal
// row, never dropped, never guessed).
//
// Rebuildability: every posted root ALSO stamps its queue row with a structured transition note
// (`slack-posted thread_ts=… message_ts=… channel=… human=… seat=…` — see stampFormat/parse
// below). rebuildFromStamps() re-derives the table from those stamps, so the map is a cache of
// queue-row truth, not a second source that can silently diverge.
//
// #899 — every message OpenRig posts into a thread for an ask has a part mapping with its own
// ask and seat (the thread's root may belong to another ask), so a reaction on it can find its ask. Its
// stamp names its own message_ts and the thread's thread_ts; the root queries below never see these.

import { instantOf, type Instant } from "../../time-values.js";
import type { NewThreadMapping, StoredThreadMapping, ThreadPartMapping, ThreadSeatMappings } from "./thread-seat-mappings.js";

export interface ThreadMapping {
  threadTs: string;
  channel: string;
  human: string;
  seat: string;
  conversationId: string;
  state: "open" | "closed";
  openedAt: string;
  closedAt?: string | null;
}

export const SLACK_POSTED_STAMP_PREFIX = "slack-posted";

/** The structured queue-row stamp for a posted thread root (the rebuild source). */
export function formatPostedStamp(m: { threadTs: string; messageTs: string; channel: string; human: string; seat: string; conversationId: string }): string {
  return `${SLACK_POSTED_STAMP_PREFIX} thread_ts=${m.threadTs} message_ts=${m.messageTs} channel=${m.channel} human=${m.human} seat=${m.seat} conversation=${m.conversationId}`;
}

/** Parse a posted stamp (null when the note is not one). Field order is not significant. */
export function parsePostedStamp(note: string): { threadTs: string; messageTs: string; channel: string; human: string; seat: string; conversationId: string } | null {
  if (!note.startsWith(SLACK_POSTED_STAMP_PREFIX + " ")) return null;
  const fields: Map<string, string> = new Map();
  for (const token of note.slice(SLACK_POSTED_STAMP_PREFIX.length + 1).split(/\s+/)) {
    const eq = token.indexOf("=");
    if (eq > 0) fields.set(token.slice(0, eq), token.slice(eq + 1));
  }
  const threadTs = fields.get("thread_ts");
  const messageTs = fields.get("message_ts");
  const channel = fields.get("channel");
  const human = fields.get("human");
  const seat = fields.get("seat");
  const conversationId = fields.get("conversation");
  if (!threadTs || !messageTs || !channel || !human || !seat || !conversationId) return null;
  return { threadTs, messageTs, channel, human, seat, conversationId };
}

function publicMapping(row: StoredThreadMapping | null): ThreadMapping | null {
  if (!row) return null;
  // The old SQLite reader returned a damaged non-text closed_at unchanged, despite its public type.
  const closedAt = row.closedAt === null ? null : "nonText" in row.closedAt
    ? row.closedAt.nonText as string : row.closedAt.text;
  return { ...row, openedAt: row.openedAt.text, closedAt };
}

export class ThreadSeatMap {
  private readonly mappings: ThreadSeatMappings;
  private readonly now: () => Date;
  constructor(
    mappings: ThreadSeatMappings,
    now: () => Date = () => new Date(),
  ) {
    this.mappings = mappings;
    this.now = now;
  }

  private currentInstant(): Instant {
    const date = this.now();
    date.toISOString(); // Preserve the clock's original RangeError for an invalid date.
    return instantOf(date);
  }

  /** A replayed root keeps its original row. */
  open(mapping: NewThreadMapping): void {
    this.mappings.open(mapping, this.currentInstant());
  }

  /** Closed roots still route to their mapped seat. */
  resolveByThread(threadTs: string): ThreadMapping | null {
    return publicMapping(this.mappings.byThread(threadTs));
  }

  resolveOpenForPair(human: string, seat: string): ThreadMapping | null {
    return publicMapping(this.mappings.openForPair(human, seat));
  }

  resolveOpenForConversation(human: string, seat: string, conversationId: string): ThreadMapping | null {
    return publicMapping(this.mappings.openForConversation(human, seat, conversationId));
  }

  resolveByConversation(conversationId: string): ThreadMapping | null {
    return publicMapping(this.mappings.byConversation(conversationId));
  }

  recordPart(mapping: ThreadPartMapping): void {
    this.mappings.recordPart(mapping);
  }

  partOf(messageTs: string, channel: string): { threadTs: string; seat: string; conversationId: string } | null {
    return this.mappings.partOf(messageTs, channel);
  }

  close(threadTs: string): void {
    this.mappings.close(threadTs, this.currentInstant());
  }

  /** Rebuild from queue-row stamps without overwriting existing roots or parts. */
  rebuildFromStamps(stamps: string[]): { inserted: number; skipped: number } {
    let inserted = 0;
    let skipped = 0;
    for (const note of stamps) {
      const m = parsePostedStamp(note);
      if (!m) { skipped++; continue; }
      if (m.messageTs !== m.threadTs) {
        if (this.partOf(m.messageTs, m.channel)) { skipped++; continue; }
        this.recordPart({ messageTs: m.messageTs, channel: m.channel, threadTs: m.threadTs, seat: m.seat, conversationId: m.conversationId });
        inserted++;
        continue;
      }
      if (this.mappings.hasThread(m.threadTs)) { skipped++; continue; }
      this.open({ threadTs: m.threadTs, channel: m.channel, human: m.human, seat: m.seat, conversationId: m.conversationId });
      inserted++;
    }
    return { inserted, skipped };
  }
}
