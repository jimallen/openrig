import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import type { ExpansionRequest } from "../src/domain/rig-expansion-service.js";
import type { SeatTasks, SeatTasksReading, TaskSeat } from "../src/domain/seat-tasks/seat-tasks.js";
import { taskRef } from "../src/domain/seat-tasks/seat-tasks.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";

// workspaces-gy8r PR-B (Jim, 2026-11-30: "a seat cannot exist unless it is represented in a task"). The add_member gate: an added seat names the
// task it is for (`rig add --task <ref>`), the ref is recorded on the node (nodes.task_ref, migration 139), and the add is refused when the ref is
// missing or malformed, when a configured tracker does not report it open for the new seat, or when the tracker cannot tell (fail closed: an add
// can be retried). A refused add creates no node.
describe("POST /api/rigs/:rigId/pods/:podNamespace/members: seat admission (gy8r)", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;
  let asked: TaskSeat[];
  let trackerAnswer: (() => Promise<SeatTasksReading>) | null;

  const tracker: SeatTasks = {
    source: "command",
    tasksRepresenting: async (seat) => {
      asked.push(seat);
      if (!trackerAnswer) throw new Error("test tracker has no answer set");
      return trackerAnswer();
    },
  };

  beforeEach(() => {
    db = createFullTestDb();
    asked = [];
    trackerAnswer = null;
    setup = createTestApp(db, { appDeps: { seatAdmission: { tracker: () => (trackerAnswer ? tracker : null) } } });
  });

  afterEach(() => { db.close(); });

  function terminalPodFragment(): ExpansionRequest["pod"] {
    return {
      id: "infra",
      label: "Infrastructure",
      members: [{ id: "server", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" }],
      edges: [],
    };
  }

  async function seedRigWithPod() {
    const rig = setup.rigRepo.createRig("test-rig");
    const expanded = await setup.rigExpansionService.expand({ rigId: rig.id, pod: terminalPodFragment() });
    expect(expanded.ok).toBe(true);
    return rig;
  }

  const terminalMember = (id: string) => ({ id, runtime: "terminal", agent_ref: "builtin:terminal", profile: "none", cwd: "/tmp" });

  function addMember(rigId: string, body: Record<string, unknown>) {
    return setup.app.request(`/api/rigs/${rigId}/pods/infra/members`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigRoot: ".", ...body }),
    });
  }

  const nodeCount = () => (db.prepare("SELECT COUNT(*) AS n FROM nodes").get() as { n: number }).n;
  const taskRefOf = (rigId: string, logicalId: string) =>
    (db.prepare("SELECT task_ref FROM nodes WHERE rig_id = ? AND logical_id = ?").get(rigId, logicalId) as { task_ref: string | null } | undefined)?.task_ref;

  const known = (...refs: string[]) => (): Promise<SeatTasksReading> => Promise.resolve({ kind: "known", tasks: refs.map((r) => taskRef(r)!) });

  // THE DEFINING TEST (bead note 2026-12-01): RED at 7e18c1f0c, where the add is 201 and the node is created.
  it("an add with no task is refused task_required and creates no node", async () => {
    const rig = await seedRigWithPod();
    const before = nodeCount();
    const res = await addMember(rig.id, { member: terminalMember("server2") });
    expect(res.status).toBe(400);
    const body = await res.json() as { code: string };
    expect(body.code).toBe("task_required");
    expect(nodeCount()).toBe(before);
  });

  it("an add with a task and no tracker configured is admitted on the shape alone, and the ref is recorded on the node", async () => {
    const rig = await seedRigWithPod();
    const res = await addMember(rig.id, { member: terminalMember("server2"), task: "workspaces-gy8r" });
    expect(res.status).toBe(201);
    expect(taskRefOf(rig.id, "infra.server2")).toBe("workspaces-gy8r");
    expect(asked).toEqual([]);
  });

  it.each([
    ["contains a space", "workspaces gy8r"],
    ["is empty", ""],
    ["is longer than 200 characters", "a".repeat(201)],
    ["is not a string", 42],
  ])("a task that %s is refused task_required and creates no node", async (_label, task) => {
    const rig = await seedRigWithPod();
    const before = nodeCount();
    const res = await addMember(rig.id, { member: terminalMember("server2"), task });
    expect(res.status).toBe(400);
    expect((await res.json() as { code: string }).code).toBe("task_required");
    expect(nodeCount()).toBe(before);
  });

  it("with a tracker configured, an add whose task the tracker reports open for the new seat is admitted; the tracker is asked about the new seat", async () => {
    const rig = await seedRigWithPod();
    trackerAnswer = known("other-1", "workspaces-gy8r");
    const res = await addMember(rig.id, { member: terminalMember("server2"), task: "workspaces-gy8r" });
    expect(res.status).toBe(201);
    expect(taskRefOf(rig.id, "infra.server2")).toBe("workspaces-gy8r");
    expect(asked).toEqual([{ rigName: "test-rig", logicalId: "infra.server2", sessionName: "infra-server2@test-rig" }]);
  });

  it.each([
    ["reports other tasks", known("other-1")],
    ["reports no task", known()],
  ])("with a tracker configured, an add is refused task_not_open when the tracker %s, and no node is created", async (_label, answer) => {
    const rig = await seedRigWithPod();
    trackerAnswer = answer;
    const before = nodeCount();
    const res = await addMember(rig.id, { member: terminalMember("server2"), task: "workspaces-gy8r" });
    expect(res.status).toBe(409);
    expect((await res.json() as { code: string }).code).toBe("task_not_open");
    expect(nodeCount()).toBe(before);
  });

  it.each([
    ["answers unknown", (): Promise<SeatTasksReading> => Promise.resolve({ kind: "unknown", reason: "timed out after 10 s" })],
    ["throws", (): Promise<SeatTasksReading> => { throw new Error("tracker exploded"); }],
  ])("with a tracker configured, an add is refused task_unknown (503, retryable) when the tracker %s, and no node is created", async (_label, answer) => {
    const rig = await seedRigWithPod();
    trackerAnswer = answer;
    const before = nodeCount();
    const res = await addMember(rig.id, { member: terminalMember("server2"), task: "workspaces-gy8r" });
    expect(res.status).toBe(503);
    expect((await res.json() as { code: string }).code).toBe("task_unknown");
    expect(nodeCount()).toBe(before);
  });

  it("a duplicate member is still member_conflict (the gate runs after the existing guards), and the tracker is not asked", async () => {
    const rig = await seedRigWithPod();
    trackerAnswer = known("workspaces-gy8r");
    const res = await addMember(rig.id, { member: terminalMember("server"), task: "workspaces-gy8r" });
    expect(res.status).toBe(409);
    expect((await res.json() as { code: string }).code).toBe("member_conflict");
    expect(asked).toEqual([]);
  });

  it("migration 139: a seat created by a spec path (expand, REPORTED, not gated) carries no task_ref", async () => {
    const rig = await seedRigWithPod();
    expect(taskRefOf(rig.id, "infra.server")).toBeNull();
  });
});

describe("POST /api/rigs/:rigId/pods/:podNamespace/members: no admission wired (gy8r)", () => {
  it("refuses the add (fail closed) instead of skipping the gate, and creates no node", async () => {
    const db = createFullTestDb();
    try {
      const setup = createTestApp(db, { appDeps: { seatAdmission: undefined } });
      const rig = setup.rigRepo.createRig("test-rig");
      const expanded = await setup.rigExpansionService.expand({
        rigId: rig.id,
        pod: { id: "infra", label: "Infra", members: [{ id: "server", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" }], edges: [] },
      });
      expect(expanded.ok).toBe(true);
      const before = (db.prepare("SELECT COUNT(*) AS n FROM nodes").get() as { n: number }).n;
      const res = await setup.app.request(`/api/rigs/${rig.id}/pods/infra/members`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ member: { id: "server2", runtime: "terminal", agent_ref: "builtin:terminal", profile: "none", cwd: "/tmp" }, task: "workspaces-gy8r" }),
      });
      expect(res.status).toBe(503);
      expect((await res.json() as { code: string }).code).toBe("task_unknown");
      expect((db.prepare("SELECT COUNT(*) AS n FROM nodes").get() as { n: number }).n).toBe(before);
    } finally {
      db.close();
    }
  });
});

describe("RigRepository.addNode: task_ref storage (gy8r, migration 139)", () => {
  it("refuses to drop an admitted seat's task when nodes.task_ref is missing, and stores it when present", () => {
    const before139 = createDb();
    try {
      migrate(before139, ALL_MIGRATIONS.filter((m) => m.name !== "139_node_task_ref.sql"));
      const repo = new RigRepository(before139);
      const rig = repo.createRig("r");
      expect(() => repo.addNode(rig.id, mintLogicalId("dev.a"), { runtime: "terminal", taskRef: taskRef("workspaces-gy8r")! })).toThrow(/task_ref is missing/);
      expect(() => repo.addNode(rig.id, mintLogicalId("dev.b"), { runtime: "terminal" })).not.toThrow();
    } finally { before139.close(); }
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const repo = new RigRepository(db);
      const rig = repo.createRig("r");
      const node = repo.addNode(rig.id, mintLogicalId("dev.a"), { runtime: "terminal", taskRef: taskRef("workspaces-gy8r")! });
      expect((db.prepare("SELECT task_ref FROM nodes WHERE id = ?").get(node.id) as { task_ref: string | null }).task_ref).toBe("workspaces-gy8r");
    } finally { db.close(); }
  });
});
