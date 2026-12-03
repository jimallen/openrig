import { describe, expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqlitePermissionDriftFacts } from "../src/adapters/sqlite-permission-drift-facts.js";
import { AppliedLaunchObservationStore } from "../src/domain/applied-launch-observation-store.js";
import { observeClaudePermission } from "../src/domain/permission-drift.js";
import { PermissionDriftObserver } from "../src/domain/permission-drift-observer.js";
import type { PermissionDriftFacts } from "../src/domain/permission-drift-facts.js";
import { logicalId } from "../src/domain/logical-id.js";
import { nodeId, type NodeId } from "../src/domain/node-id.js";

interface Harness { facts: PermissionDriftFacts; observed: NodeId; empty: NodeId; close(): void }
function harness(kind: "fake" | "sqlite"): Harness {
  const applied = observeClaudePermission("--permission-mode acceptEdits");
  if (kind === "fake") {
    const observed = nodeId("observed"), empty = nodeId("empty");
    const facts: PermissionDriftFacts = { of: (id) => id === observed ? { runtime: "claude-code", cwd: "/work/observed", applied } : id === empty ? { runtime: "codex", cwd: null, applied: null } : null };
    return { facts, observed, empty, close: () => {} };
  }
  const db = createFullTestDb();
  const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
  const sessions = new SessionRegistry(db, new SqliteSessionRecords(db));
  const rig = rigs.createRig("drift-contract");
  const observed = rigs.addNode(rig.id, logicalId("dev.one"), { runtime: "claude-code", cwd: "/work/observed" });
  const empty = rigs.addNode(rig.id, logicalId("dev.two"), { runtime: "codex" });
  sessions.registerClaimedSession(observed.id, "dev-one@drift-contract");
  const generation = sessions.currentOccupantTenure(observed.id)!.generationUuid;
  expect(new AppliedLaunchObservationStore(db).recordGeneration(generation, applied)).toBe(true);
  return { facts: new SqlitePermissionDriftFacts(db), observed: observed.id, empty: empty.id, close: () => db.close() };
}

describe.each(["fake", "sqlite"] as const)("permission drift facts: %s", (kind) => {
  it("returns the current applied observation, an empty observation, and no missing node", () => {
    const h = harness(kind);
    try {
      expect(h.facts.of(h.observed)).toMatchObject({ runtime: "claude-code", cwd: "/work/observed", applied: { runtime: "claude-code", state: "observed", value: "acceptEdits" } });
      expect(h.facts.of(h.empty)).toMatchObject({ runtime: "codex", cwd: null, applied: null });
      expect(h.facts.of(nodeId("missing"))).toBeNull();
    } finally { h.close(); }
  });
});

it("does not hide a failure from the facts port", () => {
  const observer = new PermissionDriftObserver({ env: {}, facts: { of: () => { throw new Error("facts unavailable"); } } });
  expect(() => observer.diagnose(nodeId("one"))).toThrow("facts unavailable");
});

it("keeps node lookup failures visible and observation lookup best-effort", () => {
  const db = createFullTestDb();
  const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
  const rig = rigs.createRig("drift-failures");
  const { id } = rigs.addNode(rig.id, logicalId("dev.one"), { runtime: "codex" });
  const facts = new SqlitePermissionDriftFacts(db);
  db.exec("DROP TABLE applied_launch_observations");
  expect(facts.of(id)).toMatchObject({ runtime: "codex", applied: null });
  db.close();
  expect(() => facts.of(id)).toThrow();
});
