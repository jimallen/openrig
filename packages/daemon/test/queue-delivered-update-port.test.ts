import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { EventBus } from "../src/domain/event-bus.js";
import { must } from "./helpers/must.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => { if (db.open) db.close(); }); });
function fixture(path?: string) {
  const db = createDb(path); opened.push(db); migrate(db, ALL_MIGRATIONS);
  // Old archives can contain unreadable or NULL times. Keep all other values and the live schema intact.
  db.exec(`DROP TABLE queue_transitions_archive; CREATE TABLE queue_transitions_archive (transition_id INTEGER PRIMARY KEY, qitem_id TEXT, ts TEXT, transition_note TEXT)`);
  const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
  const item = db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body, human_intent, tags)
    VALUES (?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'a@rig', ?, 'pending', 'routine', ?, ?, ?)`);
  item.run("a", "human@kernel", "A", "update", "not-json"); item.run("b", "human@kernel", "B", "update", null);
  item.run("c", "human@kernel", "C", "decision", null); item.run("d", "agent@rig", "D", "update", null);
  const live = db.prepare(`INSERT INTO queue_transitions (transition_id, qitem_id, ts, state, actor_session, transition_note) VALUES (?, ?, ?, 'pending', 'a@rig', ?)`);
  const archive = db.prepare("INSERT INTO queue_transitions_archive (transition_id,qitem_id,ts,transition_note) VALUES (?,?,?,?)");
  const msg = (label: string) => `slack-owner-notification-posted ${label}`;
  live.run(1, "a", "2026-01-02T00:00:00.000Z", msg("live-a-1"));
  live.run(2, "a", "2026-01-02T00:00:00.000Z", msg("live-a-2"));
  live.run(3, "b", "2026-01-02T00:00:00.000Z", msg("live-b"));
  live.run(4, "c", "2026-01-05T00:00:00.000Z", msg("not-update"));
  live.run(5, "d", "2026-01-05T00:00:00.000Z", msg("not-human"));
  live.run(6, "a", "bad-time", msg("bad-time"));
  archive.run(11, "a", "2026-01-02T00:00:00.000Z", msg("archive-a-1"));
  archive.run(12, "a", "2026-01-02T00:00:00.000Z", msg("archive-a-2"));
  archive.run(13, "b", null, msg("archive-null"));
  archive.run(14, "a", "2026-01-03T00:00:00.000Z", "not-a-receipt");
  archive.run(15, "a", "2026-01-02T00:00:00.000Z", msg("live-a-1"));
  return { db, repo, items: repo["items"] };
}
describe("delivered human updates port", () => {
  it("keeps the selection behind QueueItems", () => {
    const source = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
    const start = source.indexOf("  listDeliveredHumanUpdates("); const end = source.indexOf("  listAttention(", start);
    expect(start).toBeGreaterThan(-1); expect(end).toBeGreaterThan(start);
    const method = source.slice(start, end);
    expect(method).not.toContain("FROM queue_items");
    expect(method).toContain("this.items.deliveredHumanUpdateReceipts(");
  });
  it("preserves mixed receipt and duplicate tie order, damaged fields and limits", () => {
    const { repo } = fixture();
    const rows = repo.listDeliveredHumanUpdates({ limit: 101 });
    const view = rows.map(row => ({ id: row.qitemId, at: row.deliveredAt, receipt: row.deliveryReceipt, unreadable: row.unreadable ?? null }));
    console.log("S66_BASE_TIP", JSON.stringify(view));
    expect(view.map(row => row.receipt)).toEqual([
      "slack-owner-notification-posted live-b", "slack-owner-notification-posted archive-a-1", "slack-owner-notification-posted archive-a-2",
      "slack-owner-notification-posted live-a-1", "slack-owner-notification-posted live-a-1", "slack-owner-notification-posted live-a-2",
      "slack-owner-notification-posted archive-null", "slack-owner-notification-posted bad-time",
    ]);
    expect(view.map(row => row.at)).toEqual([
      "2026-01-02T00:00:00.000Z", "2026-01-02T00:00:00.000Z", "2026-01-02T00:00:00.000Z", "2026-01-02T00:00:00.000Z",
      "2026-01-02T00:00:00.000Z", "2026-01-02T00:00:00.000Z", null, "bad-time",
    ]);
    expect(view.filter(row => row.id === "a").every(row => row.unreadable?.includes("tags"))).toBe(true);
    expect(repo.listDeliveredHumanUpdates({ limit: 1 }).map(row => row.deliveryReceipt)).toEqual([must(view[0]).receipt]);
  });
  it("selects live-only or live-and-archive and propagates unavailable stores and functions", () => {
    const { db, items } = fixture();
    const live = items.deliveredHumanUpdateReceipts(101, false);
    expect(live.map(row => row.receipt)).toEqual(["slack-owner-notification-posted live-b", "slack-owner-notification-posted live-a-1", "slack-owner-notification-posted live-a-2", "slack-owner-notification-posted bad-time"]);
    expect(items.deliveredHumanUpdateReceipts(1, true)).toEqual([live[0]]);
    db.exec("DROP TABLE queue_transitions_archive");
    expect(items.deliveredHumanUpdateReceipts(101, false)).toEqual(live);
    expect(() => items.deliveredHumanUpdateReceipts(101, true)).toThrow();
    db.function("is_human_seat_session", (value: unknown) => { throw new Error(`human function failed (${String(value)})`); });
    expect(() => items.deliveredHumanUpdateReceipts(101, false)).toThrow("human function failed");
    db.function("is_human_seat_session", (value: unknown) => { expect(value).toBeDefined(); return 1; });
    db.function("stored_instant_ms", (value: unknown) => { throw new Error(`time function failed (${String(value)})`); });
    expect(() => items.deliveredHumanUpdateReceipts(101, false)).toThrow("time function failed");
    db.exec("DROP TABLE queue_transitions");
    expect(() => items.deliveredHumanUpdateReceipts(101, false)).toThrow();
    db.exec("CREATE TABLE queue_transitions (qitem_id TEXT)");
    expect(() => items.deliveredHumanUpdateReceipts(101, false)).toThrow();
    db.close(); expect(() => items.deliveredHumanUpdateReceipts(101, false)).toThrow();
  });
  it("preserves the default and maximum receipt limits", () => {
    const { db, repo } = fixture();
    const insert = db.prepare(`INSERT INTO queue_transitions (qitem_id, ts, state, actor_session, transition_note) VALUES ('a', '2026-01-03T00:00:00.000Z', 'pending', 'a@rig', ?)`);
    for (let i = 0; i < 110; i++) insert.run(`slack-owner-notification-posted extra-${String(i)}`);
    expect(repo.listDeliveredHumanUpdates()).toHaveLength(20);
    expect(repo.listDeliveredHumanUpdates({ limit: 500 })).toHaveLength(101);
  });
  it("propagates missing and malformed Queue item stores", () => {
    const { db, items } = fixture(); db.pragma("foreign_keys = OFF"); db.exec("DROP TABLE queue_items");
    expect(() => items.deliveredHumanUpdateReceipts(1, false)).toThrow();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT)");
    expect(() => items.deliveredHumanUpdateReceipts(1, false)).toThrow();
  });
  it("projects the selected items from the same read snapshot", () => {
    const dir = mkdtempSync(join(tmpdir(), "s66-snapshot-"));
    const path = join(dir, "queue.db"); const { db, repo, items } = fixture(path); const other = new Database(path);
    try {
      const original = items.deliveredHumanUpdateReceipts.bind(items);
      vi.spyOn(items, "deliveredHumanUpdateReceipts").mockImplementation((limit, includeArchive) => {
        const selected = original(limit, includeArchive);
        other.prepare("UPDATE queue_items SET body = 'changed' WHERE qitem_id = 'a'").run();
        return selected;
      });
      const result = repo.listDeliveredHumanUpdates();
      const selected = result.filter(item => item.qitemId === "a");
      expect(selected.length).toBeGreaterThan(0);
      expect(selected.every(item => item.body === "A")).toBe(true);
      expect((other.prepare("SELECT body FROM queue_items WHERE qitem_id = 'a'").get() as { body: string }).body).toBe("changed");
    } finally { other.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("uses the injected selector and snapshot and propagates errors", () => {
    const { repo, items } = fixture();
    const select = vi.spyOn(items, "deliveredHumanUpdateReceipts"); const snapshot = vi.spyOn(items, "withReadSnapshot");
    repo.listDeliveredHumanUpdates({ limit: 500 }); expect(select).toHaveBeenCalledWith(101, true); expect(snapshot).toHaveBeenCalledOnce();
    select.mockImplementation(() => { throw new Error("selection failed"); });
    expect(() => repo.listDeliveredHumanUpdates()).toThrow("selection failed");
  });
});
