import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { setContextValue } from "./helpers/context.js";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { EventBus } from "../src/domain/event-bus.js";
import { eventsRoute } from "../src/routes/events.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { appendEventInTransaction, SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { must } from "./helpers/must.js";

describe("subscriber-generated events", () => {
  let db: Database.Database;
  let bus: EventBus;
  beforeEach(() => {
    db = createDb();
    db.exec(eventsSchema.sql);
    bus = new EventBus(new SqliteRigEventLog(db));
  });
  afterEach(() => db.close());

  it.each(["emit", "transaction"])("delivers %s children once, after the parent reaches every subscriber", (writer) => {
    const first: number[] = [];
    const second: number[] = [];
    bus.subscribe((event) => {
      first.push(event.seq);
      if (event.type !== "rig.created") return;
      const child = { type: "rig.deleted" as const, rigId: mintRigId("rig-1") };
      if (writer === "emit") bus.emit(child);
      else {
        const committed = db.transaction(() => appendEventInTransaction(db, child))();
        bus.notifySubscribers(committed);
      }
    });
    bus.subscribe((event) => second.push(event.seq));
    bus.emit({ type: "rig.created", rigId: mintRigId("rig-1") });
    const persisted = bus.replayAll(0).map((event) => event.seq);
    expect(persisted).toEqual([1, 2]);
    expect(first).toEqual(persisted);
    expect(second).toEqual(persisted);
    expect(bus.getNotifyDrainStatus().watermark).toBe(2);
  });

  it("streams nested live events in the same order as durable replay", async () => {
    bus.subscribe((event) => {
      if (event.type === "rig.created") bus.emit({ type: "rig.deleted", rigId: mintRigId("rig-1") });
    });
    const app = new Hono();
    app.use("*", async (c, next) => { setContextValue(c, "eventBus", bus); await next(); });
    app.route("/events", eventsRoute);
    const response = await app.request("/events");
    const reader = must(response.body).getReader();
    const received: number[] = [];
    let pending = "";
    try {
      expect(bus.subscriberCount).toBe(2);
      bus.emit({ type: "rig.created", rigId: mintRigId("rig-1") });
      bus.emit({ type: "view.changed", viewName: "end", cause: "test" });
      const decoder = new TextDecoder();
      while (!received.includes(3)) {
        const chunk = await reader.read();
        expect(chunk.done).toBe(false);
        pending += decoder.decode(chunk.value as Uint8Array, { stream: true });
        let boundary: number;
        while ((boundary = pending.indexOf("\n\n")) >= 0) {
          const frame = pending.slice(0, boundary);
          pending = pending.slice(boundary + 2);
          const id = /^id: (\d+)$/m.exec(frame);
          if (id) received.push(Number(id[1]));
        }
      }
      expect(received).toEqual(bus.replayAll(0).map((event) => event.seq));
    } finally {
      await reader.cancel();
    }
    expect(bus.subscriberCount).toBe(1);
  });
});
