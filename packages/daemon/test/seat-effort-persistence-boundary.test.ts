import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { logicalId } from "../src/domain/logical-id.js";
import { seatId } from "../src/domain/seat/seat.js";


it("seat effort decisions do not import SQLite or contain seat SQL", () => {
  const source = readFileSync(new URL("../src/domain/seat-effort.ts", import.meta.url), "utf8");
  expect(source).not.toMatch(/from\s+["']better-sqlite3["']/);
  expect(source).not.toMatch(/SELECT\s+[^"`]*\s+FROM\s+nodes\b/i);
});


it("the existing seat reader returns unknown on a database without effort_choice", () => {
  const db = createFullTestDb();
  try {
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const rig = rigs.createRig("r");
    const node = rigs.addNode(rig.id, logicalId("dev.a"), { runtime: "codex", effort: "low" });
    db.exec("ALTER TABLE nodes DROP COLUMN effort_choice");
    const reader = new SqliteSeatReader(db);
    expect(reader.effortOf(seatId(rig.id, logicalId("dev.a")))).toBeNull();
    expect(reader.savedEffortOf(node.id)).toMatchObject({ choice: null, authored: "low", effective: "low", source: "authored" });
  } finally { db.close(); }
});

it("the transitional read is pinned to the stored seat even after a replacement", () => {
  const db = createFullTestDb();
  try {
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const rig = rigs.createRig("r");
    const old = rigs.addNode(rig.id, logicalId("dev.a"), { runtime: "codex", effort: "low" });
    db.prepare("DELETE FROM nodes WHERE id = ?").run(old.id);
    const replacement = rigs.addNode(rig.id, logicalId("dev.a"), { runtime: "codex", effort: "high" });
    const reader = new SqliteSeatReader(db);
    expect(reader.savedEffortOf(old.id)).toBeNull();
    expect(reader.savedEffortOf(replacement.id)).toMatchObject({ effective: "high", source: "authored" });
  } finally { db.close(); }
});

it("the exact-seat read preserves choice, authored, default and missing results", () => {
  const db = createFullTestDb();
  try {
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const rig = rigs.createRig("r");
    const node = rigs.addNode(rig.id, logicalId("dev.a"), { runtime: "codex", effort: "low" });
    const reader = new SqliteSeatReader(db);
    new SqliteRigRepositoryRecords(db).setNodeEffortChoice(node.id, "high");
    expect(reader.savedEffortOf(node.id)).toEqual({ choice: "high", authored: "low", effective: "high", source: "seat_choice" });
    new SqliteRigRepositoryRecords(db).setNodeEffortChoice(node.id, null);
    expect(reader.savedEffortOf(node.id)).toEqual({ choice: null, authored: "low", effective: "low", source: "authored" });
    new SqliteRigRepositoryRecords(db).clearNodeEffort(node.id);
    expect(reader.savedEffortOf(node.id)).toEqual({ choice: null, authored: null, effective: null, source: "runtime_default" });
    db.prepare("DELETE FROM nodes WHERE id = ?").run(node.id);
    expect(reader.savedEffortOf(node.id)).toBeNull();
  } finally { db.close(); }
});
