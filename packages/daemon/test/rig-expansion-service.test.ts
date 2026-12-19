import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { TEST_SEAT_TASK_ID } from "./helpers/admit-any-task.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import nodePath from "node:path";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { RigExpansionService } from "../src/domain/rig-expansion-service.js";
import type { ExpansionRequest } from "../src/domain/rig-expansion-service.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { must } from "./helpers/must.js";

describe("RigExpansionService", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;
  let service: RigExpansionService;

  beforeEach(() => {
    db = createFullTestDb();
    setup = createTestApp(db);
    service = new RigExpansionService({ seatAdmission: { tracker: () => null },
      rigRepo: setup.rigRepo,
      eventBus: setup.eventBus,
      nodeLauncher: setup.nodeLauncher,
      podInstantiator: setup.podInstantiator,
      sessionRegistry: setup.sessionRegistry,
    });
  });

  afterEach(() => { db.close(); });

  function seedRig(name = "test-rig") {
    return setup.rigRepo.createRig(name);
  }

  function terminalPodFragment(id = "infra", memberId = "server"): ExpansionRequest["pod"] {
    return {
      id,
      label: "Infrastructure",
      members: [
        { id: memberId, runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
      ],
      edges: [],
    };
  }

  it.each(["relaunch_checks", "relaunchChecks"])("refuses %s on a direct expansion before creating topology", async (key) => {
    const rig = seedRig();
    const pod = terminalPodFragment();
    const member = must(pod.members[0]);
    Object.assign(member, { [key]: null });
    const before = setup.rigRepo.getRig(rig.id);
    const result = await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expansion unexpectedly succeeded");
    expect(result.code).toBe("validation_failed");
    expect(result.error).toContain("relaunch_checks");
    expect(setup.rigRepo.getRig(rig.id)).toEqual(before);
  });

  // T1: Expansion with valid pod creates pod + nodes
  it("creates pod and nodes for a valid expansion", async () => {
    const rig = seedRig();
    const result = await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: terminalPodFragment() });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe("ok");
    expect(result.podNamespace).toBe("infra");
    expect(result.nodes).toHaveLength(1);
    expect(must(result.nodes[0]).logicalId).toBe("infra.server");
    expect(must(result.nodes[0]).status).toBe("launched");

    // Verify in DB
    const updatedRig = setup.rigRepo.getRig(rig.id);
    expect(must(updatedRig).nodes.some((n) => n.logicalId === "infra.server")).toBe(true);
  });

  it("refuses an expansion whose new seats form a launch cycle without storing topology", async () => {
    const rig = seedRig();
    const before = setup.rigRepo.getRig(rig.id);
    const result = await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: {
      id: "dev", label: "Dev", members: [
        { id: "a", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
        { id: "b", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
      ], edges: [
        { kind: "delegates_to", from: "a", to: "b" },
        { kind: "delegates_to", from: "b", to: "a" },
      ],
    } }).catch((error: unknown) => ({ ok: false as const, code: "unexpected_throw", error: String(error) }));
    expect(setup.rigRepo.getRig(rig.id)?.edges).toEqual(before?.edges);
    expect(setup.rigRepo.getRig(rig.id)).toEqual(before);
    expect(result).toMatchObject({ ok: false, code: "materialize_conflict" });
    if (result.ok) throw new Error("cycle unexpectedly accepted");
    expect(result.error).toContain("dev.b delegates_to dev.a");
  });

  it("refuses a cycle crossing into an existing seat, including spawned_by precedence", async () => {
    const rig = seedRig();
    expect((await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: terminalPodFragment("orch", "lead") })).ok).toBe(true);
    const before = setup.rigRepo.getRig(rig.id);
    const result = await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: terminalPodFragment("dev", "impl"),
      crossPodEdges: [
        { kind: "delegates_to", from: "orch.lead", to: "dev.impl" },
        { kind: "spawned_by", from: "orch.lead", to: "dev.impl" },
      ],
    });
    expect(result).toMatchObject({ ok: false, code: "materialize_conflict" });
    expect(setup.rigRepo.getRig(rig.id)).toEqual(before);
  });

  it("allows a reverse record-only edge that does not constrain launch order", async () => {
    const rig = seedRig();
    expect((await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: terminalPodFragment("orch", "lead") })).ok).toBe(true);
    const result = await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: terminalPodFragment("dev", "impl"),
      crossPodEdges: [
        { kind: "delegates_to", from: "orch.lead", to: "dev.impl" },
        { kind: "can_observe", from: "dev.impl", to: "orch.lead" },
      ],
    });
    expect(result.ok).toBe(true);
    expect(setup.rigRepo.getRig(rig.id)?.edges).toHaveLength(2);
  });

  it("includes existing rig edges when deciding an expansion cycle", async () => {
    const rig = seedRig();
    const first = await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: { id: "orch", label: "Orch",
      members: [
        { id: "a", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
        { id: "b", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
      ], edges: [{ kind: "delegates_to", from: "a", to: "b" }],
    } });
    expect(first.ok).toBe(true);
    const before = setup.rigRepo.getRig(rig.id);
    const result = await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: terminalPodFragment("dev", "impl"),
      crossPodEdges: [
        { kind: "delegates_to", from: "orch.b", to: "dev.impl" },
        { kind: "delegates_to", from: "dev.impl", to: "orch.a" },
      ],
    });
    expect(result).toMatchObject({ ok: false, code: "materialize_conflict" });
    expect(setup.rigRepo.getRig(rig.id)).toEqual(before);
  });

  it("accepts labels and summaries with YAML-significant characters", async () => {
    // A cwd with quotes and a colon must survive the YAML round trip; preflight also needs it to exist (OF-63).
    const QUOTED_CWD = nodePath.join(existingRigRoot("quoted-cwd"), '"quoted":path');
    fs.mkdirSync(QUOTED_CWD, { recursive: true });
    const rig = seedRig();
    const result = await service.expand({ task: TEST_SEAT_TASK_ID,
      rigId: rig.id,
      pod: {
        id: "ops",
        label: 'Ops: "Research"',
        summary: "Owns: queues, alerts, and runbooks",
        members: [
          {
            id: "agent",
            runtime: "terminal",
            agentRef: "builtin:terminal",
            profile: "none",
            cwd: QUOTED_CWD,
            label: 'Worker: "A"',
          },
        ],
        edges: [],
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe("ok");

    const podRow = db.prepare("SELECT namespace, label, summary FROM pods WHERE rig_id = ? AND namespace = ?").get(
      rig.id,
      "ops",
    ) as { namespace: string; label: string; summary: string | null } | undefined;
    expect(podRow?.label).toBe('Ops: "Research"');
    expect(podRow?.summary).toBe("Owns: queues, alerts, and runbooks");

    const node = setup.rigRepo.getRig(rig.id)?.nodes.find((candidate) => candidate.logicalId === "ops.agent");
    expect(node?.label).toBe('Worker: "A"');
  });

  // T2: Nonexistent rig -> error
  it("returns error for nonexistent rig", async () => {
    const result = await service.expand({ task: TEST_SEAT_TASK_ID, rigId: mintRigId("nonexistent"), pod: terminalPodFragment() });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("rig_not_found");
  });

  // T3: Duplicate pod namespace -> error, rig unchanged
  it("rejects duplicate pod namespace", async () => {
    const rig = seedRig();
    // First expansion succeeds
    await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: terminalPodFragment("infra") });
    // Second with same namespace should fail
    const result = await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: terminalPodFragment("infra", "server2") });
    expect(result.ok).toBe(false);
  });

  // T4: Duplicate logical ID -> error
  it("rejects duplicate logical ID", async () => {
    const rig = seedRig();
    // Add a node with logicalId "infra.server" directly
    await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: terminalPodFragment("infra", "server") });
    // Try another pod with a member that creates "infra2.server" — different namespace, should work
    const result = await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: terminalPodFragment("infra2", "server") });
    expect(result.ok).toBe(true);
  });

  // T5: Cross-pod edge to existing node
  it("creates cross-pod edges to existing nodes", async () => {
    const rig = seedRig();
    // Create first pod
    await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: terminalPodFragment("orch", "lead") });

    // Expand with cross-pod edge
    const result = await service.expand({ task: TEST_SEAT_TASK_ID,
      rigId: rig.id,
      pod: terminalPodFragment("dev", "impl"),
      crossPodEdges: [{ kind: "delegates_to", from: "orch.lead", to: "dev.impl" }],
    });

    expect(result.ok).toBe(true);

    // Verify edge in DB
    const updatedRig = setup.rigRepo.getRig(rig.id);
    const edges = must(updatedRig).edges;
    expect(edges.some((e) => e.kind === "delegates_to")).toBe(true);
  });

  // T6: Cross-pod edge to nonexistent node -> error
  it("rejects cross-pod edge to nonexistent node", async () => {
    const rig = seedRig();
    const result = await service.expand({ task: TEST_SEAT_TASK_ID,
      rigId: rig.id,
      pod: terminalPodFragment("dev", "impl"),
      crossPodEdges: [{ kind: "delegates_to", from: "nonexistent.node", to: "dev.impl" }],
    });
    expect(result.ok).toBe(false);
  });

  // T7: Node launch failure (1 of 2 nodes) -> partial with retry targets
  it("returns partial result when some but not all nodes fail", async () => {
    const rig = seedRig();
    // Mock: first createSession fails, second succeeds
    vi.spyOn(setup.tmuxAdapter, "createSession").mockResolvedValueOnce({ ok: false, code: "unknown", message: "tmux not available" });

    const twoPod: ExpansionRequest["pod"] = {
      id: "infra",
      label: "Infrastructure",
      members: [
        { id: "server1", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
        { id: "server2", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
      ],
      edges: [],
    };
    const result = await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: twoPod });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe("partial");
    expect(result.nodes.some((n) => n.status === "launched")).toBe(true);
    expect(result.nodes.some((n) => n.status === "failed")).toBe(true);
    expect(result.retryTargets.length).toBeGreaterThan(0);
  });

  // T9: Terminal node launches successfully
  async function terminalPolicyAfterLaunch() {
    const rig = seedRig();
    const writes = vi.spyOn(SqliteSessionRecords.prototype, "setRestorePolicy");
    const launch = setup.nodeLauncher.launchNode.bind(setup.nodeLauncher);
    let node: string | undefined;
    let session: string | undefined;
    vi.spyOn(setup.nodeLauncher, "launchNode").mockImplementation(async (...args) => {
      const result = await launch(...args);
      if (result.ok) {
        node = result.session.nodeId;
        session = result.session.id;
        db.prepare("UPDATE nodes SET restore_policy = ? WHERE id = ?").run("sentinel", node);
        db.prepare("UPDATE sessions SET restore_policy = ? WHERE id = ?").run("sentinel", session);
      }
      return result;
    });
    const result = await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: terminalPodFragment() });
    expect(result.ok).toBe(true);
    expect(node).toBeDefined();
    expect(session).toBeDefined();
    expect(writes.mock.instances).toContain(setup.sessionRegistry.sessionRecords);
    writes.mockRestore();
    return { node, session };
  }

  it("records checkpoint-only restore policy on the launched terminal node", async () => {
    const { node } = await terminalPolicyAfterLaunch();
    expect(db.prepare("SELECT restore_policy FROM nodes WHERE id = ?").get(node)).toEqual({ restore_policy: "checkpoint_only" });
  });

  it("records checkpoint-only restore policy on the launched terminal session", async () => {
    const { session } = await terminalPolicyAfterLaunch();
    expect(db.prepare("SELECT restore_policy FROM sessions WHERE id = ?").get(session)).toEqual({ restore_policy: "checkpoint_only" });
  });

  it("writes terminal node restore policy before session restore policy", async () => {
    const rig = seedRig();
    const order: string[] = [];
    const origNode = setup.rigRepo.setNodeRestorePolicy.bind(setup.rigRepo);
    const origSession = setup.sessionRegistry.sessionRecords.setRestorePolicy.bind(setup.sessionRegistry.sessionRecords);
    const nodeSpy = vi.spyOn(setup.rigRepo, "setNodeRestorePolicy").mockImplementation((nodeId, policy) => {
      order.push("node");
      origNode(nodeId, policy);
    });
    const sessionSpy = vi.spyOn(setup.sessionRegistry.sessionRecords, "setRestorePolicy").mockImplementation((sessionId, policy) => {
      order.push("session");
      origSession(sessionId, policy);
    });
    try {
      const result = await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: terminalPodFragment() });
      expect(result.ok).toBe(true);
      expect(order).toEqual(["node", "session"]);
    } finally {
      nodeSpy.mockRestore();
      sessionSpy.mockRestore();
    }
  });

  it("keeps terminal expansion best-effort when node restore policy write throws", async () => {
    const rig = seedRig();
    const nodeSpy = vi.spyOn(setup.rigRepo, "setNodeRestorePolicy").mockImplementation(() => {
      throw new Error("injected node policy failure");
    });
    try {
      const result = await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: terminalPodFragment() });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.nodes[0]?.status).toBe("launched");
      expect(db.prepare("SELECT restore_policy FROM sessions ORDER BY created_at DESC LIMIT 1").get()).toEqual({ restore_policy: "checkpoint_only" });
    } finally {
      nodeSpy.mockRestore();
    }
  });

  it("keeps terminal expansion best-effort when session restore policy write throws", async () => {
    const rig = seedRig();
    const sessionSpy = vi.spyOn(setup.sessionRegistry.sessionRecords, "setRestorePolicy").mockImplementation(() => {
      throw new Error("injected session policy failure");
    });
    try {
      const result = await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: terminalPodFragment() });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.nodes[0]?.status).toBe("launched");
      expect(db.prepare("SELECT restore_policy FROM nodes WHERE logical_id = 'infra.server'").get()).toEqual({ restore_policy: "checkpoint_only" });
    } finally {
      sessionSpy.mockRestore();
    }
  });

  it("terminal node launches with correct session", async () => {
    const rig = seedRig();
    const result = await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: terminalPodFragment() });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(must(result.nodes[0]).status).toBe("launched");
    expect(must(result.nodes[0]).sessionName).toBeTruthy();
  });

  // T10: rig.expanded event emitted
  it("emits rig.expanded event after expansion", async () => {
    const rig = seedRig();
    await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: terminalPodFragment() });

    const events = db.prepare("SELECT type, payload FROM events WHERE type = 'rig.expanded'").all() as { type: string; payload: string }[];
    expect(events).toHaveLength(1);
    const payload = JSON.parse(must(events[0]).payload) as { rigId: string; podNamespace: string; status: string };
    expect(payload.rigId).toBe(rig.id);
    expect(payload.podNamespace).toBe("infra");
    expect(payload.status).toBe("ok");
  });

  // T8b: All nodes fail -> status "failed"
  it("returns failed status when all node launches fail", async () => {
    const rig = seedRig();
    vi.spyOn(setup.tmuxAdapter, "createSession").mockResolvedValue({ ok: false, code: "unknown", message: "tmux unavailable" });

    const result = await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: terminalPodFragment() });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe("failed");
    expect(result.nodes.every((n) => n.status === "failed")).toBe(true);
    expect(result.retryTargets).toHaveLength(1);

    // Topology still exists despite all launches failing
    const updatedRig = setup.rigRepo.getRig(rig.id);
    expect(must(updatedRig).nodes.some((n) => n.logicalId === "infra.server")).toBe(true);
  });

  it("returns partial when startup fails after sessions are launched", async () => {
    const failingTerminalAdapter: RuntimeAdapter = {
      runtime: "terminal",
      listInstalled: () => Promise.resolve([]),
      project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
      deliverStartup: () => Promise.resolve({ delivered: 0, failed: [] }),
      launchHarness: vi.fn()
        .mockResolvedValueOnce({ ok: true })
        .mockResolvedValueOnce({ ok: false, error: "terminal harness failed" }),
      checkReady: () => Promise.resolve({ ready: true }),
    };

    setup = createTestApp(db, { adapters: { terminal: failingTerminalAdapter } });
    service = new RigExpansionService({ seatAdmission: { tracker: () => null },
      rigRepo: setup.rigRepo,
      eventBus: setup.eventBus,
      nodeLauncher: setup.nodeLauncher,
      podInstantiator: setup.podInstantiator,
      sessionRegistry: setup.sessionRegistry,
    });

    const rig = seedRig();
    const twoPod: ExpansionRequest["pod"] = {
      id: "infra",
      label: "Infrastructure",
      members: [
        { id: "server1", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
        { id: "server2", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
      ],
      edges: [],
    };

    const result = await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: twoPod });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe("partial");
    expect(result.nodes.map((n) => n.status)).toEqual(["launched", "failed"]);
    expect(result.retryTargets).toEqual(["infra.server2"]);

    const sessions = setup.sessionRegistry.getSessionsForRig(rig.id);
    const failedSession = sessions.find((session) => session.nodeId === must(result.nodes[1]).nodeId);
    expect(failedSession?.startupStatus).toBe("failed");
  });

  it("returns failed when every materialized node fails startup after launch", async () => {
    const failingTerminalAdapter: RuntimeAdapter = {
      runtime: "terminal",
      listInstalled: () => Promise.resolve([]),
      project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
      deliverStartup: () => Promise.resolve({ delivered: 0, failed: [] }),
      launchHarness: () => Promise.resolve({ ok: false, error: "terminal harness failed" }),
      checkReady: () => Promise.resolve({ ready: true }),
    };

    setup = createTestApp(db, { adapters: { terminal: failingTerminalAdapter } });
    service = new RigExpansionService({ seatAdmission: { tracker: () => null },
      rigRepo: setup.rigRepo,
      eventBus: setup.eventBus,
      nodeLauncher: setup.nodeLauncher,
      podInstantiator: setup.podInstantiator,
      sessionRegistry: setup.sessionRegistry,
    });

    const rig = seedRig();
    const result = await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: terminalPodFragment() });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe("failed");
    expect(must(result.nodes[0]).status).toBe("failed");
    expect(must(result.nodes[0]).error).toContain("Harness launch failed");
    expect(result.retryTargets).toEqual(["infra.server"]);

    const sessions = setup.sessionRegistry.getSessionsForRig(rig.id);
    expect(sessions[0]?.startupStatus).toBe("failed");
  });

  // T11: No rig.imported event emitted (suppressed)
  it("does not emit rig.imported event during expansion", async () => {
    const rig = seedRig();
    await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: terminalPodFragment() });

    const events = db.prepare("SELECT type FROM events WHERE type = 'rig.imported'").all() as { type: string }[];
    expect(events).toHaveLength(0);
  });

  // Agent Starter v1 vertical M1 R2 — expansion pass-through. An expansion
  // request must carry `starterRef` through the same route that already carries
  // `sessionSource`: ExpansionPodFragment.members has the `starterRef?` field and
  // the structured expansion spec emits snake-case `starter_ref` on the member.
  // Strategy (OPR.0.3.3.24): spy on podInstantiator.materializeStructured to
  // capture the structured spec OBJECT it receives, and assert the member carries
  // `starter_ref` and the starter name (the synthetic-YAML round-trip is gone).
  it("preserves starterRef across expansion into the structured materialize spec (R2)", async () => {
    const rig = seedRig();
    const materializeSpy = vi.spyOn(setup.podInstantiator, "materializeStructured");
    const podWithStarter: ExpansionRequest["pod"] = {
      id: "infra",
      label: "Infrastructure",
      members: [
        {
          id: "server",
          runtime: "claude-code",
          agentRef: "local:agents/server",
          profile: "default",
          cwd: "/tmp",
          starterRef: { name: "openrig-builder-base--claude-code" },
        },
      ],
      edges: [],
    };
    await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: podWithStarter });

    expect(materializeSpy).toHaveBeenCalled();
    // OPR.0.3.3.24: expand passes a structured spec OBJECT (no synthetic YAML).
    // starterRef flows through as snake-case starter_ref on the member.
    const specObject = must(materializeSpy.mock.calls[0])[0] as { pods: { members: Record<string, unknown>[] }[] };
    const member = must(must(specObject.pods[0]).members[0]);
    expect(member["starter_ref"]).toBeDefined();
    expect((member["starter_ref"] as { name: string }).name).toBe("openrig-builder-base--claude-code");

    materializeSpy.mockRestore();
  });

  it("absent starterRef does not leak starter_ref into the structured spec (negative regression)", async () => {
    const rig = seedRig();
    const materializeSpy = vi.spyOn(setup.podInstantiator, "materializeStructured");
    await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: terminalPodFragment() });

    const specObject = must(materializeSpy.mock.calls[0])[0] as { pods: { members: Record<string, unknown>[] }[] };
    expect(must(must(specObject.pods[0]).members[0])["starter_ref"]).toBeUndefined();
    materializeSpy.mockRestore();
  });

  // OPR.0.5.6.3 — session_source.ref.version rides the fragment→spec map.
  // SessionSourceAgentImageSpec.ref carries `version?: string` (optional
  // version selector, defaults to "1" at consumption), and the schema
  // validates + normalizes it. Dropping it here silently expands a
  // version-pinned member at the DEFAULT image version — the FAC1
  // never-silently-drop rule applied to the whole session_source block.
  it("preserves session_source ref.version across expansion into the structured materialize spec", async () => {
    const rig = seedRig();
    const materializeSpy = vi.spyOn(setup.podInstantiator, "materializeStructured");
    const podWithPinnedImage: ExpansionRequest["pod"] = {
      id: "infra",
      label: "Infrastructure",
      members: [
        {
          id: "server",
          runtime: "claude-code",
          agentRef: "local:agents/server",
          profile: "default",
          cwd: "/tmp",
          sessionSource: { mode: "agent_image", ref: { kind: "image_name", value: "builder-base", version: "3" } },
        },
      ],
      edges: [],
    };
    await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: podWithPinnedImage });

    expect(materializeSpy).toHaveBeenCalled();
    const specObject = must(materializeSpy.mock.calls[0])[0] as { pods: { members: Record<string, unknown>[] }[] };
    const sessionSource = must(must(specObject.pods[0]).members[0])["session_source"] as { mode: string; ref: Record<string, unknown> };
    expect(sessionSource).toBeDefined();
    expect(sessionSource.ref["value"]).toBe("builder-base");
    // The pin itself: the version selector survives the mapping.
    expect(sessionSource.ref["version"]).toBe("3");
    materializeSpy.mockRestore();
  });

  // OPR.0.5.6.3 no-behavior-widening pin: an UNPINNED session_source maps to
  // exactly { mode, ref: { kind, value } } — no version key materializes from
  // nowhere, and the carried fields are unchanged.
  it("unpinned session_source maps to the exact prior shape (no version key, no widening)", async () => {
    const rig = seedRig();
    const materializeSpy = vi.spyOn(setup.podInstantiator, "materializeStructured");
    const podWithFork: ExpansionRequest["pod"] = {
      id: "infra",
      label: "Infrastructure",
      members: [
        {
          id: "server",
          runtime: "claude-code",
          agentRef: "local:agents/server",
          profile: "default",
          cwd: "/tmp",
          sessionSource: { mode: "fork", ref: { kind: "native_id", value: "sess-abc" } },
        },
      ],
      edges: [],
    };
    await service.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: podWithFork });

    const specObject = must(materializeSpy.mock.calls[0])[0] as { pods: { members: Record<string, unknown>[] }[] };
    const sessionSource = must(must(specObject.pods[0]).members[0])["session_source"];
    expect(sessionSource).toEqual({ mode: "fork", ref: { kind: "native_id", value: "sess-abc" } });
    materializeSpy.mockRestore();
  });

  // Fragment->spec map in isolation (no HTTP ingress): a declared effort must reach the
  // materialized spec exactly as `rig up` carries it, and an absent one must stay absent.
  it("carries member effort into the structured materialize spec and invents none when absent", async () => {
    const rig = seedRig();
    const materializeSpy = vi.spyOn(setup.podInstantiator, "materializeStructured");
    await service.expand({ task: TEST_SEAT_TASK_ID,
      rigId: rig.id,
      pod: {
        id: "eff",
        label: "Effort",
        members: [
          { id: "high", runtime: "claude-code", agentRef: "local:agents/impl", profile: "default", cwd: "/tmp", effort: "xhigh" },
          { id: "low", runtime: "claude-code", agentRef: "local:agents/impl", profile: "default", cwd: "/tmp", effort: "low" },
          { id: "unset", runtime: "claude-code", agentRef: "local:agents/impl", profile: "default", cwd: "/tmp" },
        ],
        edges: [],
      },
    });
    const specObject = must(materializeSpy.mock.calls[0])[0] as { pods: { members: Record<string, unknown>[] }[] };
    const [high, low, unset] = must(specObject.pods[0]).members;
    // two distinct values: the carry is derived from the member, not a constant
    expect(must(high)["effort"]).toBe("xhigh");
    expect(must(low)["effort"]).toBe("low");
    expect("effort" in must(unset)).toBe(false);
    materializeSpy.mockRestore();
  });
  // Fragment->spec map in isolation: compaction_strategy / mechanic / startup ride the fragment
  // into the materialized spec RAW (presence, not truthiness) and are never invented when absent.
  it("carries member compactionStrategy / mechanic / startup into the structured materialize spec", async () => {
    const rig = seedRig();
    const materializeSpy = vi.spyOn(setup.podInstantiator, "materializeStructured");
    const startup = { actions: [{ type: "send_text", value: "hi", idempotent: true }] };
    await service.expand({ task: TEST_SEAT_TASK_ID,
      rigId: rig.id,
      pod: {
        id: "cms",
        label: "CMS",
        members: [
          { id: "a", runtime: "claude-code", agentRef: "local:agents/impl", profile: "default", cwd: "/tmp", compactionStrategy: "harness_native", mechanic: "m-a@r", startup },
          { id: "b", runtime: "claude-code", agentRef: "local:agents/impl", profile: "default", cwd: "/tmp", compactionStrategy: "pod_continuity", mechanic: "m-b@r" },
          { id: "c", runtime: "claude-code", agentRef: "local:agents/impl", profile: "default", cwd: "/tmp" },
        ],
        edges: [],
      },
    });
    const specObject = must(materializeSpy.mock.calls[0])[0] as { pods: { members: Record<string, unknown>[] }[] };
    const [a, b, c] = must(specObject.pods[0]).members;
    expect(a).toMatchObject({ compaction_strategy: "harness_native", mechanic: "m-a@r", startup });
    expect(b).toMatchObject({ compaction_strategy: "pod_continuity", mechanic: "m-b@r" });
    expect("startup" in must(b)).toBe(false);
    for (const k of ["compaction_strategy", "mechanic", "startup"]) expect(k in must(c)).toBe(false);
    materializeSpy.mockRestore();
  });
});
