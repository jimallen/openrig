import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SqliteRigMaterializationStore } from "../src/adapters/sqlite-rig-materialization-store.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { logicalId } from "../src/domain/logical-id.js";
import { createFullTestDb } from "./helpers/test-app.js";

const open: Database.Database[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const db of open.splice(0)) db.close(); });
function world() {
  const db = createFullTestDb(); open.push(db);
  const composedRigRepo = composeRigRepository(db);
  const rigs = composedRigRepo.repository;
  const rig = rigs.createRig("seat-materialization");
  return { rigs, rig, store: new SqliteRigMaterializationStore(db, composedRigRepo, new SqliteRigRecords(db, composedRigRepo)) };
}
const attachment = { ref: "builtin:locked", origin: "builtin" as const, launchPosture: "floor" as const, contentResolved: true };

describe("atomic seat creation and policy provenance", () => {
  it("creates a seat and records its resolved policy together", () => {
    const { rigs, rig, store } = world();
    const node = store.createSeatWithProvenance({ rigId: rig.id, logicalId: logicalId("dev.impl"), options: { runtime: "claude-code" }, provenance: { ok: true, value: attachment } });
    expect(rigs.getRig(rig.id)?.nodes.map((seat) => seat.id)).toEqual([node]);
    expect(rigs.getNodePolicyProvenance(node)).toMatchObject({ origin: "builtin", launchPosture: "floor" });
  });

  it("rolls back the seat if persisting its policy provenance throws", () => {
    const { rigs, rig, store } = world();
    vi.spyOn(rigs, "setNodePolicyProvenance").mockImplementation(() => { throw new Error("policy-write-fault"); });
    expect(() => store.createSeatWithProvenance({ rigId: rig.id, logicalId: logicalId("dev.impl"), options: {}, provenance: { ok: true, value: attachment } })).toThrow("policy-write-fault");
    expect(rigs.getRig(rig.id)?.nodes).toHaveLength(0);
  });

  it("preserves node creation failure before a later recorded attachment failure", () => {
    const { rigs, rig, store } = world();
    const failure = new Error("attachment-fault");
    vi.spyOn(rigs, "addNode").mockImplementation(() => { throw new Error("node-write-fault"); });
    expect(() => store.createSeatWithProvenance({ rigId: rig.id, logicalId: logicalId("dev.impl"), options: {}, provenance: { ok: false, failure } })).toThrow("node-write-fault");
    expect(rigs.getRig(rig.id)?.nodes).toHaveLength(0);
  });

  it("throws the exact recorded attachment failure and rolls back an inserted seat", () => {
    const { rigs, rig, store } = world();
    const failure = new Error("attachment-fault");
    let caught: unknown;
    try { store.createSeatWithProvenance({ rigId: rig.id, logicalId: logicalId("dev.impl"), options: {}, provenance: { ok: false, failure } }); }
    catch (error) { caught = error; }
    expect(caught).toBe(failure);
    expect(rigs.getRig(rig.id)?.nodes).toHaveLength(0);
  });
});
