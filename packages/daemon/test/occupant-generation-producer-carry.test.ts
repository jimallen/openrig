import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";

import { reserveGeneration } from "./helpers/reserve-generation.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";
describe("SessionRegistry — W2a producer generation reservation", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let registry: SessionRegistry;
  let nodeId: string;
  let secondNodeId: string;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    registry = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigRepo.createRig("producer-rig");
    nodeId = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex" }).id;
    secondNodeId = rigRepo.addNode(rig.id, mintLogicalId("dev.qa"), { runtime: "codex" }).id;
  });

  afterEach(() => db.close());

  it("reserves side-effect-free and both registration verbs persist the exact supplied UUID", () => {
    const initialGeneration = reserveGeneration(registry.sessionRecords);
    expect(initialGeneration).toMatch(/^[0-9a-f-]{36}$/i);
    expect(db.prepare("SELECT COUNT(*) AS n FROM occupant_tenures").get()).toEqual({ n: 0 });

    registry.registerSession(mintNodeId(nodeId), mintSessionName("dev-impl@producer-rig"), "initial", initialGeneration);
    expect(registry.currentOccupantTenure(mintNodeId(nodeId))?.generationUuid).toBe(initialGeneration);

    const claimedGeneration = reserveGeneration(registry.sessionRecords);
    registry.registerClaimedSession(mintNodeId(secondNodeId), "dev-qa@producer-rig", "handover", claimedGeneration);
    expect(registry.currentOccupantTenure(mintNodeId(secondNodeId))?.generationUuid).toBe(claimedGeneration);
  });

  it("returns null without mutating when the tenure ledger is unavailable", () => {
    db.exec("DROP TABLE occupant_tenures");
    expect(reserveGeneration(registry.sessionRecords)).toBeNull();
  });

  it("native-session continuation wins and discards an unused reservation", () => {
    const first = registry.mintOccupantTenure(mintNodeId(nodeId), "initial", "native-A");
    const reserved = reserveGeneration(registry.sessionRecords);
    expect(reserved).not.toBeNull();

    const continued = registry.mintOccupantTenure(mintNodeId(nodeId), "initial", "native-A", reserved);

    expect(continued.generationUuid).toBe(first.generationUuid);
    expect(registry.isOccupantGenerationRegistered(mintNodeId(nodeId), must(reserved))).toBe(false);
    expect(db.prepare("SELECT COUNT(*) AS n FROM occupant_tenures WHERE node_id = ?").get(nodeId)).toEqual({ n: 1 });
  });

  it("registered-generation membership is node-scoped", () => {
    const generation = reserveGeneration(registry.sessionRecords);
    registry.registerSession(mintNodeId(nodeId), mintSessionName("dev-impl@producer-rig"), "initial", generation);

    expect(registry.isOccupantGenerationRegistered(mintNodeId(nodeId), must(generation))).toBe(true);
    expect(registry.isOccupantGenerationRegistered(mintNodeId(secondNodeId), must(generation))).toBe(false);
  });
});
