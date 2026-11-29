import { describe, expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { logicalId } from "../src/domain/logical-id.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { previewContinuity, readPreviewContinuity } from "../src/domain/restore-plan-preview.js";

describe("preview continuity port", () => {
  it("matches each base pair query, ignoring rows for another pod or seat", () => {
    const db = createFullTestDb();
    try {
      const rigs = new RigRepository(db);
      const pods = new PodRepository(db);
      const rig = rigs.createRig("continuity-parity");
      const a = rigs.addNode(rig.id, logicalId("a"));
      const b = rigs.addNode(rig.id, logicalId("b"));
      const c = rigs.addNode(rig.id, logicalId("c"));
      const pod = pods.createPod(rig.id, "one", "One");
      const other = pods.createPod(rig.id, "two", "Two");
      db.prepare("UPDATE nodes SET pod_id = ? WHERE id IN (?, ?)").run(pod.id, a.id, b.id);
      const insert = db.prepare("INSERT INTO continuity_state (pod_id, node_id, status) VALUES (?, ?, ?)");
      insert.run(pod.id, a.id, "restoring");
      insert.run(other.id, a.id, "degraded");
      insert.run(other.id, b.id, "healthy");
      insert.run(pod.id, c.id, "degraded");
      const states = new SqliteContinuityStates(db);
      const base = (p: string, n: typeof a.id) => db.prepare("SELECT status FROM continuity_state WHERE pod_id = ? AND node_id = ?").get(p, n) as { status: string } | undefined;
      for (const [p, n] of [[pod.id, a.id], [pod.id, b.id], [other.id, a.id], [pod.id, c.id]] as const) {
        expect(states.statusOf(p, n)).toBe(base(p, n)?.status);
      }
      const current = rigs.getRig(rig.id)!;
      expect(readPreviewContinuity(db, current)).toEqual({ [a.id]: "restoring" });
      expect(previewContinuity(states, current)).toEqual(readPreviewContinuity(db, current));
      db.exec("DROP TABLE continuity_state");
      expect(() => readPreviewContinuity(db, current)).toThrow();
      expect(() => previewContinuity(states, current)).toThrow();
    } finally { db.close(); }
  });
});
