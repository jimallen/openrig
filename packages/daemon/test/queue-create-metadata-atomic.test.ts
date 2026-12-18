import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { queueItemSummarySchema } from "../src/db/migrations/044_queue_item_summary.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { EventBus } from "../src/domain/event-bus.js";
import { qitemId } from "../src/domain/qitem-id.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() {
  const db = createDb(); opened.push(db);
  migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, queueItemSummarySchema]);
  const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
  const counts = () => ({
    items: (db.prepare("SELECT count(*) AS n FROM queue_items").get() as { n: number }).n,
    transitions: (db.prepare("SELECT count(*) AS n FROM queue_transitions").get() as { n: number }).n,
  });
  return { db, repo, counts };
}
const input = (id: string) => ({ qitemId: qitemId(id), sourceSession: "alice@rig", destinationSession: "bob@rig", body: "work", summary: "saved summary", nudge: false });

describe("creation metadata atomicity", () => {
  it("create stores the summary, and a writer failure rolls back the item and transition", async () => {
    const { db, repo, counts } = fixture();
    await repo.create(input("success"));
    expect(db.prepare("SELECT summary FROM queue_items WHERE qitem_id = ?").get("success")).toEqual({ summary: "saved summary" });
    expect(counts()).toEqual({ items: 1, transitions: 1 });
    db.exec(`CREATE TRIGGER reject_summary BEFORE UPDATE OF summary ON queue_items
      BEGIN SELECT RAISE(ABORT, 'summary write refused'); END`);
    await expect(repo.create(input("failure"))).rejects.toThrow("summary write refused");
    expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get("failure")).toBeUndefined();
    expect(db.prepare("SELECT * FROM queue_transitions WHERE qitem_id = ?").all("failure")).toEqual([]);
    expect(counts()).toEqual({ items: 1, transitions: 1 });
  });

  it("createWithinTransaction stores the summary, and a writer failure rolls back the caller transaction", () => {
    const { db, repo, counts } = fixture();
    db.transaction(() => repo.createWithinTransaction(input("success")))();
    expect(db.prepare("SELECT summary FROM queue_items WHERE qitem_id = ?").get("success")).toEqual({ summary: "saved summary" });
    expect(counts()).toEqual({ items: 1, transitions: 1 });
    db.exec(`CREATE TRIGGER reject_summary BEFORE UPDATE OF summary ON queue_items
      BEGIN SELECT RAISE(ABORT, 'summary write refused'); END`);
    expect(() => db.transaction(() => repo.createWithinTransaction(input("failure")))()).toThrow("summary write refused");
    expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get("failure")).toBeUndefined();
    expect(db.prepare("SELECT * FROM queue_transitions WHERE qitem_id = ?").all("failure")).toEqual([]);
    expect(counts()).toEqual({ items: 1, transitions: 1 });
  });
});
