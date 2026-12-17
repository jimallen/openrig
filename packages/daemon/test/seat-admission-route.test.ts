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
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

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
    // workspaces-gy8r fix round: an expansion is gated too, so the seed names a task (no tracker is set yet, so the shape alone admits it).
    const expanded = await setup.rigExpansionService.expand({ rigId: rig.id, pod: terminalPodFragment(), task: "workspaces-seed" });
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

  const known = (...refs: string[]) => (): Promise<SeatTasksReading> => Promise.resolve({ kind: "known", tasks: refs.map((r) => must(taskRef(r))) });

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

  // workspaces-ru5d: a tracker that answers the rig has none (an explicit {"tracker":"none"} map entry) admits on the ref's shape, like no tracker.
  it("with a tracker that answers the rig is untracked, an add is admitted on the shape alone and the ref is recorded; a malformed ref is still refused task_required", async () => {
    const rig = await seedRigWithPod();
    trackerAnswer = () => Promise.resolve({ kind: "untracked", reason: "test-rig has no beads tracker" });
    const res = await addMember(rig.id, { member: terminalMember("server2"), task: "handoff-file-7" });
    expect(res.status).toBe(201);
    expect(taskRefOf(rig.id, "infra.server2")).toBe("handoff-file-7");
    const before = nodeCount();
    const bad = await addMember(rig.id, { member: terminalMember("server3"), task: "has space" });
    expect(bad.status).toBe(400);
    expect((await bad.json() as { code: string }).code).toBe("task_required");
    expect(nodeCount()).toBe(before);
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

  it("migration 139: a seat an expansion adds carries the expansion's task; a new rig's base seat (REPORTED, not gated) carries none", async () => {
    const rig = await seedRigWithPod();
    expect(taskRefOf(rig.id, "infra.server")).toBe("workspaces-seed");
    const created = await setup.podInstantiator.materializeStructured(
      { version: "0.2", name: "fresh-rig", pods: [{ id: "crew", label: "Crew", edges: [], members: [{ id: "a", agent_ref: "builtin:terminal", profile: "none", runtime: "terminal", cwd: "/" }] }], edges: [] },
      "/tmp",
    );
    if (!created.ok) throw new Error(`new rig not created: ${created.code}`);
    expect(taskRefOf(created.result.rigId, "crew.a")).toBeNull();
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
        task: "workspaces-seed",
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
      const repo = new RigRepository(new SqliteRigRepositoryRecords(before139));
      const rig = repo.createRig("r");
      expect(() => repo.addNode(rig.id, mintLogicalId("dev.a"), { runtime: "terminal", taskRef: must(taskRef("workspaces-gy8r")) })).toThrow(/task_ref is missing/);
      expect(() => repo.addNode(rig.id, mintLogicalId("dev.b"), { runtime: "terminal" })).not.toThrow();
    } finally { before139.close(); }
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const rig = repo.createRig("r");
      const node = repo.addNode(rig.id, mintLogicalId("dev.a"), { runtime: "terminal", taskRef: must(taskRef("workspaces-gy8r")) });
      expect((db.prepare("SELECT task_ref FROM nodes WHERE id = ?").get(node.id) as { task_ref: string | null }).task_ref).toBe("workspaces-gy8r");
    } finally { db.close(); }
  });
});

// workspaces-gy8r PR-B fix round (verify-qa, 2026-12-01: /expand created a launched node with task_ref NULL while a configured tracker reported no
// open task). Every door that adds a seat to an EXISTING rig is gated like add_member: expand (`rig expand`, `rig grow --new-pod`) and import with a
// target rig (`rig import --materialize-only --target-rig`) name one task for every new seat, each seat is admitted with it, and a refusal creates
// nothing. The shared persistence core refuses any node added to an existing rig without an admitted task, so a door that forgets fails closed.
describe("seats added to an existing rig by expand and import --target-rig: seat admission (gy8r fix round)", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;
  let asked: TaskSeat[];
  let trackerAnswer: ((seat: TaskSeat) => Promise<SeatTasksReading>) | null;

  const tracker: SeatTasks = {
    source: "command",
    tasksRepresenting: async (seat) => {
      asked.push(seat);
      if (!trackerAnswer) throw new Error("test tracker has no answer set");
      return trackerAnswer(seat);
    },
  };

  beforeEach(() => {
    db = createFullTestDb();
    asked = [];
    trackerAnswer = null;
    setup = createTestApp(db, { appDeps: { seatAdmission: { tracker: () => (trackerAnswer ? tracker : null) } } });
  });

  afterEach(() => { db.close(); });

  const twoMemberPod = { id: "extra", label: "Extra", edges: [], members: [
    { id: "worker", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
    { id: "helper", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
  ] };
  const expand = (rigId: string, body: Record<string, unknown>) => setup.app.request(`/api/rigs/${rigId}/expand`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ rigRoot: ".", pod: twoMemberPod, ...body }),
  });
  const POD_YAML = [
    'version: "0.2"', "name: test-rig", "pods:", "  - id: crew", "    label: Crew", "    members:",
    "      - id: a", '        agent_ref: "builtin:terminal"', '        profile: "none"', "        runtime: terminal", "        cwd: /",
    "    edges: []", "edges: []",
  ].join("\n");
  const importInto = (rigId: string, task?: string) => setup.app.request("/api/rigs/import/materialize", {
    method: "POST",
    headers: { "Content-Type": "text/yaml", "X-Rig-Root": "/tmp", "X-Target-Rig-Id": rigId, ...(task !== undefined ? { "X-Seat-Task": task } : {}) },
    body: POD_YAML,
  });
  const nodeCount = () => (db.prepare("SELECT COUNT(*) AS n FROM nodes").get() as { n: number }).n;
  const taskRefs = (rigId: string) => Object.fromEntries((db.prepare("SELECT logical_id, task_ref FROM nodes WHERE rig_id = ? ORDER BY logical_id").all(rigId) as { logical_id: string; task_ref: string | null }[]).map((r) => [r.logical_id, r.task_ref]));

  it("an expand with no task is refused task_required and creates no node, launched or not", async () => {
    const rig = setup.rigRepo.createRig("test-rig");
    const res = await expand(rig.id, {});
    expect(res.status).toBe(400);
    expect((await res.json() as { code: string }).code).toBe("task_required");
    expect(nodeCount()).toBe(0);
  });

  it("an expand with a task the tracker reports open for every new seat is admitted, each seat asked about by name, and the task recorded on each node", async () => {
    const rig = setup.rigRepo.createRig("test-rig");
    trackerAnswer = () => Promise.resolve({ kind: "known", tasks: [must(taskRef("workspaces-gy8r"))] });
    const res = await expand(rig.id, { task: "workspaces-gy8r" });
    expect(res.status).toBe(201);
    expect(asked.map((s) => s.sessionName).sort()).toEqual(["extra-helper@test-rig", "extra-worker@test-rig"]);
    expect(taskRefs(rig.id)).toEqual({ "extra.helper": "workspaces-gy8r", "extra.worker": "workspaces-gy8r" });
  });

  it("an expand is refused task_not_open when the tracker reports the task open for one new seat but not the other, and no node is created", async () => {
    const rig = setup.rigRepo.createRig("test-rig");
    trackerAnswer = (seat) => Promise.resolve({ kind: "known", tasks: seat.sessionName === "extra-worker@test-rig" ? [must(taskRef("workspaces-gy8r"))] : [] });
    const res = await expand(rig.id, { task: "workspaces-gy8r" });
    expect(res.status).toBe(409);
    const body = await res.json() as { code: string; error: string };
    expect(body.code).toBe("task_not_open");
    expect(body.error).toContain("extra-helper@test-rig");
    expect(nodeCount()).toBe(0);
  });

  it("an expand is refused task_unknown (503) when the tracker cannot answer, and no node is created", async () => {
    const rig = setup.rigRepo.createRig("test-rig");
    trackerAnswer = () => Promise.resolve({ kind: "unknown", reason: "exit 2" });
    const res = await expand(rig.id, { task: "workspaces-gy8r" });
    expect(res.status).toBe(503);
    expect((await res.json() as { code: string }).code).toBe("task_unknown");
    expect(nodeCount()).toBe(0);
  });

  it("an import into an existing rig with no task is refused task_required and creates no node", async () => {
    const rig = setup.rigRepo.createRig("test-rig");
    const res = await importInto(rig.id);
    expect(res.status).toBe(400);
    expect((await res.json() as { code: string }).code).toBe("task_required");
    expect(nodeCount()).toBe(0);
  });

  it("an import into an existing rig whose task the tracker does not report open is refused task_not_open (409), and no node is created", async () => {
    const rig = setup.rigRepo.createRig("test-rig");
    trackerAnswer = () => Promise.resolve({ kind: "known", tasks: [] });
    const res = await importInto(rig.id, "workspaces-gy8r");
    expect(res.status).toBe(409);
    expect((await res.json() as { code: string }).code).toBe("task_not_open");
    expect(nodeCount()).toBe(0);
  });

  it("an import into an existing rig with an open task is admitted, the seat asked about by name, and the task recorded on the node", async () => {
    const rig = setup.rigRepo.createRig("test-rig");
    trackerAnswer = () => Promise.resolve({ kind: "known", tasks: [must(taskRef("workspaces-gy8r"))] });
    const res = await importInto(rig.id, "workspaces-gy8r");
    expect(res.status).toBe(201);
    expect(asked.map((s) => s.sessionName)).toEqual(["crew-a@test-rig"]);
    expect(taskRefs(rig.id)).toEqual({ "crew.a": "workspaces-gy8r" });
  });

  it("an import that creates a NEW rig is not gated (base seats are reported, not admitted): no task, no tracker call, the node is created", async () => {
    trackerAnswer = () => Promise.reject(new Error("the tracker must not be asked for a new rig"));
    const res = await setup.app.request("/api/rigs/import/materialize", {
      method: "POST", headers: { "Content-Type": "text/yaml", "X-Rig-Root": "/tmp" }, body: POD_YAML.replace("name: test-rig", "name: fresh-rig"),
    });
    expect(res.status).toBe(201);
    expect(asked).toEqual([]);
    expect(nodeCount()).toBe(1);
  });

  it("the persistence core refuses a node added to an existing rig with no admitted task (a door that forgets the gate fails closed)", async () => {
    const rig = setup.rigRepo.createRig("test-rig");
    const outcome = await setup.podInstantiator.materializeStructured(
      { version: "0.2", name: "test-rig", pods: [{ id: "crew", label: "Crew", edges: [], members: [{ id: "a", agent_ref: "builtin:terminal", profile: "none", runtime: "terminal", cwd: "/" }] }], edges: [] },
      "/tmp",
      { targetRigId: rig.id },
    );
    expect(outcome).toMatchObject({ ok: false, code: "task_required" });
    expect(nodeCount()).toBe(0);
  });

  // The production composition (server.ts) supplies the fork route's target-rig lookup: a --keep-image fork into a real rig is admitted against
  // the rig's own name before any capture, and an unknown rig is rig_not_found. Through createTestApp, so the wiring itself is what is checked.
  it("the composed fork route looks the target rig up by id: a refused --keep-image fork into a real rig asks about the new seat by name (409), an unknown rig is 404", async () => {
    const rig = setup.rigRepo.createRig("fork-rig");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", cwd: "/tmp" });
    setup.sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@fork-rig"));
    trackerAnswer = () => Promise.resolve({ kind: "known", tasks: [] });
    const forkSeat = (rigId: string) => setup.app.request("/api/agent-images/fork", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceSession: "dev-impl@fork-rig", rigId, pod: "dev", member: "forked", keepImage: true, task: "workspaces-gy8r" }),
    });
    const real = await forkSeat(rig.id);
    expect(real.status).toBe(409);
    expect(await real.json()).toMatchObject({ ok: false, code: "task_not_open" });
    expect(asked).toEqual([{ rigName: "fork-rig", logicalId: "dev.forked", sessionName: "dev-forked@fork-rig" }]);
    const missing = await forkSeat("no-such-rig");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ ok: false, code: "rig_not_found" });
    expect(asked).toHaveLength(1);
    expect(nodeCount()).toBe(1);
  });
});
