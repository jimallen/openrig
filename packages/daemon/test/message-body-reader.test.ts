import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { SqliteInboxEntries } from "../src/adapters/sqlite-inbox-entries.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { streamItemsSchema } from "../src/db/migrations/023_stream_items.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { watchdogJobsSchema } from "../src/db/migrations/031_watchdog_jobs.js";
import { inboxEntriesSchema } from "../src/db/migrations/026_inbox_entries.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { outboxTargetNodeSchema } from "../src/db/migrations/135_outbox_target_node.js";
import { queueTargetRepoSchema } from "../src/db/migrations/039_queue_target_repo.js";
import { i3IdentityProvenanceSchema } from "../src/db/migrations/067_i3_identity_provenance.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { InboxHandler } from "../src/domain/inbox-handler.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { queueRoutes } from "../src/routes/queue.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { must } from "./helpers/must.js";

// workspaces-4lga: the message-body list routes return a body only to the seat the list is about.
// threat: in scope a seat's own CLI or a cooperative peer reading another seat's message bodies through /api/queue outbox and
// inbox lists; out of scope a forged X-OpenRig-Session header and any remote reader (open by Jim's design, 2026-11-26).
// So the caller is the X-OpenRig-Session header. The owner sees its bodies; another seat, or a caller with no header, sees the
// rows with the body withheld, and the body's text appears nowhere in the response.

const OWNER = "owner@r";
const PEER = "peer@r";
const OTHER = "other@r";
// A body text found nowhere else in a response, built at runtime (no credential-shaped literal: test-credential-literals).
const SECRET = ["4lga", "private", "body", "7f3a"].join("-");

describe("workspaces-4lga: message-body list routes check the reader", () => {
  let db: Database.Database;
  let app: Hono;

  beforeEach(async () => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, streamItemsSchema, queueItemsSchema, queueTransitionsSchema, watchdogJobsSchema,
      inboxEntriesSchema, outboxEntriesSchema, outboxTargetNodeSchema, queueTargetRepoSchema, i3IdentityProvenanceSchema]);
    const bus = new EventBus(new SqliteRigEventLog(db));
    const queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const inbox = new InboxHandler(new SqliteInboxEntries(db, bus, queueRepo), systemClock);
    const outbox = new OutboxHandler(db);
    // workspaces-qat8: the outbox's seat directory. This lean database has no seat tables, so a fixture one, as p18-provenance-thread uses.
    queueRepo.attachOutbox(outbox, { fate: () => ({ kind: "gone" as const, reason: "fixture has no seat bindings" }) });
    app = new Hono();
    app.use("*", async (c, next) => {
      c.set("eventBus", bus);
      c.set("queueRepo", queueRepo);
      c.set("inboxHandler", inbox);
      c.set("outboxHandler", outbox);
      await next();
    });
    app.route("/api/queue", queueRoutes());

    // The owner sends one outbox row, and receives one inbox entry from a peer.
    const recorded = await app.request("/api/queue/outbox/record", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": OWNER },
      body: JSON.stringify({ destinationSession: PEER, body: SECRET }),
    });
    expect(recorded.status).toBe(201);
    const dropped = await app.request("/api/queue/inbox/drop", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": PEER },
      body: JSON.stringify({ destinationSession: OWNER, body: SECRET }),
    });
    expect(dropped.status).toBe(201);
  });

  afterEach(() => db.close());

  const routes = [
    { name: "outbox/list", path: `/api/queue/outbox/list?senderSession=${encodeURIComponent(OWNER)}` },
    { name: "inbox/pending", path: `/api/queue/inbox/pending?destinationSession=${encodeURIComponent(OWNER)}` },
    { name: "inbox/list", path: `/api/queue/inbox/list?destinationSession=${encodeURIComponent(OWNER)}` },
  ] as const;

  const read = async (path: string, caller: string | null) => {
    const res = await app.request(path, caller === null ? {} : { headers: { "X-OpenRig-Session": caller } });
    const text = await res.text();
    return { status: res.status, text, rows: JSON.parse(text) as Record<string, unknown>[] };
  };

  it.each(routes)("$name returns the body to the seat the list is about", async ({ path }) => {
    const { status, rows } = await read(path, OWNER);
    expect(status).toBe(200);
    expect(rows).toHaveLength(1);
    expect(must(rows[0])["body"]).toBe(SECRET);
    expect(Object.keys(must(rows[0]))).not.toContain("bodyWithheld");
  });

  it.each(routes)("$name withholds the body from another seat but still lists the row", async ({ path }) => {
    const { status, text, rows } = await read(path, OTHER);
    expect(status).toBe(200);
    expect(rows).toHaveLength(1);
    expect(Object.keys(must(rows[0]))).not.toContain("body");
    expect(text).not.toContain(SECRET);
    expect(must(rows[0])["bodyWithheld"]).toEqual({ shownOnlyTo: OWNER }); // never a silent blank: the row says whose bodies these are
  });

  it.each(routes)("$name withholds the body from a seat of the same rig and from the operator seat", async ({ path }) => {
    for (const caller of [PEER, "operator@kernel"]) {
      const { status, text, rows } = await read(path, caller);
      expect(status).toBe(200);
      expect(rows).toHaveLength(1);
      expect(Object.keys(must(rows[0]))).not.toContain("body");
      expect(text).not.toContain(SECRET);
      expect(must(rows[0])["bodyWithheld"]).toEqual({ shownOnlyTo: OWNER });
    }
  });

  it.each(routes)("$name withholds the body from a caller that names no seat", async ({ path }) => {
    const { status, text, rows } = await read(path, null);
    expect(status).toBe(200);
    expect(rows).toHaveLength(1);
    expect(Object.keys(must(rows[0]))).not.toContain("body");
    expect(text).not.toContain(SECRET);
    expect(must(rows[0])["bodyWithheld"]).toEqual({ shownOnlyTo: OWNER }); // never a silent blank: the row says whose bodies these are
  });
});
