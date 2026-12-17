import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { sqliteConnectionOf } from "../src/adapters/sqlite-connection-identity.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { parseInstant } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

const opened: Database.Database[] = [];
afterEach(() => { while (opened.length) must(opened.pop()).close(); });
function fixture() {
  const db = createDb(); opened.push(db);
  db.exec("CREATE TABLE events (type TEXT, payload TEXT, created_at TEXT)");
  return { db, transitions: new SqliteQueueTransitions(db) };
}

describe("legacy closure overdue history", () => {
  it("matches the original SQL for exact identifiers, damaged payloads and mixed timestamps", () => {
    const { db, transitions } = fixture();
    const insert = db.prepare("INSERT INTO events(type, payload, created_at) VALUES (?, ?, ?)");
    insert.run("qitem.closure_overdue", '{"qitemId":"a_b"}', "2026-01-01 09:30:00");
    insert.run("qitem.closure_overdue", '{"qitemId":"damaged"', "2026-01-01T10:00:00.000Z");
    insert.run("qitem.closure_overdue", '{"qitemId":"earlier"}', "2026-01-01 09:29:59");
    insert.run("other", '{"qitemId":"wrong_type"}', "2026-01-01 10:00:00");
    const before = parseInstant("2026-01-01T09:30:00.000Z");
    const cases = [["a_b", true], ["axb", false], ["damaged", true], ["earlier", false], ["wrong_type", false], ["missing", false]] as const;
    const base = db.prepare(`SELECT 1 FROM events WHERE type = 'qitem.closure_overdue' AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.qitemId') = ? ELSE instr(payload, ?) > 0 END AND julianday(created_at) >= julianday(?) LIMIT 1`);
    for (const [id, answer] of cases) {
      expect(base.get(id, id, before) !== undefined).toBe(answer);
      expect(transitions.hasLegacyClosureOverdue(qitemId(id), before), id).toBe(answer);
    }
  });
  it("does not match a valid payload whose different identifier merely contains the requested one", () => {
    const { db, transitions } = fixture();
    const since = parseInstant("2026-01-01T09:00:00.000Z");
    db.prepare("INSERT INTO events VALUES (?, ?, ?)").run("qitem.closure_overdue", '{"qitemId":"before-a_b-after"}', "2026-01-01 10:00:00");
    expect(transitions.hasLegacyClosureOverdue(qitemId("a_b"), since)).toBe(false);
    expect(transitions.hasLegacyClosureOverdue(qitemId("before-a_b-after"), since)).toBe(true);
  });
  it("reads only the adapter's own connection and reports its connection identity", () => {
    const a = fixture(); const b = fixture();
    const since = parseInstant("2026-01-01T09:00:00.000Z");
    a.db.prepare("INSERT INTO events VALUES (?, ?, ?)").run("qitem.closure_overdue", '{"qitemId":"one"}', "2026-01-01 10:00:00");
    expect(sqliteConnectionOf(a.transitions).sharesConnectionWith(a.db)).toBe(true);
    expect(sqliteConnectionOf(a.transitions).sharesConnectionWith(b.db)).toBe(false);
    expect(a.transitions.hasLegacyClosureOverdue(qitemId("one"), since)).toBe(true);
    expect(b.transitions.hasLegacyClosureOverdue(qitemId("one"), since)).toBe(false);
  });
});
