import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { noSeatBindingsDirectory } from "./helpers/outbox-ports.js";
// PL-007 Workspace Primitive v0 — queue_items.target_repo round-trip
// tests.
//
// Pins:
//   - create with targetRepo persists + roundtrips through getById
//   - list filters by targetRepo
//   - handoff inherits source's targetRepo when not overridden
//   - handoff-and-complete inherits source's targetRepo when not
//     overridden; explicit override wins
//   - migration 038 column present after migrate runs

import { describe, it, expect, beforeEach } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { queueTargetRepoSchema } from "../src/db/migrations/039_queue_target_repo.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { outboxTargetNodeSchema } from "../src/db/migrations/135_outbox_target_node.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { qitemId } from "../src/domain/qitem-id.js";

let db: Database.Database;
let repo: ComposedQueueRepository;

beforeEach(() => {
  db = createDb();
  migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, queueTargetRepoSchema, outboxEntriesSchema, outboxTargetNodeSchema]);
  repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
  // W1 MF2: a nudge-intended terminal handoff requires an attached wake-intent store.
  repo.attachOutbox(new OutboxHandler(db), noSeatBindingsDirectory);
});

describe("queue target_repo (PL-007)", () => {
  it.each([false, true])("preserves create and filtered list on target-repo schema=%s", async current => {
    const isolatedDb = createDb();
    try {
      migrate(isolatedDb, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, ...(current ? [queueTargetRepoSchema] : [])]);
      const isolated = composeQueueRepository(isolatedDb, new EventBus(new SqliteRigEventLog(isolatedDb)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const first = await isolated.create({ sourceSession: "a@r", destinationSession: "b@r", body: "first", targetRepo: "wanted", nudge: false });
      await isolated.create({ sourceSession: "a@r", destinationSession: "b@r", body: "second", targetRepo: "other", nudge: false });
      expect(first.targetRepo).toBe(current ? "wanted" : null);
      expect(isolated.list({ targetRepo: "wanted" }).map(item => item.body).sort()).toEqual(current ? ["first"] : ["first", "second"]);
    } finally { isolatedDb.close(); }
  });
  it("reports an unavailable human answer on the legacy question schema", async () => {
    const isolatedDb = createDb();
    try {
      migrate(isolatedDb, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema]);
      const isolated = composeQueueRepository(isolatedDb, new EventBus(new SqliteRigEventLog(isolatedDb)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const item = await isolated.create({ sourceSession: "a@r", destinationSession: "b@r", body: "work", nudge: false });
      expect(isolated.recordHumanAnswer({ qitemId: item.qitemId, actorSession: "human-founder@external", questionId: "q", optionId: "a" }))
        .toEqual({ status: "not-applicable", reason: "schema" });
    } finally { isolatedDb.close(); }
  });
  it.each(["intent", "questions", "reply"] as const)("refuses unsupported human %s without creating a row", async kind => {
    const isolatedDb = createDb();
    try {
      migrate(isolatedDb, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema]);
      if (kind === "reply") isolatedDb.exec("ALTER TABLE queue_items ADD COLUMN human_intent TEXT; ALTER TABLE queue_items ADD COLUMN human_detail TEXT");
      const isolated = composeQueueRepository(isolatedDb, new EventBus(new SqliteRigEventLog(isolatedDb)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const extra = kind === "intent" ? { humanIntent: "decision" as const }
        : kind === "questions" ? { humanQuestions: [{ id: "q", question: "Choose", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] }] }
          : { humanIntent: "update" as const, replyTo: qitemId("missing") };
      await expect(isolated.create({ sourceSession: "a@r", destinationSession: "human-founder@external", body: "work", summary: "Choose", evidenceRef: "proof.md", nudge: false, ...extra }))
        .rejects.toMatchObject({ code: kind === "questions" ? "invalid_human_questions" : "invalid_human_notification" });
      expect(isolatedDb.prepare("SELECT count(*) AS n FROM queue_items").get()).toEqual({ n: 0 });
    } finally { isolatedDb.close(); }
  });
  it("migration 038 adds target_repo column", () => {
    const cols = db.prepare("PRAGMA table_info(queue_items)").all() as { name: string }[];
    expect(cols.some((c) => c.name === "target_repo")).toBe(true);
  });

  it("create persists target_repo and getById roundtrips it", async () => {
    const created = await repo.create({
      sourceSession: "alice@rigA",
      destinationSession: "bob@rigA",
      body: "test",
      targetRepo: "openrig",
    });
    expect(created.targetRepo).toBe("openrig");
    const fetched = repo.getById(created.qitemId);
    expect(fetched?.targetRepo).toBe("openrig");
  });

  it("create without targetRepo persists null", async () => {
    const created = await repo.create({
      sourceSession: "alice@rigA",
      destinationSession: "bob@rigA",
      body: "test",
    });
    expect(created.targetRepo).toBeNull();
  });

  it("list filters by targetRepo", async () => {
    await repo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", targetRepo: "openrig" });
    await repo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "y", targetRepo: "internal" });
    await repo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "z" });
    const filtered = repo.list({ targetRepo: "openrig" });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.targetRepo).toBe("openrig");
  });

  it("handoff inherits source's targetRepo when not overridden", async () => {
    const src = await repo.create({
      sourceSession: "a@r",
      destinationSession: "b@r",
      body: "x",
      targetRepo: "openrig",
    });
    const result = await repo.handoff({
      qitemId: src.qitemId,
      fromSession: "b@r",
      toSession: "c@r",
    });
    expect(result.created.targetRepo).toBe("openrig");
  });

  it("handoff explicit targetRepo overrides source", async () => {
    const src = await repo.create({
      sourceSession: "a@r",
      destinationSession: "b@r",
      body: "x",
      targetRepo: "openrig",
    });
    const result = await repo.handoff({
      qitemId: src.qitemId,
      fromSession: "b@r",
      toSession: "c@r",
      targetRepo: "internal",
    });
    expect(result.created.targetRepo).toBe("internal");
  });

  it("handoffAndComplete inherits source's targetRepo when not overridden", async () => {
    const src = await repo.create({
      sourceSession: "a@r",
      destinationSession: "b@r",
      body: "x",
      targetRepo: "openrig",
    });
    const result = await repo.handoffAndComplete({
      qitemId: src.qitemId,
      fromSession: "b@r",
      toSession: "c@r",
    });
    expect(result.created.targetRepo).toBe("openrig");
    expect(result.closed.state).toBe("done");
  });

  it("legacy fixture without migration 038: degrades gracefully (target_repo NOT persisted, no throws)", async () => {
    const legacyDb = createDb();
    migrate(legacyDb, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema]);
    const legacyRepo = composeQueueRepository(legacyDb, new EventBus(new SqliteRigEventLog(legacyDb)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
    // The schema-detect should be false; INSERTs should run the legacy
    // statement; targetRepo input is silently dropped.
    const created = await legacyRepo.create({
      sourceSession: "a@r",
      destinationSession: "b@r",
      body: "x",
      targetRepo: "openrig",
    });
    expect(created.targetRepo).toBeNull();
  });
});
