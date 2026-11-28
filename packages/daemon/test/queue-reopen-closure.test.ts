import { expect, it } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";

it("workspaces-fqey: reopening a canceled historical row clears its closure fields", async () => {
  const db = new Database(":memory:");
  try {
    migrate(db, ALL_MIGRATIONS);
    const repo = new QueueRepository(db, new EventBus(db, new SqliteRigEventLog(db)), sqliteQueuePorts(db));
    const row = await repo.create({ sourceSession: "sender@r", destinationSession: "worker@r", body: "work", nudge: false });
    await repo.update({ qitemId: row.qitemId, actorSession: "worker@r", state: "canceled", transitionNote: "canceled" });
    // Historic persisted shape recorded in fqey, from before the current cancel validator.
    db.prepare("UPDATE queue_items SET closure_reason = 'canceled', closure_target = 'old reason' WHERE qitem_id = ?").run(row.qitemId);
    expect(repo.getById(row.qitemId)).toMatchObject({ state: "canceled", closureReason: "canceled", closureTarget: "old reason" });
    await repo.update({ qitemId: row.qitemId, actorSession: "worker@r", state: "in-progress", reopen: true, transitionNote: "resume work" });
    expect(repo.getById(row.qitemId)).toMatchObject({ state: "in-progress", closureReason: null, closureTarget: null });
  } finally { db.close(); }
});
