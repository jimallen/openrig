import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { currentConversationOfSeat } from "../src/adapters/sqlite-seat-occupants.js";

describe("seat directory fate under unreadable identity facts", () => {
  let db: Database.Database;
  let directory: DbSeatDirectory;
  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    db.prepare("INSERT INTO rigs(id, name) VALUES ('rig-1', 'r')").run();
    directory = new DbSeatDirectory(db, { nodeOfGeneration: () => null });
  });
  afterEach(() => { if (db.open) db.close(); });
  it("returns the valid node as live", () => {
    db.prepare("INSERT INTO nodes(id, rig_id, logical_id) VALUES ('node-1', 'rig-1', 'dev.worker')").run();
    expect(directory.fate("dev-worker@r")).toMatchObject({ kind: "live", nodeId: "node-1" });
  });
  it("does not report a corrupt empty node identity as live", () => {
    db.prepare("INSERT INTO nodes(id, rig_id, logical_id) VALUES ('', 'rig-1', 'dev.worker')").run();
    expect(directory.fate("dev-worker@r")).toEqual({ kind: "ambiguous" });
  });
  it("reports an unreadable archive timestamp as ambiguous", () => {
    db.prepare("INSERT INTO nodes(id, rig_id, logical_id) VALUES ('node-1', 'rig-1', 'dev.worker')").run();
    db.prepare("UPDATE rigs SET archived_at = '' WHERE id = 'rig-1'").run();
    expect(directory.fate("dev-worker@r")).toEqual({ kind: "ambiguous" });
  });
  it("does not ignore an unreadable matching rig just because another candidate is live", () => {
    db.prepare("INSERT INTO nodes(id, rig_id, logical_id) VALUES ('node-1', 'rig-1', 'dev.worker')").run();
    db.prepare("INSERT INTO occupant_tenures(id, node_id, generation_ordinal, generation_uuid, kind) VALUES ('t1', 'node-1', 1, 'gen-1', 'initial')").run();
    expect(currentConversationOfSeat(db, "dev-worker@r")).toBe("gen-1");
    db.prepare("INSERT INTO rigs(id, name, archived_at) VALUES ('rig-2', 'r', '')").run();
    db.prepare("INSERT INTO nodes(id, rig_id, logical_id) VALUES ('node-2', 'rig-2', 'dev.worker')").run();
    expect(directory.fate("dev-worker@r")).toEqual({ kind: "ambiguous" });
    expect(currentConversationOfSeat(db, "dev-worker@r")).toBeNull();
  });
  it("reports an unreadable rig without a remaining seat as ambiguous", () => {
    db.prepare("UPDATE rigs SET archived_at = '' WHERE id = 'rig-1'").run();
    expect(directory.fate("dev-worker@r")).toEqual({ kind: "ambiguous" });
  });
  it("does not report live when another rig of the same name has an unreadable archive time", () => {
    db.prepare("INSERT INTO nodes(id, rig_id, logical_id) VALUES ('node-1', 'rig-1', 'dev.worker')").run();
    db.prepare("INSERT INTO rigs(id, name, archived_at) VALUES ('rig-2', 'r', '')").run();
    expect(directory.fate("dev-worker@r")).toEqual({ kind: "ambiguous" });
  });
  it("reports missing seat history as ambiguous when deciding a live rig's absent seat", () => {
    db.exec("DROP TABLE events");
    expect(directory.fate("dev-worker@r")).toEqual({ kind: "ambiguous" });
  });
  it("reports unreadable storage as ambiguous", () => {
    db.close();
    expect(directory.fate("dev-worker@r")).toEqual({ kind: "ambiguous" });
  });
});
