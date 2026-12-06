import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { SqliteStartupContextWriter } from "../src/adapters/sqlite-startup-context.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
// Tier 1 proof for the Agent Starter v1 vertical M2 — instantiator
// integration. M1 shipped the schema + resolver scaffolding; M2 wires
// the resolver into `launchExistingAgentMember`, prepending the resolved
// starter artifacts as a STARTER layer ahead of the per-agent /
// per-pod startup files.
//
// Key invariants:
// - Resolver invoked when `member.starterRef` is set.
// - STARTER layer prepended in `resolvedStartupFiles` (not a separate
//   orchestrator branch).
// - Resolver THROW (any cause: missing entry, malformed YAML, failed
//   credential scan) aborts the launch BEFORE `startNode` runs — no
//   adapter `deliverStartup` is called and no STARTER layer lands
//   downstream. Load-bearing credential-safety contract.
// - Composition with `session_source.mode: "rebuild"` works
//   independently (both apply on fresh_start; per slice schema).

import { senderAlias } from "./helpers/sender-alias.js";
import { specSourceTrustOf } from "../src/domain/recorded-spec-source-judge.js";
import { nodeGuardedReadOps, nodeSpecSourceFiles } from "../src/adapters/node-guarded-file-reader.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { SqliteNodeLauncherStorage } from "../src/adapters/sqlite-node-launcher-storage.js";
import { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import { podRigInstantiatorOverSqlite } from "./helpers/pod-instantiator.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import type { GuardedRigSpecFsOps } from "../src/domain/agent-resolver.js";
import type { RuntimeAdapter, ResolvedStartupFile } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { RigSpec } from "../src/domain/types.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";
import { lexicalAgentFs } from "./helpers/lexical-agent-fs.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { fixedHostEnvironment, testSharedDocsRigsRoot } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { stubOf } from "./helpers/tmux-stub.js";

function mockTmux(): TmuxAdapter {
  return stubOf<TmuxAdapter>({
    createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    get sendMessage() { return senderAlias(this, "sendText"); },
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    hasSession: vi.fn(() => Promise.resolve(true)),
    listSessions: vi.fn(() => Promise.resolve([])),
    listWindows: vi.fn(() => Promise.resolve([])),
    listPanes: vi.fn(() => Promise.resolve([])),
    get sendKeystrokes() { return senderAlias(this, "sendKeys"); },
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
  });
}

function mockAdapter(runtime = "claude-code"): RuntimeAdapter {
  return {
    runtime,
    listInstalled: vi.fn(() => Promise.resolve([])),
    project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
    deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
    checkReady: vi.fn(() => Promise.resolve({ ready: true })),
    launchHarness: vi.fn(() => Promise.resolve({ ok: true as const })),
  };
}

function mockFs(files: Record<string, string>): GuardedRigSpecFsOps {
  return lexicalAgentFs({
    readFile: (p: string) => { if (p in files) return files[p]!; throw new Error(`Not found: ${p}`); },
    exists: (p: string) => p in files,
  });
}

const RIG_ROOT = existingRigRoot("test-rig");

function agentYaml(name: string): string {
  return `name: ${name}\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []`;
}

function specWithStarterRef(): RigSpec {
  return {
    version: "0.2",
    name: "test-rig",
    pods: [{
      id: "dev",
      label: "Dev",
      members: [{
        id: "impl",
        agentRef: "local:agents/impl",
        profile: "default",
        runtime: "claude-code",
        cwd: ".",
        starterRef: { name: "fixture-starter" },
      }],
      edges: [],
    }],
    edges: [],
  };
}

const CLEAN_STARTER = `draft: false
starter_id: fixture-starter
runtime: claude-code
manifest_id: openrig-builder-base
manifest_version: "0.2"
session_source:
  mode: fork
  ref:
    kind: native_id
    value: "fixture-native-id"
captured_at: 2026-05-01T00:00:00Z
captured_by: fixture
ready_check_evidence: ../evidence/fixture.md
status: captured
state: 2-named
`;

const MALICIOUS_STARTER = `draft: false
starter_id: fixture-mal
runtime: claude-code
manifest_id: openrig-builder-base
manifest_version: "0.2"
session_source:
  mode: fork
  ref:
    kind: native_id
    value: "x"
captured_at: 2026-05-01T00:00:00Z
captured_by: fixture
ready_check_evidence: ../evidence/fixture.md
status: captured
state: 2-named
api_key: example-not-real
`;

function setupWithStarter(opts: {
  starterContent?: string | null;        // null → registry directory empty
  starterFilename?: string;              // default: fixture-starter.yaml
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "starter-instantiator-"));
  const registryRoot = path.join(tmpDir, "registry");
  fs.mkdirSync(registryRoot, { recursive: true });

  if (opts.starterContent) {
    const filename = opts.starterFilename ?? "fixture-starter.yaml";
    fs.writeFileSync(path.join(registryRoot, filename), opts.starterContent);
  }

  // Tell the resolver to use this fixture directory via the documented
  // env-var lookup branch.
  process.env.OPENRIG_AGENT_STARTER_ROOT = registryRoot;

  const db = createFullTestDb();
  const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
  const podRepo = new SqlitePodRepository(db);
  const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
  const eventBus = new EventBus(new SqliteRigEventLog(db));
  const tmux = mockTmux();
  const nodeLauncher = new NodeLauncher({ cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles,  seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db, sessionRegistry), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, storage: new SqliteNodeLauncherStorage(db), rigRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux });
  const startupOrch = new StartupOrchestrator({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux });
  const adapter = mockAdapter("claude-code");
  const codexAdapter = mockAdapter("codex");
  const fsOps = mockFs({ [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl") });

  const inst = podRigInstantiatorOverSqlite(withSeatEffortReads({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, env: process.env, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { io: NODE_PATH_JUDGE_IO }, testSharedDocsRigsRoot),
    db, inventory: inventoryOver(db), composedRigRepo, podRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher,
    startupOrchestrator: startupOrch,
    fsOps,
    adapters: { "claude-code": adapter, "codex": codexAdapter, "terminal": mockAdapter("terminal") },
    tmuxAdapter: tmux,
  }));

  const cleanup = () => {
    delete process.env.OPENRIG_AGENT_STARTER_ROOT;
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  return { db, rigRepo, sessionRegistry, eventBus, inst, adapter, codexAdapter, tmux, registryRoot, cleanup };
}

describe("Agent Starter v1 vertical — instantiator integration (M2)", () => {
  it("invokes resolver and prepends STARTER layer when member.starterRef is set", async () => {
    const ctx = setupWithStarter({ starterContent: CLEAN_STARTER });
    try {
      const yaml = RigSpecCodec.serialize(specWithStarterRef());
      const result = await ctx.inst.instantiate(yaml, RIG_ROOT);
      expect(result.ok).toBe(true);

      // adapter.deliverStartup should have been called; the first arg is the
      // ResolvedStartupFile[] that includes the STARTER layer at the front.
      const deliverStartupSpy = Reflect.get(ctx.adapter, "deliverStartup") as ReturnType<typeof vi.fn>;
      expect(deliverStartupSpy).toHaveBeenCalled();
      const filesArg = deliverStartupSpy.mock.calls[0]![0] as ResolvedStartupFile[];

      // STARTER layer prepended: the first ResolvedStartupFile must come from
      // the registryRoot we set up.
      expect(filesArg.length).toBeGreaterThan(0);
      expect(filesArg[0]!.ownerRoot).toBe(ctx.registryRoot);
      expect(filesArg[0]!.path).toBe("fixture-starter.yaml");
      expect(filesArg[0]!.appliesOn).toEqual(["fresh_start"]);
    } finally {
      ctx.cleanup();
    }
  });

  it("aborts launch when resolver throws — adapter.deliverStartup NOT called", async () => {
    // Malicious starter (api_key field) → resolver throws
    // AgentStarterCredentialScanFailedError → instantiator returns failed
    // before adapter.deliverStartup runs. Load-bearing credential-safety
    // contract.
    const ctx = setupWithStarter({ starterContent: MALICIOUS_STARTER });
    try {
      const yaml = RigSpecCodec.serialize(specWithStarterRef());
      const result = await ctx.inst.instantiate(yaml, RIG_ROOT);

      // Some node failed (the impl member) — instantiator may still report
      // ok=true with a failed node entry, depending on partial-failure
      // policy. The load-bearing assertion is: deliverStartup was NEVER
      // called for this node, AND the node's status is "failed".
      const deliverStartupSpy = Reflect.get(ctx.adapter, "deliverStartup") as ReturnType<typeof vi.fn>;
      expect(deliverStartupSpy).not.toHaveBeenCalled();

      if (result.ok) {
        const node = result.result.nodes.find((n) => n.logicalId === "dev.impl");
        expect(node?.status).toBe("failed");
        expect(node?.error).toContain("Agent Starter resolver failed");
      } else {
        // result.ok=false is also acceptable closure
        expect(result.ok).toBe(false);
      }
    } finally {
      ctx.cleanup();
    }
  });

  it("aborts launch when starter registry entry is missing (resolver throws)", async () => {
    // No registry file → resolver throws "no registry entry found".
    const ctx = setupWithStarter({ starterContent: null });
    try {
      const yaml = RigSpecCodec.serialize(specWithStarterRef());
      const result = await ctx.inst.instantiate(yaml, RIG_ROOT);

      const deliverStartupSpy = Reflect.get(ctx.adapter, "deliverStartup") as ReturnType<typeof vi.fn>;
      expect(deliverStartupSpy).not.toHaveBeenCalled();

      if (result.ok) {
        const node = result.result.nodes.find((n) => n.logicalId === "dev.impl");
        expect(node?.status).toBe("failed");
        expect(node?.error).toContain("Agent Starter resolver failed");
      }
    } finally {
      ctx.cleanup();
    }
  });

  it("does NOT invoke resolver when member.starterRef is absent (no STARTER layer)", async () => {
    const ctx = setupWithStarter({ starterContent: CLEAN_STARTER });
    try {
      // Spec without starterRef on the member.
      const spec: RigSpec = {
        version: "0.2",
        name: "no-starter-rig",
        pods: [{
          id: "dev",
          label: "Dev",
          members: [{
            id: "impl",
            agentRef: "local:agents/impl",
            profile: "default",
            runtime: "claude-code",
            cwd: ".",
          }],
          edges: [],
        }],
        edges: [],
      };
      const yaml = RigSpecCodec.serialize(spec);
      const result = await ctx.inst.instantiate(yaml, RIG_ROOT);
      expect(result.ok).toBe(true);

      const deliverStartupSpy = Reflect.get(ctx.adapter, "deliverStartup") as ReturnType<typeof vi.fn>;
      expect(deliverStartupSpy).toHaveBeenCalled();
      const filesArg = deliverStartupSpy.mock.calls[0]![0] as ResolvedStartupFile[];

      // No file from the registryRoot should appear in the chain.
      const fromRegistry = filesArg.find((f) => f.ownerRoot === ctx.registryRoot);
      expect(fromRegistry).toBeUndefined();
    } finally {
      ctx.cleanup();
    }
  });

  // M2 R2 — Patch row M2-R2-4 — continuityOutcome stays at the
  // fresh-launch default when starter is the only continuity source.
  // Per startup-orchestrator.ts:114, continuityOutcome is derived from
  // `input.resumeToken` / `input.forkSource` / `input.rebuildArtifacts`
  // (initialized as "fresh" when none are present). A starter-only
  // member must not set any of these, so continuityOutcome stays at
  // "fresh" — proving STARTER is purely an additive guidance layer and
  // does NOT masquerade as a continuity surface.
  it("M2-R2-4: continuityOutcome stays 'fresh' when starter is the only continuity source", async () => {
    const ctx = setupWithStarter({ starterContent: CLEAN_STARTER });
    const startNodeSpy = vi.spyOn(
      ctx.inst["deps"].startupOrchestrator,
      "startNode",
    );
    try {
      const yaml = RigSpecCodec.serialize(specWithStarterRef());
      const result = await ctx.inst.instantiate(yaml, RIG_ROOT);
      expect(result.ok).toBe(true);

      // Assert the startup-orchestrator was called with no continuity
      // surfaces — these are exactly the inputs that would change
      // continuityOutcome away from "fresh" per the orchestrator's
      // initial-value branch.
      expect(startNodeSpy).toHaveBeenCalled();
      const startNodeInput = startNodeSpy.mock.calls[0]![0];
      expect(startNodeInput.resumeToken).toBeUndefined();
      expect(startNodeInput.forkSource).toBeUndefined();
      const rebuildArr = startNodeInput.rebuildArtifacts ?? [];
      expect(rebuildArr.length).toBe(0);

      // Belt-and-suspenders: assert the resolved promise carries
      // continuityOutcome === "fresh" (the orchestrator surfaces it on
      // success).
      const startNodeResult = await startNodeSpy.mock.results[0]!.value as
        | { ok: true; continuityOutcome: string }
        | { ok: false };
      expect(startNodeResult.ok).toBe(true);
      if (startNodeResult.ok) {
        expect(startNodeResult.continuityOutcome).toBe("fresh");
      }
    } finally {
      ctx.cleanup();
    }
  });

  // M2 R2 — Patch row M2-R2-4 — STARTER layer carries through SQLite
  // roundtrip via `node_startup_context.resolved_files_json`. The
  // startup-orchestrator persists the consumed `input.resolvedStartupFiles`
  // verbatim at startup-orchestrator.ts:293-301; on restore replay the
  // STARTER layer must come back intact (its absence here would imply
  // the layer was held only in transient memory and would silently
  // vanish across daemon restart).
  it("M2-R2-4: STARTER layer survives node_startup_context.resolved_files_json roundtrip", async () => {
    const ctx = setupWithStarter({ starterContent: CLEAN_STARTER });
    try {
      const yaml = RigSpecCodec.serialize(specWithStarterRef());
      const result = await ctx.inst.instantiate(yaml, RIG_ROOT);
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const node = result.result.nodes.find((n) => n.logicalId === "dev.impl");
      expect(node).toBeDefined();
      // The instantiator's NodeOutcome carries logicalId only; resolve the
      // DB nodeId via the rig record (logicalId is the qualifiedId stored
      // on the node row).
      const rig = ctx.rigRepo.getRig(result.result.rigId);
      expect(rig).not.toBeNull();
      const dbNode = rig!.nodes.find((n) => n.logicalId === "dev.impl");
      expect(dbNode, "expected dev.impl node row in rig").toBeDefined();
      const nodeId = dbNode!.id;

      const row = ctx.db
        .prepare("SELECT resolved_files_json FROM node_startup_context WHERE node_id = ?")
        .get(nodeId) as { resolved_files_json: string } | undefined;

      expect(row, "expected node_startup_context row to exist after launch").toBeDefined();
      const persisted = JSON.parse(row!.resolved_files_json) as Array<{
        path: string;
        ownerRoot: string;
        appliesOn: string[];
        deliveryHint: string;
      }>;
      expect(Array.isArray(persisted)).toBe(true);
      expect(persisted.length).toBeGreaterThan(0);
      // STARTER layer must be at index 0 (resolver result, ownerRoot =
      // registryRoot, appliesOn = ["fresh_start"], deliveryHint =
      // "guidance_merge"). Survival across the JSON roundtrip is the proof.
      expect(persisted[0]!.ownerRoot).toBe(ctx.registryRoot);
      expect(persisted[0]!.path).toBe("fixture-starter.yaml");
      expect(persisted[0]!.appliesOn).toEqual(["fresh_start"]);
      expect(persisted[0]!.deliveryHint).toBe("guidance_merge");
    } finally {
      ctx.cleanup();
    }
  });

  it("composition: starterRef + sessionSource.mode='rebuild' both fire on fresh_start", async () => {
    // Create a real artifact file that the rebuild resolver can find.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "starter-rebuild-"));
    const rebuildArtifactPath = path.join(tmpDir, "rebuild-artifact.md");
    fs.writeFileSync(rebuildArtifactPath, "rebuild context fixture");

    const ctx = setupWithStarter({ starterContent: CLEAN_STARTER });
    try {
      const spec: RigSpec = {
        version: "0.2",
        name: "compose-rig",
        pods: [{
          id: "dev",
          label: "Dev",
          members: [{
            id: "impl",
            agentRef: "local:agents/impl",
            profile: "default",
            runtime: "claude-code",
            cwd: ".",
            starterRef: { name: "fixture-starter" },
            sessionSource: {
              mode: "rebuild",
              ref: { kind: "artifact_set", value: [rebuildArtifactPath] },
            },
          }],
          edges: [],
        }],
        edges: [],
      };
      const yaml = RigSpecCodec.serialize(spec);
      const result = await ctx.inst.instantiate(yaml, RIG_ROOT);
      expect(result.ok).toBe(true);

      // Adapter.deliverStartup receives the STARTER layer prepended.
      // The rebuild artifacts are passed via a separate `rebuildArtifacts`
      // kwarg to startNode (not via resolvedStartupFiles), so they don't
      // appear in deliverStartup's files arg — but the launch should
      // still succeed.
      const deliverStartupSpy = Reflect.get(ctx.adapter, "deliverStartup") as ReturnType<typeof vi.fn>;
      expect(deliverStartupSpy).toHaveBeenCalled();
      const filesArg = deliverStartupSpy.mock.calls[0]![0] as ResolvedStartupFile[];
      // STARTER layer is at the front
      expect(filesArg[0]!.ownerRoot).toBe(ctx.registryRoot);
    } finally {
      ctx.cleanup();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
