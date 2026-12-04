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

it("characterizes stream emit in an existing notification envelope", () => {
  const db = createDb();
  try {
    migrate(db, [coreSchema, eventsSchema, streamItemsSchema]);
    const bus = new EventBus(db, new SqliteRigEventLog(db));
    const stream = new StreamStore(new SqliteStreamItems(db, bus), bus);
    expect(() => bus.withNotifyEnvelope(() => stream.emit({streamItemId: "one", sourceSession: "a", body: "one"}))).toThrow(/notify envelope persisted 1 token/);
    expect(stream.getById("one")).toBeNull();
  } finally { db.close(); }
});
