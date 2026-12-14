import { createDb } from "../src/db/connection.js";
// workspaces-m0u9: the two transition-history questions and the armed-wake question the waiting view asks, answered by the
// SQLite adapters against a migrated store. The domain's rules over these answers are pinned by queue-waiting-ports.test.ts
// through fakes; this file pins what the adapters return for the store's rows.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { qitemId } from "../src/domain/qitem-id.js";

const ID = qitemId("qitem-m0u9-a");
const OTHER = qitemId("qitem-m0u9-b");

describe("workspaces-m0u9: the waiting view's adapter reads", () => {
  let db: Database.Database;
  let next = 0;
  function transition(id: string, state: string, ts: string, actor = "owner@rig"): number {
    next += 1;
    db.prepare("INSERT INTO queue_transitions(transition_id, qitem_id, ts, state, actor_session, transition_note) VALUES (?, ?, ?, ?, ?, NULL)")
      .run(next, id, ts, state, actor);
    return next;
  }
  function armed(id: string, ref: string, phase: "armed" | "fired" = "armed"): void {
    const t = transition(id, "blocked", "2026-11-26T01:00:00.000Z", "queue@system");
    db.prepare("INSERT INTO queue_transition_wakes(transition_id, qitem_id, phase, wake_kind, wake_ref) VALUES (?, ?, ?, 'watchdog', ?)").run(t, id, phase, ref);
  }
  beforeEach(() => { db = createDb(); migrate(db, ALL_MIGRATIONS); next = 1000; });
  afterEach(() => { db.close(); });

  describe("lastReturnToPendingOf", () => {
    it("is the newest move into pending from another state, as the store holds its time", () => {
      transition(ID, "pending", "2026-11-26T01:00:00.000Z");
      transition(ID, "blocked", "2026-11-26T02:00:00.000Z");
      transition(ID, "pending", "2026-11-26T03:00:00.000Z");
      transition(ID, "pending", "2026-11-26T03:30:00.000Z");   // a same-state note does not move it
      transition(ID, "in-progress", "2026-11-26T04:00:00.000Z");
      transition(ID, "pending", "2026-11-26 05:00:00");          // SQLite's own UTC text: its text kept as written, its moment read as UTC (workspaces-j4r2)
      transition(OTHER, "blocked", "2026-11-26T06:00:00.000Z");
      transition(OTHER, "pending", "2026-11-26T07:00:00.000Z");
      expect(sqliteQueuePorts(db).transitions.lastReturnToPendingOf(ID)).toEqual({ at: "2026-11-26T05:00:00.000Z", text: "2026-11-26 05:00:00" });
    });

    it("a stored time no reading can parse keeps its text and has no Instant (workspaces-j4r2)", () => {
      transition(ID, "blocked", "2026-11-26T02:00:00.000Z");
      transition(ID, "pending", "2026-11-26T05:00:00+01:00");
      expect(sqliteQueuePorts(db).transitions.lastReturnToPendingOf(ID)).toEqual({ at: null, text: "2026-11-26T05:00:00+01:00" });
    });

    it("reads the canonical text as an Instant", () => {
      transition(ID, "blocked", "2026-11-26T02:00:00.000Z");
      transition(ID, "pending", "2026-11-26T03:00:00.000Z");
      expect(sqliteQueuePorts(db).transitions.lastReturnToPendingOf(ID)).toEqual({ at: "2026-11-26T03:00:00.000Z", text: "2026-11-26T03:00:00.000Z" });
    });

    it("is null for an item that never left pending, one with no transitions, and a store with no log", () => {
      transition(ID, "pending", "2026-11-26T01:00:00.000Z");
      transition(ID, "pending", "2026-11-26T02:00:00.000Z");
      const ports = sqliteQueuePorts(db);
      expect(ports.transitions.lastReturnToPendingOf(ID)).toBeNull();
      expect(ports.transitions.lastReturnToPendingOf(OTHER)).toBeNull();
      db.exec("DROP TABLE queue_transition_wakes; DROP TABLE queue_transitions");
      expect(ports.transitions.lastReturnToPendingOf(ID)).toBeNull();
    });
  });

  describe("waitingItemOf", () => {
    function item(id: string, created: string, deadline: string | null, blockedOn: string | null = null): void {
      db.prepare(`INSERT INTO queue_items(qitem_id, ts_created, ts_updated, source_session, destination_session, state, blocked_on, closure_required_at, body)
        VALUES (?, ?, ?, 'lead@rig', 'impl@rig', 'blocked', ?, ?, 'body')`).run(id, created, created, blockedOn, deadline);
    }

    it("reads the item's own facts, its times minted as the store holds them", () => {
      item(ID, "2026-11-26T01:00:00.000Z", "2026-11-27 09:00:00", OTHER);
      expect(sqliteQueuePorts(db).items.waitingItemOf(ID)).toEqual({
        qitemId: ID, sourceSession: "lead@rig", destinationSession: "impl@rig", state: "blocked", blockedOn: OTHER,
        closureRequiredAt: { at: "2026-11-27T09:00:00.000Z", text: "2026-11-27 09:00:00" }, // SQLite's UTC text, read as UTC (workspaces-j4r2)
        tsCreated: { at: "2026-11-26T01:00:00.000Z", text: "2026-11-26T01:00:00.000Z" },
        claimedAt: null,
        lastHeartbeat: null,
      });
    });

    it("has no deadline when none is stored, and no item for an unknown id", () => {
      item(ID, "2026-11-26T01:00:00.000Z", null);
      const items = sqliteQueuePorts(db).items;
      expect(items.waitingItemOf(ID)?.closureRequiredAt).toBeNull();
      expect(items.waitingItemOf(OTHER)).toBeNull();
    });
  });

  describe("armedWakeRefsOf", () => {
    it("lists the item's armed wakes newest first, leaving out fired ones and other items'", () => {
      armed(ID, "wd-old");
      armed(ID, "wd-fired", "fired");
      armed(OTHER, "wd-other");
      armed(ID, "wd-new");
      expect(sqliteQueuePorts(db).wakes.armedWakeRefsOf(ID)).toEqual(["wd-new", "wd-old"]);
    });

    it("is empty for an item with none, and for a store whose wake table is dropped after the port was built", () => {
      const ports = sqliteQueuePorts(db);
      expect(ports.wakes.armedWakeRefsOf(ID)).toEqual([]);
      armed(ID, "wd-1");
      db.exec("DROP TABLE queue_transition_wakes");
      expect(ports.wakes.armedWakeRefsOf(ID)).toEqual([]);
    });
  });
});
