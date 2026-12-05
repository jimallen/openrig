import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeRigSpecExporter } from "../src/adapters/sqlite-rigspec-composition.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { bindingsSessionsSchema } from "../src/db/migrations/002_bindings_sessions.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { resumeMetadataSchema } from "../src/db/migrations/006_resume_metadata.js";
import { nodeSpecFieldsSchema } from "../src/db/migrations/007_node_spec_fields.js";
import { checkpointsSchema } from "../src/db/migrations/005_checkpoints.js";
import { agentspecRebootSchema } from "../src/db/migrations/014_agentspec_reboot.js";
import { podNamespaceSchema } from "../src/db/migrations/017_pod_namespace.js";
import { workspacePrimitiveSchema } from "../src/db/migrations/038_workspace_primitive.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { RigSpecExporter } from "../src/domain/rigspec-exporter.js";
import { LegacyRigSpecSchema as RigSpecSchema } from "../src/domain/rigspec-schema.js";
import { LegacyRigSpecCodec as RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { RigSpecSchema as PodRigSpecSchema } from "../src/domain/rigspec-schema.js";
import { RigSpecCodec as PodRigSpecCodec } from "../src/domain/rigspec-codec.js";
import type { PodRepository } from "../src/domain/pod-repository.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { RigNotFoundError } from "../src/domain/errors.js";
import { createFullTestDb } from "./helpers/test-app.js";
import type { LegacyRigSpec } from "../src/domain/types.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

function setupDb(): Database.Database {
  const db = createFullTestDb();
  migrate(db, [workspacePrimitiveSchema]);
  return db;
}

describe("RigSpecExporter", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let exporter: RigSpecExporter;

  /** exportRig for a rig with no pods: its legacy spec, narrowed the way production tells the two apart ("pods" in spec). */
  function exportLegacy(rigId: string): LegacyRigSpec {
    const spec = exporter.exportRig(mintRigId(rigId));
    if ("pods" in spec) throw new Error(`expected a legacy spec for ${rigId}, got a pod-aware one`);
    return spec;
  }

  beforeEach(() => {
    db = setupDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessionRegistry = new SessionRegistry(db, new SqliteSessionRecords(db));
    exporter = new RigSpecExporter({ rigRepo, sessionRegistry, sessionRecords: new SqliteSessionRecords(sessionRegistry.db) });
  });

  afterEach(() => {
    db.close();
  });

  function seedRig() {
    const rig = rigRepo.createRig("r99");
    const n1 = rigRepo.addNode(rig.id, mintLogicalId("orchestrator"), {
      role: "orchestrator",
      runtime: "claude-code",
      model: "opus",
      cwd: "/repo",
      surfaceHint: "tab:main",
      workspace: "review",
      packageRefs: ["github:example/pkg@v1"],
    });
    const n2 = rigRepo.addNode(rig.id, mintLogicalId("worker"), {
      role: "worker",
      runtime: "codex",
      cwd: "/repo",
    });
    rigRepo.addEdge(rig.id, n1.id, n2.id, "delegates_to");
    // Add a binding to n1 (should be excluded from export)
    sessionRegistry.updateBinding(n1.id, { tmuxSession: "r99-orchestrator" });
    return { rig, n1, n2 };
  }

  it("export rig with nodes and edges -> valid RigSpec", () => {
    const { rig } = seedRig();
    const spec = exportLegacy(rig.id);

    expect(spec.name).toBe("r99");
    expect(spec.schemaVersion).toBe(1);
    expect(spec.nodes).toHaveLength(2);
    expect(spec.edges).toHaveLength(1);
  });

  it("exported spec passes schema validation", () => {
    const { rig } = seedRig();
    const spec = exportLegacy(rig.id);

    const result = RigSpecSchema.validate(RigSpecCodec.parse(RigSpecCodec.serialize(spec)));
    expect(result.valid).toBe(true);
  });

  it("exported node ids are logical_ids (not DB PKs)", () => {
    const { rig, n1 } = seedRig();
    const spec = exportLegacy(rig.id);

    // Node ids should be logical_ids like "orchestrator", not ULIDs
    expect(spec.nodes[0]!.id).toBe("orchestrator");
    expect(spec.nodes[1]!.id).toBe("worker");
    // Definitely not DB primary keys
    expect(spec.nodes[0]!.id).not.toBe(n1.id);
  });

  it("exported edges use logical_ids for from/to", () => {
    const { rig } = seedRig();
    const spec = exportLegacy(rig.id);

    expect(spec.edges[0]!.from).toBe("orchestrator");
    expect(spec.edges[0]!.to).toBe("worker");
    expect(spec.edges[0]!.kind).toBe("delegates_to");
  });

  it("export excludes session IDs, resume tokens, binding data", () => {
    const { rig, n1 } = seedRig();
    // Add a session with resume data
    const sess = sessionRegistry.registerSession(n1.id, mintSessionName("r99-orchestrator"));
    db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ? WHERE id = ?")
      .run("claude_name", "secret-token", sess.id);

    const spec = exportLegacy(rig.id);
    const yaml = RigSpecCodec.serialize(spec);

    // None of these should appear in the exported spec
    expect(yaml).not.toContain("secret-token");
    expect(yaml).not.toContain(sess.id);
    expect(yaml).not.toContain("tmux_session");
    expect(yaml).not.toContain(n1.id); // DB PK
  });

  it("export includes role, runtime, model, cwd, surfaceHint, packageRefs", () => {
    const { rig } = seedRig();
    const spec = exportLegacy(rig.id);

    const orch = spec.nodes.find((n) => n.id === "orchestrator")!;
    expect(orch.role).toBe("orchestrator");
    expect(orch.runtime).toBe("claude-code");
    expect(orch.model).toBe("opus");
    expect(orch.cwd).toBe("/repo");
    expect(orch.surfaceHint).toBe("tab:main");
    expect(orch.packageRefs).toEqual(["github:example/pkg@v1"]);
  });

  it("export includes restorePolicy from latest session (newest wins)", () => {
    const { rig, n1 } = seedRig();
    // Add two sessions with explicit timestamps and different policies
    db.prepare(
      "INSERT INTO sessions (id, node_id, session_name, status, restore_policy, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("sess-old", n1.id, "r99-orchestrator", "exited", "relaunch_fresh", "2026-03-23 01:00:00");
    db.prepare(
      "INSERT INTO sessions (id, node_id, session_name, status, restore_policy, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("sess-new", n1.id, "r99-orchestrator", "running", "checkpoint_only", "2026-03-23 02:00:00");

    const spec = exportLegacy(rig.id);
    const orch = spec.nodes.find((n) => n.id === "orchestrator")!;
    expect(orch.restorePolicy).toBe("checkpoint_only"); // newest session wins
  });

  it("export restorePolicy falls back to node.restore_policy when no session", () => {
    const rig = rigRepo.createRig("r98");
    rigRepo.addNode(rig.id, mintLogicalId("worker"), {
      runtime: "codex",
      restorePolicy: "relaunch_fresh",
    });

    const spec = exportLegacy(rig.id);
    expect(spec.nodes[0]!.restorePolicy).toBe("relaunch_fresh");
  });

  it("export with multiple sessions: latest by createdAt wins", () => {
    const { rig, n2 } = seedRig();
    db.prepare(
      "INSERT INTO sessions (id, node_id, session_name, status, restore_policy, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("s1", n2.id, "r99-worker", "exited", "checkpoint_only", "2026-03-23 01:00:00");
    db.prepare(
      "INSERT INTO sessions (id, node_id, session_name, status, restore_policy, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("s2", n2.id, "r99-worker", "running", "relaunch_fresh", "2026-03-23 03:00:00");
    db.prepare(
      "INSERT INTO sessions (id, node_id, session_name, status, restore_policy, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("s3", n2.id, "r99-worker", "idle", "resume_if_possible", "2026-03-23 02:00:00");

    const spec = exportLegacy(rig.id);
    const worker = spec.nodes.find((n) => n.id === "worker")!;
    expect(worker.restorePolicy).toBe("relaunch_fresh"); // s2 is newest
  });

  it("same-second sessions: tiebreaker by id (ULID) for deterministic result", () => {
    const { rig, n1 } = seedRig();
    // Two sessions with identical createdAt but different IDs and policies
    // ULID "B..." sorts after "A..." so sess-b is the "latest"
    db.prepare(
      "INSERT INTO sessions (id, node_id, session_name, status, restore_policy, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("AAAA_sess_first", n1.id, "r99-orchestrator", "running", "relaunch_fresh", "2026-03-23 05:00:00");
    db.prepare(
      "INSERT INTO sessions (id, node_id, session_name, status, restore_policy, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("ZZZZ_sess_second", n1.id, "r99-orchestrator", "running", "checkpoint_only", "2026-03-23 05:00:00");

    const spec = exportLegacy(rig.id);
    const orch = spec.nodes.find((n) => n.id === "orchestrator")!;
    // ZZZZ sorts after AAAA, so checkpoint_only should win
    expect(orch.restorePolicy).toBe("checkpoint_only");
  });

  it("export nonexistent rig -> throws RigNotFoundError", () => {
    expect(() => exporter.exportRig(mintRigId("nonexistent"))).toThrow(RigNotFoundError);
  });

  it("export node with null runtime -> throws explicit error", () => {
    const rig = rigRepo.createRig("r97");
    // Insert node with no runtime via raw SQL to bypass addNode defaults
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES (?, ?, ?)")
      .run("node-no-rt", rig.id, "broken-node");

    expect(() => exporter.exportRig(rig.id)).toThrow(/runtime.*required/i);
  });

  it("export edge with unmapped sourceId -> throws", () => {
    const rig = rigRepo.createRig("r96");
    const n1 = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code" });
    // Temporarily disable FK to insert corrupted edge
    db.pragma("foreign_keys = OFF");
    db.prepare("INSERT INTO edges (id, rig_id, source_id, target_id, kind) VALUES (?, ?, ?, ?, ?)")
      .run("bad-edge", rig.id, "nonexistent-source", n1.id, "delegates_to");
    db.pragma("foreign_keys = ON");

    expect(() => exporter.exportRig(rig.id)).toThrow(/unmapped.*source/i);
  });

  it("export edge with unmapped targetId -> throws", () => {
    const rig = rigRepo.createRig("r95");
    const n1 = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code" });
    db.pragma("foreign_keys = OFF");
    db.prepare("INSERT INTO edges (id, rig_id, source_id, target_id, kind) VALUES (?, ?, ?, ?, ?)")
      .run("bad-edge", rig.id, n1.id, "nonexistent-target", "delegates_to");
    db.pragma("foreign_keys = ON");

    expect(() => exporter.exportRig(rig.id)).toThrow(/unmapped.*target/i);
  });

  it("round-trip: export -> serialize -> parse -> validate all pass", () => {
    const { rig } = seedRig();
    const spec = exportLegacy(rig.id);
    const yaml = RigSpecCodec.serialize(spec);
    const parsed = RigSpecCodec.parse(yaml);
    const result = RigSpecSchema.validate(parsed);
    expect(result.valid).toBe(true);
  });

  it("constructor throws on mismatched db handles", () => {
    const otherDb = setupDb();
    const otherRepo = composeRigRepository(otherDb);

    expect(() => composeRigSpecExporter(otherRepo, { sessionRegistry, sessionRecords: new SqliteSessionRecords(sessionRegistry.db) }))
      .toThrow("RigSpecExporter: rigRepo and sessionRegistry must share the same db handle");

    otherDb.close();
  });
});

describe("RigSpecExporter (pod-aware)", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let podRepo: PodRepository;
  let exporter: RigSpecExporter;

  beforeEach(() => {
    db = setupDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessionRegistry = new SessionRegistry(db, new SqliteSessionRecords(db));
    podRepo = new SqlitePodRepository(db);
    exporter = new RigSpecExporter({ rigRepo, sessionRegistry, sessionRecords: new SqliteSessionRecords(sessionRegistry.db), podRepo });
  });

  afterEach(() => { db.close(); });

  function seedPodRig() {
    const rig = rigRepo.createRig("pod-test");
    const devPod = podRepo.createPod(rig.id, "dev", "Dev", { summary: "dev pod" });
    const archPod = podRepo.createPod(rig.id, "arch", "Arch", { summary: "arch pod" });
    const n1 = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", podId: devPod.id, agentRef: "local:agents/impl", profile: "tdd", cwd: "." });
    const n2 = rigRepo.addNode(rig.id, mintLogicalId("dev.qa"), { runtime: "codex", podId: devPod.id, agentRef: "local:agents/qa", profile: "default", cwd: "." });
    const n3 = rigRepo.addNode(rig.id, mintLogicalId("arch.reviewer"), { runtime: "claude-code", podId: archPod.id, agentRef: "local:agents/reviewer", profile: "default", cwd: "." });
    rigRepo.addEdge(rig.id, n1.id, n2.id, "can_observe");
    rigRepo.addEdge(rig.id, n1.id, n3.id, "escalates_to");
    return { rig, devPod, archPod, n1, n2, n3 };
  }

  it("exports pod-aware rig with pods, members, and edges", () => {
    const { rig } = seedPodRig();
    const spec = exporter.exportRig(rig.id) as import("../src/domain/types.js").RigSpec;
    expect(spec.version).toBe("0.2");
    expect(spec.workspace).toBeUndefined();
    expect(spec.pods).toHaveLength(2);
    const devPod = spec.pods.find((p) => p.id === "dev")!;
    expect(devPod).toBeDefined();
    expect(devPod.members).toHaveLength(2);
    expect(devPod.members.map((m) => m.id).sort()).toEqual(["impl", "qa"]);
    expect(devPod.members[0]!.agentRef).toContain("agents/");
  });

  it("exports the persisted workspace declaration", () => {
    const { rig } = seedPodRig();
    const workspace: import("../src/domain/types.js").WorkspaceSpec = {
      workspaceRoot: "/workspace",
      repos: [
        { name: "app", path: "/workspace/app", kind: "project" },
        { name: "docs", path: "/workspace/docs", kind: "knowledge" },
      ],
      defaultRepo: "app",
      knowledgeRoot: "/workspace/docs",
    };
    rigRepo.setRigWorkspace(rig.id, workspace);

    const spec = exporter.exportRig(rig.id) as import("../src/domain/types.js").RigSpec;
    expect(spec.workspace).toEqual(workspace);

    const parsed = PodRigSpecCodec.parse(PodRigSpecCodec.serialize(spec));
    expect(PodRigSpecSchema.validate(parsed).valid).toBe(true);
    expect(PodRigSpecSchema.normalize(parsed as Record<string, unknown>).workspace).toEqual(workspace);
  });

  it("pod-local edges use member-local ids", () => {
    const { rig } = seedPodRig();
    const spec = exporter.exportRig(rig.id) as import("../src/domain/types.js").RigSpec;
    const devPod = spec.pods.find((p) => p.id === "dev")!;
    expect(devPod.edges).toHaveLength(1);
    expect(devPod.edges[0]!.from).toBe("impl");
    expect(devPod.edges[0]!.to).toBe("qa");
  });

  it("cross-pod edges use qualified podId.memberId", () => {
    const { rig } = seedPodRig();
    const spec = exporter.exportRig(rig.id) as import("../src/domain/types.js").RigSpec;
    expect(spec.edges).toHaveLength(1);
    expect(spec.edges[0]!.from).toBe("dev.impl");
    expect(spec.edges[0]!.to).toBe("arch.reviewer");
  });

  it("exports empty pods using persisted pod namespace instead of pod ULID", () => {
    const rig = rigRepo.createRig("empty-pod-test");
    const pod = podRepo.createPod(rig.id, "research", "Research", { summary: "empty pod" });

    const spec = exporter.exportRig(rig.id) as import("../src/domain/types.js").RigSpec;
    expect(spec.pods).toHaveLength(1);
    expect(spec.pods[0]!.id).toBe("research");
    expect(spec.pods[0]!.id).not.toBe(pod.id);
  });

  it("round-trip: export -> serialize -> parse -> validate passes", () => {
    const { rig } = seedPodRig();
    const spec = exporter.exportRig(rig.id) as import("../src/domain/types.js").RigSpec;
    const yaml = PodRigSpecCodec.serialize(spec);
    const parsed = PodRigSpecCodec.parse(yaml);
    const result = PodRigSpecSchema.validate(parsed);
    expect(result.valid).toBe(true);
  });
});
