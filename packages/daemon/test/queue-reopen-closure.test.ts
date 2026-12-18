import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { expect, it } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";

it("workspaces-fqey: reopening a canceled historical row clears its closure fields", async () => {
  const db = new Database(":memory:");
  try {
    migrate(db, ALL_MIGRATIONS);
    const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const row = await repo.create({ sourceSession: "sender@r", destinationSession: "worker@r", body: "work", nudge: false });
    repo.update({ qitemId: row.qitemId, actorSession: "worker@r", state: "canceled", transitionNote: "canceled" });
    // Historic persisted shape recorded in fqey, from before the current cancel validator.
    db.prepare("UPDATE queue_items SET closure_reason = 'canceled', closure_target = 'old reason' WHERE qitem_id = ?").run(row.qitemId);
    expect(repo.getById(row.qitemId)).toMatchObject({ state: "canceled", closureReason: "canceled", closureTarget: "old reason" });
    repo.update({ qitemId: row.qitemId, actorSession: "worker@r", state: "in-progress", reopen: true, transitionNote: "resume work" });
    expect(repo.getById(row.qitemId)).toMatchObject({ state: "in-progress", closureReason: null, closureTarget: null });
  } finally { db.close(); }
});

it.each(["claim", "claim without generation stamps", "blocker completion", "explicit update"] as const)(
  "workspaces-fqey: %s clears a previous park's closure fields", async (action) => {
    const db = new Database(":memory:");
    try {
      migrate(db, action === "claim without generation stamps" ? ALL_MIGRATIONS.filter((m) => m.name !== "063_occupant_generation_stamps.sql") : ALL_MIGRATIONS);
      const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const blocker = await repo.create({ sourceSession: "sender@r", destinationSession: "other@r", body: "blocker", nudge: false });
      const row = await repo.create({ sourceSession: "sender@r", destinationSession: "worker@r", body: "work", nudge: false });
      repo.update({ qitemId: row.qitemId, actorSession: "worker@r", state: "blocked", blockedOn: blocker.qitemId, closureReason: "blocked_on", closureTarget: blocker.qitemId });
      expect(repo.getById(row.qitemId)).toMatchObject({ state: "blocked", closureReason: "blocked_on", closureTarget: blocker.qitemId });
      if (action === "claim" || action === "claim without generation stamps") repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
      if (action === "blocker completion") repo.update({ qitemId: blocker.qitemId, actorSession: "other@r", state: "done", closureReason: "no-follow-on" });
      if (action === "explicit update") repo.update({ qitemId: row.qitemId, actorSession: "worker@r", state: "pending" });
      expect(repo.getById(row.qitemId)).toMatchObject({ state: action.startsWith("claim") ? "in-progress" : "pending", closureReason: null, closureTarget: null });
    } finally { db.close(); }
  },
);

it.each(["unclaim", "release retired generation"] as const)(
  "workspaces-fqey: %s clears legacy closure fields on return to pending", async (action) => {
    const db = new Database(":memory:");
    try {
      migrate(db, ALL_MIGRATIONS);
      const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, resolveOccupantGeneration: () => "old-generation" });
      const row = await repo.create({ sourceSession: "sender@r", destinationSession: "worker@r", body: "work", nudge: false });
      repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
      db.prepare("UPDATE queue_items SET closure_reason = 'blocked_on', closure_target = 'old gate' WHERE qitem_id = ?").run(row.qitemId);
      expect(repo.getById(row.qitemId)).toMatchObject({ state: "in-progress", closureReason: "blocked_on", closureTarget: "old gate" });
      if (action === "unclaim") repo.unclaim(row.qitemId, "worker@r", "release");
      else expect(repo.releaseClaimsByGeneration("old-generation")).toBe(1);
      expect(repo.getById(row.qitemId)).toMatchObject({ state: "pending", closureReason: null, closureTarget: null });
    } finally { db.close(); }
  },
);
