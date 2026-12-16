import { SqliteRehydrateSnapshotFacts } from "../src/adapters/sqlite-rehydrate-snapshot-facts.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { describe, expect, it, vi } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { assessRehydrateState, matchesSnapshotOccupants } from "../src/domain/rehydrate-eligibility.js";
import { createRestoreCheckService } from "../src/routes/restore-check.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import type { NodeId } from "../src/domain/node-id.js";
import type { RigId } from "../src/domain/rig-id.js";
import { must } from "./helpers/must.js";

describe("generation reader parity across capture, rehydrate and restore-check", () => {
  it("matches the base query with older and foreign generations excluded", () => {
    const db = createFullTestDb();
    try {
      const setup = createTestApp(db);
      const rig = setup.rigRepo.createRig("parity-rig");
      const node = setup.rigRepo.addNode(rig.id, logicalId("seat"), { runtime: "claude-code" });
      const old = setup.sessionRegistry.registerSession(node.id, sessionName("seat@parity-rig"));
      const oldGeneration = must(setup.sessionRegistry.currentOccupantTenure(node.id)).generationUuid;
      const current = setup.sessionRegistry.registerSession(node.id, sessionName("seat@parity-rig"));
      const currentGeneration = must(setup.sessionRegistry.currentOccupantTenure(node.id)).generationUuid;
      setup.sessionRegistry.markDetached(old.id);
      setup.sessionRegistry.markDetached(current.id);
      const foreign = setup.rigRepo.createRig("foreign-rig");
      const foreignSeat = setup.rigRepo.addNode(foreign.id, logicalId("other"));
      setup.sessionRegistry.registerSession(foreignSeat.id, sessionName("other@foreign-rig"));
      const event = db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, 'seat.fresh_launched', ?)");
      event.run(rig.id, node.id, JSON.stringify({ nodeId: node.id, sessionId: old.id, newGeneration: oldGeneration }));
      event.run(rig.id, node.id, JSON.stringify({ nodeId: node.id, sessionId: current.id, newGeneration: currentGeneration }));
      const original = (id: RigId) => db.prepare(`SELECT t.node_id AS nodeId, t.generation_uuid AS generation
        FROM occupant_tenures t JOIN nodes n ON n.id = t.node_id
        WHERE n.rig_id = ? AND t.generation_ordinal =
          (SELECT MAX(t2.generation_ordinal) FROM occupant_tenures t2 WHERE t2.node_id = t.node_id)`)
        .all(id) as { nodeId: NodeId; generation: string }[];
      const legacy = new SqliteSessionRecords(db);
      const legacyRead = vi.spyOn(legacy, "currentGenerationsOfRig").mockImplementation(original);
      const port = new SqliteSessionRecords(db);
      expect(original(rig.id)).toEqual([{ nodeId: node.id, generation: currentGeneration }]);
      expect(port.currentGenerationsOfRig(rig.id)).toEqual(original(rig.id));
      const capture = (records: SqliteSessionRecords) => new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry: setup.sessionRegistry,
        sessionRecords: records, eventBus: setup.eventBus, snapshotRepo: setup.snapshotRepo, checkpointStore: setup.checkpointStore, continuityStates: new SqliteContinuityStates(db) });
      const prior = capture(legacy).captureSnapshot(rig.id, "auto-rehydrate");
      const next = capture(port).captureSnapshot(rig.id, "auto-rehydrate");
      expect(next.data.activeOccupantsByNode).toEqual(prior.data.activeOccupantsByNode);
      expect(next.data.activeOccupantsByNode?.[node.id]).toEqual({ kind: "resolved", sessionId: current.id });
      const live = must(setup.rigRepo.getRig(rig.id));
      const events = new SqliteRigEventLog(db);
      expect(matchesSnapshotOccupants(new SqliteRehydrateSnapshotFacts(db), events, live, prior, port)).toBe(matchesSnapshotOccupants(new SqliteRehydrateSnapshotFacts(db), events, live, prior, legacy));
      expect(assessRehydrateState(new SqliteRehydrateSnapshotFacts(db), events, live, port)).toEqual(assessRehydrateState(new SqliteRehydrateSnapshotFacts(db), events, live, legacy));
      db.prepare("DELETE FROM snapshots WHERE rig_id = ?").run(rig.id);
      const check = (records: SqliteSessionRecords) => createRestoreCheckService(setup.rigRepo, records, inventoryOver(db), setup.snapshotRepo, events, undefined, { ...testSeatStartupPorts(db), sessionRecords: records })
        .check({ rig: rig.name, noQueue: true, noHooks: true }).checks.filter((entry) => entry.check.includes("restore"));
      expect(check(port)).toEqual(check(legacy));
      expect(legacyRead).toHaveBeenCalled();
    } finally { db.close(); }
  });
});
