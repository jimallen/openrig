import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { migrate } from "../src/db/migrate.js";
import { inboxEntriesSchema } from "../src/db/migrations/026_inbox_entries.js";
import { parseInstant } from "../src/domain/time-values.js";
import { describe, expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteInboxEntries } from "../src/adapters/sqlite-inbox-entries.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";

describe("inbox claim shares the queue and event transaction", () => {
  it("refuses a queue repository on a different connection", () => {
    const db = createFullTestDb(); const other = createFullTestDb();
    try {
      const bus = new EventBus(new SqliteRigEventLog(db));
      const otherBus = new EventBus(new SqliteRigEventLog(other));
      const queue = composeQueueRepository(other, otherBus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
      expect(() => new SqliteInboxEntries(db, bus, queue)).toThrow("queue repository must use the same database connection");
    } finally { db.close(); other.close(); }
  });
  it("refuses an event bus on a different connection", () => {
    const db = createFullTestDb(); const other = createFullTestDb();
    try {
      const bus = new EventBus(new SqliteRigEventLog(db));
      const otherBus = new EventBus(new SqliteRigEventLog(other));
      const queue = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
      expect(() => new SqliteInboxEntries(db, otherBus, queue)).toThrow("event bus must use the same database connection");
    } finally { db.close(); other.close(); }
  });
  it("accepts a queue repository and event bus on the inbox connection", () => {
    const db = createFullTestDb(); migrate(db, [inboxEntriesSchema]);
    try {
      const bus = new EventBus(new SqliteRigEventLog(db));
      const queue = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const entries = new SqliteInboxEntries(db, bus, queue);
      expect(entries.insertIfAbsent({ inboxId: "valid", destinationSession: "owner@rig", senderSession: "sender@rig", body: "work", tags: null, urgency: "routine", tsDropped: parseInstant("2000-01-01T00:00:00.000Z"), auditPointer: null, identityProvenance: null })).toBe(true);
      expect(entries.getById("valid")?.body).toBe("work");
    } finally { db.close(); }
  });
});
