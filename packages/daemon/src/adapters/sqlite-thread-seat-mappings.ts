import type Database from "better-sqlite3";
import { storedTimeOf, type Instant } from "../domain/time-values.js";
import type { NewThreadMapping, StoredThreadMapping, ThreadPartMapping, ThreadSeatMappings } from "../domain/gateway/slack/thread-seat-mappings.js";

// Slack's post timestamp, not opened_at: a rebuild changes opened_at; text breaks equal numeric ties.
const NEWEST_ROOT_FIRST = "CAST(thread_ts AS REAL) DESC, thread_ts DESC";

export class SqliteThreadSeatMappings implements ThreadSeatMappings {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }

  open(m: NewThreadMapping, openedAt: Instant): void {
    this.db.prepare(`INSERT INTO thread_seat_map (thread_ts, channel, human, seat, conversation_id, state, opened_at)
      VALUES (?, ?, ?, ?, ?, 'open', ?) ON CONFLICT(thread_ts) DO NOTHING`)
      .run(m.threadTs, m.channel, m.human, m.seat, m.conversationId, openedAt);
  }

  byThread(threadTs: string): StoredThreadMapping | null {
    return project(this.db.prepare(`SELECT * FROM thread_seat_map WHERE thread_ts = ?`).get(threadTs));
  }

  openForPair(human: string, seat: string): StoredThreadMapping | null {
    return project(this.db.prepare(`SELECT * FROM thread_seat_map WHERE human = ? AND seat = ? AND state = 'open' ORDER BY ${NEWEST_ROOT_FIRST} LIMIT 1`).get(human, seat));
  }

  openForConversation(human: string, seat: string, conversationId: string): StoredThreadMapping | null {
    return project(this.db.prepare(`SELECT * FROM thread_seat_map
      WHERE human = ? AND seat = ? AND conversation_id = ? AND state = 'open'
      ORDER BY ${NEWEST_ROOT_FIRST} LIMIT 1`).get(human, seat, conversationId));
  }

  byConversation(conversationId: string): StoredThreadMapping | null {
    return project(this.db.prepare(`SELECT * FROM thread_seat_map WHERE conversation_id = ? ORDER BY ${NEWEST_ROOT_FIRST} LIMIT 1`).get(conversationId));
  }

  hasThread(threadTs: string): boolean {
    return this.db.prepare(`SELECT 1 FROM thread_seat_map WHERE thread_ts = ?`).get(threadTs) !== undefined;
  }

  recordPart(m: ThreadPartMapping): void {
    this.db.prepare(`INSERT INTO thread_part_map (message_ts, channel, thread_ts, seat, conversation_id) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(channel, message_ts) DO NOTHING`).run(m.messageTs, m.channel, m.threadTs, m.seat, m.conversationId);
  }

  partOf(messageTs: string, channel: string): { threadTs: string; seat: string; conversationId: string } | null {
    const row = this.db.prepare(`SELECT thread_ts, seat, conversation_id FROM thread_part_map WHERE message_ts = ? AND channel = ?`)
      .get(messageTs, channel) as { thread_ts: string; seat: string; conversation_id: string } | undefined;
    return row ? { threadTs: row.thread_ts, seat: row.seat, conversationId: row.conversation_id } : null;
  }

  close(threadTs: string, closedAt: Instant): void {
    this.db.prepare(`UPDATE thread_seat_map SET state = 'closed', closed_at = ? WHERE thread_ts = ?`).run(closedAt, threadTs);
  }
}

function project(value: unknown): StoredThreadMapping | null {
  if (!value) return null;
  const row = value as ThreadSeatRow;
  return {
    threadTs: String(row.thread_ts), channel: String(row.channel), human: String(row.human), seat: String(row.seat),
    conversationId: String(row.conversation_id), state: row.state === "closed" ? "closed" : "open",
    openedAt: storedTimeOf(String(row.opened_at)),
    closedAt: row.closed_at == null ? null : typeof row.closed_at === "string"
      ? storedTimeOf(row.closed_at) : { nonText: row.closed_at },
  };
}

// Unvalidated wire or storage fields remain unknown until their existing checks.
type ThreadSeatRow = Record<string, unknown> & Partial<Record<"channel" | "closed_at" | "conversation_id" | "human" | "opened_at" | "seat" | "state" | "thread_ts", unknown>>;
