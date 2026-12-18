import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// S28 (workspaces-pocg.9, Path A / U7): replaces the retired W2b notify-envelope characterization
// with the named committed-before-heard & atomic-rollback invariant pin for StreamStore.emit.
import { SqliteStreamItems } from "../src/adapters/sqlite-stream-items.js";
import { expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { streamItemsSchema } from "../src/db/migrations/023_stream_items.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { StreamStore } from "../src/domain/stream-store.js";

it("INVARIANT (committed-before-heard & atomic rollback): stream.emit never notifies subscribers before SQLite commit or on rollback", async () => {
  const db = createDb();
  try {
    migrate(db, [coreSchema, eventsSchema, streamItemsSchema]);
    const bus = new EventBus(new SqliteRigEventLog(db));
    const stream = new StreamStore(new SqliteStreamItems(db, bus, nodeMonotonicClock), bus);

    const heard: { type: string; inTransaction: boolean; rowVisible: boolean }[] = [];
    bus.subscribe((event) => {
      const id = event.type === "stream.emitted" ? event.streamItemId : "";
      heard.push({
        type: event.type,
        inTransaction: db.inTransaction,
        rowVisible: id !== "" && stream.getById(id) !== null,
      });
    });

    // 1. Outer SQLite transaction rollback: stream_items + events roll back byte-identically and 0 notifications fire.
    const beforeRollback = Buffer.from(db.serialize());
    expect(() =>
      db.transaction(() => {
        stream.emit({ streamItemId: "rolled-back", sourceSession: "a", body: "rolled-back" });
        // Emit-before-commit mutant fails immediately here: subscriber must NOT have fired before outer commit.
        expect(heard).toEqual([]);
        throw new Error("outer-rollback");
      })(),
    ).toThrow("outer-rollback");
    await Promise.resolve();
    expect(Buffer.from(db.serialize()).equals(beforeRollback)).toBe(true);
    expect(stream.getById("rolled-back")).toBeNull();
    expect(heard).toEqual([]);

    // 2. Committed emit: subscriber fires strictly after SQLite commit with the stream_items row visible.
    stream.emit({ streamItemId: "committed-one", sourceSession: "a", body: "committed" });
    await Promise.resolve();
    expect(heard).toEqual([{ type: "stream.emitted", inTransaction: false, rowVisible: true }]);
  } finally {
    db.close();
  }
});
