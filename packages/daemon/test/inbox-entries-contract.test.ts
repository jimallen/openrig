import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { migrate } from "../src/db/migrate.js";
import { inboxEntriesSchema } from "../src/db/migrations/026_inbox_entries.js";
import { describe, expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { FakeInboxEntries } from "./helpers/fake-inbox-entries.js";
import { SqliteInboxEntries } from "../src/adapters/sqlite-inbox-entries.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { InboxDropRecord, InboxEntries } from "../src/domain/inbox-entries.js";
import { parseInstant } from "../src/domain/time-values.js";

function entry(id: string, time: string, destinationSession = "owner@rig"): InboxDropRecord {
  return { inboxId: id, destinationSession, senderSession: "sender@rig", body: id, tags: ["work"], urgency: "routine",
    tsDropped: parseInstant(time), auditPointer: null, identityProvenance: null };
}
interface Fixture { entries: InboxEntries; close(): void; drop(): void; failPromotion(): void }
const cases: [string, () => Fixture][] = [
  ["memory", () => { const entries = new FakeInboxEntries(); return { entries, close: () => { entries.close(); }, drop: () => { entries.dropTable(); }, failPromotion: () => { entries.failPromotion(); } }; }],
  ["sqlite", () => { const db = createFullTestDb(); migrate(db, [inboxEntriesSchema]); const bus = new EventBus(new SqliteRigEventLog(db));
    let allowPromotion = true;
    const entries = new SqliteInboxEntries(db, bus, composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => allowPromotion }));
    return { entries, close: () => db.close(), drop: () => { db.exec("DROP TABLE inbox_entries"); }, failPromotion: () => { allowPromotion = false; } }; }],
];
describe.each(cases)("InboxEntries contract: %s", (_name, make) => {
  it("retains the first duplicate and orders pending and destination listings", () => {
    const f = make();
    try {
      const early = entry("early", "2000-01-01T00:00:00.000Z"); const late = entry("late", "2001-01-01T00:00:00.000Z");
      expect(f.entries.insertIfAbsent(late)).toBe(true); expect(f.entries.insertIfAbsent(early)).toBe(true);
      expect(f.entries.insertIfAbsent({ ...early, body: "changed" })).toBe(false);
      expect(f.entries.insertIfAbsent(entry("other", "2002-01-01T00:00:00.000Z", "other@rig"))).toBe(true);
      expect(f.entries.getById("early")).toMatchObject({ body: "early", tags: ["work"], tsDropped: early.tsDropped, state: "pending" });
      expect(f.entries.getById("absent")).toBeNull();
      expect(f.entries.listPending("owner@rig").map((row) => row.inboxId)).toEqual(["early", "late"]);
      expect(f.entries.listForDestination("owner@rig", 1).map((row) => row.inboxId)).toEqual(["late"]);
    } finally { f.close(); }
  });
  it("does not leak mutable stored rows", () => {
    const f = make();
    try {
      f.entries.insertIfAbsent(entry("a", "2000-01-01T00:00:00.000Z"));
      const read = f.entries.getById("a"); if (!read?.tags) throw new Error("fixture missing tags");
      read.tags.push("changed");
      expect(f.entries.getById("a")?.tags).toEqual(["work"]);
    } finally { f.close(); }
  });
  it("rolls a claim back when promotion fails", () => {
    const f = make();
    try {
      f.entries.insertIfAbsent(entry("a", "2000-01-01T00:00:00.000Z"));
      f.failPromotion();
      expect(() => f.entries.absorb("a", "owner@rig", null)).toThrow();
      expect(f.entries.getById("a")).toMatchObject({ state: "pending", absorbedAt: null, absorbedQitemId: null });
    } finally { f.close(); }
  });
  it("reports missing and closed storage", () => {
    const f = make(); f.drop(); expect(() => f.entries.listPending("owner@rig")).toThrow(); f.close();
    expect(() => f.entries.getById("a")).toThrow();
  });
});

describe("SQLite inbox damaged and legacy rows", () => {
  it("preserves unreadable time text and marks malformed tags in listings while refusing by-id", () => {
    const db = createFullTestDb(); migrate(db, [inboxEntriesSchema]);
    try {
      const bus = new EventBus(new SqliteRigEventLog(db)); const entries = new SqliteInboxEntries(db, bus, composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock }));
      db.prepare("INSERT INTO inbox_entries (inbox_id, destination_session, sender_session, body, tags, urgency, ts_dropped) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run("broken", "owner@rig", "sender@rig", "work", "{bad", "routine", "legacy-time");
      expect(entries.listPending("owner@rig")).toMatchObject([{ inboxId: "broken", tags: null, unreadable: ["tags"], tsDropped: "legacy-time" }]);
      expect(() => entries.getById("broken")).toThrow();
    } finally { db.close(); }
  });
});
