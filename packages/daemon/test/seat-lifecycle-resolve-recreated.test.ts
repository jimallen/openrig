import { testLifecycleDeps } from "./helpers/seat-persistence.js";
// workspaces-pocg.9.25b1: SeatLifecycleService resolves a seat to its node id through the inventory port, and reads that id at resolve time
// (SeatInventory.nodeIdOf), as the base read the node row there. A seat deleted and recreated at the same position between the inventory's
// listing and that read resolves to the NEW row: the command acts on the live seat, never on a dead id with a write that matches nothing.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { seatPersistence } from "./helpers/seat-persistence.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import type { SeatInventory } from "../src/domain/node-inventory.js";
import type { NodeId } from "../src/domain/node-id.js";
import { mockTmuxAdapter } from "./helpers/test-app.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

describe("a seat recreated between the inventory listing and the resolve", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  beforeEach(() => { db = createFullTestDb(); rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db)); });
  afterEach(() => db.close());

  function serviceOver(inventory: SeatInventory) {
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    return new SeatLifecycleService(testLifecycleDeps({ ...seatPersistence(db), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), host: fixedHostEnvironment(),
      inventory, rigRepo, sessionRecords: new SqliteSessionRecords(db), eventBus: new EventBus(new SqliteRigEventLog(db)), tmuxAdapter: mockTmuxAdapter() }));
  }

  /** The inventory, except that its first listing recreates the seat (a new node id at the same rig and logical id) right after it is taken. */
  function recreatingInventory(onRecreated: (fresh: NodeId) => void): SeatInventory {
    const inner = inventoryOver(db);
    let done = false;
    // Object.create keeps the service's prototype methods (a spread would drop them); only ofRig is replaced.
    return Object.assign(Object.create(inner) as SeatInventory, { ofRig: (rigId: Parameters<SeatInventory["ofRig"]>[0]) => {
      const listed = inner.ofRig(rigId);
      if (!done) {
        done = true;
        const old = must(listed.find((e) => e.logicalId === "dev.impl"));
        rigRepo.deleteNode(old.nodeId);
        onRecreated(rigRepo.addNode(rigId, mintLogicalId("dev.impl"), { runtime: "claude-code", cwd: "/project" }).id);
      }
      return listed;
    } });
  }

  const effortChoiceOf = (id: string) => (db.prepare("SELECT effort_choice FROM nodes WHERE id = ?").get(id) as { effort_choice: string | null } | undefined)?.effort_choice;

  it("acts on the recreated seat's new row; the listed (dead) id is never written", async () => {
    const rig = rigRepo.createRig("race-rig");
    const old = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", cwd: "/project" });
    const captured: { fresh: NodeId | null } = { fresh: null };
    const service = serviceOver(recreatingInventory((id) => { captured.fresh = id; }));

    const result = await service.setEffort({ seatRef: "dev.impl@race-rig", effort: "high", reason: "race" });

    expect(captured.fresh, "the listing recreated the seat").not.toBeNull();
    const fresh = must(captured.fresh);
    expect(fresh).not.toBe(old.id);
    expect(effortChoiceOf(old.id), "the old row is gone").toBeUndefined();
    expect(result).toMatchObject({ ok: true });
    expect(effortChoiceOf(fresh), "the choice is on the live seat's row").toBe("high");
  });

  it("control: with no recreation the seat's own row takes the choice", async () => {
    const rig = rigRepo.createRig("race-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", cwd: "/project" });
    const result = await serviceOver(inventoryOver(db)).setEffort({ seatRef: "dev.impl@race-rig", effort: "high", reason: "control" });
    expect(result).toMatchObject({ ok: true });
    expect(effortChoiceOf(node.id)).toBe("high");
  });

  it("a seat deleted (not recreated) since the listing is refused, and nothing is written", async () => {
    const rig = rigRepo.createRig("race-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", cwd: "/project" });
    const inner = inventoryOver(db);
    const deleting = Object.assign(Object.create(inner) as SeatInventory, { ofRig: (rigId: Parameters<SeatInventory["ofRig"]>[0]) => { const listed = inner.ofRig(rigId); rigRepo.deleteNode(node.id); return listed; } });
    const result = await serviceOver(deleting).setEffort({ seatRef: "dev.impl@race-rig", effort: "high", reason: "gone" });
    expect(result).toMatchObject({ ok: false, code: "seat_not_found", message: `Seat "dev.impl@race-rig" resolved to a node that no longer exists.` });
    expect((db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'node.effort_changed'").get() as { n: number }).n).toBe(0);
  });
});
