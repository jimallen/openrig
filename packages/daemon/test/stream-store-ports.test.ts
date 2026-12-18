import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { streamItemsSchema } from "../src/db/migrations/023_stream_items.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteStreamItems } from "../src/adapters/sqlite-stream-items.js";
import { EventBus } from "../src/domain/event-bus.js";
import { storedTimeOf, timeTextOf } from "../src/domain/time-values.js";
import { StreamStore, type StreamEmitInput, type StreamItems, type StreamListQuery, type StoredStreamItem } from "../src/domain/stream-store.js";
import type { PersistedEvent } from "../src/domain/rig-event-types.js";

describe("stream intake persistence boundary", () => {
  it("stream intake domain owns no SQLite handle or SQL", () => {
    const source = readFileSync(new URL("../src/domain/stream-store.ts", import.meta.url), "utf8");
    expect(source).not.toContain("better-sqlite3");
    expect(source).not.toMatch(/\.transaction\s*\(/);
    expect(source).not.toMatch(/\b(?:SELECT|INSERT INTO|UPDATE|PRAGMA)\s/i);
  });
});

class MemoryStreamItems implements StreamItems {
  private readonly rows: StoredStreamItem[] = [];
  emit(input: StreamEmitInput): { existing: StoredStreamItem } | { id: string; event: PersistedEvent } {
    const id = input.streamItemId ?? `item-${String(this.rows.length)}`;
    const existing = this.getById(id);
    if (existing) return { existing };
    const seq = this.rows.length + 1;
    const item: StoredStreamItem = {
      streamItemId: id, tsEmitted: storedTimeOf(`2026-01-01T00:00:0${String(seq)}.000Z`), streamSortKey: String(seq),
      sourceSession: input.sourceSession, body: input.body, format: input.format ?? "text",
      hintType: input.hintType ?? null, hintUrgency: input.hintUrgency ?? null,
      hintDestination: input.hintDestination ?? null, hintTags: input.hintTags ?? null,
      interrupt: Boolean(input.interrupt), archivedAt: null,
    };
    this.rows.push(item);
    const event: PersistedEvent = { type: "stream.emitted", streamItemId: id, sourceSession: input.sourceSession,
      hintDestination: input.hintDestination ?? null, hintType: input.hintType ?? null,
      hintUrgency: input.hintUrgency ?? null, interrupt: Boolean(input.interrupt), seq, createdAt: "2026-01-01 00:00:00" };
    return { id, event };
  }
  getById(id: string): StoredStreamItem | null { return this.rows.find((row) => row.streamItemId === id) ?? null; }
  list(options: StreamListQuery = {}): StoredStreamItem[] {
    let rows = this.rows.filter((row) => (Boolean(options.includeArchived) || row.archivedAt === null)
      && (!options.sourceSession || options.sourceSession === row.sourceSession)
      && (!options.hintDestination || options.hintDestination === row.hintDestination)
      && (!options.hintTag || row.hintTags?.includes(options.hintTag))
      && (!options.since?.text || ("text" in row.tsEmitted && row.tsEmitted.text >= options.since.text))
      && (!options.until?.text || ("text" in row.tsEmitted && row.tsEmitted.text <= options.until.text)));
    if (options.afterSortKey) {
      const index = this.rows.findIndex((row) => row.streamSortKey === options.afterSortKey);
      rows = index < 0 ? [] : rows.filter((row) => this.rows.indexOf(row) > index);
    }
    if (options.direction === "latest") rows = rows.slice().reverse();
    rows = rows.slice(0, options.limit ?? 100);
    return options.direction === "latest" ? rows.reverse() : rows;
  }
  archive(id: string): boolean {
    const row = this.getById(id);
    if (row?.archivedAt !== null) return false;
    row.archivedAt = storedTimeOf("2026-01-02 00:00:00");
    return true;
  }
}

describe.each(["memory", "sqlite"] as const)("stream contract: %s", (kind) => {
  it("preserves idempotence, event fanout, filters, ordering and archive", () => {
    const db = createDb();
    try {
      migrate(db, [coreSchema, eventsSchema, streamItemsSchema]);
      const bus = new EventBus(new SqliteRigEventLog(db));
      const seen: PersistedEvent[] = [];
      bus.subscribe((event) => seen.push(event));
      const items = kind === "sqlite" ? new SqliteStreamItems(db, bus, nodeMonotonicClock) : new MemoryStreamItems();
      const store = new StreamStore(items, { notifySubscribers: (event) => { if (kind === "sqlite") bus.notifySubscribers(event); else seen.push(event); } });
      const first = store.emit({ streamItemId: "one", sourceSession: "alice", body: "first", hintTags: ["red"], hintDestination: "bob" });
      expect(store.emit({ streamItemId: "one", sourceSession: "other", body: "ignored" }).body).toBe("first");
      store.emit({ streamItemId: "two", sourceSession: "alice", body: "second", hintTags: ["blue"], hintDestination: "bob" });
      store.emit({ streamItemId: "three", sourceSession: "carol", body: "third", hintTags: ["red"] });
      expect(seen.map((event) => event.type)).toEqual(["stream.emitted", "stream.emitted", "stream.emitted"]);
      expect(store.getById("missing")).toBeNull();
      expect(store.list({ hintTag: "red" }).map((row) => row.body)).toEqual(["first", "third"]);
      expect(store.list({ since: timeTextOf("not-a-date") })).toEqual([]);
      expect(store.list({ until: timeTextOf("not-a-date") })).toHaveLength(3);
      expect(store.list({ since: timeTextOf(""), until: timeTextOf("") })).toHaveLength(3);
      expect(store.list({ sourceSession: "alice", hintDestination: "bob", afterSortKey: first.streamSortKey }).map((row) => row.body)).toEqual(["second"]);
      expect(store.list({ direction: "latest", limit: 2 }).map((row) => row.body)).toEqual(["second", "third"]);
      expect(store.archive("one")).toBe(true);
      expect(store.archive("one")).toBe(false);
      expect(store.list().map((row) => row.body)).toEqual(["second", "third"]);
      expect(store.list({ includeArchived: true })).toHaveLength(3);
    } finally { db.close(); }
  });
});

it("refuses an event bus on another connection", () => {
  const db = createDb();
  const other = createDb();
  try {
    migrate(db, [coreSchema, eventsSchema, streamItemsSchema]);
    migrate(other, [coreSchema, eventsSchema, streamItemsSchema]);
    const bus = new EventBus(new SqliteRigEventLog(other));
    expect(() => new SqliteStreamItems(db, bus, nodeMonotonicClock)).toThrow(/same database connection/);
  } finally { db.close(); other.close(); }
});

it("rolls back the stream row when its event insert fails", () => {
  const db = createDb();
  try {
    migrate(db, [coreSchema, eventsSchema, streamItemsSchema]);
    const bus = new EventBus(new SqliteRigEventLog(db));
    const seen: PersistedEvent[] = [];
    bus.subscribe((event) => seen.push(event));
    const store = new StreamStore(new SqliteStreamItems(db, bus, nodeMonotonicClock), bus);
    db.exec("CREATE TRIGGER reject_stream_event BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'event rejected'); END");
    expect(() => store.emit({ streamItemId: "one", sourceSession: "alice", body: "first" })).toThrow(/event rejected/);
    expect(store.getById("one")).toBeNull();
    expect(seen).toEqual([]);
  } finally { db.close(); }
});


it("retains damaged stored timestamp values at the public boundary", () => {
  const db = createDb();
  try {
    migrate(db, [coreSchema, eventsSchema, streamItemsSchema]);
    const bus = new EventBus(new SqliteRigEventLog(db));
    const store = new StreamStore(new SqliteStreamItems(db, bus, nodeMonotonicClock), bus);
    store.emit({ streamItemId: "one", sourceSession: "alice", body: "first" });
    db.prepare("UPDATE stream_items SET ts_emitted = ?, archived_at = ? WHERE stream_item_id = ?")
      .run("broken time", "bad archive", "one");
    expect(store.getById("one")).toMatchObject({ tsEmitted: "broken time", archivedAt: "bad archive" });
    const bytes = Buffer.from([1, 2, 3]);
    db.prepare("UPDATE stream_items SET ts_emitted = ?, archived_at = ? WHERE stream_item_id = ?")
      .run(bytes, bytes, "one");
    expect(store.getById("one")).toMatchObject({ tsEmitted: bytes, archivedAt: bytes });
  } finally { db.close(); }
});

it("stores provenance when the column exists and accepts older schemas without it", () => {
  for (const withColumn of [false, true]) {
    const db = createDb();
    try {
      migrate(db, [coreSchema, eventsSchema, streamItemsSchema]);
      if (withColumn) db.exec("ALTER TABLE stream_items ADD COLUMN identity_provenance TEXT");
      const bus = new EventBus(new SqliteRigEventLog(db));
      const store = new StreamStore(new SqliteStreamItems(db, bus, nodeMonotonicClock), bus);
      store.emit({ streamItemId: "one", sourceSession: "alice", body: "first", identityProvenance: "transport:v1" });
      expect(store.getById("one")?.body).toBe("first");
      if (withColumn) expect(db.prepare("SELECT identity_provenance FROM stream_items WHERE stream_item_id = ?").get("one"))
        .toEqual({ identity_provenance: "transport:v1" });
    } finally { db.close(); }
  }
});

it("returns the persisted row as it stands after subscriber notification", () => {
  const db = createDb();
  try {
    migrate(db, [coreSchema, eventsSchema, streamItemsSchema]);
    const bus = new EventBus(new SqliteRigEventLog(db));
    const store = new StreamStore(new SqliteStreamItems(db, bus, nodeMonotonicClock), bus);
    bus.subscribe((event) => { if (event.type === "stream.emitted") store.archive(event.streamItemId); });
    const item = store.emit({ streamItemId: "one", sourceSession: "alice", body: "first" });
    expect(item.archivedAt).not.toBeNull();
    expect(item.archivedAt).toBe(store.getById("one")?.archivedAt);
  } finally { db.close(); }
});


it("notifies a committed event before a subsequent row read can fail", () => {
  const memory = new MemoryStreamItems();
  const port: StreamItems = {
    emit: (input) => memory.emit(input),
    getById: () => { throw new Error("read failed"); },
    list: (options) => memory.list(options),
    archive: (id) => memory.archive(id),
  };
  const heard: PersistedEvent[] = [];
  const store = new StreamStore(port, { notifySubscribers: (event) => heard.push(event) });
  expect(() => store.emit({ streamItemId: "one", sourceSession: "alice", body: "first" })).toThrow(/read failed/);
  expect(heard.map((event) => event.type)).toEqual(["stream.emitted"]);
});


it("retains the lexical behavior of malformed time filter bounds", () => {
  const db = createDb();
  try {
    migrate(db, [coreSchema, eventsSchema, streamItemsSchema]);
    const bus = new EventBus(new SqliteRigEventLog(db));
    const store = new StreamStore(new SqliteStreamItems(db, bus, nodeMonotonicClock), bus);
    store.emit({ streamItemId: "one", sourceSession: "alice", body: "first" });
    expect(store.list({ since: timeTextOf("not-a-date") })).toEqual([]);
    expect(store.list({ until: timeTextOf("not-a-date") })).toHaveLength(1);
    expect(store.list({ since: timeTextOf(""), until: timeTextOf("") })).toHaveLength(1);
  } finally { db.close(); }
});
