import { clockReading } from "./helpers/clock-reading.js";
import { composeMissionControlFleetCliCapability } from "../src/adapters/sqlite-mission-control-fleet-composition.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

/**
 * workspaces-3gvk, CoS ruling A (2026-11-28 12:34Z): the fleet rollup reads a rig's newest 100 rows by instant through the
 * ts_updated index, parsing only the rows at or above the UTC date of the 100th text-ordered row, plus every row that does not
 * lead with a digit; when that window was full and held a time no reading parses, it reads the whole ordering instead.
 * Each row below drives the real rollup and is checked against the unbounded instant ordering (the tip query, restated here).
 */
const TIP = `SELECT qitem_id, state, ts_updated FROM queue_items WHERE destination_session LIKE @like OR source_session LIKE @like
  ORDER BY stored_instant_ms(ts_updated) DESC NULLS LAST, qitem_id DESC LIMIT 100`;
const TEXT_TOP = `SELECT qitem_id FROM queue_items WHERE destination_session LIKE @like OR source_session LIKE @like ORDER BY ts_updated DESC LIMIT 100`;
const like = "%@rig";
const iso = (ms: number) => new Date(ms).toISOString();
const sqlite = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const START = Date.UTC(2026, 0, 1);

describe("workspaces-3gvk: fleet rollup reads the newest rows through a bound on the ts_updated index", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = createDb(); migrate(db, ALL_MIGRATIONS);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'rig')").run();
  });
  afterEach(() => db.close());
  const row = (id: string, at: string, state = "pending") => db.prepare(`INSERT INTO queue_items
      (qitem_id, ts_created, ts_updated, source_session, destination_session, state, tags, body, priority)
    VALUES (?, ?, ?, 'sender@rig', 'worker@rig', ?, '[]', 'body', 'routine')`).run(id, at, at, state);
  const rollup = async () => {
    const service = composeMissionControlFleetCliCapability({ clock: clockReading(() => new Date()), queueItems: new SqliteQueueItems(db), db, eventBus: new EventBus(new SqliteRigEventLog(db)), rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)) });
    return (await service.rollupFleet()).rows.find((r) => r.rigName === "rig");
  };
  const tipIds = () => (db.prepare(TIP).all({ like }) as { qitem_id: string }[]).map((r) => r.qitem_id);
  const textIds = () => (db.prepare(TEXT_TOP).all({ like }) as { qitem_id: string }[]).map((r) => r.qitem_id);

  for (const [label, spacingMs] of [["2 s apart, all on one UTC day", 2_000], ["600 s apart, ~144 rows a day", 600_000]] as const) {
    it(`${label}: a newer row in SQLite spelling on the 100th row's day is read, though text order puts it outside the window`, async () => {
      for (let i = 0; i < 150; i++) row(`q${String(i).padStart(3, "0")}`, iso(START + i * spacingMs));
      const x = sqlite(START + 50 * spacingMs + 1_000);   // one second after the 100th newest ISO row, same UTC date
      row("x-later-sqlite", x, "in-progress");
      expect(x.slice(0, 10), "fixture: same UTC date as the 100th row").toBe(iso(START + 50 * spacingMs).slice(0, 10));
      expect(textIds(), "control: text order leaves it out of the newest 100").not.toContain("x-later-sqlite");
      expect(tipIds(), "control: the instant ordering takes it, and drops the 100th ISO row").toContain("x-later-sqlite");
      expect(tipIds()).not.toContain("q050");
      expect(await rollup()).toMatchObject({ activityState: "active", lifecycleState: "pending", lastUpdate: iso(START + 149 * spacingMs) });
    });
  }

  it("an extended-year time (it leads with a sign, below every digit in text) is the newest and is read", async () => {
    for (let i = 0; i < 150; i++) row(`q${String(i).padStart(3, "0")}`, iso(START + i * 600_000));
    const far = "+010000-01-01T00:00:00.000Z";
    row("e-extended-year", far, "blocked");
    expect(textIds(), "control: text order leaves it out").not.toContain("e-extended-year");
    expect(tipIds()[0], "control: the instant ordering puts it first").toBe("e-extended-year");
    expect(await rollup()).toMatchObject({ activityState: "blocked", lifecycleState: "blocked", lastUpdate: far });
  });

  it("a damaged time at the top of text order fills the window: the whole ordering is read, so the 100th readable row counts", async () => {
    const day = 86_400_000;
    for (let i = 0; i <= 100; i++) row(`d${String(i).padStart(3, "0")}`, iso(START + i * day), i === 1 ? "in-progress" : "pending");
    row("z-damaged", "2099-13-01T00:00:00.000Z");     // month 13: no reading parses it; text sorts it above every row
    expect(textIds()[0], "control: the damaged row leads text order").toBe("z-damaged");
    expect(textIds(), "control: and pushes the 100th readable row out of the text window").not.toContain("d001");
    expect(tipIds(), "control: the instant ordering keeps it").toContain("d001");
    expect(await rollup()).toMatchObject({ activityState: "active", lifecycleState: "pending", lastUpdate: iso(START + 100 * day) });
  });

  it("a window full of letter-led damaged times (they sort above every digit) falls back, so the readable rows still count", async () => {
    for (let i = 0; i < 100; i++) row(`z${String(i).padStart(3, "0")}`, `damaged-${String(i).padStart(3, "0")}`);
    row("r-blocked", iso(START), "blocked");
    expect(textIds(), "control: the damaged rows are the whole text window").not.toContain("r-blocked");
    expect(tipIds()[0], "control: the instant ordering puts the one readable row first").toBe("r-blocked");
    expect(await rollup()).toMatchObject({ activityState: "blocked", lifecycleState: "blocked", lastUpdate: iso(START) });
  });

  it("a rig with fewer than 100 rows is read whole without the fallback, and an unreadable time still lists last", async () => {
    row("a-old", iso(START)); row("b-new", sqlite(START + 3_600_000), "blocked"); row("c-damaged", "not a time");
    expect(tipIds()).toEqual(["b-new", "a-old", "c-damaged"]);
    expect(await rollup()).toMatchObject({ activityState: "blocked", lifecycleState: "blocked", lastUpdate: sqlite(START + 3_600_000) });
  });
});
