import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { qitemId } from "../src/domain/qitem-id.js";

const page = { after: null, limit: 50 };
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
    expect(items.claimedSweepCandidates(page).rows).toEqual([qitemId("claimed")]);
  });
  it("selects pending unclaimed destinations excluding failed nudges", () => {
    const { items, add } = fixture();
    add.run("yes", "pending", null, "d", null, null, null, null, null, "t");
    add.run("retained", "pending", null, "d", "retained:x", null, null, null, null, "t");
    add.run("failed", "pending", null, "d", "failed:x", null, null, null, null, "t");
    add.run("empty", "pending", null, "", null, null, null, null, null, "t");
    add.run("claimed", "pending", "x", "d", null, null, null, null, null, "t");
    expect(items.unclaimedSweepCandidates(page).rows).toEqual([qitemId("yes"), qitemId("retained")]);
  });
  it("reads raw tag text for open dangling findings by the original prefix match", () => {
    const { items, add } = fixture();
    add.run("bad", "blocked", null, "d", null, '["stuck-sweep:dangling-closure:x",', null, null, null, "t");
    add.run("closed", "done", null, "d", null, '["stuck-sweep:dangling-closure:y"]', null, null, null, "t");
    add.run("other", "pending", null, "d", null, '["other"]', null, null, null, "t");
    const blocked = { after: { state: 2, position: 0 }, limit: 50 };
    expect(items.openDanglingSweepTagTexts("stuck-sweep:dangling-closure:", blocked).rows).toEqual(['["stuck-sweep:dangling-closure:x",']);
    expect([0, 1].flatMap((state) => items.openDanglingSweepTagTexts("stuck-sweep:dangling-closure:", { after: { state, position: 0 }, limit: 50 }).rows)).toEqual([]);
  });
  it("returns bounded custody candidates with stored text, and says of a row outside the bound whether it is one", () => {
    const { items, add } = fixture();
    add.run("recent", "done", null, "d", null, null, null, "qitem-next", null, "2026-03-02 12:00:00");
    add.run("old", "canceled", null, "d", null, null, null, "next@r", "handed_off_to", "2025-01-01T00:00:00Z");
    add.run("old-excluded", "done", null, "d", null, null, null, "qitem-old", null, "2025-01-01");
    add.run("matched-handoff", "handed-off", null, "d", null, null, "x", "x", "handed_off_to", "2026-03-02");
    const result = items.custodySweepCandidates("2026-03-02", page);
    expect(result.rows.map(r => [r.qitemId, r.updatedAt.text])).toEqual([["recent", "2026-03-02 12:00:00"]]);
    expect(result.next).toBeNull();
    expect(["recent", "old", "old-excluded", "matched-handoff", "missing"].filter((id) => items.isSweepCandidate("custody", qitemId(id)))).toEqual(["recent", "old", "old-excluded"]);

  });
  it("walks each state in pages of store order, bounded by rows looked at and not by rows that match", () => {
    const { items, add } = fixture();
    for (let i = 0; i < 5; i++) add.run(`i-${String(i)}`, "in-progress", i % 2 === 0 ? "x" : null, "d", null, null, null, null, null, "t");
    const first = items.claimedSweepCandidates({ after: null, limit: 2 });
    expect(first).toEqual({ rows: [qitemId("i-0")], next: { state: 0, position: 2 } });
    const second = items.claimedSweepCandidates({ after: first.next, limit: 2 });
    expect(second).toEqual({ rows: [qitemId("i-2")], next: { state: 0, position: 4 } });
    expect(items.claimedSweepCandidates({ after: second.next, limit: 2 })).toEqual({ rows: [qitemId("i-4")], next: null });
  });
  it("passes over no custody row when one page ends among rows of the same time", () => {
    const { items, add } = fixture();
    for (const id of ["a", "b", "c"]) add.run(id, "done", null, "d", null, null, null, "qitem-next", null, "2026-03-02 12:00:00");
    const seen: string[] = [];
    let after: Parameters<typeof items.custodySweepCandidates>[1]["after"] = null;
    do { const read = items.custodySweepCandidates("2026-03-02", { after, limit: 1 }); seen.push(...read.rows.map((r) => r.qitemId)); after = read.next; } while (after !== null);
    expect(seen).toEqual(["a", "b", "c"]);
  });
  it("propagates missing and malformed tables for all four scans", () => {
    const { db, items } = fixture(); db.exec("DROP TABLE queue_items");
    for (const run of [() => items.claimedSweepCandidates(page), () => items.unclaimedSweepCandidates(page), () => items.openDanglingSweepTagTexts("x", page), () => items.custodySweepCandidates("x", page)]) expect(run).toThrow();
    db.exec("CREATE TABLE queue_items (broken TEXT)");
    for (const run of [() => items.claimedSweepCandidates(page), () => items.unclaimedSweepCandidates(page), () => items.openDanglingSweepTagTexts("x", page), () => items.custodySweepCandidates("x", page)]) expect(run).toThrow();
  });
  it("keeps all four candidate SQL shapes out of the sweep domain", () => {
    const s = readFileSync(new URL("../src/domain/queue/queue-stuck-sweep.ts", import.meta.url), "utf8");
    expect(s).not.toContain("SELECT qitem_id FROM queue_items WHERE state = 'in-progress' AND claimed_at IS NOT NULL");
    expect(s).not.toContain("WITH custody_candidates AS MATERIALIZED");
    expect(s).not.toContain("SELECT tags FROM queue_items WHERE state IN");
    expect(s).not.toMatch(/SELECT qitem_id FROM queue_items\s+WHERE state = 'pending'/);
  });
});
