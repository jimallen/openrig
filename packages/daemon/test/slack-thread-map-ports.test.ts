import { clockReading } from "./helpers/clock-reading.js";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("Slack thread mapping persistence boundary", () => {
  it("Slack thread mapping domain owns no SQLite handle or SQL", () => {
    const source = readFileSync("src/domain/gateway/slack/thread-seat-map.ts", "utf8");
    const adapter = readFileSync("src/adapters/sqlite-thread-seat-mappings.ts", "utf8");
    expect(adapter).toMatch(/from ["']better-sqlite3["']/);
    expect(adapter).toMatch(/\.prepare\s*\(/);
    expect(source).not.toMatch(/from ["']better-sqlite3["']/);
    expect(source).not.toMatch(/\.prepare\s*\(/);
  });
});

import Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { threadSeatMapSchema } from "../src/db/migrations/072_thread_seat_map.js";
import { threadPartMapSchema } from "../src/db/migrations/097_thread_part_map.js";
import { SqliteThreadSeatMappings } from "../src/adapters/sqlite-thread-seat-mappings.js";
import { ThreadSeatMap, formatPostedStamp } from "../src/domain/gateway/slack/thread-seat-map.js";
import { InvalidTimeValueError, storedTimeOf, type Instant } from "../src/domain/time-values.js";
import type { NewThreadMapping, StoredThreadMapping, ThreadPartMapping, ThreadSeatMappings } from "../src/domain/gateway/slack/thread-seat-mappings.js";

class MemoryThreadSeatMappings implements ThreadSeatMappings {
  private readonly roots: Map<string, StoredThreadMapping> = new Map();
  private readonly parts: Map<string, ThreadPartMapping> = new Map();
  open(mapping: NewThreadMapping, openedAt: Instant): void {
    if (!this.roots.has(mapping.threadTs)) this.roots.set(mapping.threadTs, { ...mapping, state: "open", openedAt: storedTimeOf(openedAt), closedAt: null });
  }
  byThread(threadTs: string): StoredThreadMapping | null { return this.roots.get(threadTs) ?? null; }
  private newest(match: (row: StoredThreadMapping) => boolean): StoredThreadMapping | null {
    return [...this.roots.values()].filter(match).sort((a, b) => Number(b.threadTs) - Number(a.threadTs) || b.threadTs.localeCompare(a.threadTs))[0] ?? null;
  }
  openForPair(human: string, seat: string): StoredThreadMapping | null { return this.newest(r => r.human === human && r.seat === seat && r.state === "open"); }
  openForConversation(human: string, seat: string, conversationId: string): StoredThreadMapping | null { return this.newest(r => r.human === human && r.seat === seat && r.conversationId === conversationId && r.state === "open"); }
  byConversation(conversationId: string): StoredThreadMapping | null { return this.newest(r => r.conversationId === conversationId); }
  hasThread(threadTs: string): boolean { return this.roots.has(threadTs); }
  recordPart(mapping: ThreadPartMapping): void {
    const key = JSON.stringify([mapping.channel, mapping.messageTs]);
    if (!this.parts.has(key)) this.parts.set(key, mapping);
  }
  partOf(messageTs: string, channel: string): { threadTs: string; seat: string; conversationId: string } | null {
    const row = this.parts.get(JSON.stringify([channel, messageTs]));
    return row ? { threadTs: row.threadTs, seat: row.seat, conversationId: row.conversationId } : null;
  }
  close(threadTs: string, closedAt: Instant): void {
    const row = this.roots.get(threadTs);
    if (row) this.roots.set(threadTs, { ...row, state: "closed", closedAt: storedTimeOf(closedAt) });
  }
}

function sqliteMappings(): { store: ThreadSeatMappings; close: () => void } {
  const db = new Database(":memory:");
  migrate(db, [threadSeatMapSchema, threadPartMapSchema]);
  return { store: new SqliteThreadSeatMappings(db), close: () => db.close() };
}

describe.each([
  ["memory", () => ({ store: new MemoryThreadSeatMappings(), close: () => { return; } })],
  ["SQLite", sqliteMappings],
])("thread mapping domain through %s port", (_name, create) => {
  it("retains the invalid clock refusal without writing a root", () => {
    const fixture = create();
    try {
      const map = new ThreadSeatMap(fixture.store, clockReading(() => new Date(Number.NaN)));
      expect(() => { map.open({ threadTs: "1", channel: "C", human: "h", seat: "s", conversationId: "q" }); }).toThrow(InvalidTimeValueError);
      expect(() => { map.close("1"); }).toThrow(InvalidTimeValueError);
      expect(map.resolveByThread("1")).toBeNull();
    } finally { fixture.close(); }
  });
  it("keeps exact roots, part channels and replay counts while choosing newest open thread", () => {
    const fixture = create();
    try {
      const map = new ThreadSeatMap(fixture.store, clockReading(() => new Date("2026-01-02T03:04:05.000Z")));
      const root = { threadTs: "10.1", channel: "C1", human: "h", seat: "s", conversationId: "q1" };
      map.open(root);
      map.open({ ...root, seat: "wrong", conversationId: "wrong" });
      map.open({ ...root, threadTs: "11.1", conversationId: "q2" });
      expect(map.resolveByThread("10.1")).toMatchObject({ seat: "s", conversationId: "q1", openedAt: "2026-01-02T03:04:05.000Z" });
      expect(map.resolveOpenForPair("h", "s")?.threadTs).toBe("11.1");
      expect(map.resolveOpenForConversation("h", "s", "q1")?.threadTs).toBe("10.1");
      expect(map.resolveOpenForConversation("h", "s", "absent")).toBeNull();
      expect(map.resolveOpenForConversation("h", "wrong", "q1")).toBeNull();
      map.close("11.1");
      expect(map.resolveByConversation("q2")?.state).toBe("closed");
      expect(map.resolveOpenForPair("h", "s")?.threadTs).toBe("10.1");
      const reply = { ...root, messageTs: "10.2" };
      const stamp = formatPostedStamp(reply);
      expect(map.rebuildFromStamps([formatPostedStamp({ ...root, messageTs: root.threadTs })])).toEqual({ inserted: 0, skipped: 1 });
      expect(map.rebuildFromStamps([stamp, stamp, "invalid"])).toEqual({ inserted: 1, skipped: 2 });
      map.recordPart({ ...reply, seat: "wrong", conversationId: "wrong" });
      expect(map.partOf("10.2", "C1")).toEqual({ threadTs: "10.1", seat: "s", conversationId: "q1" });
      expect(map.partOf("10.2", "C2")).toBeNull();
    } finally { fixture.close(); }
  });
});

it("uses the descending thread text to break equal numeric timestamp ties", () => {
  const fixture = sqliteMappings();
  try {
    const map = new ThreadSeatMap(fixture.store, clockReading(() => new Date("2026-01-02T03:04:05.000Z")));
    const root = { channel: "C", human: "h", seat: "s", conversationId: "q" };
    map.open({ ...root, threadTs: "10.10" });
    map.open({ ...root, threadTs: "10.1" });
    expect(map.resolveByConversation("q")?.threadTs).toBe("10.10");
    expect(map.resolveOpenForPair("h", "s")?.threadTs).toBe("10.10");
    expect(map.resolveOpenForConversation("h", "s", "q")?.threadTs).toBe("10.10");
  } finally { fixture.close(); }
});

it("retains malformed stored timestamps without inventing an instant", () => {
  const db = new Database(":memory:");
  try {
    migrate(db, [threadSeatMapSchema, threadPartMapSchema]);
    db.prepare("INSERT INTO thread_seat_map (thread_ts, channel, human, seat, conversation_id, opened_at, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("1", "C", "h", "s", "q", "broken opened", "broken closed");
    const store = new SqliteThreadSeatMappings(db);
    expect(store.byThread("1")?.openedAt).toEqual({ at: null, text: "broken opened" });
    expect(store.byThread("1")?.closedAt).toEqual({ at: null, text: "broken closed" });
    expect(new ThreadSeatMap(store, clockReading(() => new Date())).resolveByThread("1")).toMatchObject({ openedAt: "broken opened", closedAt: "broken closed" });
    const blob = Buffer.from([0x61, 0x62]);
    db.prepare("UPDATE thread_seat_map SET closed_at = ? WHERE thread_ts = ?").run(blob, "1");
    expect(store.byThread("1")?.closedAt).toEqual({ nonText: blob });
    expect(new ThreadSeatMap(store, clockReading(() => new Date())).resolveByThread("1")?.closedAt).toEqual(blob);
  } finally { db.close(); }
});
