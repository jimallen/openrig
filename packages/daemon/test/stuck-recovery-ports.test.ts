import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { qitemId } from "../src/domain/qitem-id.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() {
  const db = createDb(); opened.push(db);
  db.exec(`CREATE TABLE queue_items (qitem_id TEXT, destination_session TEXT, handed_off_from TEXT, chain_of_record TEXT,
    source_session TEXT, state TEXT, tags TEXT, ts_updated TEXT, ts_created TEXT)`);
  const add = db.prepare("INSERT INTO queue_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  return { db, items: new SqliteQueueItems(db), add };
}
const SOURCE = qitemId("source-id");

describe("stuck-sweep successor and recovery Queue ports", () => {
  it("proves a seat successor by exact destination or ID and exact lineage, excluding the source", () => {
    const { items, add } = fixture();
    add.run("source-id", "seat@r", "source-id", null, "s", "pending", null, "x", "x");
    add.run("wrong", "seat@r", "other", '["source-id-extra"]', "s", "pending", null, "x", "x");
    expect(items.hasSweepSeatSuccessor(SOURCE, "seat@r")).toBe(false);
    add.run("exact-id", "different@r", null, '["source-id"]', "s", "pending", null, "x", "x");
    expect(items.hasSweepSeatSuccessor(SOURCE, "exact-id")).toBe(true);
    add.run("exact-seat", "seat@r", "source-id", "bad-json", "s", "pending", null, "x", "x");
    expect(items.hasSweepSeatSuccessor(SOURCE, "seat@r")).toBe(true);
  });
  it("names malformed exact-source seat successors in ID order, excluding other targets and prefix matches", () => {
    const { items, add } = fixture();
    add.run("z", "seat@r", null, '["source-id",', "s", "pending", null, "x", "x");
    add.run("a", "seat@r", null, '["source-id",', "s", "pending", null, "x", "x");
    add.run("prefix", "seat@r", null, '["source-id-extra",', "s", "pending", null, "x", "x");
    add.run("other", "other@r", null, '["source-id",', "s", "pending", null, "x", "x");
    expect(items.unreadableSweepSeatSuccessors(SOURCE, "seat@r")).toEqual([qitemId("a"), qitemId("z")]);
  });
  it("finds the existing exact dedup tag with open-first then stored time and ID ordering", () => {
    const { items, add } = fixture(); const tag = "stuck-sweep:unclaimed-obligation:source-id";
    add.run("closed", "d", null, null, "owner", "done", JSON.stringify([tag]), "2026-03-03T00:00:00Z", "2026-03-03T00:00:00Z");
    add.run("open-a", "d", null, null, "owner", "pending", JSON.stringify([tag]), "2026-02-01 01:00:00", "2026-02-01 00:00:00");
    add.run("open-z", "d", null, null, "owner", "blocked", JSON.stringify([tag]), "2026-02-01 01:00:00", "2026-02-01 00:00:00");
    add.run("prefix", "d", null, null, "owner", "pending", JSON.stringify([`${tag}-extra`]), "2027-01-01", "2027-01-01");
    const row = items.sweepFindingByDedupTag(tag);
    expect(row?.qitemId).toBe("open-z"); expect(row?.state).toBe("blocked"); expect(row?.updatedAt.text).toBe("2026-02-01 01:00:00");
    expect(items.sweepFindingByDedupTag("stuck-sweep:nope")).toBeNull();
  });
  it("lists open finding facts including malformed raw tags and excludes closed or unmatched rows", () => {
    const { items, add } = fixture();
    add.run("bad", "d", null, null, "owner@r", "blocked", '["stuck-sweep-finding",', "x", "x");
    add.run("closed", "d", null, null, "owner@r", "done", '["stuck-sweep-finding"]', "x", "x");
    add.run("unmatched", "d", null, null, "owner@r", "pending", '["other"]', "x", "x");
    expect([0, 1, 2].flatMap((state) => items.openSweepFindings("stuck-sweep-finding", { after: { state, position: 0 }, limit: 50 }).rows)).toEqual([{ qitemId: "bad", sourceSession: "owner@r", tags: '["stuck-sweep-finding",' }]);
  });
  it("propagates missing and malformed store errors from each port", () => {
    const { db, items } = fixture();
    const reads = [() => items.hasSweepSeatSuccessor(SOURCE, "seat"), () => items.unreadableSweepSeatSuccessors(SOURCE, "seat"), () => items.sweepFindingByDedupTag("x"), () => items.openSweepFindings("x", { after: null, limit: 50 })];
    db.exec("DROP TABLE queue_items"); for (const read of reads) expect(read).toThrow();
    db.exec("CREATE TABLE queue_items (broken TEXT)"); for (const read of reads) expect(read).toThrow();
  });
  it("keeps the four raw SQL shapes out of the stuck-sweep domain", () => {
    const s = readFileSync(new URL("../src/domain/queue/queue-stuck-sweep.ts", import.meta.url), "utf8");
    expect(s).not.toMatch(/(?:FROM|UPDATE) queue_items\b/);
  });
});
