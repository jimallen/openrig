// @gate-subprocess-targets: none
import { systemClock } from "../src/adapters/system-clock.js";
import { SqliteStartupContextWriter } from "../src/adapters/sqlite-startup-context.js";
import { composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { describe, it, expect, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { resolveAgentRef, type AgentResolverFsOps } from "../src/domain/agent-resolver.js";
import { resolveNodeConfig } from "../src/domain/profile-resolver.js";
import { planProjection } from "../src/domain/projection-planner.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { RigSpecSchema } from "../src/domain/rigspec-schema.js";
import type { RuntimeAdapter, NodeBinding, ResolvedStartupFile } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { deriveOriented } from "../src/domain/startup-proof.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

function mockTmux(): TmuxAdapter {
  return stubOf<TmuxAdapter>({
    get sendMessage() { return senderAlias(this, "sendText"); },
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    hasSession: vi.fn(() => Promise.resolve(true)),
    createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    listSessions: vi.fn(() => Promise.resolve([])),
    listWindows: vi.fn(() => Promise.resolve([])),
    listPanes: vi.fn(() => Promise.resolve([])),
    get submitInput() { return submitAlias(this); },
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    capturePaneContent: vi.fn(() => Promise.resolve("❯ \n────────────────────\n")),
  });
}

function mockAdapter(fsCheck?: AgentResolverFsOps): RuntimeAdapter {
  return {
    runtime: "claude-code",
    listInstalled: vi.fn(() => Promise.resolve([])),
    project: vi.fn(() => Promise.resolve({ projected: ["skill-a"], skipped: [], failed: [] })),
    deliverStartup: vi.fn((files: ResolvedStartupFile[]) => {
      // Validate paths if fsCheck provided
      const failed: { path: string; error: string }[] = [];
      if (fsCheck) {
        for (const f of files) {
          if (!fsCheck.exists(f.absolutePath)) {
            failed.push({ path: f.path, error: `File not found at absolutePath: ${f.absolutePath}` });
          }
        }
      }
      return Promise.resolve({ delivered: files.length - failed.length, failed });
    }),
    checkReady: vi.fn(() => Promise.resolve({ ready: true })),
    launchHarness: vi.fn(() => Promise.resolve({ ok: true as const })),
  };
}

function mockFs(files: Record<string, string>): AgentResolverFsOps {
  return {
    readFile: (p: string) => { if (p in files) return must(files[p]); throw new Error(`Not found: ${p}`); },
    exists: (p: string) => p in files,
  };
}

describe("AgentSpec startup integration", () => {
  // T12: rig.yaml + agent.yaml resolves, projects, starts, and reaches startup_status: ready
  it.each([undefined, "authenticated", "none"] as const)("full startup lifecycle with proof selection %s: resolve -> project -> start -> ready", async (selection) => {
    const db = createFullTestDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const tmux = mockTmux();
    const sendTextSpy = vi.spyOn(tmux, "sendText");
    // 1. Set up rig spec + agent spec on mock filesystem
    const rigRoot = "/project/rigs/my-rig";
    const rigSpecYaml = RigSpecCodec.serialize({
      version: "0.2", name: "integration-rig",
      pods: [{
        id: "dev", label: "Dev",
        members: [{
          id: "impl", agentRef: "local:agents/impl", profile: "default",
          runtime: "claude-code", cwd: ".",
          startup: {
            files: [{ path: "pods/dev/overlays/impl.md", deliveryHint: "auto", required: true, appliesOn: ["fresh_start", "restore"] }],
            actions: [
              ...(selection ? [{ type: "startup_proof" as const, value: selection, phase: "after_files" as const, appliesOn: ["fresh_start" as const, "restore" as const], idempotent: true }] : []),
              { type: "slash_command" as const, value: "/rename impl", phase: "after_ready" as const, appliesOn: ["fresh_start" as const], idempotent: true },
            ],
          },
        }],
        edges: [],
      }],
      edges: [],
    });

    const agentYaml = `name: impl\nversion: "1.0.0"\nstartup:\n  files:\n    - path: startup/base.md\n      orientation: role\n      delivery_hint: auto\nresources:\n  skills:\n    - id: skill-a\n      path: skills/a\nprofiles:\n  default:\n    uses:\n      skills: [skill-a]`;

    const fs = mockFs({
      [`${rigRoot}/agents/impl/agent.yaml`]: agentYaml,
      [`${rigRoot}/pods/dev/overlays/impl.md`]: "# Impl overlay",
      [`${rigRoot}/agents/impl/startup/base.md`]: "# Base startup",
    });
    const adapter = mockAdapter(fs);

    // 2. Parse rig spec
    const rawRig = RigSpecCodec.parse(rigSpecYaml);
    const rigSpec = RigSpecSchema.normalize(rawRig as Record<string, unknown>);
    const member = must(must(rigSpec.pods[0]).members[0]);

    // 3. Resolve agent ref
    const resolveResult = resolveAgentRef(member.agentRef, rigRoot, fs);
    expect(resolveResult.ok).toBe(true);
    if (!resolveResult.ok) return;

    // 4. Resolve node config (profile + precedence)
    const configResult = resolveNodeConfig({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO,
      homedir: fixedHostEnvironment().homeDir(), catalogGitReads: NODE_CATALOG_GIT_READS, pluginHome: "/fixture/home/.openrig", env: {}, catalogTreeReads: NODE_CATALOG_TREE_READS,
      baseSpec: resolveResult.resolved,
      importedSpecs: resolveResult.imports,
      collisions: resolveResult.collisions,
      profileName: member.profile,
      member,
      pod: must(rigSpec.pods[0]),
      rig: rigSpec,
    });
    expect(configResult.ok).toBe(true);
    if (!configResult.ok) return;

    // 5. Plan projection
    const planResult = planProjection({ host: fixedHostEnvironment(),
      config: configResult.config,
      collisions: resolveResult.collisions,
      fsOps: { readFile: (p) => fs.readFile(p), exists: (p) => fs.exists(p) },
    });
    expect(planResult.ok).toBe(true);
    if (!planResult.ok) return;

    // 6. Create rig + node + session (simulating NodeLauncher)
    const rig = rigRepo.createRig("integration-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("impl"), { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("r01-impl"));
    forceSessionStatus(sessionRegistry, session.id, "running");

    // 7. Build startup input
    const binding: NodeBinding = {
      id: "b1", nodeId: node.id, tmuxSession: mintSessionName("r01-impl"),
      tmuxWindow: null, tmuxPane: null,
      updatedAt: timeTextOf(""), cwd: ".",
    };

    // Build resolved startup files with correct owner roots per source
    // Agent base startup files resolve under agent root, member overlay files under rig root
    const agentRoot = resolveResult.resolved.sourcePath;
    const resolvedFiles: ResolvedStartupFile[] = configResult.config.startup.files.map((f) => {
      // Determine owner root: agent startup paths resolve under agent, rig/pod/member under rig
      const isAgentFile = f.path.startsWith("startup/");
      const ownerRoot = isAgentFile ? agentRoot : rigRoot;
      return {
        ...f,
        absolutePath: `${ownerRoot}/${f.path}`,
        ownerRoot,
      };
    });

    // 8. Run startup orchestrator
    const orchestrator = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux });
    const startupResult = await orchestrator.startNode({
      rigId: rig.id,
      nodeId: node.id,
      sessionId: session.id,
      binding,
      adapter,
      plan: planResult.plan,
      resolvedStartupFiles: resolvedFiles,
      startupActions: configResult.config.startup.actions,
      isRestore: false,
    });

    // 9. Verify: startup_status = ready
    expect(startupResult.ok).toBe(true);
    expect(startupResult.startupStatus).toBe("ready");

    const sessionRow = db.prepare("SELECT startup_status, startup_completed_at FROM sessions WHERE id = ?").get(session.id) as { startup_status: string; startup_completed_at: string | null };
    expect(sessionRow.startup_status).toBe("ready");
    expect(sessionRow.startup_completed_at).not.toBeNull();

    // Verify events
    const events = db.prepare("SELECT type FROM events ORDER BY seq").all() as { type: string }[];
    const types = events.map((e) => e.type);
    expect(types).toContain("node.startup_pending");
    expect(types).toContain("node.startup_ready");
    expect(deriveOriented(new SqliteRigEventLog(db), node.id)).toBe(selection === "authenticated" ? "missing" : "n-a");
    const stored = db.prepare("SELECT startup_actions_json FROM node_startup_context WHERE node_id=?").get(node.id) as { startup_actions_json: string };
    expect(JSON.parse(stored.startup_actions_json)).toEqual(configResult.config.startup.actions);
    const storedFiles = db.prepare("SELECT resolved_files_json FROM node_startup_context WHERE node_id=?").get(node.id) as { resolved_files_json: string };
    expect((JSON.parse(storedFiles.resolved_files_json) as ResolvedStartupFile[]).filter((file) => file.orientation === "role")).toMatchObject([{ path: "startup/base.md", ownerRoot: `${rigRoot}/agents/impl`, orientation: "role" }]);
    const sent = sendTextSpy.mock.calls.map(call => call[1]);
    expect(sent).toContain("/rename impl");
    expect(sent.filter(text => text.includes("startup-proof submit"))).toHaveLength(selection === "authenticated" ? 1 : 0);
    expect(sent).not.toContain("none");
    expect(sent).not.toContain("authenticated");

    db.close();
  });

  it("builtin-style shared import projects openrig-user under the shipped unqualified skill id", () => {
    const rigRoot = "/project/rigs/my-rig";
    const rigSpecYaml = RigSpecCodec.serialize({
      version: "0.2", name: "integration-rig",
      pods: [{
        id: "dev", label: "Dev",
        members: [{
          id: "impl", agentRef: "local:agents/impl", profile: "default",
          runtime: "claude-code", cwd: ".",
        }],
        edges: [],
      }],
      edges: [],
    });

    const fs = mockFs({
      [`${rigRoot}/agents/impl/agent.yaml`]: `
name: impl
version: "1.0.0"
imports:
  - ref: local:../shared
resources:
  skills: []
profiles:
  default:
    uses:
      skills: [openrig-user]
      guidance: []
      subagents: []
      runtime_resources: []
`.trim(),
      [`${rigRoot}/agents/shared/agent.yaml`]: `
name: shared
version: "1.0.0"
resources:
  skills:
    - id: openrig-user
      path: skills/openrig-user
profiles: {}
`.trim(),
      [`${rigRoot}/agents/shared/skills/openrig-user/SKILL.md`]: "---\nname: openrig-user\n---\n# OpenRig User\n",
    });

    const rawRig = RigSpecCodec.parse(rigSpecYaml);
    const rigSpec = RigSpecSchema.normalize(rawRig as Record<string, unknown>);
    const member = must(must(rigSpec.pods[0]).members[0]);

    const resolveResult = resolveAgentRef(member.agentRef, rigRoot, fs);
    expect(resolveResult.ok).toBe(true);
    if (!resolveResult.ok) return;

    const configResult = resolveNodeConfig({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO,
      homedir: fixedHostEnvironment().homeDir(), catalogGitReads: NODE_CATALOG_GIT_READS, pluginHome: "/fixture/home/.openrig", env: {}, catalogTreeReads: NODE_CATALOG_TREE_READS,
      baseSpec: resolveResult.resolved,
      importedSpecs: resolveResult.imports,
      collisions: resolveResult.collisions,
      profileName: member.profile,
      member,
      pod: must(rigSpec.pods[0]),
      rig: rigSpec,
      specRoot: rigRoot,
    });
    expect(configResult.ok).toBe(true);
    if (!configResult.ok) return;

    const planResult = planProjection({ host: fixedHostEnvironment(),
      config: configResult.config,
      collisions: resolveResult.collisions,
      fsOps: { readFile: (p) => fs.readFile(p), exists: (p) => fs.exists(p) },
    });
    expect(planResult.ok).toBe(true);
    if (!planResult.ok) return;

    const projectedSkill = planResult.plan.entries.find((entry) => entry.category === "skill");
    expect(projectedSkill).toBeDefined();
    expect(must(projectedSkill).effectiveId).toBe("openrig-user");
    expect(must(projectedSkill).sourceSpec).toBe("shared");
    expect(must(projectedSkill).sourcePath).toBe(`${rigRoot}/agents/shared`);
    expect(must(projectedSkill).absolutePath).toBe(`${rigRoot}/agents/shared/skills/openrig-user`);
  });
});
