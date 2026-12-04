import { DeliveryAttributionLedger } from "../src/domain/seat-messaging/delivery-attribution.js";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createApp } from "../src/server.js";
import { createTestApp } from "./helpers/test-app.js";

/**
 * workspaces-pocg.9.2 (the residual U13a recorded as D2): createApp refuses a delivery guard and an outbox on different connections. The seat
 * routes match a guard row to an outbox row, so a split composition answered "none held" and "no such message" over rows that existed.
 * Census at release-7 3e0edbef0 (workspaces-pocg.9.2 handoff): 4 compositions carry both (startup, cancel-redelivery, native-nonce-egress,
 * seat-queued-messages), all on one connection, so this refuses no composition that exists; it closes the hand-built one.
 */
function database(): Database.Database { const db = new Database(":memory:"); migrate(db, ALL_MIGRATIONS); return db; }

/** createApp over `db`, with a guard on `guardDb` (when given) attached to the adapter and an outbox on `outboxDb` (when given). */
function compose(db: Database.Database, guardDb?: Database.Database, outboxDb?: Database.Database): () => unknown {
  const tmux = new TmuxAdapter(() => Promise.resolve(""));
  if (guardDb) tmux.deliveryGuard = new SeatDeliveryGuard(guardDb, (name) => resolveGuardTarget(guardDb, name));
  const setup = createTestApp(db, { tmux });
  return () => createApp({ ...setup, ...(outboxDb ? { outboxHandler: new OutboxHandler(outboxDb, new DeliveryAttributionLedger()) } : {}) });
}

describe("createApp: a delivery guard and an outbox must share one connection", () => {
  it("a guard on one connection and an outbox on another is refused, naming both", () => {
    const db = database();
    expect(compose(db, db, database())).toThrow("createApp: deliveryGuard and outboxHandler must share the same db handle");
  });

  it("the same split with the guard on the other side is refused too", () => {
    const db = database();
    expect(compose(db, database(), db)).toThrow("deliveryGuard and outboxHandler must share the same db handle");
  });

  it("positive control: a guard and an outbox on the app's own connection construct", () => {
    const db = database();
    expect(compose(db, db, db)).not.toThrow();
  });

  it("partial compositions are untouched: a guard with no outbox, and an outbox with no guard, still construct (even on another connection)", () => {
    const db = database();
    expect(compose(db, db)).not.toThrow();
    expect(compose(db, undefined, database())).not.toThrow();
  });
});
