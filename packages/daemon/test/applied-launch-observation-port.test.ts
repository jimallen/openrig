import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

import type { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import type { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import type { AppliedLaunchObservations } from "../src/domain/applied-launch-observation-store.js";
import type { StoredAppliedLaunchObservation } from "../src/domain/applied-launch-observation-reads.js";
import type { AppliedLaunchObservation } from "../src/domain/permission-drift.js";
import { observeClaudePermission } from "../src/domain/permission-drift.js";
import { storedTimeOf } from "../src/domain/time-values.js";
import { nodeId, type NodeId } from "../src/domain/node-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { sqliteConnectionOf } from "../src/adapters/sqlite-connection-identity.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { must } from "./helpers/must.js";


it("applied launch observation domain owns no SQLite handle or SQL", () => {
  const source = readFileSync(new URL("../src/domain/applied-launch-observation-store.ts", import.meta.url), "utf8");
  expect(source).not.toContain("better-sqlite3");
  expect(source).not.toMatch(/\.transaction\s*\(/);
  expect(source).not.toMatch(/\b(?:SELECT|INSERT INTO|UPDATE|DELETE FROM)\s/i);
});


it("both orchestrators accept a structural observation writer", () => {
  const fake = new MemoryLaunchObservations();
  const startup: ConstructorParameters<typeof StartupOrchestrator>[0]["launchObservations"] = fake;
  const restore: ConstructorParameters<typeof RestoreOrchestrator>[0]["launchObservations"] = fake;
  expect([startup, restore]).toEqual([fake, fake]);
});

class MemoryLaunchObservations implements AppliedLaunchObservations {
  readonly known: Set<string> = new Set();
  readonly invalid: Set<string> = new Set();
  readonly values: Map<string, StoredAppliedLaunchObservation> = new Map();
  current: Map<NodeId, string> = new Map();
  recordGeneration(generationUuid: string, observation: AppliedLaunchObservation): boolean {
    if (!this.known.has(generationUuid) || this.invalid.has(generationUuid)) return false;
    this.values.set(generationUuid, { ...observation, generationUuid, observedAt: storedTimeOf("2026-01-01 00:00:00") });
    return true;
  }
  invalidateGeneration(generationUuid: string): boolean {
    if (!this.known.has(generationUuid)) return false;
    this.invalid.add(generationUuid);
    this.values.delete(generationUuid);
    return true;
  }
  readCurrent(seat: NodeId): StoredAppliedLaunchObservation | null {
    const generation = this.current.get(seat);
    return generation ? this.values.get(generation) ?? null : null;
  }
}

for (const kind of ["memory", "sqlite"] as const) {
  it(`${kind} contract preserves generation isolation and irreversible invalidation`, () => {
    const db = createFullTestDb();
    try {
      db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run("rig-1", "r1");
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime, cwd) VALUES (?, ?, ?, ?, ?, ?)")
        .run("node-1", "rig-1", "dev.impl", "worker", "claude-code", "/tmp/project");
      const seat = nodeId("node-1");
      const registry = new SessionRegistry(new SqliteSessionRecords(db));
      registry.registerSession(seat, sessionName("dev-impl@r1"));
      const first = must(registry.currentOccupantTenure(seat)).generationUuid;
      const memory = new MemoryLaunchObservations();
      memory.known.add(first);
      memory.current.set(seat, first);
      const observations: AppliedLaunchObservations = kind === "sqlite" ? new SqliteAppliedLaunchObservations(db) : memory;
      const effect = observeClaudePermission("--permission-mode acceptEdits");
      expect(sqliteConnectionOf(observations).sharesConnectionWith(db)).toBe(kind === "sqlite");
      expect(sqliteConnectionOf(observations).sharesConnectionWith({})).toBe(false);
      expect(observations.recordGeneration(first, effect)).toBe(true);
      expect(observations.readCurrent(seat)).toMatchObject({ generationUuid: first, value: "acceptEdits" });
      expect(observations.recordGeneration(first, observeClaudePermission("--dangerously-skip-permissions"))).toBe(true);
      expect(observations.readCurrent(seat)).toMatchObject({ generationUuid: first, value: "bypassPermissions" });
      registry.mintOccupantTenure(seat, "handover");
      const second = must(registry.currentOccupantTenure(seat)).generationUuid;
      memory.known.add(second);
      memory.current.set(seat, second);
      expect(observations.readCurrent(seat)).toBeNull();
      expect(observations.recordGeneration(second, effect)).toBe(true);
      expect(observations.invalidateGeneration(first)).toBe(true);
      expect(observations.recordGeneration(first, effect)).toBe(false);
      expect(observations.readCurrent(seat)).toMatchObject({ generationUuid: second, value: "acceptEdits" });
      expect(observations.invalidateGeneration("missing-generation")).toBe(false);
    } finally { db.close(); }
  });
}

it("rolls back the invalidation marker if deleting the old observation fails", () => {
  const db = createFullTestDb();
  try {
    db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run("rig-1", "r1");
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime, cwd) VALUES (?, ?, ?, ?, ?, ?)")
      .run("node-1", "rig-1", "dev.impl", "worker", "claude-code", "/tmp/project");
    const seat = nodeId("node-1");
    const registry = new SessionRegistry(new SqliteSessionRecords(db));
    registry.registerSession(seat, sessionName("dev-impl@r1"));
    const generation = must(registry.currentOccupantTenure(seat)).generationUuid;
    const store = new SqliteAppliedLaunchObservations(db);
    expect(store.recordGeneration(generation, observeClaudePermission("--permission-mode acceptEdits"))).toBe(true);
    db.exec("CREATE TRIGGER reject_observation_delete BEFORE DELETE ON applied_launch_observations BEGIN SELECT RAISE(ABORT, 'delete rejected'); END");
    expect(store.invalidateGeneration(generation)).toBe(false);
    expect(store.readCurrent(seat)).toMatchObject({ generationUuid: generation });
    expect(db.prepare("SELECT COUNT(*) AS n FROM applied_launch_observation_invalidations WHERE generation_uuid = ?").get(generation)).toEqual({ n: 0 });
  } finally { db.close(); }
});


it("does not return an invalidated current generation even if a stale observation row reappears", () => {
  const db = createFullTestDb();
  try {
    db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run("rig-1", "r1");
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime, cwd) VALUES (?, ?, ?, ?, ?, ?)")
      .run("node-1", "rig-1", "dev.impl", "worker", "claude-code", "/tmp/project");
    const seat = nodeId("node-1");
    const registry = new SessionRegistry(new SqliteSessionRecords(db));
    registry.registerSession(seat, sessionName("dev-impl@r1"));
    const generation = must(registry.currentOccupantTenure(seat)).generationUuid;
    const store = new SqliteAppliedLaunchObservations(db);
    expect(store.invalidateGeneration(generation)).toBe(true);
    db.prepare("INSERT INTO applied_launch_observations (generation_uuid, runtime, axis, observation_state, value) VALUES (?, ?, ?, ?, ?)")
      .run(generation, "claude-code", "permission", "observed", "stale");
    expect(store.readCurrent(seat)).toBeNull();
  } finally { db.close(); }
});
