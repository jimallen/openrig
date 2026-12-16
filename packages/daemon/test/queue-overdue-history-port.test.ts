import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { qitemId } from "../src/domain/qitem-id.js";
import * as timeValues from "../src/domain/time-values.js";
import { storedTimeOf } from "../src/domain/time-values.js";
const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() {
  const db = createDb(); opened.push(db);
  db.exec(`CREATE TABLE queue_transitions (qitem_id TEXT, ts TEXT, transition_note TEXT);
    CREATE TABLE queue_transitions_archive (qitem_id TEXT, ts TEXT, transition_note TEXT);`);
  return { db, transitions: new SqliteQueueTransitions(db) };
}
describe("closure overdue transition history", () => {
  it("returns exact item and note times from the selected table in row order", () => {
    const { db, transitions } = fixture();
    db.exec(`INSERT INTO queue_transitions VALUES ('a','2026-01-01 10:00:00','closure-overdue'),('b','2026-01-01T11:00:00Z','closure-overdue'),
      ('a','bad','closure-overdue'),('a',NULL,'closure-overdue'),('a','2026-01-02T00:00:00Z','closure-overdue-extra');
      INSERT INTO queue_transitions_archive VALUES ('a','2026-01-03T00:00:00Z','closure-overdue'),('b','bad','closure-overdue');`);
    expect(Array.from(transitions.closureOverdueTimesOf(qitemId("a"), "live"))).toEqual([storedTimeOf("2026-01-01 10:00:00"), storedTimeOf("bad"), null]);
    expect(Array.from(transitions.closureOverdueTimesOf(qitemId("a"), "archive"))).toEqual([storedTimeOf("2026-01-03T00:00:00Z")]);
    expect(Array.from(transitions.closureOverdueTimesOf(qitemId("none"), "live"))).toEqual([]);
  });
  it("does not convert later rows until the caller asks for them", () => {
    const { db, transitions } = fixture();
    db.prepare("INSERT INTO queue_transitions VALUES (?, ?, ?)").run("a", "2026-01-01T10:00:00Z", "closure-overdue");
    db.prepare("INSERT INTO queue_transitions VALUES (?, ?, ?)").run("a", Buffer.from([255]), "closure-overdue");
    const convert = vi.spyOn(timeValues, "storedTimeOf");
    try {
      const iterator = transitions.closureOverdueTimesOf(qitemId("a"), "live")[Symbol.iterator]();
      expect(convert).not.toHaveBeenCalled();
      expect(iterator.next().value).toMatchObject({ text: "2026-01-01T10:00:00Z" });
      expect(convert).toHaveBeenCalledTimes(1);
      iterator.next(); expect(convert).toHaveBeenCalledTimes(2);
    } finally { convert.mockRestore(); }
  });
  it("propagates missing and malformed selected tables", () => {
    const { db, transitions } = fixture(); db.exec("DROP TABLE queue_transitions; DROP TABLE queue_transitions_archive");
    expect(() => transitions.closureOverdueTimesOf(qitemId("a"), "live")).toThrow();
    expect(() => transitions.closureOverdueTimesOf(qitemId("a"), "archive")).toThrow();
    db.exec("CREATE TABLE queue_transitions (broken TEXT); CREATE TABLE queue_transitions_archive (broken TEXT)");
    expect(() => transitions.closureOverdueTimesOf(qitemId("a"), "live")).toThrow();
    expect(() => transitions.closureOverdueTimesOf(qitemId("a"), "archive")).toThrow();
  });
  it("keeps the closure-overdue transition-time SQL out of QueueRepository", () => {
    const source = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
    expect(source).not.toContain("SELECT ts FROM ${table} WHERE qitem_id = ? AND transition_note = 'closure-overdue'");
  });
});
