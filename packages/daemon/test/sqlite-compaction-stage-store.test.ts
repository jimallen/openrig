// workspaces-pocg.9 U4a: the contract of the compaction-stage port (domain/compaction-stage-store.ts) over its SQLite adapter. The stage rows are
// what a restart finds of each seat's compaction sequence; a row that cannot be read is skipped with a warning, never a boot failure.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteCompactionStageStore } from "../src/adapters/sqlite-compaction-stage-store.js";
import type { CompactionStageStore, PersistedCompactionSeat } from "../src/domain/compaction-stage-store.js";

const seat = (sessionName: string, over: Partial<PersistedCompactionSeat> = {}): PersistedCompactionSeat => ({
  sessionName, stage: "turn_boundary", stageGeneration: "g1", stageCycle: "c1", manual: null, preparation: null, ...over,
});

describe("CompactionStageStore over SQLite", () => {
  let db: Database.Database;
  let store: CompactionStageStore;
  beforeEach(() => { db = createDb(); migrate(db, ALL_MIGRATIONS); store = new SqliteCompactionStageStore(db); });
  afterEach(() => { db.close(); vi.restoreAllMocks(); });

  it("a saved sequence is loaded back as it was saved, one per seat", () => {
    store.save(seat("a@rig", { stage: "restore_prompt", manual: { stage: "x", updatedAt: 5, reason: "r" } }));
    store.save(seat("b@rig"));
    const loaded = store.loadAll();
    expect(loaded).toHaveLength(2);
    expect(loaded.find((s) => s.sessionName === "a@rig")).toEqual(seat("a@rig", { stage: "restore_prompt", manual: { stage: "x", updatedAt: 5, reason: "r" } }));
  });

  it("saving a seat again replaces its sequence: one row per seat, the newest state", () => {
    store.save(seat("a@rig", { stage: "turn_boundary" }));
    store.save(seat("a@rig", { stage: "compliance_prompt" }));
    expect(store.loadAll()).toEqual([seat("a@rig", { stage: "compliance_prompt" })]);
    expect((db.prepare("SELECT COUNT(*) AS n FROM compaction_stages").get() as { n: number }).n).toBe(1);
  });

  it("remove forgets only that seat", () => {
    store.save(seat("a@rig"));
    store.save(seat("b@rig"));
    store.remove("a@rig");
    expect(store.loadAll().map((s) => s.sessionName)).toEqual(["b@rig"]);
    store.remove("never-saved@rig"); // forgetting a seat with no row is not an error
  });

  it("a row that cannot be read is skipped with a warning and the seats beside it still load", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    store.save(seat("good@rig"));
    db.prepare("INSERT INTO compaction_stages (session_name, state, updated_at) VALUES ('bad@rig', 'not json', '2026-11-23T00:00:00Z')").run();
    expect(store.loadAll().map((s) => s.sessionName)).toEqual(["good@rig"]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("bad@rig"));
  });

  it("a database with no stage table (an older schema) reads empty and writes nothing", () => {
    const bare = new SqliteCompactionStageStore(createDb()); // never migrated: no compaction_stages table
    bare.save(seat("a@rig")); // no table: a no-op, not a throw
    bare.remove("a@rig");
    expect(bare.loadAll()).toEqual([]);
  });
});
