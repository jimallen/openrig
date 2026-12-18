import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { SqliteInboxEntries } from "../src/adapters/sqlite-inbox-entries.js";
// workspaces-zppa round 2 (verify-qa2): the writers of the inbox claim under TWO real connections to ONE database file.
// The same-process trigger rows do not model that schedule: a writer whose read snapshot went stale before its write loses with SQLITE_BUSY_SNAPSHOT, and
// that used to surface as a database error (HTTP 500). The interleaving here is deterministic (no sleeps): a handler whose read is followed, once, by the
// other connection's committed write, which is exactly "the read went stale before the write".

import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { makeOwnedTemp, removeOwnedTemp } from "../src/adapters/owned-temp.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { inboxEntriesSchema } from "../src/db/migrations/026_inbox_entries.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { InboxHandler } from "../src/domain/inbox-handler.js";
import { queueRoutes } from "../src/routes/queue.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";

describe("inbox claim writers under two connections to one file (workspaces-zppa round 2)", () => {
  let dir: string;
  let dbA: Database.Database;
  let dbB: Database.Database;
  let handlerB: InboxHandler;
  const cleanups: (() => void)[] = [];

  const handlerOver = (db: Database.Database, make: (db: Database.Database, bus: EventBus, repo: ComposedQueueRepository) => InboxHandler): InboxHandler => {
    const bus = new EventBus(new SqliteRigEventLog(db));
    return make(db, bus, composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock }));
  };
  /** A handler on connection A whose first read of an entry is followed, once, by `other` running on connection B: A's snapshot is stale at its write. */
  const staleOnce = (other: (id: string) => void) => (db: Database.Database, bus: EventBus, repo: ComposedQueueRepository): InboxHandler => {
    class StaleOnce extends SqliteInboxEntries {
      private fired = false;
      override getById(inboxId: string) {
        const entry = super.getById(inboxId);
        if (!this.fired) { this.fired = true; other(inboxId); }
        return entry;
      }
    }
    return new InboxHandler(new StaleOnce(db, bus, repo), systemClock);
  };
  const count = (db: Database.Database, table: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

  beforeEach(() => {
    dir = makeOwnedTemp(join(tmpdir(), "inb2-"));
    dbA = createDb(join(dir, "o.sqlite"));
    migrate(dbA, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, inboxEntriesSchema]);
    dbB = createDb(join(dir, "o.sqlite"));
    handlerB = handlerOver(dbB, (db, bus, repo) => new InboxHandler(new SqliteInboxEntries(db, bus, repo), systemClock));
  });
  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn();
    dbA.close(); dbB.close();
    removeOwnedTemp(dir);
  });

  const dropOn = (h: InboxHandler, body = "work"): string => h.drop({ destinationSession: "bob@rig", senderSession: "alice@rig", body }).inboxId;

  it("absorb: a stale read that loses to a committed absorb on another connection answers the winner's item, creates no second one, and is no database error", async () => {
    const seed = handlerOver(dbA, (db, bus, repo) => new InboxHandler(new SqliteInboxEntries(db, bus, repo), systemClock));
    const id = dropOn(seed);
    const a = handlerOver(dbA, staleOnce((inboxId) => { void handlerB.absorb(inboxId, "bob@rig"); }));
    const { qitemId, entry } = await a.absorb(id, "bob@rig");
    expect(entry.state).toBe("absorbed");
    expect(count(dbA, "queue_items"), "one queue item for one inbox id").toBe(1);
    expect(qitemId).toBe((dbA.prepare("SELECT qitem_id FROM queue_items").get() as { qitem_id: string }).qitem_id);
  });

  it("deny: a stale read that loses to a committed absorb is the inbox_not_pending refusal, and the absorb stands", () => {
    const seed = handlerOver(dbA, (db, bus, repo) => new InboxHandler(new SqliteInboxEntries(db, bus, repo), systemClock));
    const id = dropOn(seed);
    const a = handlerOver(dbA, staleOnce((inboxId) => { void handlerB.absorb(inboxId, "bob@rig"); }));
    expect(() => a.deny(id, "bob@rig", "late")).toThrow(expect.objectContaining({ code: "inbox_not_pending" }));
    expect(seed.getById(id)?.state).toBe("absorbed");
    expect(count(dbA, "queue_items")).toBe(1);
  });

  it("absorb: a stale read that loses to a committed deny is the inbox_already_denied refusal, and no queue item exists", async () => {
    const seed = handlerOver(dbA, (db, bus, repo) => new InboxHandler(new SqliteInboxEntries(db, bus, repo), systemClock));
    const id = dropOn(seed);
    const a = handlerOver(dbA, staleOnce((inboxId) => { handlerB.deny(inboxId, "bob@rig", "no"); }));
    await expect(a.absorb(id, "bob@rig")).rejects.toMatchObject({ code: "inbox_already_denied" });
    expect(seed.getById(id)?.state).toBe("denied");
    expect(count(dbA, "queue_items")).toBe(0);
  });

  it("drop: a drop of an id another connection already dropped, absorbed or denied never says it created it", async () => {
    const seed = handlerOver(dbA, (db, bus, repo) => new InboxHandler(new SqliteInboxEntries(db, bus, repo), systemClock));
    const created = handlerB.dropWithOutcome({ inboxId: "inbox-fixed-1", destinationSession: "bob@rig", senderSession: "alice@rig", body: "first" });
    expect(created.created).toBe(true);
    const again = seed.dropWithOutcome({ inboxId: "inbox-fixed-1", destinationSession: "bob@rig", senderSession: "alice@rig", body: "second" });
    expect(again).toMatchObject({ created: false, entry: { body: "first", state: "pending" } });
    await handlerB.absorb("inbox-fixed-1", "bob@rig");
    expect(seed.dropWithOutcome({ inboxId: "inbox-fixed-1", destinationSession: "bob@rig", senderSession: "alice@rig", body: "third" })).toMatchObject({ created: false, entry: { state: "absorbed" } });
    const denied = dropOn(handlerB, "to deny");
    handlerB.deny(denied, "bob@rig", "no");
    expect(seed.dropWithOutcome({ inboxId: denied, destinationSession: "bob@rig", senderSession: "alice@rig", body: "x" })).toMatchObject({ created: false, entry: { state: "denied" } });
    expect(count(dbA, "inbox_entries")).toBe(2);
  });

  describe("through the public routes", () => {
    const appOver = (db: Database.Database, make: (db: Database.Database, bus: EventBus, repo: ComposedQueueRepository) => InboxHandler) => {
      const bus = new EventBus(new SqliteRigEventLog(db));
      const repo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const inbox = make(db, bus, repo);
      const app: Hono<{ Variables: { eventBus: EventBus; queueRepo: ComposedQueueRepository; inboxHandler: InboxHandler } }> = new Hono();
      app.use("*", async (c, next) => { c.set("eventBus", bus); c.set("queueRepo", repo); c.set("inboxHandler", inbox); await next(); });
      app.route("/api/queue", queueRoutes());
      return { app, inbox };
    };
    const post = (app: { request: Hono["request"] }, path: string, session: string, body: object) =>
      app.request(path, { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": session }, body: JSON.stringify(body) });

    it("a lost absorb is the winner's 200 and a lost deny is a 409 inbox_not_pending, never a 500 database error", async () => {
      const { app: seedApp } = appOver(dbA, (db, bus, repo) => new InboxHandler(new SqliteInboxEntries(db, bus, repo), systemClock));
      const dropped = await post(seedApp, "/api/queue/inbox/drop", "alice@rig", { destinationSession: "bob@rig", body: "hi" });
      expect(dropped.status).toBe(201);
      const id = ((await dropped.json()) as { inboxId: string }).inboxId;
      const { app } = appOver(dbA, staleOnce((inboxId) => { void handlerB.absorb(inboxId, "bob@rig"); }));
      const absorbed = await post(app, `/api/queue/inbox/${id}/absorb`, "bob@rig", {});
      expect(absorbed.status).toBe(200);
      const id2 = ((await (await post(seedApp, "/api/queue/inbox/drop", "alice@rig", { destinationSession: "bob@rig", body: "hi2" })).json()) as { inboxId: string }).inboxId;
      const { app: app2 } = appOver(dbA, staleOnce((inboxId) => { void handlerB.absorb(inboxId, "bob@rig"); }));
      const denied = await post(app2, `/api/queue/inbox/${id2}/deny`, "bob@rig", { reason: "late" });
      expect(denied.status).toBe(409);
      expect(((await denied.json()) as { error: string }).error).toBe("inbox_not_pending");
    });

    it("a drop of an existing id answers 200 with alreadyDropped and the stored entry; the first drop is 201 (no alreadyDropped)", async () => {
      const { app } = appOver(dbA, (db, bus, repo) => new InboxHandler(new SqliteInboxEntries(db, bus, repo), systemClock));
      const first = await post(app, "/api/queue/inbox/drop", "alice@rig", { inboxId: "inbox-fixed-9", destinationSession: "bob@rig", body: "one" });
      expect(first.status).toBe(201);
      expect(((await first.json()) as { alreadyDropped?: boolean }).alreadyDropped).toBeUndefined();
      const second = await post(app, "/api/queue/inbox/drop", "alice@rig", { inboxId: "inbox-fixed-9", destinationSession: "bob@rig", body: "two" });
      expect(second.status).toBe(200);
      expect(await second.json()).toMatchObject({ alreadyDropped: true, inboxId: "inbox-fixed-9", body: "one", state: "pending" });
    });
  });
});
