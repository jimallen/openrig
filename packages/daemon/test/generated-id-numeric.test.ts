import { expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { qitemId } from "../src/domain/qitem-id.js";

it("refuses an unsafe event sequence and rolls the insert back", () => {
  const db = createDb();
  try {
    db.exec(eventsSchema.sql);
    db.prepare("INSERT INTO events(seq,type,payload) VALUES (?, 'old', '{}')").run(9007199254740992n);
    expect(() => new SqliteRigEventLog(db).append({ type: "proof.judged", scope: "test", revision: "test" }))
      .toThrow("stored_numeric_unavailable");
    expect(db.prepare("SELECT count(*) AS n FROM events").get()).toEqual({ n: 1 });
  } finally { db.close(); }
});

it("refuses an unsafe transition id and rolls the insert back", () => {
  const db = createDb();
  try {
    db.exec(queueTransitionsSchema.sql);
    db.prepare("INSERT INTO queue_transitions(transition_id,qitem_id,ts,state,actor_session) VALUES (?, 'old', 'then', 'pending', 'test')")
      .run(9007199254740992n);
    expect(() => new SqliteQueueTransitions(db).append({ qitemId: qitemId("new"), state: "pending", actorSession: "test" }))
      .toThrow("stored_numeric_unavailable");
    expect(db.prepare("SELECT count(*) AS n FROM queue_transitions").get()).toEqual({ n: 1 });
  } finally { db.close(); }
});

it("keeps event append inside its caller's transaction", () => {
  const db = createDb();
  try {
    db.exec(eventsSchema.sql);
    const log = new SqliteRigEventLog(db);
    expect(() => db.transaction(() => {
      expect(log.append({ type: "proof.judged", scope: "test", revision: "test" }).seq).toBe(1);
      throw new Error("rollback caller");
    })()).toThrow("rollback caller");
    expect(db.prepare("SELECT count(*) AS n FROM events").get()).toEqual({ n: 0 });
  } finally { db.close(); }
});

it("refuses an unsafe stored event sequence on reads", () => {
  const db = createDb();
  try {
    db.exec(eventsSchema.sql);
    db.prepare("INSERT INTO events(seq,type,payload) VALUES (?, 'proof.judged', '{}')").run(9007199254740993n);
    const log = new SqliteRigEventLog(db);
    expect(() => log.eventsAfter(0)).toThrow("stored_numeric_unavailable");
    expect(() => log.latestSeq()).toThrow("stored_numeric_unavailable");
  } finally { db.close(); }
});

it("refuses an unsafe stored queue transition id on reads", () => {
  const db = createDb();
  try {
    db.exec(queueTransitionsSchema.sql);
    db.prepare("INSERT INTO queue_transitions(transition_id,qitem_id,ts,state,actor_session) VALUES (?, 'q', 'then', 'pending', 'test')")
      .run(9007199254740993n);
    const log = new SqliteQueueTransitions(db);
    expect(() => log.listForQitem(qitemId("q"))).toThrow("stored_numeric_unavailable");
    expect(() => log.latestPendingEntryOf(qitemId("q"))).toThrow("stored_numeric_unavailable");
  } finally { db.close(); }
});
