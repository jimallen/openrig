import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { SqliteRigMaterializationStore } from "../src/adapters/sqlite-rig-materialization-store.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { createFullTestDb } from "./helpers/test-app.js";

const open: Database.Database[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const db of open.splice(0)) db.close(); });
function world() {
  const db = createFullTestDb(); open.push(db);
  const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
  const existing = rigs.createRig("generation");
  const store = new SqliteRigMaterializationStore(db, rigs);
  return { rigs, existing, store };
}

describe("atomic creation of a rig generation", () => {
  it("refuses a generation set that changed before the transaction", () => {
    const { rigs, existing, store } = world();
    const result = store.createRigGeneration({ name: "generation", replacing: { expected: [], archive: [existing.id], stillStopped: () => true } });
    expect(result).toEqual({ ok: false, refusal: "generation_changed" });
    expect(rigs.findUnarchivedRigsByName("generation").map((rig) => rig.id)).toEqual([existing.id]);
  });

  it("refuses a previously stopped generation that became running", () => {
    const { rigs, existing, store } = world();
    const stopped = vi.fn(() => false);
    const result = store.createRigGeneration({ name: "generation", replacing: { expected: [existing.id], archive: [existing.id], stillStopped: stopped } });
    expect(result).toEqual({ ok: false, refusal: "generation_changed" });
    expect(stopped).toHaveBeenCalledWith(existing.id);
    expect(rigs.findUnarchivedRigsByName("generation").map((rig) => rig.id)).toEqual([existing.id]);
  });

  it("restores an earlier archive if a later generation becomes running", () => {
    const { rigs, existing, store } = world();
    const later = rigs.createRig("generation");
    const stopped = vi.fn((id: typeof existing.id) => id !== later.id);
    const result = store.createRigGeneration({ name: "generation", replacing: { expected: [existing.id, later.id], archive: [existing.id, later.id], stillStopped: stopped } });
    expect(result).toEqual({ ok: false, refusal: "generation_changed" });
    expect(stopped.mock.calls.map(([id]) => id)).toEqual([existing.id, later.id]);
    expect(new Set(rigs.findUnarchivedRigsByName("generation").map((rig) => rig.id))).toEqual(new Set([existing.id, later.id]));
  });

  it("refuses when a generation cannot be archived", () => {
    const { rigs, existing, store } = world();
    vi.spyOn(rigs, "archiveRig").mockReturnValue(false);
    const result = store.createRigGeneration({ name: "generation", replacing: { expected: [existing.id], archive: [existing.id], stillStopped: () => true } });
    expect(result).toEqual({ ok: false, refusal: "generation_changed" });
    expect(rigs.findUnarchivedRigsByName("generation").map((rig) => rig.id)).toEqual([existing.id]);
  });

  it("rolls back earlier archives and the new rig when recording its source fails", () => {
    const { rigs, existing, store } = world();
    vi.spyOn(rigs, "setRigSpecSource").mockImplementation(() => { throw new Error("source-write-fault"); });
    expect(() => store.createRigGeneration({ name: "generation", specSourcePath: "/spec/rig.yaml", replacing: { expected: [existing.id], archive: [existing.id], stillStopped: () => true } })).toThrow("source-write-fault");
    expect(rigs.findUnarchivedRigsByName("generation").map((rig) => rig.id)).toEqual([existing.id]);
    expect(rigs.findRigsByName("generation")).toHaveLength(1);
  });

  it("archives only the confirmed prior generation and records the new source", () => {
    const { rigs, existing, store } = world();
    const stopped = vi.fn(() => true);
    const result = store.createRigGeneration({ name: "generation", specSourcePath: "/spec/rig.yaml", replacing: { expected: [existing.id], archive: [existing.id], stillStopped: stopped } });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected generation created");
    expect(stopped).toHaveBeenCalledWith(existing.id);
    expect(rigs.findUnarchivedRigsByName("generation").map((rig) => rig.id)).toEqual([result.rig.id]);
    expect(rigs.getRigSpecSource(result.rig.id)).toBe("/spec/rig.yaml");
  });
});
