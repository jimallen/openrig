import { systemClock } from "../src/adapters/system-clock.js";
import { getSeatCwdFault } from "../src/domain/cwd-resolution.js";
import { composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { SqliteStartupContextWriter } from "../src/adapters/sqlite-startup-context.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { seatPersistence } from "./helpers/seat-persistence.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { migrate } from "../src/db/migrate.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { SeatStatusService } from "../src/domain/seat-status-service.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { SeatHandoverService } from "./helpers/seat-services.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { RigSpecSchema } from "../src/domain/rigspec-schema.js";
import { RigSpecExporter } from "../src/domain/rigspec-exporter.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import type { NodeBinding, RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { RigSpec } from "../src/domain/rigspec-types.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import type { ProjectionPlan } from "../src/domain/projection-planner.js";
import { stubOf } from "./helpers/tmux-stub.js";

function callResolveRestorePosture(ctx: object, nodeId: unknown, rigId: unknown): NodeBinding["launchPosture"] {
  const fn: unknown = Reflect.get(RestoreOrchestrator.prototype, "resolveRestorePosture");
  if (typeof fn !== "function") throw new Error("missing resolveRestorePosture");
  return Reflect.apply(fn, ctx, [nodeId, rigId]) as NodeBinding["launchPosture"];
}

function callAttemptResume(ctx: object, ...args: unknown[]): Promise<unknown> {
  const fn: unknown = Reflect.get(RestoreOrchestrator.prototype, "attemptResume");
  if (typeof fn !== "function") throw new Error("missing attemptResume");
  return Reflect.apply(fn, ctx, args) as Promise<unknown>;
}

const opened: Database.Database[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) {
    if (db.open) db.close();
  }
  vi.unstubAllEnvs();
});

function createTestDb() {
  const db = new Database(":memory:");
  opened.push(db);
  db.pragma("foreign_keys = ON");
  migrate(db, ALL_MIGRATIONS);
  return db;
}

function binding(nodeId: string): NodeBinding {
  return {
    id: `bind-${nodeId}`,
    nodeId: mintNodeId(nodeId),
    tmuxSession: null,
    tmuxWindow: null,
    tmuxPane: null,
    updatedAt: timeTextOf(""),
    cwd: "/inert",
  };
}

describe("Issue #611 Declarative Permission Policy Precedence & Cascade", () => {
  it("Level 1: explicit per-seat selection overrides member, rig, and system defaults", () => {
    const db = createTestDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const rig = rigRepo.createRig("test-rig");
    rigRepo.setRigPermissionPolicy(rig.id, "builtin:auto");
    rigRepo.setRigPolicyProvenance(rig.id, {
      origin: "builtin",
      resolvedTarget: "policies/builtin/auto.policy.md",
      declaringDir: null,
      launchPosture: "auto",
    });

    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code", permissionPolicy: "builtin:locked" });
    rigRepo.setNodePolicyProvenance(node.id, {
      origin: "builtin",
      resolvedTarget: "policies/builtin/locked.policy.md",
      declaringDir: null,
      launchPosture: "floor",
    });

    const store = new NativePermissionStore(new SqliteNativePermissionRecords(db));

    // Before explicit selection, member-level policy wins over rig
    expect(store.resolve(node.id, "claude-code")).toEqual({
      effectiveMode: "acceptEdits",
      source: "member_spec",
      launchPosture: "floor",
    });

    // Record explicit seat selection
    store.write(node.id, { runtime: "claude-code", mode: "full_bypass" }, "admin", "test elevation");

    expect(store.resolve(node.id, "claude-code")).toEqual({
      effectiveMode: "full_bypass",
      source: "explicit",
      launchPosture: "full_bypass",
    });

    // Record explicit auto selection
    store.write(node.id, { runtime: "claude-code", mode: "auto" }, "admin", "auto mode");
    expect(store.resolve(node.id, "claude-code")).toEqual({
      effectiveMode: "auto",
      source: "explicit",
      permissionMode: "auto",
    });

    // Clearing explicit selection reverts to member_spec
    store.write(node.id, null, "admin", "clear");
    expect(store.resolve(node.id, "claude-code")).toEqual({
      effectiveMode: "acceptEdits",
      source: "member_spec",
      launchPosture: "floor",
    });
  });

  it("Level 2: member-level permission_policy resolves with member_spec source", () => {
    const db = createTestDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const rig = rigRepo.createRig("test-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code", permissionPolicy: "builtin:auto" });
    rigRepo.setNodePolicyProvenance(node.id, {
      origin: "builtin",
      resolvedTarget: "policies/builtin/auto.policy.md",
      declaringDir: null,
      launchPosture: "auto",
    });

    const store = new NativePermissionStore(new SqliteNativePermissionRecords(db));
    expect(store.resolve(node.id, "claude-code")).toEqual({
      effectiveMode: "auto",
      source: "member_spec",
      launchPosture: "auto",
      permissionMode: "auto",
    });
  });

  it("Precedence: member's own permission_policy is NEVER silently outranked by a rig-wide default", () => {
    const db = createTestDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const rig = rigRepo.createRig("test-rig");
    rigRepo.setRigPermissionPolicy(rig.id, "builtin:auto");
    rigRepo.setRigPolicyProvenance(rig.id, {
      origin: "builtin",
      resolvedTarget: "policies/builtin/auto.policy.md",
      declaringDir: null,
      launchPosture: "auto",
    });

    // Member declares builtin:locked
    const lockedNode = rigRepo.addNode(rig.id, mintLogicalId("locked-worker"), { runtime: "claude-code", permissionPolicy: "builtin:locked" });
    rigRepo.setNodePolicyProvenance(lockedNode.id, {
      origin: "builtin",
      resolvedTarget: "policies/builtin/locked.policy.md",
      declaringDir: null,
      launchPosture: "floor",
    });

    // Member declares none
    const noneNode = rigRepo.addNode(rig.id, mintLogicalId("none-worker"), { runtime: "claude-code", permissionPolicy: "none" });
    rigRepo.setNodePolicyProvenance(noneNode.id, {
      origin: "deliberate_none",
      resolvedTarget: null,
      declaringDir: null,
      launchPosture: "floor",
    });

    // Member declares builtin:yolo
    const yoloNode = rigRepo.addNode(rig.id, mintLogicalId("yolo-worker"), { runtime: "claude-code", permissionPolicy: "builtin:yolo" });
    rigRepo.setNodePolicyProvenance(yoloNode.id, {
      origin: "builtin",
      resolvedTarget: "policies/builtin/yolo.policy.md",
      declaringDir: null,
      launchPosture: "full_bypass",
    });

    const store = new NativePermissionStore(new SqliteNativePermissionRecords(db));

    // Locked member retains floor acceptEdits despite rig being builtin:auto
    expect(store.resolve(lockedNode.id, "claude-code")).toEqual({
      effectiveMode: "acceptEdits",
      source: "member_spec",
      launchPosture: "floor",
    });

    // None member retains floor acceptEdits despite rig being builtin:auto
    expect(store.resolve(noneNode.id, "claude-code")).toEqual({
      effectiveMode: "acceptEdits",
      source: "member_spec",
      launchPosture: "floor",
    });

    // Yolo member retains full_bypass
    expect(store.resolve(yoloNode.id, "claude-code")).toEqual({
      effectiveMode: "full_bypass",
      source: "member_spec",
      launchPosture: "full_bypass",
    });
  });

  it("Level 3: rig-level permission_policy: builtin:auto cascades to seats without member policy", () => {
    const db = createTestDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const rig = rigRepo.createRig("test-rig");
    rigRepo.setRigPermissionPolicy(rig.id, "builtin:auto");
    rigRepo.setRigPolicyProvenance(rig.id, {
      origin: "builtin",
      resolvedTarget: "policies/builtin/auto.policy.md",
      declaringDir: null,
      launchPosture: "auto",
    });

    const node = rigRepo.addNode(rig.id, mintLogicalId("unspecified-worker"), { runtime: "claude-code" });

    const store = new NativePermissionStore(new SqliteNativePermissionRecords(db));
    expect(store.resolve(node.id, "claude-code")).toEqual({
      effectiveMode: "auto",
      source: "rig_spec",
      launchPosture: "auto",
      permissionMode: "auto",
    });
  });

  it("Heterogeneous rig safety: Codex seats safely fall back to floor on a builtin:auto rig", () => {
    const db = createTestDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const rig = rigRepo.createRig("hetero-rig");
    rigRepo.setRigPermissionPolicy(rig.id, "builtin:auto");
    rigRepo.setRigPolicyProvenance(rig.id, {
      origin: "builtin",
      resolvedTarget: "policies/builtin/auto.policy.md",
      declaringDir: null,
      launchPosture: "auto",
    });

    const claudeNode = rigRepo.addNode(rig.id, mintLogicalId("claude-lead"), { runtime: "claude-code" });
    const codexNode = rigRepo.addNode(rig.id, mintLogicalId("codex-dev"), { runtime: "codex" });
    const codexExplicitAuto = rigRepo.addNode(rig.id, mintLogicalId("codex-auto"), { runtime: "codex", permissionPolicy: "builtin:auto" });

    const store = new NativePermissionStore(new SqliteNativePermissionRecords(db));

    // Claude seat gets auto
    expect(store.resolve(claudeNode.id, "claude-code")).toEqual({
      effectiveMode: "auto",
      source: "rig_spec",
      launchPosture: "auto",
      permissionMode: "auto",
    });

    // Codex seat falls back to floor because Codex does not support --permission-mode auto
    expect(store.resolve(codexNode.id, "codex")).toEqual({
      effectiveMode: "floor",
      source: "rig_spec",
      launchPosture: "floor",
      fallbackReason: "Codex has no auto mode and launches at the floor",
    });

    // Even if Codex member declared builtin:auto, it safely falls back to floor
    expect(store.resolve(codexExplicitAuto.id, "codex")).toEqual({
      effectiveMode: "floor",
      source: "member_spec",
      launchPosture: "floor",
      fallbackReason: "Codex has no auto mode and launches at the floor",
    });
  });

  it("Heterogeneous rig safety: Pi seats safely fall back to floor on a builtin:auto rig", () => {
    const db = createTestDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const rig = rigRepo.createRig("pi-hetero-rig");
    rigRepo.setRigPermissionPolicy(rig.id, "builtin:auto");
    rigRepo.setRigPolicyProvenance(rig.id, {
      origin: "builtin",
      resolvedTarget: "policies/builtin/auto.policy.md",
      declaringDir: null,
      launchPosture: "auto",
    });

    const piNode = rigRepo.addNode(rig.id, mintLogicalId("pi-dev"), { runtime: "pi" });
    const piExplicitAuto = rigRepo.addNode(rig.id, mintLogicalId("pi-auto"), { runtime: "pi", permissionPolicy: "builtin:auto" });

    const store = new NativePermissionStore(new SqliteNativePermissionRecords(db));

    expect(store.resolve(piNode.id, "pi")).toEqual({
      effectiveMode: "floor",
      source: "rig_spec",
      launchPosture: "floor",
      fallbackReason: "Pi has no auto mode and launches at the floor",
    });

    expect(store.resolve(piExplicitAuto.id, "pi")).toEqual({
      effectiveMode: "floor",
      source: "member_spec",
      launchPosture: "floor",
      fallbackReason: "Pi has no auto mode and launches at the floor",
    });
  });

  it("Level 4: system default floor applies when neither member nor rig declares a policy", () => {
    const db = createTestDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const rig = rigRepo.createRig("default-rig");
    const claudeNode = rigRepo.addNode(rig.id, mintLogicalId("claude-seat"), { runtime: "claude-code" });
    const codexNode = rigRepo.addNode(rig.id, mintLogicalId("codex-seat"), { runtime: "codex" });

    const store = new NativePermissionStore(new SqliteNativePermissionRecords(db));

    expect(store.resolve(claudeNode.id, "claude-code")).toEqual({
      effectiveMode: "acceptEdits",
      source: "system_default",
      launchPosture: "floor",
    });

    expect(store.resolve(codexNode.id, "codex")).toEqual({
      effectiveMode: "floor",
      source: "system_default",
      launchPosture: "floor",
    });
  });

  it("Custom flag policy: policy with launch_posture: auto resolves correctly", () => {
    const db = createTestDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const rig = rigRepo.createRig("custom-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("custom-seat"), { runtime: "claude-code", permissionPolicy: "policies/my-auto.policy.md" });
    rigRepo.setNodePolicyProvenance(node.id, {
      origin: "custom",
      resolvedTarget: "/workspace/policies/my-auto.policy.md",
      declaringDir: "/workspace",
      launchPosture: "auto",
    });

    const store = new NativePermissionStore(new SqliteNativePermissionRecords(db));
    expect(store.resolve(node.id, "claude-code")).toEqual({
      effectiveMode: "auto",
      source: "member_spec",
      launchPosture: "auto",
      permissionMode: "auto",
    });
  });
});

describe("RigSpec Schema, Codec & Validation for permission_policy", () => {
  it("parses, validates and serializes permission_policy: builtin:auto in rig.yaml", () => {
    const yaml = `
version: "0.2"
name: test-rig
permission_policy: builtin:auto
pods:
  - id: team
    label: Team
    members:
      - id: lead
        agent_ref: local:agents/lead
        profile: default
        runtime: claude-code
        cwd: .
        permission_policy: builtin:locked
      - id: dev
        agent_ref: local:agents/dev
        profile: default
        runtime: claude-code
        cwd: .
        permission_policy: builtin:auto
    edges: []
edges: []
`;
    const parsed = RigSpecCodec.parse(yaml);
    const validation = RigSpecSchema.validate(parsed);
    expect(validation.errors).toEqual([]);
    expect(validation.valid).toBe(true);

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("Expected parsed rig spec to be an object");
    }
    const spec = RigSpecSchema.normalize({ ...parsed });
    expect(spec.permissionPolicy).toBe("builtin:auto");
    expect(spec.pods[0]?.members[0]?.permissionPolicy).toBe("builtin:locked");
    expect(spec.pods[0]?.members[1]?.permissionPolicy).toBe("builtin:auto");

    const serialized = RigSpecCodec.serialize(spec);
    expect(serialized).toContain("permission_policy: builtin:auto");
    expect(serialized).toContain("permission_policy: builtin:locked");
  });

  it("rejects unknown built-in policies and bare un-prefixed names", () => {
    const unknownYaml = `
version: "0.2"
name: test-rig
permission_policy: builtin:nonexistent
pods: []
edges: []
`;
    const unknownParsed = RigSpecCodec.parse(unknownYaml);
    const unknownValidation = RigSpecSchema.validate(unknownParsed);
    expect(unknownValidation.valid).toBe(false);
    expect(unknownValidation.errors.some(e => e.includes("unknown built-in policy 'nonexistent'"))).toBe(true);

    const bareYaml = `
version: "0.2"
name: test-rig
permission_policy: auto
pods: []
edges: []
`;
    const bareParsed = RigSpecCodec.parse(bareYaml);
    const bareValidation = RigSpecSchema.validate(bareParsed);
    expect(bareValidation.valid).toBe(false);
    expect(bareValidation.errors.some(e => e.includes("is a built-in policy name — use 'builtin:auto'"))).toBe(true);
  });

  it("roundtrips permission_policy through RigSpecExporter", () => {
    const db = createTestDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const podRepo = new SqlitePodRepository(db);
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));

    const rig = rigRepo.createRig("export-rig");
    rigRepo.setRigPermissionPolicy(rig.id, "builtin:auto");
    const pod = podRepo.createPod(rig.id, "default", "Default Team");
    rigRepo.addNode(rig.id, mintLogicalId("agent1"), { runtime: "claude-code", permissionPolicy: "builtin:locked", podId: pod.id });
    rigRepo.addNode(rig.id, mintLogicalId("agent2"), { runtime: "claude-code", podId: pod.id });

    const exporter = new RigSpecExporter({ rigRepo, podRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords });
    const exported = exporter.exportRig(rig.id) as RigSpec;
    expect(exported.permissionPolicy).toBe("builtin:auto");
    expect(exported.pods[0]?.members.find(m => m.id === "agent1")?.permissionPolicy).toBe("builtin:locked");
    expect(exported.pods[0]?.members.find(m => m.id === "agent2")?.permissionPolicy).toBeUndefined();
  });
});

describe("StartupOrchestrator Declarative Integration", () => {
  it("delivers declarative permission_policy: builtin:auto to launchHarness on fresh start", async () => {
    const db = createTestDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const registry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const rig = rigRepo.createRig("start-rig");
    rigRepo.setRigPermissionPolicy(rig.id, "builtin:auto");
    rigRepo.setRigPolicyProvenance(rig.id, {
      origin: "builtin",
      resolvedTarget: "policies/builtin/auto.policy.md",
      declaringDir: null,
      launchPosture: "auto",
    });

    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code" });
    const session = registry.registerSession(node.id, mintSessionName("worker@start-rig"));

    const launchHarness = vi.fn(() => Promise.resolve({ ok: false as const, error: "offline stop" }));
    const adapter = stubOf<RuntimeAdapter>({
      runtime: "claude-code",
      project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
      deliverStartup: () => Promise.resolve({ delivered: 0, failed: [] }),
      launchHarness,
    });

    const orchestrator = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, registry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps,
      startupContext: new SqliteStartupContextWriter(db),
      sessionRecords: registry.sessionRecords,
      eventBus,
      tmuxAdapter: {} as TmuxAdapter,
    });

    await orchestrator.startNode({
      rigId: rig.id,
      nodeId: node.id,
      sessionId: session.id,
      binding: { ...binding(node.id), launchPosture: "auto" },
      adapter,
      plan: stubOf<ProjectionPlan>({ entries: [] }),
      resolvedStartupFiles: [],
      startupActions: [],
      isRestore: false,
    });

    expect(launchHarness).toHaveBeenCalledWith(
      expect.objectContaining({
        permissionMode: "auto",
        launchPosture: "auto",
      }),
      expect.anything(),
    );
  });
});

describe("Restore & Handover Continuity", () => {
  it("RestoreOrchestrator.attemptResume passes declarative auto mode to Claude resume", async () => {
    const db = createTestDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const registry = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigRepo.createRig("restore-rig");
    rigRepo.setRigPermissionPolicy(rig.id, "builtin:auto");
    rigRepo.setRigPolicyProvenance(rig.id, {
      origin: "builtin",
      resolvedTarget: "policies/builtin/auto.policy.md",
      declaringDir: null,
      launchPosture: "auto",
    });

    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code" });

    const resume = vi.fn(() => Promise.resolve({ ok: false, code: "offline", message: "stop" }));
    const ctx = {
          restoreSeatFacts: testSeatInventoryFacts(db),
      db,
      nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
      rigRepo,
      sessionRegistry: registry,
      sessionRecords: registry.sessionRecords,
      appliedLaunchStore: new SqliteAppliedLaunchObservations(db),
      claudeResume: { canResume: () => true, resume },
      codexResume: { canResume: () => false, resume },
    };

    const resolvedPosture = callResolveRestorePosture(
      ctx,
      node.id,
      rig.id,
    );
    expect(resolvedPosture).toBe("auto");

    await callAttemptResume(
      ctx,
      node.id,
      "seat",
      "claude_id",
      "original",
      "/inert",
      null,
      "model",
      resolvedPosture,
    );

    expect(resume).toHaveBeenCalledWith(
      "seat",
      "claude_id",
      "original",
      "/inert",
      "auto",
      "model",
      "auto",
      node.id,
    );
  });

  describe("Restore custom policy re-reading", () => {
    it("restore re-reads custom member policy changes: floor -> full_bypass", () => {
      const db = createTestDb();
      const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const registry = new SessionRegistry(new SqliteSessionRecords(db));
      const rig = rigRepo.createRig("restore-custom-rig");

      const dir = mkdtempSync(join(tmpdir(), "openrig-policy-test-"));
      try {
        const policyPath = join(dir, "member.policy.md");
        writeFileSync(policyPath, `---
source: custom
name: member-policy
surface: flag
launch_posture: floor
policy_schema_version: 1
description: Custom member policy
---
`);

        const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code", permissionPolicy: "member.policy.md" });
        rigRepo.setNodePolicyProvenance(node.id, {
          origin: "custom",
          resolvedTarget: policyPath,
          declaringDir: dir,
          launchPosture: "floor",
        });

        const resume = vi.fn(() => Promise.resolve({ ok: false, code: "offline", message: "stop" }));
        const ctx = {
          restoreSeatFacts: testSeatInventoryFacts(db),
          restoreFiles: { readFile: (p: string) => readFileSync(p, "utf-8") },
          db,
          nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
          rigRepo,
          sessionRegistry: registry,
          sessionRecords: registry.sessionRecords,
          appliedLaunchStore: new SqliteAppliedLaunchObservations(db),
          claudeResume: { canResume: () => true, resume },
          codexResume: { canResume: () => false, resume },
        };

        // Before edit: resolves floor
        const initialPosture = callResolveRestorePosture(ctx, node.id, rig.id);
        expect(initialPosture).toBe("floor");

        // Edit on disk: floor -> full_bypass
        writeFileSync(policyPath, `---
source: custom
name: member-policy
surface: flag
launch_posture: full_bypass
policy_schema_version: 1
description: Custom member policy
---
`);

        // Re-read during restore resolves full_bypass
        const updatedPosture = callResolveRestorePosture(ctx, node.id, rig.id);
        expect(updatedPosture).toBe("full_bypass");

        // attemptResume uses the re-read posture instead of launch DB columns
        void callAttemptResume(
          ctx,
          node.id,
          "seat",
          "claude_id",
          "original",
          "/inert",
          null,
          "model",
          updatedPosture,
        );

        expect(resume).toHaveBeenCalledWith(
          "seat",
          "claude_id",
          "original",
          "/inert",
          "full_bypass",
          "model",
          undefined,
          node.id,
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("restore re-reads custom member policy changes: full_bypass -> floor", () => {
      const db = createTestDb();
      const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const registry = new SessionRegistry(new SqliteSessionRecords(db));
      const rig = rigRepo.createRig("restore-custom-rig");

      const dir = mkdtempSync(join(tmpdir(), "openrig-policy-test-"));
      try {
        const policyPath = join(dir, "member.policy.md");
        writeFileSync(policyPath, `---
source: custom
name: member-policy
surface: flag
launch_posture: full_bypass
policy_schema_version: 1
description: Custom member policy
---
`);

        const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code", permissionPolicy: "member.policy.md" });
        rigRepo.setNodePolicyProvenance(node.id, {
          origin: "custom",
          resolvedTarget: policyPath,
          declaringDir: dir,
          launchPosture: "full_bypass",
        });

        const resume = vi.fn(() => Promise.resolve({ ok: false, code: "offline", message: "stop" }));
        const ctx = {
          restoreSeatFacts: testSeatInventoryFacts(db),
          restoreFiles: { readFile: (p: string) => readFileSync(p, "utf-8") },
          db,
          nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
          rigRepo,
          sessionRegistry: registry,
          sessionRecords: registry.sessionRecords,
          appliedLaunchStore: new SqliteAppliedLaunchObservations(db),
          claudeResume: { canResume: () => true, resume },
          codexResume: { canResume: () => false, resume },
        };

        // Before edit: resolves full_bypass
        const initialPosture = callResolveRestorePosture(ctx, node.id, rig.id);
        expect(initialPosture).toBe("full_bypass");

        // Edit on disk: full_bypass -> floor
        writeFileSync(policyPath, `---
source: custom
name: member-policy
surface: flag
launch_posture: floor
policy_schema_version: 1
description: Custom member policy
---
`);

        // Re-read during restore resolves floor
        const updatedPosture = callResolveRestorePosture(ctx, node.id, rig.id);
        expect(updatedPosture).toBe("floor");

        // attemptResume uses the re-read posture instead of launch DB columns
        void callAttemptResume(
          ctx,
          node.id,
          "seat",
          "claude_id",
          "original",
          "/inert",
          null,
          "model",
          updatedPosture,
        );

        expect(resume).toHaveBeenCalledWith(
          "seat",
          "claude_id",
          "original",
          "/inert",
          "floor",
          "model",
          undefined,
          node.id,
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("restore re-reads rig-level custom policy changes", () => {
      const db = createTestDb();
      const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const registry = new SessionRegistry(new SqliteSessionRecords(db));
      const rig = rigRepo.createRig("restore-rig-policy");

      const dir = mkdtempSync(join(tmpdir(), "openrig-policy-test-"));
      try {
        const policyPath = join(dir, "rig.policy.md");
        writeFileSync(policyPath, `---
source: custom
name: rig-policy
surface: flag
launch_posture: floor
policy_schema_version: 1
description: Custom rig policy
---
`);

        rigRepo.setRigPermissionPolicy(rig.id, "rig.policy.md");
        rigRepo.setRigPolicyProvenance(rig.id, {
          origin: "custom",
          resolvedTarget: policyPath,
          declaringDir: dir,
          launchPosture: "floor",
        });

        // Member without its own policy inherits from rig
        const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code" });

        const resume = vi.fn(() => Promise.resolve({ ok: false, code: "offline", message: "stop" }));
        const ctx = {
          restoreSeatFacts: testSeatInventoryFacts(db),
          restoreFiles: { readFile: (p: string) => readFileSync(p, "utf-8") },
          db,
          nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
          rigRepo,
          sessionRegistry: registry,
          sessionRecords: registry.sessionRecords,
          appliedLaunchStore: new SqliteAppliedLaunchObservations(db),
          claudeResume: { canResume: () => true, resume },
          codexResume: { canResume: () => false, resume },
        };

        // Before edit: resolves floor
        const initialPosture = callResolveRestorePosture(ctx, node.id, rig.id);
        expect(initialPosture).toBe("floor");

        // Edit on disk: floor -> full_bypass
        writeFileSync(policyPath, `---
source: custom
name: rig-policy
surface: flag
launch_posture: full_bypass
policy_schema_version: 1
description: Custom rig policy
---
`);

        // Re-read during restore resolves full_bypass
        const updatedPosture = callResolveRestorePosture(ctx, node.id, rig.id);
        expect(updatedPosture).toBe("full_bypass");

        void callAttemptResume(
          ctx,
          node.id,
          "seat",
          "claude_id",
          "original",
          "/inert",
          null,
          "model",
          updatedPosture,
        );

        expect(resume).toHaveBeenCalledWith(
          "seat",
          "claude_id",
          "original",
          "/inert",
          "full_bypass",
          "model",
          undefined,
          node.id,
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("pod-aware restore startNode preserves re-read member policy: floor -> full_bypass", async () => {
      const db = createTestDb();
      const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const registry = new SessionRegistry(new SqliteSessionRecords(db));
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const rig = rigRepo.createRig("restore-custom-rig");

      const dir = mkdtempSync(join(tmpdir(), "openrig-policy-test-"));
      try {
        const policyPath = join(dir, "member.policy.md");
        writeFileSync(policyPath, `---
source: custom
name: member-policy
surface: flag
launch_posture: floor
policy_schema_version: 1
description: Custom member policy
---
`);

        const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code", permissionPolicy: "member.policy.md" });
        rigRepo.setNodePolicyProvenance(node.id, {
          origin: "custom",
          resolvedTarget: policyPath,
          declaringDir: dir,
          launchPosture: "floor",
        });
        const session = registry.registerSession(node.id, mintSessionName("worker@restore-custom-rig"));

        const ctx = {
          restoreSeatFacts: testSeatInventoryFacts(db),
          restoreFiles: { readFile: (p: string) => readFileSync(p, "utf-8") },
          db,
          rigRepo,
          sessionRegistry: registry,
          sessionRecords: registry.sessionRecords,
          appliedLaunchStore: new SqliteAppliedLaunchObservations(db),
        };

        // Before edit: resolves floor
        expect(callResolveRestorePosture(ctx, node.id, rig.id)).toBe("floor");

        // Edit on disk: floor -> full_bypass
        writeFileSync(policyPath, `---
source: custom
name: member-policy
surface: flag
launch_posture: full_bypass
policy_schema_version: 1
description: Custom member policy
---
`);

        // Re-read during restore resolves full_bypass
        const updatedPosture = callResolveRestorePosture(ctx, node.id, rig.id);
        expect(updatedPosture).toBe("full_bypass");

        // Pod-aware restore calls startNode with binding.launchPosture = updatedPosture
        const launchHarness = vi.fn(() => Promise.resolve({ ok: false as const, error: "offline stop" }));
        const adapter = stubOf<RuntimeAdapter>({
          runtime: "claude-code",
          project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
          deliverStartup: () => Promise.resolve({ delivered: 0, failed: [] }),
          launchHarness,
        });

        const startupOrch = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, registry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps,
          startupContext: new SqliteStartupContextWriter(db),
          sessionRecords: registry.sessionRecords,
          eventBus,
          tmuxAdapter: {} as TmuxAdapter,
        });

        await startupOrch.startNode({
          rigId: rig.id,
          nodeId: node.id,
          sessionId: session.id,
          binding: {
            ...binding(node.id),
            launchPosture: updatedPosture,
          },
          adapter,
          plan: stubOf<ProjectionPlan>({ entries: [] }),
          resolvedStartupFiles: [],
          startupActions: [],
          isRestore: true,
        });

        // startNode's NativePermissionStore.apply() MUST preserve re-read launchPosture instead of replacing with initial launch DB column
        expect(launchHarness).toHaveBeenCalledWith(
          expect.objectContaining({
            launchPosture: "full_bypass",
          }),
          expect.anything(),
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("pod-aware restore startNode preserves re-read member policy: full_bypass -> floor", async () => {
      const db = createTestDb();
      const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const registry = new SessionRegistry(new SqliteSessionRecords(db));
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const rig = rigRepo.createRig("restore-custom-rig");

      const dir = mkdtempSync(join(tmpdir(), "openrig-policy-test-"));
      try {
        const policyPath = join(dir, "member.policy.md");
        writeFileSync(policyPath, `---
source: custom
name: member-policy
surface: flag
launch_posture: full_bypass
policy_schema_version: 1
description: Custom member policy
---
`);

        const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code", permissionPolicy: "member.policy.md" });
        rigRepo.setNodePolicyProvenance(node.id, {
          origin: "custom",
          resolvedTarget: policyPath,
          declaringDir: dir,
          launchPosture: "full_bypass",
        });
        const session = registry.registerSession(node.id, mintSessionName("worker@restore-custom-rig"));

        const ctx = {
          restoreSeatFacts: testSeatInventoryFacts(db),
          restoreFiles: { readFile: (p: string) => readFileSync(p, "utf-8") },
          db,
          rigRepo,
          sessionRegistry: registry,
          sessionRecords: registry.sessionRecords,
          appliedLaunchStore: new SqliteAppliedLaunchObservations(db),
        };

        // Before edit: resolves full_bypass
        expect(callResolveRestorePosture(ctx, node.id, rig.id)).toBe("full_bypass");

        // Edit on disk: full_bypass -> floor
        writeFileSync(policyPath, `---
source: custom
name: member-policy
surface: flag
launch_posture: floor
policy_schema_version: 1
description: Custom member policy
---
`);

        // Re-read during restore resolves floor
        const updatedPosture = callResolveRestorePosture(ctx, node.id, rig.id);
        expect(updatedPosture).toBe("floor");

        // Pod-aware restore calls startNode with binding.launchPosture = updatedPosture
        const launchHarness = vi.fn(() => Promise.resolve({ ok: false as const, error: "offline stop" }));
        const adapter = stubOf<RuntimeAdapter>({
          runtime: "claude-code",
          project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
          deliverStartup: () => Promise.resolve({ delivered: 0, failed: [] }),
          launchHarness,
        });

        const startupOrch = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, registry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps,
          startupContext: new SqliteStartupContextWriter(db),
          sessionRecords: registry.sessionRecords,
          eventBus,
          tmuxAdapter: {} as TmuxAdapter,
        });

        await startupOrch.startNode({
          rigId: rig.id,
          nodeId: node.id,
          sessionId: session.id,
          binding: {
            ...binding(node.id),
            launchPosture: updatedPosture,
          },
          adapter,
          plan: stubOf<ProjectionPlan>({ entries: [] }),
          resolvedStartupFiles: [],
          startupActions: [],
          isRestore: true,
        });

        // startNode's NativePermissionStore.apply() MUST preserve re-read launchPosture
        expect(launchHarness).toHaveBeenCalledWith(
          expect.objectContaining({
            launchPosture: "floor",
          }),
          expect.anything(),
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("pod-aware restore startNode preserves re-read rig-level custom policy changes", async () => {
      const db = createTestDb();
      const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const registry = new SessionRegistry(new SqliteSessionRecords(db));
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const rig = rigRepo.createRig("restore-rig-policy");

      const dir = mkdtempSync(join(tmpdir(), "openrig-policy-test-"));
      try {
        const policyPath = join(dir, "rig.policy.md");
        writeFileSync(policyPath, `---
source: custom
name: rig-policy
surface: flag
launch_posture: floor
policy_schema_version: 1
description: Custom rig policy
---
`);

        rigRepo.setRigPermissionPolicy(rig.id, "rig.policy.md");
        rigRepo.setRigPolicyProvenance(rig.id, {
          origin: "custom",
          resolvedTarget: policyPath,
          declaringDir: dir,
          launchPosture: "floor",
        });

        // Member without its own policy inherits from rig
        const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code" });
        const session = registry.registerSession(node.id, mintSessionName("worker@restore-rig-policy"));

        const ctx = {
          restoreSeatFacts: testSeatInventoryFacts(db),
          restoreFiles: { readFile: (p: string) => readFileSync(p, "utf-8") },
          db,
          rigRepo,
          sessionRegistry: registry,
          sessionRecords: registry.sessionRecords,
          appliedLaunchStore: new SqliteAppliedLaunchObservations(db),
        };

        // Before edit: resolves floor
        expect(callResolveRestorePosture(ctx, node.id, rig.id)).toBe("floor");

        // Edit on disk: floor -> full_bypass
        writeFileSync(policyPath, `---
source: custom
name: rig-policy
surface: flag
launch_posture: full_bypass
policy_schema_version: 1
description: Custom rig policy
---
`);

        // Re-read during restore resolves full_bypass
        const updatedPosture = callResolveRestorePosture(ctx, node.id, rig.id);
        expect(updatedPosture).toBe("full_bypass");

        const launchHarness = vi.fn(() => Promise.resolve({ ok: false as const, error: "offline stop" }));
        const adapter = stubOf<RuntimeAdapter>({
          runtime: "claude-code",
          project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
          deliverStartup: () => Promise.resolve({ delivered: 0, failed: [] }),
          launchHarness,
        });

        const startupOrch = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, registry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps,
          startupContext: new SqliteStartupContextWriter(db),
          sessionRecords: registry.sessionRecords,
          eventBus,
          tmuxAdapter: {} as TmuxAdapter,
        });

        await startupOrch.startNode({
          rigId: rig.id,
          nodeId: node.id,
          sessionId: session.id,
          binding: {
            ...binding(node.id),
            launchPosture: updatedPosture,
          },
          adapter,
          plan: stubOf<ProjectionPlan>({ entries: [] }),
          resolvedStartupFiles: [],
          startupActions: [],
          isRestore: true,
        });

        expect(launchHarness).toHaveBeenCalledWith(
          expect.objectContaining({
            launchPosture: "full_bypass",
          }),
          expect.anything(),
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it("SeatHandoverService passes declarative auto mode to successor launcher", async () => {
    const db = createTestDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const registry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const discoveryRepo = new SqliteDiscoveryRepository(db);

    const rig = rigRepo.createRig("handover-rig");
    rigRepo.setRigPermissionPolicy(rig.id, "builtin:auto");
    rigRepo.setRigPolicyProvenance(rig.id, {
      origin: "builtin",
      resolvedTarget: "policies/builtin/auto.policy.md",
      declaringDir: null,
      launchPosture: "auto",
    });

    const node = rigRepo.addNode(rig.id, mintLogicalId("incumbent-seat"), { runtime: "claude-code", cwd: "/test" });
    registry.registerSession(node.id, mintSessionName("incumbent-seat@handover-rig"));

    const createSuccessor = vi.fn(() => Promise.resolve({
      ok: false as const,
      code: "test_stop",
      step: "create_successor" as const,
      message: "test stop — only asserting call args",
      replacementStarted: false,
    }));

    const handoverService = new SeatHandoverService({ clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, seatCwdFault: (cwd) => getSeatCwdFault(cwd, nodeCwdFs),  nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs,
      ...seatPersistence(db), inventory: inventoryOver(db),
      rigRepo,
      sessionRegistry: registry,
      sessionRecords: new SqliteSessionRecords(db),
      discoveryRepo,
      eventBus,
      successorLauncher: stubOf<NonNullable<ConstructorParameters<typeof SeatHandoverService>[0]["successorLauncher"]>>({ createSuccessor }),
      tmuxAdapter: stubOf<TmuxAdapter>({ capturePaneScreen: vi.fn(() => Promise.resolve("")) }),
    });

    await handoverService.handover({
      seatRef: "incumbent-seat@handover-rig",
      reason: "rotation",
      operator: "test",
      source: "fresh",
    });

    expect(createSuccessor).toHaveBeenCalledWith(
      expect.objectContaining({
        node: expect.objectContaining({
          launchPosture: "auto",
          permissionMode: "auto",
        }) as unknown,
      }),
    );
  });
});

describe("SeatStatusService Provenance Reporting", () => {
  it("reports honest effective permission provenance across cascade levels", () => {
    const db = createTestDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const registry = new SessionRegistry(new SqliteSessionRecords(db));

    const rig = rigRepo.createRig("provenance-rig");
    rigRepo.setRigPermissionPolicy(rig.id, "builtin:auto");
    rigRepo.setRigPolicyProvenance(rig.id, {
      origin: "builtin",
      resolvedTarget: "policies/builtin/auto.policy.md",
      declaringDir: null,
      launchPosture: "auto",
    });

    const memberNode = rigRepo.addNode(rig.id, mintLogicalId("member-seat"), { runtime: "claude-code", permissionPolicy: "builtin:locked" });
    rigRepo.setNodePolicyProvenance(memberNode.id, {
      origin: "builtin",
      resolvedTarget: "policies/builtin/locked.policy.md",
      declaringDir: null,
      launchPosture: "floor",
    });

    const rigNode = rigRepo.addNode(rig.id, mintLogicalId("rig-seat"), { runtime: "claude-code" });
    registry.registerSession(memberNode.id, mintSessionName("member-seat@provenance-rig"));
    registry.registerSession(rigNode.id, mintSessionName("rig-seat@provenance-rig"));

    const statusService = new SeatStatusService({ nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(db), rigRepo, inventory: inventoryOver(db) });

    // Member-level provenance: member's own builtin:locked is NOT outranked by rig
    const memberStatus = statusService.getStatus("member-seat@provenance-rig");
    expect(memberStatus).toMatchObject({
      ok: true,
      status: {
        permissions: {
          selectionState: "inherit",
          effective: {
            effectiveMode: "acceptEdits",
            source: "member_spec",
            launchPosture: "floor",
          },
        },
      },
    });

    // Rig-level provenance: inherits auto from rig
    const rigStatus = statusService.getStatus("rig-seat@provenance-rig");
    expect(rigStatus).toMatchObject({
      ok: true,
      status: {
        permissions: {
          selectionState: "inherit",
          effective: {
            effectiveMode: "auto",
            source: "rig_spec",
            launchPosture: "auto",
            permissionMode: "auto",
          },
        },
      },
    });

    // Explicit override provenance
    const store = new NativePermissionStore(new SqliteNativePermissionRecords(db));
    store.write(rigNode.id, { runtime: "claude-code", mode: "full_bypass" }, "admin", "test");
    const explicitStatus = statusService.getStatus("rig-seat@provenance-rig");
    expect(explicitStatus).toMatchObject({
      ok: true,
      status: {
        permissions: {
          selectionState: "explicit",
          effective: {
            effectiveMode: "full_bypass",
            source: "explicit",
            launchPosture: "full_bypass",
          },
        },
      },
    });
  });

  it("reports fallbackReason for Codex and Pi seats inheriting or declaring builtin:auto", () => {
    const db = createTestDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const registry = new SessionRegistry(new SqliteSessionRecords(db));

    const rig = rigRepo.createRig("fallback-rig");
    rigRepo.setRigPermissionPolicy(rig.id, "builtin:auto");
    rigRepo.setRigPolicyProvenance(rig.id, {
      origin: "builtin",
      resolvedTarget: "policies/builtin/auto.policy.md",
      declaringDir: null,
      launchPosture: "auto",
    });

    const codexNode = rigRepo.addNode(rig.id, mintLogicalId("codex-seat"), { runtime: "codex" });
    const piNode = rigRepo.addNode(rig.id, mintLogicalId("pi-seat"), { runtime: "pi" });
    registry.registerSession(codexNode.id, mintSessionName("codex-seat@fallback-rig"));
    registry.registerSession(piNode.id, mintSessionName("pi-seat@fallback-rig"));

    const statusService = new SeatStatusService({ nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(db), rigRepo, inventory: inventoryOver(db) });

    const codexStatus = statusService.getStatus("codex-seat@fallback-rig");
    expect(codexStatus).toMatchObject({
      ok: true,
      status: {
        permissions: {
          selectionState: "inherit",
          effective: {
            effectiveMode: "floor",
            source: "rig_spec",
            launchPosture: "floor",
            fallbackReason: "Codex has no auto mode and launches at the floor",
          },
        },
      },
    });

    const piStatus = statusService.getStatus("pi-seat@fallback-rig");
    expect(piStatus).toMatchObject({
      ok: true,
      status: {
        permissions: {
          selectionState: "inherit",
          effective: {
            effectiveMode: "floor",
            source: "rig_spec",
            launchPosture: "floor",
            fallbackReason: "Pi has no auto mode and launches at the floor",
          },
        },
      },
    });
  });
});
