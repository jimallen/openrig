import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { observeClaudePermission } from "../src/domain/permission-drift.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";

describe("SqliteAppliedLaunchObservations", () => {
  let db: DatabaseType;
  let registry: SessionRegistry;
  let store: SqliteAppliedLaunchObservations;

  beforeEach(() => {
    db = createFullTestDb();
    db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run("rig-1", "r1");
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime, cwd) VALUES (?, ?, ?, ?, ?, ?)")
      .run("node-1", "rig-1", "dev.impl", "worker", "claude-code", "/tmp/project");
    registry = new SessionRegistry(new SqliteSessionRecords(db));
    store = new SqliteAppliedLaunchObservations(db);
  });

  afterEach(() => db.close());

  it("records against an explicitly captured generation without mutating the append-only tenure row", () => {
    registry.registerSession(mintNodeId("node-1"), mintSessionName("dev-impl@r1"));
    const tenure = must(registry.currentOccupantTenure(mintNodeId("node-1")));
    expect(store.recordGeneration(tenure.generationUuid, observeClaudePermission("--permission-mode acceptEdits"))).toBe(true);
    expect(store.readCurrent(mintNodeId("node-1"))).toMatchObject({
      generationUuid: tenure.generationUuid,
      runtime: "claude-code",
      axis: "permission",
      state: "observed",
      value: "acceptEdits",
    });
    expect(registry.currentOccupantTenure(mintNodeId("node-1"))).toEqual(tenure);
  });

  it("never inherits a predecessor observation after a new occupant generation is minted", () => {
    registry.registerSession(mintNodeId("node-1"), mintSessionName("dev-impl@r1"));
    const first = must(registry.currentOccupantTenure(mintNodeId("node-1")));
    expect(store.recordGeneration(first.generationUuid, observeClaudePermission("--permission-mode acceptEdits"))).toBe(true);

    registry.mintOccupantTenure(mintNodeId("node-1"), "handover");
    expect(must(registry.currentOccupantTenure(mintNodeId("node-1"))).generationUuid).not.toBe(first.generationUuid);
    expect(store.readCurrent(mintNodeId("node-1"))).toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS n FROM applied_launch_observations").get()).toEqual({ n: 1 });
  });

  it("never rebinds a delayed launch write onto a successor generation", () => {
    registry.registerSession(mintNodeId("node-1"), mintSessionName("dev-impl@r1"));
    const launchedGeneration = must(registry.currentOccupantTenure(mintNodeId("node-1"))).generationUuid;
    registry.mintOccupantTenure(mintNodeId("node-1"), "handover");
    const successorGeneration = must(registry.currentOccupantTenure(mintNodeId("node-1"))).generationUuid;

    expect(store.recordGeneration(launchedGeneration, observeClaudePermission("--permission-mode acceptEdits"))).toBe(true);
    expect(store.readCurrent(mintNodeId("node-1"))).toBeNull();
    expect(db.prepare("SELECT generation_uuid FROM applied_launch_observations").get()).toEqual({
      generation_uuid: launchedGeneration,
    });
    expect(launchedGeneration).not.toBe(successorGeneration);
  });

  it("irreversibly invalidates only the physically replaced generation", () => {
    registry.registerSession(mintNodeId("node-1"), mintSessionName("dev-impl@r1"));
    const generation = must(registry.currentOccupantTenure(mintNodeId("node-1"))).generationUuid;
    store.recordGeneration(generation, observeClaudePermission("--permission-mode acceptEdits"));
    expect(store.invalidateGeneration(generation)).toBe(true);
    expect(store.readCurrent(mintNodeId("node-1"))).toBeNull();
    expect(store.recordGeneration(generation, observeClaudePermission("--permission-mode acceptEdits"))).toBe(false);
    expect(db.prepare("SELECT COUNT(*) AS n FROM applied_launch_observation_invalidations WHERE generation_uuid = ?").get(generation)).toEqual({ n: 1 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM applied_launch_observations WHERE generation_uuid = ?").get(generation)).toEqual({ n: 0 });
  });

  it("keeps adopted/discovered/unlaunched occupants unknown until a successful launch records an effect", () => {
    registry.registerClaimedSession(mintNodeId("node-1"), "dev-impl@r1", "adopt");
    expect(store.readCurrent(mintNodeId("node-1"))).toBeNull();
  });

  it("degrades missing migration/read/write failures to unknown without throwing", () => {
    const bare = new Database(":memory:");
    try {
      const missing = new SqliteAppliedLaunchObservations(bare);
      expect(missing.recordGeneration("missing-generation", observeClaudePermission("--permission-mode acceptEdits"))).toBe(false);
      expect(missing.invalidateGeneration("missing-generation")).toBe(false);
      expect(missing.readCurrent(mintNodeId("node-1"))).toBeNull();
    } finally {
      bare.close();
    }
  });
});
