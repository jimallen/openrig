import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { qitemId } from "../src/domain/qitem-id.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture(provenance = true) {
  const db = createDb(); opened.push(db);
  db.exec(`CREATE TABLE queue_transitions (transition_id INTEGER PRIMARY KEY, qitem_id TEXT, state TEXT, transition_note TEXT, actor_session TEXT${provenance ? ", identity_provenance TEXT" : ""})`);
  return { db, transitions: new SqliteQueueTransitions(db) };
}
describe("Queue transition facts for wake and human delivery", () => {
  it("returns the latest entry into pending, not repeated pending rows or other items", () => {
    const { db, transitions } = fixture();
    db.exec(`INSERT INTO queue_transitions(transition_id,qitem_id,state) VALUES (1,'a','pending'),(2,'a','pending'),(3,'a','blocked'),(4,'a','pending'),(5,'a','pending'),(6,'b','pending')`);
    expect(transitions.latestPendingEntryOf(qitemId("a"))).toBe(4);
    expect(transitions.latestPendingEntryOf(qitemId("b"))).toBe(6);
    expect(transitions.latestPendingEntryOf(qitemId("none"))).toBeUndefined();
  });
  it("matches exact reply choice or channel suffix and honours actor and adapter-detected provenance", () => {
    const { db, transitions } = fixture(); const insert = db.prepare("INSERT INTO queue_transitions(transition_note,actor_session,identity_provenance) VALUES (?,?,?)");
    insert.run("choice 1.1", "daemon", null); insert.run("choice 2.2 channel=C", "daemon", null);
    insert.run("choice 3.3 channel=C", "other", null); insert.run("choice 4.4", "daemon", "provenance");
    expect(transitions.hasReplyThreadChoice("choice 1.1", "daemon")).toBe(true);
    expect(transitions.hasReplyThreadChoice("choice 2.2", "daemon")).toBe(true);
    expect(transitions.hasReplyThreadChoice("choice 2.20", "daemon")).toBe(false);
    expect(transitions.hasReplyThreadChoice("choice 3.3", "daemon")).toBe(false);
    expect(transitions.hasReplyThreadChoice("choice 4.4", "daemon")).toBe(false);
    const legacy = fixture(false); legacy.db.prepare("INSERT INTO queue_transitions(transition_note,actor_session) VALUES (?,?)").run("choice 1", "daemon");
    expect(legacy.transitions.hasReplyThreadChoice("choice 1", "daemon")).toBe(true);
    const noTableDb = createDb(); opened.push(noTableDb);
    expect(new SqliteQueueTransitions(noTableDb).hasReplyThreadChoice("choice 1", "daemon")).toBe(false);
  });
  it("finds later fallback evidence and returns receipt notes in descending transition order", () => {
    const { db, transitions } = fixture();
    db.exec(`INSERT INTO queue_transitions(transition_id,qitem_id,transition_note) VALUES
      (1,'a','fallback-routed: old'),(2,'b','fallback-routed: other'),(3,'a','slack-owner-notification-posted notification_key=a:1'),
      (4,'a','slack-owner-notification-transport-failed detail=x'),(5,'a','fallback-routed: newer'),(6,'a','slack-owner-notification-postedness ignored')`);
    expect(transitions.hasFallbackRoutedAfter(qitemId("a"), 4)).toBe(true);
    expect(transitions.hasFallbackRoutedAfter(qitemId("a"), 5)).toBe(false);
    expect(transitions.hasFallbackRoutedAfter(qitemId("b"), 2)).toBe(false);
    expect(transitions.ownerNotificationNotesOf(qitemId("a"))).toEqual(["slack-owner-notification-transport-failed detail=x", "slack-owner-notification-posted notification_key=a:1"]);
    expect(transitions.ownerNotificationNotesOf(qitemId("none"))).toEqual([]);
  });
  it("propagates a missing or malformed live transition table", () => {
    const { db, transitions } = fixture(); db.exec("DROP TABLE queue_transitions");
    const reads = [() => transitions.latestPendingEntryOf(qitemId("a")), () => transitions.hasReplyThreadChoice("x", "daemon"), () => transitions.hasFallbackRoutedAfter(qitemId("a"), 1), () => transitions.ownerNotificationNotesOf(qitemId("a"))];
    for (const read of reads) expect(read).toThrow();
    db.exec("CREATE TABLE queue_transitions (broken TEXT)"); for (const read of reads) expect(read).toThrow();
  });
  it("keeps these transition SQL reads out of QueueRepository", () => {
    const source = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
    expect(source).not.toContain("LAG(state) OVER (ORDER BY transition_id)");
    expect(source).not.toContain("WHERE (transition_note = ? OR substr(transition_note");
    expect(source).not.toContain("transition_note LIKE 'fallback-routed:%' LIMIT 1");
    expect(source).not.toContain("SELECT transition_note FROM queue_transitions");
  });
});
