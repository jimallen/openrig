import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { createDb } from "../src/db/connection.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { sqliteQueuePorts, composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { findQueueRecovery, recoveryTag } from "../src/domain/queue/queue-recovery.js";
import { composeQueueRecoveryOwnsWake as queueRecoveryOwnsWake, composeReadWakeLadderBackstop as readWakeLadderBackstop } from "../src/adapters/sqlite-wake-ladder-composition.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";

describe("recovery lookup work and fresh disposition", () => {
  let db: Database.Database, repo: ComposedQueueRepository;
  const at = "2026-09-11T10:00:00.000Z";
  function row(id: string, state = "pending", tags: string | null = "[]", updated = at) {
    db.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,tags,body)
      VALUES (?, ?, ?, 'sender@r', 'worker@r', ?, ?, 'exact retained body')`).run(id, at, updated, state, tags);
  }
  function transition(id: string, ts = at) {
    db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session,transition_note) VALUES (?,?,'pending','owner@r','actual owner change')").run(id, ts);
  }
  beforeEach(() => { db = createDb(); migrate(db, ALL_MIGRATIONS); repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock }); });
  afterEach(() => { vi.restoreAllMocks(); db.close(); });

  it("reads a complete queue row once without a second unused recovery scan for its delivery receipt", () => {
    row("source"); row("arbitrary recovery", "blocked", JSON.stringify([recoveryTag(mintQitemId("source"))]));
    const internal = Object(repo) as { rowToItem: (row: unknown, waiting?: boolean) => unknown };
    const project = internal.rowToItem.bind(repo);
    const legacy = vi.spyOn(internal, "rowToItem").mockImplementation((r) => project(r, true));
    const expected = repo.getById(mintQitemId("source")); legacy.mockRestore();
    const prepare = db.prepare.bind(db); const calls: unknown[] = [];
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      // The readable recovery lookup (since migration 150, workspaces-epw2, a search of queue_recovery_links).
      if (sql.includes("FROM queue_recovery_links l CROSS JOIN queue_items q")) calls.push(sql);
      return prepare(sql);
    });
    expect(repo.getById(mintQitemId("source"))).toEqual(expected);
    expect(expected?.waiting?.nextBackstop.recovery).toEqual({ qitemId: "arbitrary recovery", state: "blocked" });
    expect(calls).toHaveLength(1);
  });

  it.each([
    (tag: string) => JSON.stringify([tag]),
    (tag: string) => JSON.stringify([tag]).replace("recovery", "\\u0072ecovery"),
    (tag: string) => JSON.stringify({ member: tag }),
    (tag: string) => JSON.stringify(tag),
  ])("keeps exact decoded membership and arbitrary escaped identities", (encode) => {
    const id = "odd'\"\\\n%_ id"; row(id);
    row("null-tags", "pending", null); row("malformed-tags", "pending", "{");
    row("substring", "pending", JSON.stringify([recoveryTag(mintQitemId(id)) + "suffix"]));
    row("unrelated", "pending", JSON.stringify([recoveryTag(mintQitemId("other"))]));
    row("not-generated", "blocked", encode(recoveryTag(mintQitemId(id))));
    expect(findQueueRecovery(sqliteQueuePorts(db).items, sqliteQueuePorts(db).transitions, mintQitemId(id))).toEqual({ qitemId: "not-generated", state: "blocked" });
    expect(findQueueRecovery(sqliteQueuePorts(db).items, sqliteQueuePorts(db).transitions, mintQitemId("missing"))).toBeNull();
  });

  it("prefers any active recovery, then updated time, then ID; shared membership stays exact", () => {
    row("source"); row("other");
    const tags = JSON.stringify([recoveryTag(mintQitemId("source")), recoveryTag(mintQitemId("other"))]);
    row("z-terminal", "done", tags, "2026-09-11T12:00:00Z");
    row("a", "pending", tags); row("b", "blocked", tags);
    expect(findQueueRecovery(sqliteQueuePorts(db).items, sqliteQueuePorts(db).transitions, mintQitemId("source"))).toEqual({ qitemId: "b", state: "blocked" });
    db.prepare("UPDATE queue_items SET ts_updated='2026-09-11T11:00:00Z',state='in-progress' WHERE qitem_id='a'").run();
    expect(findQueueRecovery(sqliteQueuePorts(db).items, sqliteQueuePorts(db).transitions, mintQitemId("other"))).toEqual({ qitemId: "a", state: "in-progress" });
  });

  it.each(["transition-id", "transition-time", "failed-attempt"])("invalidates terminal disposition on later %s without caching across reads", (reason) => {
    row("source"); row("disposition", "done", JSON.stringify([recoveryTag(mintQitemId("source"))]));
    transition("source", "2026-09-11T09:00:00.000Z"); transition("disposition");
    expect(findQueueRecovery(sqliteQueuePorts(db).items, sqliteQueuePorts(db).transitions, mintQitemId("source"))).toEqual({ qitemId: "disposition", state: "done" });
    expect(readWakeLadderBackstop(db, new Date(), sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), mintQitemId("source"))?.mechanism).toBe("queue-recovery:resolved");
    if (reason === "transition-id") transition("source", "2026-09-11T09:00:00.000Z");
    if (reason === "transition-time") {
      db.prepare("DELETE FROM queue_transitions WHERE qitem_id='disposition'").run();
      db.prepare("UPDATE queue_transitions SET ts='2026-09-11T11:00:00.000Z' WHERE qitem_id='source'").run();
    }
    if (reason === "failed-attempt") db.prepare("UPDATE queue_items SET last_nudge_result='failed:fixture',last_nudge_attempt='2026-09-11T11:00:00.000Z' WHERE qitem_id='source'").run();
    expect(findQueueRecovery(sqliteQueuePorts(db).items, sqliteQueuePorts(db).transitions, mintQitemId("source"))).toBeNull();
    expect(readWakeLadderBackstop(db, new Date(), sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), mintQitemId("source"))).toBeNull();
    db.prepare("UPDATE queue_items SET state='blocked' WHERE qitem_id='disposition'").run();
    expect(repo.getById(mintQitemId("source"))?.waiting?.nextBackstop.recovery).toEqual({ qitemId: "disposition", state: "blocked" });
    expect(queueRecoveryOwnsWake(db, sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, repo.getById(mintQitemId("source")))).toBe(true);
    db.prepare("UPDATE queue_items SET tags='[]' WHERE qitem_id='disposition'").run();
    expect(queueRecoveryOwnsWake(db, sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, repo.getById(mintQitemId("source")))).toBe(false);
  });

  it("keeps independent handles fresh and propagates lookup errors through the queue face", () => {
    row("source"); row("disposition", "pending", JSON.stringify([recoveryTag(mintQitemId("source"))]));
    const other = createDb();
    try { migrate(other, ALL_MIGRATIONS); expect(findQueueRecovery(sqliteQueuePorts(other).items, sqliteQueuePorts(other).transitions, mintQitemId("source"))).toBeNull(); } finally { other.close(); }
    expect(findQueueRecovery(sqliteQueuePorts(db).items, sqliteQueuePorts(db).transitions, mintQitemId("source"))?.qitemId).toBe("disposition");
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation(sql => {
      if (sql.includes("FROM queue_recovery_links l CROSS JOIN queue_items q")) throw new Error("fixture lookup unavailable");
      return prepare(sql);
    });
    expect(() => repo.getById(mintQitemId("source"))).toThrow("fixture lookup unavailable");
    expect(() => repo.list({ state: "pending" })).toThrow("fixture lookup unavailable");
  });
});
