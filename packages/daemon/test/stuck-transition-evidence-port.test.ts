import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { qitemId } from "../src/domain/qitem-id.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() {
  const db = createDb(); opened.push(db);
  db.exec(`CREATE TABLE queue_transitions (transition_id INTEGER PRIMARY KEY, qitem_id TEXT, ts TEXT, transition_note TEXT, actor_session TEXT);
    CREATE TABLE queue_transitions_archive (transition_id INTEGER PRIMARY KEY, qitem_id TEXT, ts TEXT, transition_note TEXT, actor_session TEXT)`);
  const transitions = new SqliteQueueTransitions(db);
  const insert = (table: "queue_transitions" | "queue_transitions_archive", id: number, item: string, note: string | null, actor = "worker@r", ts = "not-a-time") =>
    db.prepare(`INSERT INTO ${table} VALUES (?, ?, ?, ?, ?)`).run(id, item, ts, note, actor);
  return { db, transitions, insert };
}
const Q = qitemId("qi-evidence");

describe("stuck-sweep transition evidence port", () => {
  it("reads custody notes from both live and archive with the original LIKE prefix and exact qitem", () => {
    const { transitions: t, insert } = fixture();
    insert("queue_transitions", 1, Q, "custody-verified: seat@r live");
    insert("queue_transitions_archive", 2, Q, "custody-verified: archive@r old");
    insert("queue_transitions", 3, Q, "other"); insert("queue_transitions", 4, "other", "custody-verified: wrong");
    expect(t.custodyVerificationNotesOf(Q, "custody-verified:")).toEqual(["custody-verified: seat@r live", "custody-verified: archive@r old"]);
  });
  it("reads only live ladder notes in descending transition-id order, preserving nulls", () => {
    const { transitions: t, insert } = fixture();
    insert("queue_transitions", 1, Q, "wake-attempt:1"); insert("queue_transitions", 3, Q, null); insert("queue_transitions", 2, Q, "ladder-exhausted:");
    insert("queue_transitions_archive", 4, Q, "wake-attempt: archived"); insert("queue_transitions", 5, "other", "other");
    expect(t.sweepLadderNotesOf(Q)).toEqual([null, "ladder-exhausted:", "wake-attempt:1"]);
  });
  it("prefers newest non-bookkeeping transition, falls back to any, and preserves raw time and null note", () => {
    const { transitions: t, insert } = fixture();
    expect(t.sweepLastTransitionOf(Q, ["queue@system"])).toBeNull();
    insert("queue_transitions", 1, Q, null, "worker@r", "broken time"); insert("queue_transitions", 2, Q, "bookkeeping", "queue@system", "newer");
    const preferred = t.sweepLastTransitionOf(Q, ["queue@system"]);
    expect(preferred?.note).toBeNull();
    expect(preferred?.at.text).toBe("broken time");
    const fallback = t.sweepLastTransitionOf(Q, ["worker@r", "queue@system"]);
    expect(fallback?.note).toBe("bookkeeping");
    expect(fallback?.at.text).toBe("newer");
  });
  it("propagates missing and malformed tables on each read", () => {
    const { db, transitions: t } = fixture();
    db.exec("DROP TABLE queue_transitions_archive");
    expect(() => t.custodyVerificationNotesOf(Q, "custody-verified:")).toThrow();
    db.exec("DROP TABLE queue_transitions; CREATE TABLE queue_transitions (broken TEXT)");
    expect(() => t.sweepLadderNotesOf(Q)).toThrow();
    expect(() => t.sweepLastTransitionOf(Q, ["queue@system"])).toThrow();
  });
  it("keeps transition SQL outside the stuck-sweep domain", () => {
    const source = readFileSync(new URL("../src/domain/queue/queue-stuck-sweep.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/SELECT (?:transition_note|ts, transition_note) FROM queue_transitions/);
  });
});
