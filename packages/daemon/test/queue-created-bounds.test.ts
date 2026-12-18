import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { storedInstantMs } from "../src/domain/time-values.js";

describe("bounded queue creation-time reads", () => {
  let db: Database.Database;
  let repo: ComposedQueueRepository;
  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
  });
  afterEach(() => db.close());

  it("uses the migrated creation index through the queue read hint", () => {
    const index = db.prepare("PRAGMA index_info('idx_queue_items_ts_created')").all() as {name:string}[];
    expect(index.map((row) => row.name)).toEqual(["ts_created"]);
    db.prepare("INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,body) VALUES ('q','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','s@r','human@kernel','pending','test')").run();
    expect(repo.list({limit:1}).map((row) => row.qitemId)).toEqual(["q"]);
  });

  it.each((["same-day", "spread", "damaged", "sign-led"] as const).flatMap((scenario) =>
    (["default", "active-first", "attention"] as const).map((site) => [scenario, site] as const)))("matches the unbounded ordering with %s times for %s", (scenario, site) => {
    const insert = db.prepare("INSERT INTO queue_items (qitem_id,ts_created,ts_updated,source_session,destination_session,state,body) VALUES (?,?,?,'sender@rig','human@kernel',?,'test')");
    for (let i = 0; i < 20; i++) {
      let stamp = scenario === "same-day" ? `2026-01-01T${String(i).padStart(2, "0")}:00:00.000Z` : new Date(Date.UTC(2026, 0, 1 + i)).toISOString();
      if (scenario === "damaged" && i >= 16) stamp = `zz-damaged-${String(i)}`;
      if (scenario === "sign-led" && i === 2) stamp = "+010000-01-01T00:00:00.000Z";
      if (scenario === "same-day" && i === 19) stamp = "2026-01-01 23:00:00";
      insert.run(`q-${String(i).padStart(2,"0")}`,stamp,stamp,i % 3 === 0 ? "done" : "pending");
    }
    const order = "stored_instant_ms(ts_created) DESC NULLS LAST, qitem_id DESC";
    const ids = (sql: string, ...args: unknown[]) => (db.prepare(sql).all(...args) as { qitem_id: string }[]).map((row) => row.qitem_id);
    if (site === "default") expect(repo.list({ limit: 5 }).map((row) => row.qitemId)).toEqual(ids(`SELECT qitem_id FROM queue_items ORDER BY ${order} LIMIT ?`,5));
    else if (site === "active-first") expect(repo.list({ asSession: "human@kernel", limit: 5 }).map((row) => row.qitemId)).toEqual(ids(`SELECT qitem_id FROM queue_items WHERE destination_session=? OR source_session=? ORDER BY CASE WHEN state IN ('pending','in-progress','blocked') THEN 0 ELSE 1 END, ${order} LIMIT ?`,"human@kernel","human@kernel",5));
    else expect(repo.listAttention({ limit: 5 }).map((row) => row.qitemId)).toEqual(ids(`SELECT qitem_id FROM queue_items WHERE state IN ('pending','in-progress','blocked') AND (is_human_seat_session(destination_session)=1 OR (state='blocked' AND is_human_seat_session(blocked_on)=1)) AND COALESCE(human_intent,'decision') <> 'update' ORDER BY ${order} LIMIT ?`,5));
  });

  it.each(["default", "active-first", "attention"] as const)("bounds %s parsing on spread dates", (site) => {
    const insert = db.prepare("INSERT INTO queue_items (qitem_id,ts_created,ts_updated,source_session,destination_session,state,body) VALUES (?,?,?,'sender@rig','human@kernel','pending','test')");
    for (let i=0; i<100; i++) {
      const stamp = new Date(Date.UTC(2026,0,1+i)).toISOString();
      insert.run(`q-${String(i).padStart(3,"0")}`,stamp,stamp);
    }
    let calls = 0;
    db.function("stored_instant_ms", { deterministic: true }, (value: unknown) => { calls++; return storedInstantMs(typeof value === "string" ? value : null); });
    const rows = site === "default" ? repo.list({limit: 3}) : site === "active-first" ? repo.list({asSession:"human@kernel",limit:3}) : repo.listAttention({limit:3});
    expect(rows).toHaveLength(3);
    expect(calls).toBeLessThan(100);
  });

  it("fills the active-first window with terminal rows only after all active rows", () => {
    const insert = db.prepare("INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,body) VALUES (?,?,?,'sender@rig','human@kernel',?,'test')");
    for (const [id,time,state] of [["active-old","2020-01-01T00:00:00.000Z","pending"],["active-new","2020-01-02T00:00:00.000Z","blocked"],["done-new","2030-01-01T00:00:00.000Z","done"],["done-old","2029-01-01T00:00:00.000Z","done"]]) insert.run(id,time,time,state);
    expect(repo.list({asSession:"human@kernel",limit:3}).map(row=>row.qitemId)).toEqual(["active-new","active-old","done-new"]);
  });

  it.each(["damaged", "sign-led"] as const)("matches the terminal part of an active-first window with %s times", (scenario) => {
    const insert = db.prepare("INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,body) VALUES (?,?,?,'sender@rig','human@kernel',?,'test')");
    insert.run("active", "2020-01-01T00:00:00.000Z", "2020-01-01T00:00:00.000Z", "pending");
    for (let i=0; i<12; i++) {
      let stamp = new Date(Date.UTC(2026,0,1+i)).toISOString();
      if (scenario === "damaged" && i>=8) stamp = `zz-damaged-${String(i)}`;
      if (scenario === "sign-led" && i===1) stamp = "+010000-01-01T00:00:00.000Z";
      insert.run(`done-${String(i)}`,stamp,stamp,"done");
    }
    const expected = db.prepare("SELECT qitem_id FROM queue_items WHERE destination_session=? OR source_session=? ORDER BY CASE WHEN state IN ('pending','in-progress','blocked') THEN 0 ELSE 1 END, stored_instant_ms(ts_created) DESC NULLS LAST,qitem_id DESC LIMIT 5").all("human@kernel","human@kernel") as {qitem_id:string}[];
    expect(repo.list({asSession:"human@kernel",limit:5}).map(row=>row.qitemId)).toEqual(expected.map(row=>row.qitem_id));
  });

  it("preserves zero and negative SQLite limits", () => {
    db.prepare("INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,body) VALUES ('q','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','s@r','human@kernel','pending','test')").run();
    expect(repo.list({limit:0})).toHaveLength(0);
    expect(repo.list({limit:-1})).toHaveLength(1);
    expect(repo.listAttention({limit:0})).toHaveLength(0);
    expect(repo.listAttention({limit:-1})).toHaveLength(1);
    expect(repo.list({state: [], limit: 3})).toHaveLength(0);
    expect(repo.listAttention({state: [], limit: 3})).toHaveLength(0);
  });

  it("does not duplicate signed rows when the text window itself has a sign-led floor", () => {
    const insert = db.prepare("INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,body) VALUES (?,?,?,'s@r','human@kernel','pending','test')");
    insert.run("q-a", "+010000-01-01T00:00:00.000Z", "+010000-01-01T00:00:00.000Z");
    insert.run("q-b", "+010001-01-01T00:00:00.000Z", "+010001-01-01T00:00:00.000Z");
    expect(repo.list({limit:3}).map(row=>row.qitemId)).toEqual(["q-b","q-a"]);
    expect(repo.list({asSession:"human@kernel",limit:3}).map(row=>row.qitemId)).toEqual(["q-b","q-a"]);
    expect(repo.listAttention({limit:3}).map(row=>row.qitemId)).toEqual(["q-b","q-a"]);
  });

  it("keeps the original read on an older schema without the index", () => {
    const old = createDb();
    try {
      migrate(old, ALL_MIGRATIONS.filter((migration) => migration.name !== "138_queue_items_created_index.sql"));
      const legacy = composeQueueRepository(old, new EventBus(new SqliteRigEventLog(old)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
      old.prepare("INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,body) VALUES ('q','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','s@r','human@kernel','pending','test')").run();
      expect(legacy.list({limit:1}).map(row=>row.qitemId)).toEqual(["q"]);
      expect(legacy.listAttention({limit:1}).map(row=>row.qitemId)).toEqual(["q"]);
    } finally { old.close(); }
  });
});
