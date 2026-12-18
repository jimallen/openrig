import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { streamItemsSchema } from "../src/db/migrations/023_stream_items.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { inboxEntriesSchema } from "../src/db/migrations/026_inbox_entries.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { outboxTargetNodeSchema } from "../src/db/migrations/135_outbox_target_node.js";
import { i3IdentityProvenanceSchema } from "../src/db/migrations/067_i3_identity_provenance.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { queueRoutes } from "../src/routes/queue.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { setContextValue } from "./helpers/context.js";

describe("S8a — a note is not a state write", () => {
  let db: Database.Database;
  let repo: ComposedQueueRepository;
  let app: Hono;

  beforeEach(() => {
    db = createDb();
    migrate(db, [
      coreSchema,
      eventsSchema,
      streamItemsSchema,
      queueItemsSchema,
      queueTransitionsSchema,
      inboxEntriesSchema,
      outboxEntriesSchema, outboxTargetNodeSchema,
      i3IdentityProvenanceSchema,
    ]);
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    repo = composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    app = new Hono();
    app.use("*", async (c, next) => {
      setContextValue(c, "eventBus", eventBus);
      setContextValue(c, "queueRepo", repo);
      await next();
    });
    app.route("/api/queue", queueRoutes());
  });

  afterEach(() => db.close());

  async function createTerminal(state: "done" | "canceled" | "handed-off") {
    const item = await repo.create({ sourceSession: "author@rig", destinationSession: "owner@rig", body: "work" });
    repo.update({
      qitemId: item.qitemId,
      actorSession: "owner@rig",
      state,
      ...(state === "done" ? { closureReason: "no-follow-on" as const } : {}),
      ...(state === "handed-off"
        ? { closureReason: "handed_off_to" as const, closureTarget: "review@rig" }
        : {}),
    });
    return item.qitemId;
  }

  function update(qitemId: string, body: Record<string, unknown>) {
    return app.request(`/api/queue/${qitemId}/update`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-OpenRig-Session": "auditor@rig" },
      body: JSON.stringify(body),
    });
  }

  it.each([
    "same-state specimen note",
    "testimony specimen note",
  ])("appends '%s' on a handed-off row without changing one byte of the row", async (note) => {
    const qitemId = await createTerminal("handed-off");
    const before = db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(qitemId);

    const response = await update(qitemId, { transitionNote: note });

    expect(response.status).toBe(200);
    const after = db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(qitemId);
    expect(after).toEqual(before);
    const transitions = repo.transitionLog.listForQitem(qitemId);
    expect(transitions.at(-1)).toMatchObject({
      state: "handed-off",
      actorSession: "auditor@rig",
      transitionNote: note,
      identityProvenance: "transport:v1",
    });
  });

  it.each(["done", "canceled", "handed-off"] as const)(
    "refuses an accidental %s -> pending reopen and leaves the row unchanged",
    async (terminalState) => {
      const qitemId = await createTerminal(terminalState);
      const before = db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(qitemId);
      const transitionCount = repo.transitionLog.listForQitem(qitemId).length;

      const response = await update(qitemId, { state: "pending", transitionNote: "audit" });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({
        error: "terminal_reopen_requires_ack",
        currentState: terminalState,
        requestedState: "pending",
      });
      expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(qitemId)).toEqual(before);
      expect(repo.transitionLog.listForQitem(qitemId)).toHaveLength(transitionCount);
    },
  );

  it("reopens explicitly exactly once and records the acknowledgment, actor, and note", async () => {
    const qitemId = await createTerminal("handed-off");
    const transitionCount = repo.transitionLog.listForQitem(qitemId).length;

    const response = await update(qitemId, {
      state: "pending",
      transitionNote: "repair the mistaken handoff",
      reopen: true,
    });

    expect(response.status).toBe(200);
    expect(repo.getById(qitemId)?.state).toBe("pending");
    const transitions = repo.transitionLog.listForQitem(qitemId);
    expect(transitions).toHaveLength(transitionCount + 1);
    expect(transitions.at(-1)).toMatchObject({
      state: "pending",
      actorSession: "auditor@rig",
      transitionNote: "reopen acknowledged: repair the mistaken handoff",
      identityProvenance: "transport:v1",
    });
  });

  it("refuses an explicit reopen with no audit note", async () => {
    const qitemId = await createTerminal("handed-off");
    const before = repo.transitionLog.listForQitem(qitemId).length;
    const response = await update(qitemId, { state: "pending", reopen: true });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "reopen_note_required" });
    expect(repo.getById(qitemId)?.state).toBe("handed-off");
    expect(repo.transitionLog.listForQitem(qitemId)).toHaveLength(before);
  });

  it("errors when a note cannot be written instead of reporting silent success", async () => {
    const response = await update("qitem-missing", { transitionNote: "must persist" });
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: "qitem_not_found" });
  });

  it("same-state reassertion on a terminal row is an append, not a row write", async () => {
    const qitemId = await createTerminal("canceled");
    db.prepare("UPDATE queue_items SET ts_updated = ? WHERE qitem_id = ?").run("2000-01-01T00:00:00.000Z", qitemId);
    const before = db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(qitemId);

    const result = repo.update({
      qitemId,
      actorSession: "auditor@rig",
      state: "canceled",
      transitionNote: "confirm cancellation",
    });

    expect(result.state).toBe("canceled");
    expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(qitemId)).toEqual(before);
    expect(repo.transitionLog.listForQitem(qitemId).at(-1)?.transitionNote).toBe("confirm cancellation");
  });
});
