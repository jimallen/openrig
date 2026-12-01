import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => opened.splice(0).forEach(db => db.close()));
function fixture() {
  const db = createDb(); opened.push(db);
  db.exec(`CREATE TABLE queue_items (qitem_id TEXT, source_session TEXT, destination_session TEXT, state TEXT, priority TEXT,
    tier TEXT, ts_updated TEXT, body TEXT, closure_reason TEXT, closure_target TEXT, tags TEXT, blocked_on TEXT)`);
  const add = db.prepare("INSERT INTO queue_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  return { db, items: new SqliteQueueItems(db), add };
}
const opts = { rig: "r%_", includeFixtures: false, limit: 10 };

describe("built-in Queue view ports", () => {
  it("recently active filters fixture and literal rig suffix and orders by instant then ID with limit", () => {
    const { items, add } = fixture();
    add.run("old", "a@r%_", "b@r%_", "pending", "routine", null, "2026-01-01T10:00:00Z", "old", null, null, null, null);
    add.run("new", "a@else", "b@r%_", "blocked", "routine", null, "2026-01-01 11:00:00", "new", null, null, null, null);
    add.run("wild", "a@rXX", "b@rXX", "pending", "routine", null, "2027-01-01T00:00:00Z", "wrong", null, null, null, null);
    add.run("fixture", "a@test-rig", "b@r%_", "pending", "routine", null, "2028-01-01T00:00:00Z", "fixture", null, null, null, null);
    const rows = items.recentQueueItemsForView({ ...opts, limit: 1 });
    expect(rows.map(r => r.qitemId)).toEqual(["new"]); expect(rows[0]?.updatedAt.text).toBe("2026-01-01 11:00:00");
    expect(items.recentQueueItemsForView({ ...opts, includeFixtures: true, limit: 1 })[0]?.qitemId).toBe("fixture");
  });
  it("founder selects critical priority or fast/critical tier only in live states", () => {
    const { items, add } = fixture();
    add.run("critical", "a@r%_", "b@r%_", "pending", "critical", null, "2026-01-01T00:00:00Z", "x", null, null, null, null);
    add.run("fast", "a@r%_", "b@r%_", "in-progress", "routine", "fast", "2026-01-02T00:00:00Z", "x", null, null, null, null);
    add.run("routine", "a@r%_", "b@r%_", "pending", "routine", "deep", "2026-01-03T00:00:00Z", "x", null, null, null, null);
    add.run("closed", "a@r%_", "b@r%_", "done", "critical", null, "2026-01-04T00:00:00Z", "x", null, null, null, null);
    expect(items.founderQueueItemsForView(opts).map(r => r.qitemId)).toEqual(["fast", "critical"]);
  });
  it("escalations includes explicit escalation or open exact wake-escalation tag", () => {
    const { items, add } = fixture();
    add.run("explicit", "a@r%_", "b@r%_", "done", "routine", null, "2026-01-01T00:00:00Z", "x", "escalation", "next", null, null);
    add.run("wake", "a@r%_", "b@r%_", "blocked", "routine", null, "2026-01-02T00:00:00Z", "x", null, null, '["wake-escalation"]', null);
    add.run("closed-wake", "a@r%_", "b@r%_", "done", "routine", null, "2026-01-03T00:00:00Z", "x", null, null, '["wake-escalation"]', null);
    expect(items.escalationQueueItemsForView(opts).map(r => r.qitemId)).toEqual(["wake", "explicit"]);
  });
  it("held selects blocked or non-null blocker, preserving body and null blocker", () => {
    const { items, add } = fixture();
    add.run("blocked", "a@r%_", "b@r%_", "blocked", "routine", null, "2026-01-01T00:00:00Z", "x", null, null, null, null);
    add.run("linked", "a@r%_", "b@r%_", "pending", "routine", null, "2026-01-02T00:00:00Z", null, null, null, null, "dep");
    add.run("clear", "a@r%_", "b@r%_", "pending", "routine", null, "2026-01-03T00:00:00Z", "x", null, null, null, null);
    const rows = items.heldQueueItemsForView(opts);
    expect(rows.map(r => [r.qitemId, r.blockedOn, r.body])).toEqual([["linked", "dep", null], ["blocked", null, "x"]]);
  });
  it("propagates missing and malformed stores in all four methods", () => {
    const { db, items } = fixture();
    const reads = [() => items.recentQueueItemsForView(opts), () => items.founderQueueItemsForView(opts), () => items.escalationQueueItemsForView(opts), () => items.heldQueueItemsForView(opts)];
    db.exec("DROP TABLE queue_items"); for (const read of reads) expect(read).toThrow();
    db.exec("CREATE TABLE queue_items (broken TEXT)"); for (const read of reads) expect(read).toThrow();
  });
  it("keeps these four raw SQL projections out of view-projector", () => {
    const s = readFileSync(new URL("../src/domain/view-projector.ts", import.meta.url), "utf8");
    expect(s).not.toContain("SELECT qitem_id, source_session, destination_session, state, priority, tier, ts_updated, body");
    expect(s).not.toContain("SELECT qitem_id, source_session, destination_session, state, priority, tier, ts_updated\n");
    expect(s).not.toContain("SELECT qitem_id, source_session, destination_session, state, closure_reason, closure_target, ts_updated");
    expect(s).not.toContain("SELECT qitem_id, source_session, destination_session, state, blocked_on, ts_updated, body");
  });
});
