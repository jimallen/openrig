// workspaces-zppa: two absorbs of one inbox id must create ONE queue item.
// Before: absorb() read the entry as pending, awaited queueRepo.create() (which commits the queue item before it first yields), and only then
// marked the entry absorbed in a second commit with no `WHERE state = 'pending'`. A second absorb started in that window read the entry as still
// pending and created a second queue item. The interleaving below is deterministic (no sleeps, no timers): both calls start in the same tick,
// so the second always runs inside the first one's await.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { inboxEntriesSchema } from "../src/db/migrations/026_inbox_entries.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { InboxHandler, InboxHandlerError } from "../src/domain/inbox-handler.js";
import type { PersistedEvent } from "../src/domain/types.js";

describe("InboxHandler.absorb is atomic per inbox id (workspaces-zppa)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let captured: PersistedEvent[];

  const build = (validateRig?: (ref: string) => boolean) => {
    const queueRepo = new QueueRepository(db, bus, validateRig ? { validateRig } : undefined);
    return new InboxHandler(db, bus, queueRepo);
  };
  const drop = (inbox: InboxHandler, body = "async work") =>
    inbox.drop({ destinationSession: "bob@rig", senderSession: "alice@rig", body }).inboxId;
  const queueItemCount = (): number => (db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n;
  const typesOf = (): string[] => captured.map((event) => event.type);

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, inboxEntriesSchema]);
    bus = new EventBus(db);
    captured = [];
    bus.subscribe((event) => captured.push(event));
  });
  afterEach(() => db.close());

  it("two absorbs that start in the same tick create one queue item and return the same one", async () => {
    const inbox = build();
    const id = drop(inbox);
    const [first, second] = await Promise.all([inbox.absorb(id, "bob@rig"), inbox.absorb(id, "bob@rig")]);
    expect(queueItemCount(), "one queue item for one inbox id").toBe(1);
    expect(second.qitemId).toBe(first.qitemId);
    expect(first.entry.state).toBe("absorbed");
    expect(typesOf().filter((type) => type === "inbox.absorbed"), "one absorbed event").toHaveLength(1);
  });

  it("five concurrent absorbs still create one", async () => {
    const inbox = build();
    const id = drop(inbox);
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => inbox.absorb(id, "bob@rig")));
    expect(queueItemCount()).toBe(1);
    expect(new Set(results.map((result) => result.qitemId)).size).toBe(1);
  });

  it("concurrent absorbs of different inbox ids each create their own item (the guard is per id)", async () => {
    const inbox = build();
    const a = drop(inbox, "a");
    const b = drop(inbox, "b");
    const [ra, rb] = await Promise.all([inbox.absorb(a, "bob@rig"), inbox.absorb(b, "bob@rig")]);
    expect(queueItemCount()).toBe(2);
    expect(ra.qitemId).not.toBe(rb.qitemId);
  });

  it("the queue item and the absorbed mark commit together: the entry names the item that exists, and subscribers hear both after the commit", async () => {
    const inbox = build();
    const id = drop(inbox);
    captured.length = 0;
    const { entry, qitemId } = await inbox.absorb(id, "bob@rig");
    expect(entry.absorbedQitemId).toBe(qitemId);
    const stored = db.prepare("SELECT qitem_id, body, source_session, destination_session FROM queue_items").all() as Array<Record<string, string>>;
    expect(stored).toEqual([{ qitem_id: qitemId, body: "async work", source_session: "alice@rig", destination_session: "bob@rig" }]);
    expect(typesOf()).toEqual(["queue.created", "inbox.absorbed"]);
  });

  it("a lost claim is a refusal that leaves nothing behind: no queue item, no event, the entry still pending", async () => {
    const inbox = build();
    const id = drop(inbox);
    // a trigger that swallows the claiming UPDATE makes `changes` 0, the way another writer winning the row would
    db.exec("CREATE TRIGGER swallow_claim BEFORE UPDATE ON inbox_entries BEGIN SELECT RAISE(IGNORE); END");
    captured.length = 0;
    await expect(inbox.absorb(id, "bob@rig")).rejects.toMatchObject({ code: "inbox_absorb_lost" });
    expect(queueItemCount()).toBe(0);
    expect(typesOf()).toEqual([]);
    db.exec("DROP TRIGGER swallow_claim");
    expect(inbox.getById(id)?.state).toBe("pending");
  });

  it("the claim only takes a still-pending row: a stale read of an absorbed entry cannot make a second item", async () => {
    const inbox = build();
    const id = drop(inbox);
    const first = await inbox.absorb(id, "bob@rig");
    // a handler whose read still says pending, as a reader that lost the race would see it
    class StaleReader extends InboxHandler {
      override getById(inboxId: string) {
        const entry = super.getById(inboxId);
        return entry ? { ...entry, state: "pending" as const, absorbedQitemId: null } : entry;
      }
    }
    const stale = new StaleReader(db, bus, new QueueRepository(db, bus));
    captured.length = 0;
    await expect(stale.absorb(id, "bob@rig")).rejects.toMatchObject({ code: "inbox_absorb_lost" });
    expect(queueItemCount(), "still the first item only").toBe(1);
    expect(typesOf()).toEqual([]);
    expect(inbox.getById(id)?.absorbedQitemId).toBe(first.qitemId);
  });

  it("a refused create leaves the entry pending and no half-state (the claim rolls back with it)", async () => {
    const inbox = build(() => false);
    const id = drop(inbox);
    captured.length = 0;
    await expect(inbox.absorb(id, "bob@rig")).rejects.toThrow();
    expect(queueItemCount()).toBe(0);
    expect(typesOf()).toEqual([]);
    expect(inbox.getById(id)?.state).toBe("pending");
  });

  it("the sequential cases keep their answers: not found, wrong receiver, already absorbed (idempotent), denied", async () => {
    const inbox = build();
    const id = drop(inbox);
    await expect(inbox.absorb("inbox-nope", "bob@rig")).rejects.toMatchObject({ code: "inbox_not_found" });
    await expect(inbox.absorb(id, "carol@rig")).rejects.toMatchObject({ code: "absorb_destination_mismatch" });
    const first = await inbox.absorb(id, "bob@rig");
    const again = await inbox.absorb(id, "bob@rig");
    expect(again.qitemId).toBe(first.qitemId);
    expect(queueItemCount()).toBe(1);
    const denied = drop(inbox, "to deny");
    inbox.deny(denied, "bob@rig", "no thanks");
    const refusal = await inbox.absorb(denied, "bob@rig").catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(InboxHandlerError);
    expect((refusal as InboxHandlerError).code).toBe("inbox_already_denied");
  });
});
