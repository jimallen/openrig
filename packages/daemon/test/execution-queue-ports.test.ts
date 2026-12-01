import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { qitemId } from "../src/domain/qitem-id.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => opened.splice(0).forEach(db => db.close()));
function fixture() {
  const db = createDb(); opened.push(db);
  db.exec(`CREATE TABLE queue_items (qitem_id TEXT, destination_session TEXT, state TEXT, blocked_on TEXT, summary TEXT,
    evidence_ref TEXT, body TEXT, tags TEXT, ts_created TEXT, ts_updated TEXT)`);
  const add = db.prepare("INSERT INTO queue_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  return { db, items: new SqliteQueueItems(db), add };
}

describe("execution-view Queue projection ports", () => {
  it("reads lifecycle packet facts by exact ID and treats a missing row as absent", () => {
    const { items, add } = fixture();
    add.run("packet", "worker@r", "blocked", "blocker", "summary", "receipt", null, null, "x", "x");
    expect(items.lifecyclePacketOf(qitemId("packet"))).toEqual({ destinationSession: "worker@r", state: "blocked", blockedOn: "blocker", summary: "summary", evidenceRef: "receipt" });
    expect(items.lifecyclePacketOf(qitemId("missing"))).toBeNull();
  });
  it("reads the lifecycle blocker projection by exact ID", () => {
    const { items, add } = fixture();
    add.run("blocker", "owner@r", "pending", null, null, "proof", null, null, "x", "x");
    expect(items.lifecycleBlockerOf(qitemId("blocker"))).toEqual({ qitemId: "blocker", summary: null, destinationSession: "owner@r", state: "pending", evidenceRef: "proof" });
    expect(items.lifecycleBlockerOf(qitemId("missing"))).toBeNull();
  });
  it("orders matching wave-map rows by stored creation instant and ID", () => {
    const { items, add } = fixture();
    add.run("old", "d", "done", null, null, null, "old", '["format:wave-map-v1","mission:m"]', "2026-01-01T10:00:00Z", "x");
    add.run("new", "d", "pending", null, null, null, "new", '["format:wave-map-v1","mission:m"]', "2026-01-01 11:00:00", "x");
    add.run("other", "d", "pending", null, null, null, "x", '["format:wave-map-v1","mission:other"]', "2027-01-01T00:00:00Z", "x");
    expect(items.executionWaveMaps(["m"]).map(row => row.qitemId)).toEqual([qitemId("new"), qitemId("old")]);
    expect(items.executionWaveMaps(["no-match"])).toEqual([]);
  });
  it("orders in-progress mission inference facts by update instant and retains null data", () => {
    const { items, add } = fixture();
    add.run("old", "d", "in-progress", null, null, null, "old", "tags", "x", "2026-01-01T10:00:00Z");
    add.run("new", "d", "in-progress", null, null, null, null, null, "x", "2026-01-01 11:00:00");
    add.run("closed", "d", "done", null, null, null, "closed", "tags", "x", "2027-01-01T00:00:00Z");
    expect(items.executionActiveMissionRows()).toEqual([{ tags: null, body: null }, { tags: "tags", body: "old" }]);
  });
  it("propagates missing and malformed store errors", () => {
    const { db, items } = fixture();
    const reads = [() => items.lifecyclePacketOf(qitemId("x")), () => items.lifecycleBlockerOf(qitemId("x")), () => items.executionWaveMaps(["m"]), () => items.executionActiveMissionRows()];
    db.exec("DROP TABLE queue_items"); for (const read of reads) expect(read).toThrow();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT)");
    for (const read of reads.slice(1)) expect(read).toThrow();
    expect(items.lifecyclePacketOf(qitemId("x"))).toBeNull();
  });
  it("keeps these four raw Queue SQL forms out of execution-view", () => {
    const s = readFileSync(new URL("../src/domain/execution-view.ts", import.meta.url), "utf8");
    expect(s).not.toContain("SELECT * FROM queue_items WHERE qitem_id = ?");
    expect(s).not.toContain("SELECT qitem_id, summary, destination_session, state, evidence_ref FROM queue_items");
    expect(s).not.toContain("SELECT qitem_id, body, tags FROM queue_items");
    expect(s).not.toContain("SELECT tags, body FROM queue_items WHERE state = 'in-progress'");
  });
});
