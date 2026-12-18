import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { sqliteQueuePorts, composeQueueRepositoryFromPorts } from "../src/adapters/sqlite-queue-ports.js";

describe("queue list storage strategy", () => {
  it.each([false, true])("keeps index capability inside one shared adapter (indexed=%s)", (indexed) => {
    const db = createDb();
    try {
      migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema]);
      if (indexed) db.exec("CREATE INDEX idx_queue_items_ts_created ON queue_items(ts_created)");
      const prepare = vi.spyOn(db, "prepare");
      const ports = sqliteQueuePorts(db);
      const selected = vi.spyOn(ports.items, "createdItems");
      const bus = new EventBus(new SqliteRigEventLog(db));
      const first = composeQueueRepositoryFromPorts(db, bus, ports, { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const second = composeQueueRepositoryFromPorts(db, bus, ports, { clock: systemClock, monotonicClock: nodeMonotonicClock });
      first.list({ compact: true });
      second.listAttention();
      expect(selected).toHaveBeenCalledTimes(2);
      for (const [query] of selected.mock.calls) expect.soft(query).not.toHaveProperty("boundedCreatedWindow");
      const probes = prepare.mock.calls.filter(([sql]) => sql.includes("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?"));
      expect(probes).toHaveLength(1);
    } finally { db.close(); }
  });

  it.each([false, true])("uses the construction-time strategy and retains the item (indexed=%s)", async (indexed) => {
    const db = createDb();
    try {
      migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema]);
      if (indexed) db.exec("CREATE INDEX idx_queue_items_ts_created ON queue_items(ts_created)");
      const ports = sqliteQueuePorts(db);
      const repo = composeQueueRepositoryFromPorts(db, new EventBus(new SqliteRigEventLog(db)), ports, { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const item = await repo.create({ sourceSession: "author@fixture", destinationSession: "worker@fixture", body: "fixture body", nudge: false });
      const prepare = vi.spyOn(db, "prepare");
      const listed = repo.list({ compact: true });
      expect(listed.map(value => value.qitemId)).toEqual([item.qitemId]);
      expect(listed[0]).not.toHaveProperty("body");
      expect(prepare.mock.calls.some(([sql]) => sql.includes("INDEXED BY idx_queue_items_ts_created"))).toBe(indexed);
    } finally { db.close(); }
  });

  it("keeps the original fallback when an index is added after construction", () => {
    const db = createDb();
    try {
      migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema]);
      const ports = sqliteQueuePorts(db);
      db.exec("CREATE INDEX idx_queue_items_ts_created ON queue_items(ts_created)");
      const prepare = vi.spyOn(db, "prepare");
      composeQueueRepositoryFromPorts(db, new EventBus(new SqliteRigEventLog(db)), ports, { clock: systemClock, monotonicClock: nodeMonotonicClock }).list();
      expect(prepare.mock.calls.some(([sql]) => sql.includes("INDEXED BY idx_queue_items_ts_created"))).toBe(false);
    } finally { db.close(); }
  });

  it.each([
    { name: "unrelated_created_index", bounded: false },
    { name: "idx_queue_items_ts_created", bounded: true },
  ])("chooses the bounded strategy only for the named index ($name)", ({ name, bounded }) => {
    const db = createDb();
    try {
      migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema]);
      db.exec(`CREATE INDEX ${name} ON queue_items(ts_created)`);
      const ports = sqliteQueuePorts(db);
      const repo = composeQueueRepositoryFromPorts(db, new EventBus(new SqliteRigEventLog(db)), ports, { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const prepare = vi.spyOn(db, "prepare");
      let items: unknown;
      try { items = repo.list(); } catch (error) { items = String(error); }
      expect({ items, bounded: prepare.mock.calls.some(([sql]) => sql.includes("INDEXED BY idx_queue_items_ts_created")) })
        .toEqual({ items: [], bounded });
    } finally { db.close(); }
  });

});
