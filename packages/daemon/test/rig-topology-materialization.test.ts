import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { RigSpecSchema } from "../src/domain/rigspec-schema.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";

const open: Database.Database[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const db of open.splice(0)) db.close(); });
function world() {
  const db = createFullTestDb(); open.push(db);
  return { db, setup: createTestApp(db) };
}
function topology(name: string) {
  const member = (id: string) => ({ id, runtime: "terminal", agent_ref: "builtin:terminal", profile: "none", cwd: "/" });
  return RigSpecSchema.normalize({ version: "0.2", name, pods: [
    { id: "dev", label: "Dev", members: [member("impl"), member("qa")], edges: [{ from: "impl", to: "qa", kind: "delegates_to" }] },
    { id: "ops", label: "Ops", members: [member("deploy")], edges: [] },
  ], edges: [{ from: "dev.qa", to: "ops.deploy", kind: "delegates_to" }] });
}
function counts(db: Database.Database) {
  return ["rigs", "pods", "nodes", "edges", "events"].map((table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get());
}

describe("atomic topology materialization", () => {
  it("publishes the rig, pod, node and summary events in their committed order", async () => {
    const { db, setup } = world();
    const notify = vi.spyOn(setup.eventBus, "notifySubscribers");
    const result = await setup.podInstantiator.materializeValidatedSpec(topology("ordered"), existingRigRoot("rig"), []);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(JSON.stringify(result));
    const events = db.prepare("SELECT type FROM events WHERE rig_id = ? ORDER BY seq").all(result.result.rigId);
    const eventTypes = ["rig.created", "pod.created", "node.added", "node.added", "pod.created", "node.added", "topology.roster_recorded", "rig.imported"];
    expect(events).toEqual(eventTypes.map((type) => ({ type })));
    expect(notify.mock.calls.map(([event]) => event.type)).toEqual(eventTypes);
    expect(result.result.nodes.map((node) => node.logicalId)).toEqual(["dev.impl", "dev.qa", "ops.deploy"]);
  });

  it.each([
    ["rig row", "BEFORE INSERT ON rigs", "1"],
    ["rig event", "BEFORE INSERT ON events", "NEW.type = 'rig.created'"],
    ["pod row", "BEFORE INSERT ON pods", "1"],
    ["pod event", "BEFORE INSERT ON events", "NEW.type = 'pod.created'"],
    ["node row", "BEFORE INSERT ON nodes", "1"],
    ["node event", "BEFORE INSERT ON events", "NEW.type = 'node.added'"],
    ["second node event", "BEFORE INSERT ON events", "NEW.type = 'node.added' AND EXISTS (SELECT 1 FROM events WHERE type = 'node.added')"],
    ["edge row", "BEFORE INSERT ON edges", "1"],
    ["roster event", "BEFORE INSERT ON events", "NEW.type = 'topology.roster_recorded'"],
    ["summary event", "BEFORE INSERT ON events", "NEW.type = 'rig.imported'"],
  ])("rolls back every row and event after a %s fault", async (_label, target, condition) => {
    const { db, setup } = world();
    const before = counts(db);
    const notify = vi.spyOn(setup.eventBus, "notifySubscribers");
    db.exec(`CREATE TRIGGER fixture_abort ${target} WHEN ${condition} BEGIN SELECT RAISE(ABORT, 'topology-write-fault'); END;`);
    const result = await setup.podInstantiator.materializeValidatedSpec(topology("rollback"), existingRigRoot("rig"), []);
    expect(result).toEqual({ ok: false, code: "materialize_error", message: "topology-write-fault" });
    expect(counts(db)).toEqual(before);
    expect(notify).not.toHaveBeenCalled();
  });
});
