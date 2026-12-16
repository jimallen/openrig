import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { qitemId } from "../src/domain/qitem-id.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() {
  const db = createDb(); opened.push(db);
  db.exec(`CREATE TABLE queue_items (qitem_id TEXT, state TEXT, claimed_at TEXT, destination_session TEXT,
    last_nudge_result TEXT, tags TEXT, handed_off_to TEXT, closure_target TEXT, closure_reason TEXT, ts_updated TEXT)`);
  const add = db.prepare("INSERT INTO queue_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  return { db, items: new SqliteQueueItems(db), add };
}

describe("stuck-sweep Queue item candidate ports", () => {
  it("selects only in-progress items with non-null claims", () => {
    const { items, add } = fixture();
    add.run("claimed", "in-progress", "", "d", null, null, null, null, null, "t");
    add.run("no-claim", "in-progress", null, "d", null, null, null, null, null, "t");
    add.run("pending", "pending", "x", "d", null, null, null, null, null, "t");
    expect(items.claimedSweepCandidates()).toEqual([qitemId("claimed")]);
  });
  it("selects pending unclaimed destinations excluding failed nudges", () => {
    const { items, add } = fixture();
    add.run("yes", "pending", null, "d", null, null, null, null, null, "t");
    add.run("retained", "pending", null, "d", "retained:x", null, null, null, null, "t");
    add.run("failed", "pending", null, "d", "failed:x", null, null, null, null, "t");
    add.run("empty", "pending", null, "", null, null, null, null, null, "t");
    add.run("claimed", "pending", "x", "d", null, null, null, null, null, "t");
    expect(items.unclaimedSweepCandidates()).toEqual([qitemId("yes"), qitemId("retained")]);
  });
  it("reads raw tag text for open dangling findings by the original prefix match", () => {
    const { items, add } = fixture();
    add.run("bad", "blocked", null, "d", null, '["stuck-sweep:dangling-closure:x",', null, null, null, "t");
    add.run("closed", "done", null, "d", null, '["stuck-sweep:dangling-closure:y"]', null, null, null, "t");
    add.run("other", "pending", null, "d", null, '["other"]', null, null, null, "t");
    expect(items.openDanglingSweepTagTexts("stuck-sweep:dangling-closure:")).toEqual(['["stuck-sweep:dangling-closure:x",']);
  });
  it("returns bounded and explicitly open custody candidates with stored text and union flags", () => {
    const { items, add } = fixture();
    add.run("recent", "done", null, "d", null, null, null, "qitem-next", null, "2026-03-02 12:00:00");
    add.run("old", "canceled", null, "d", null, null, null, "next@r", "handed_off_to", "2025-01-01T00:00:00Z");
    add.run("old-excluded", "done", null, "d", null, null, null, "qitem-old", null, "2025-01-01");
    add.run("matched-handoff", "handed-off", null, "d", null, null, "x", "x", "handed_off_to", "2026-03-02");
    const result = items.custodySweepCandidates("2026-03-02", [qitemId("old"), qitemId("recent")]);
    expect(result.map(r => [r.qitemId, r.dangling, r.updatedAt.text])).toEqual(expect.arrayContaining([
      ["recent", false, "2026-03-02 12:00:00"], ["recent", true, "2026-03-02 12:00:00"], ["old", true, "2025-01-01T00:00:00Z"],
    ]));
    expect(result).toHaveLength(3);
  });
  it("propagates missing and malformed tables for all four scans", () => {
    const { db, items } = fixture(); db.exec("DROP TABLE queue_items");
    for (const run of [() => items.claimedSweepCandidates(), () => items.unclaimedSweepCandidates(), () => items.openDanglingSweepTagTexts("x"), () => items.custodySweepCandidates("x", [])]) expect(run).toThrow();
    db.exec("CREATE TABLE queue_items (broken TEXT)");
    for (const run of [() => items.claimedSweepCandidates(), () => items.unclaimedSweepCandidates(), () => items.openDanglingSweepTagTexts("x"), () => items.custodySweepCandidates("x", [])]) expect(run).toThrow();
  });
  it("keeps all four candidate SQL shapes out of the sweep domain", () => {
    const s = readFileSync(new URL("../src/domain/queue/queue-stuck-sweep.ts", import.meta.url), "utf8");
    expect(s).not.toContain("SELECT qitem_id FROM queue_items WHERE state = 'in-progress' AND claimed_at IS NOT NULL");
    expect(s).not.toContain("WITH custody_candidates AS MATERIALIZED");
    expect(s).not.toContain("SELECT tags FROM queue_items WHERE state IN");
    expect(s).not.toMatch(/SELECT qitem_id FROM queue_items\s+WHERE state = 'pending'/);
  });
});
