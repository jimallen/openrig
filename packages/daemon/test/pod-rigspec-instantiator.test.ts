import { systemClock } from "../src/adapters/system-clock.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { composeNodeLauncher, composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { SqliteStartupContextWriter } from "../src/adapters/sqlite-startup-context.js";
import { bindSqliteConnection } from "../src/adapters/sqlite-connection-identity.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { bootstrapOrchestratorDeps } from "./helpers/bootstrap-orchestrator-deps.js";
import { SqliteBundleInstallFacts } from "../src/adapters/sqlite-bundle-install-facts.js";
import { SqliteRunningNameFacts } from "../src/adapters/sqlite-running-name-facts.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqliteRuntimeVerifications } from "../src/adapters/sqlite-runtime-verifications.js";
import { RuntimeVerifier } from "../src/domain/runtime-verifier.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { getDaemonVersion } from "../src/adapters/node-daemon-version.js";
import { specSourceTrustOf } from "../src/domain/recorded-spec-source-judge.js";
import { nodeGuardedReadOps, nodeSpecSourceFiles } from "../src/adapters/node-guarded-file-reader.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { createFullTestDb } from "./helpers/test-app.js";
import { FIXTURE_SPEC_SOURCE_TRUST } from "./helpers/spec-source-trust.js";
import { migrate } from "../src/db/migrate.js";
import { workspacePrimitiveSchema } from "../src/db/migrations/038_workspace_primitive.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { reconcileSkillLoadout } from "../src/domain/skill/skill-catalog.js";
import { PodRigInstantiator, podRigInstantiatorOverSqlite } from "./helpers/pod-instantiator.js";
import { BootstrapOrchestrator } from "../src/domain/bootstrap-orchestrator.js";
import { ServiceOrchestrator } from "../src/domain/service-orchestrator.js";
import { ComposeServicesAdapter } from "../src/adapters/compose-services-adapter.js";
import { ContinuityPolicyMaterializer } from "../src/domain/continuity-policy-materializer.js";
import { parseWatchdogSpec } from "../src/domain/watchdog-policy-engine.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { normalizePiSkills } from "../src/domain/provider/pi/pi-skills.js";
import type { GuardedRigSpecFsOps } from "../src/domain/agent-resolver.js";
import type { HarnessLaunchResult, RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { SessionProbe, TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import type { RigSpec } from "../src/domain/rigspec-types.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";
import { lexicalAgentFs } from "./helpers/lexical-agent-fs.js";
import { expectCode } from "./helpers/expect-code.js";
import { UNJUDGED_CATALOG_ROOT } from "./helpers/catalog-root-trust.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { NODE_CATALOG_TREE_READS, NODE_PROJECTION_FILE_OPS } from "../src/adapters/skill-catalog-tree-reads.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { fixedHostEnvironment, testSharedDocsRigsRoot, launchHostOf } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { createNodePreflightExec } from "../src/adapters/node-preflight-exec.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { nodeRuntimeProbeExec } from "../src/adapters/node-runtime-probe-failure.js";
import { nodeBootstrapSpecFile } from "../src/adapters/node-bootstrap-spec-file.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

/** What the instantiator hands its skill reconciler (its constructor dependency), so a mock records typed calls. */
type SkillReconcileInput = Parameters<NonNullable<ConstructorParameters<typeof PodRigInstantiator>[0]["skillReconciler"]>>[0];

function mockTmuxMocks() {
  return {
    createSession: vi.fn<TmuxAdapter["createSession"]>(() => Promise.resolve({ ok: true as const })),
    killSession: vi.fn<TmuxAdapter["killSession"]>(() => Promise.resolve({ ok: true as const })),
    sendText: vi.fn<TmuxAdapter["sendText"]>(() => Promise.resolve({ ok: true as const })),
    hasSession: vi.fn<TmuxAdapter["hasSession"]>(() => Promise.resolve(true)),
    listSessions: vi.fn<TmuxAdapter["listSessions"]>(() => Promise.resolve([])),
    listWindows: vi.fn<TmuxAdapter["listWindows"]>(() => Promise.resolve([])),
    listPanes: vi.fn<TmuxAdapter["listPanes"]>(() => Promise.resolve([])),
    sendKeys: vi.fn<TmuxAdapter["sendKeys"]>(() => Promise.resolve({ ok: true as const })),
  };
}

function mockTmux(mocks = mockTmuxMocks()): TmuxAdapter {
  return stubOf<TmuxAdapter>({
    ...mocks,
    get sendMessage() { return senderAlias(this, "sendText"); },
    get submitInput() { return submitAlias(this); },
  });
}

function mockAdapter(runtime = "claude-code") {
  return {
    runtime,
    listInstalled: vi.fn<RuntimeAdapter["listInstalled"]>(() => Promise.resolve([])),
    project: vi.fn<RuntimeAdapter["project"]>(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
    deliverStartup: vi.fn<RuntimeAdapter["deliverStartup"]>(() => Promise.resolve({ delivered: 0, failed: [] })),
    checkReady: vi.fn<RuntimeAdapter["checkReady"]>(() => Promise.resolve({ ready: true })),
    launchHarness: vi.fn<RuntimeAdapter["launchHarness"]>((): Promise<HarnessLaunchResult> => Promise.resolve({ ok: true })),
  };
}

function mockFs(files: Record<string, string>): GuardedRigSpecFsOps {
  return lexicalAgentFs({
    readFile: (p: string) => { if (p in files) return must(files[p]); throw new Error(`Not found: ${p}`); },
    exists: (p: string) => p in files,
  });
}

const RIG_ROOT = existingRigRoot("my-rig");

function agentYaml(name: string): string {
  return `name: ${name}\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []`;
}

function makeRigSpec(overrides?: Partial<RigSpec>): RigSpec {
  return {
    version: "0.2", name: "test-rig",
    pods: [{ id: "dev", label: "Dev", members: [{ id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "." }], edges: [] }],
    edges: [],
    ...overrides,
  };
}

describe("PodRigInstantiator", () => {
  function setup(
    fsFiles?: Record<string, string>,
    extraAdapters?: Record<string, RuntimeAdapter>,
    topologyRootResolver?: () => string,
    onboardingEnabledResolver?: () => boolean,
    continuityPolicyMaterializer?: Pick<ContinuityPolicyMaterializer, "arm">,
    extraDeps?: Partial<Omit<ConstructorParameters<typeof PodRigInstantiator>[0], "seatEffortReads" | "runningNameFacts" | "nodeLauncher">>,
  ) {
    const db = createFullTestDb();
    const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
    const podRepo = new SqlitePodRepository(db);
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const tmuxMocks = mockTmuxMocks();
    const tmux = mockTmux(tmuxMocks);
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    const startupOrch = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux });
    const adapter = mockAdapter();
    const codexAdapter = mockAdapter("codex");
    const files = fsFiles ?? { [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl") };
    const fsOps = mockFs(files);

    const instDeps: Omit<Parameters<typeof podRigInstantiatorOverSqlite>[0], "seatEffortReads"> = {
      env: process.env,
      host: fixedHostEnvironment(),
      specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { io: NODE_PATH_JUDGE_IO }, testSharedDocsRigsRoot),
      db, inventory: inventoryOver(db), composedRigRepo, podRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher, startupOrchestrator: startupOrch,
      fsOps, adapters: { "claude-code": adapter, "codex": codexAdapter, "terminal": mockAdapter("terminal"), ...(extraAdapters ?? {}) },
      tmuxAdapter: tmux,
      catalogPathJudgeIo: NODE_PATH_JUDGE_IO, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS,
      ...(topologyRootResolver ? { topologyRootResolver } : {}),
      ...(onboardingEnabledResolver ? { onboardingEnabledResolver } : {}),
      ...(continuityPolicyMaterializer ? { continuityPolicyMaterializer: stubOf<ContinuityPolicyMaterializer>(continuityPolicyMaterializer) } : {}),
      ...(extraDeps ?? {}),
    };
    if (extraDeps?.projectionManifest) bindSqliteConnection(extraDeps.projectionManifest, db);
    const seatEffortReads = new SqliteSeatReader(db);
    const inst = podRigInstantiatorOverSqlite(withSeatEffortReads(instDeps, seatEffortReads));

    return { db, composedRigRepo, rigRepo, podRepo, sessionRegistry, eventBus, inst, adapter, codexAdapter, tmux, tmuxMocks, seatEffortReads };
  }

  it("consults the injected manifest for a divergent projected skill", async () => {
    const target = `${RIG_ROOT}/.claude/skills/a/SKILL.md`;
    const files = {
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: `name: impl
version: "1.0.0"
resources:
  skills:
    - id: a
      path: skills/a
profiles:
  default:
    uses:
      skills: [a]`,
      [`${RIG_ROOT}/agents/impl/skills/a`]: "new source",
      [target]: "operator content",
    };
    const lastHash = vi.fn(() => "different-hash");
    const projectionManifest = { lastHash, record: () => { return; }, get: () => null, forget: () => { return; }, isReadable: () => true };
    const { db, inst } = setup(files, undefined, undefined, undefined, undefined, { projectionManifest });
    try {
      const result = await inst.instantiate(RigSpecCodec.serialize(makeRigSpec()), RIG_ROOT);
      expect(result.ok).toBe(true);
      expect(lastHash).toHaveBeenCalledWith(target);
    } finally { db.close(); }
  });

  // T1: valid rig instantiates pods + nodes + edges
  it("instantiates pods + nodes correctly", async () => {
    const { db, inst } = setup();
    const yaml = RigSpecCodec.serialize(makeRigSpec());
    const result = await inst.instantiate(yaml, RIG_ROOT);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.rigId).toBeDefined();
      expect(result.result.nodes).toHaveLength(1);
    }
    db.close();
  });

  it("refuses a project rig on every path that does not project it, creating no rig", async () => {
    const { db, rigRepo, inst } = setup();
    const yaml = RigSpecCodec.serialize(makeRigSpec()).replace("name: test-rig", "name: test-rig\nproject_rig: true");
    const message = "test-rig is a project rig: launch it with rig up <spec> --cwd <project folder>.";
    const instantiated = await inst.instantiate(yaml, RIG_ROOT);
    expect(instantiated).toMatchObject({ ok: false, code: "validation_failed", errors: [message] });
    const materialized = await inst.materialize(yaml, RIG_ROOT);
    expect(materialized).toMatchObject({ ok: false, code: "validation_failed", errors: [message] });
    const structured = await inst.materializeStructured(RigSpecCodec.parse(yaml), RIG_ROOT);
    expect(structured).toMatchObject({ ok: false, code: "validation_failed", errors: [message] });
    const target = rigRepo.createRig("existing");
    const launched = await inst.launchMaterialized(yaml, RIG_ROOT, target.id);
    expect(launched).toMatchObject({ ok: false, code: "validation_failed", errors: [message] });
    expect(rigRepo.listRigs().map((r) => r.name)).toEqual(["existing"]);
    db.close();
  });

  // T2: resolved spec identity persisted
  it("persists resolved spec identity on node", async () => {
    const { db, rigRepo, inst } = setup();
    const yaml = RigSpecCodec.serialize(makeRigSpec());
    const result = await inst.instantiate(yaml, RIG_ROOT);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const rig = rigRepo.getRig(result.result.rigId);
      const node = must(must(rig).nodes[0]);
      expect(node.resolvedSpecName).toBe("impl");
      expect(node.resolvedSpecVersion).toBe("1.0.0");
      expect(node.resolvedSpecHash).toBeTruthy();
    }
    db.close();
  });

  // T3: startup orchestrator called
  it("calls startup orchestrator with adapter", async () => {
    const { db, inst, adapter } = setup();
    const yaml = RigSpecCodec.serialize(makeRigSpec());
    const result = await inst.instantiate(yaml, RIG_ROOT);
    expect(result.ok).toBe(true);
    expect(adapter.project).toHaveBeenCalled();
    expect(adapter.checkReady).toHaveBeenCalled();
    db.close();
  });

  // Slice 51-01 stub-runtime — TEST-ONLY RED (undisputed mechanical FACT 2): the NORMAL-SEAT
  // preflight→materialize→instantiate path DISPATCHES to the runtime: stub adapter that is injected into
  // the instantiator — proven by the injected adapter's REAL lifecycle methods being invoked. RED now
  // because instantiate() runs rigPreflight first (rigspec-instantiator.ts:1039) and SUPPORTED_RUNTIMES
  // rejects "stub" (same source gate as FACT1), so dispatch never happens. This is NOT a production-
  // registry proof — the startup.ts :710/:898 registration is a SEPARATE first-production RED in the
  // revised packet (composition via createDaemon/assembled instantiator + real restore/successor path);
  // this test must not be read as satisfying that requirement by direct injection. NO disputed surface.
  it("FACT2: normal-seat instantiate DISPATCHES to the injected stub adapter (real lifecycle calls) [RED until preflight accepts stub]", async () => {
    const stubAdapter = mockAdapter("stub");
    const { db, inst } = setup(undefined, { stub: stubAdapter });
    const spec = makeRigSpec({
      pods: [{ id: "dev", label: "Dev", members: [{ id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "stub", cwd: "." }], edges: [] }],
    });
    const result = await inst.instantiate(RigSpecCodec.serialize(spec), RIG_ROOT);
    expect(result.ok, `instantiate must succeed for runtime: stub; got: ${JSON.stringify(result)}`).toBe(true);
    // dispatch proof: the injected stub adapter's REAL lifecycle methods were actually invoked.
    expect(stubAdapter.project, "instantiate must dispatch project() to the injected stub adapter").toHaveBeenCalled();
    expect(stubAdapter.checkReady, "instantiate must dispatch checkReady() to the injected stub adapter").toHaveBeenCalled();
    if (result.ok) expect(result.result.nodes).toHaveLength(1);
    db.close();
  });

  it("passes the saved seat effort into an existing member launch", async () => {
    const { db, inst, adapter, seatEffortReads } = setup();
    const launch = vi.spyOn(adapter, "launchHarness");
    const read = seatEffortReads.savedEffortOf.bind(seatEffortReads);
    vi.spyOn(seatEffortReads, "savedEffortOf").mockImplementation((id) => {
      new SqliteRigRepositoryRecords(db).setNodeEffortChoice(id, "high");
      return read(id);
    });
    const result = await inst.instantiate(RigSpecCodec.serialize(makeRigSpec()), RIG_ROOT);
    expect(result.ok).toBe(true);
    expect(launch).toHaveBeenCalled();
    expect(launch.mock.calls[0]?.[0].effort).toBe("high");
    db.close();
  });

  it("passes RigSpec member model into the Codex runtime binding", async () => {
    const { db, inst, codexAdapter } = setup();
    const spec = makeRigSpec({
      pods: [{
        id: "dev",
        label: "Dev",
        members: [{
          id: "impl",
          agentRef: "local:agents/impl",
          profile: "default",
          runtime: "codex",
          model: "gpt-5.5",
          cwd: ".",
        }],
        edges: [],
      }],
    });

    const result = await inst.instantiate(RigSpecCodec.serialize(spec), RIG_ROOT);

    expect(result.ok).toBe(true);
    const launchHarness = codexAdapter.launchHarness;
    expect(launchHarness).toHaveBeenCalled();
    expect(launchHarness.mock.calls[0]?.[0].model).toBe("gpt-5.5");
    db.close();
  });

  it("uses cwdOverride for launched nodes without changing spec-relative agent resolution", async () => {
    const OVERRIDE_CWD = existingRigRoot("override-project"); // a launch folder must exist (OF-63)
    const { db, rigRepo, sessionRegistry, inst, adapter } = setup();
    const yaml = RigSpecCodec.serialize(makeRigSpec());
    const result = await inst.instantiate(yaml, RIG_ROOT, { cwdOverride: OVERRIDE_CWD });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const rig = must(rigRepo.getRig(result.result.rigId));
      expect(must(rig.nodes[0]).cwd).toBe(OVERRIDE_CWD);
      const sessions = sessionRegistry.getSessionsForRig(result.result.rigId);
      expect(must(sessions[0]).startupStatus).toBe("ready");
      const planArg = adapter.project.mock.calls[0]?.[0];
      expect(planArg?.cwd).toBe(OVERRIDE_CWD);
    }
    db.close();
  });

  it("refuses to start a harness when managed skill projection fails", async () => {
    const skillReconciler = vi.fn(() => ({
      ok: false,
      applied: false,
      freshLaunchRequired: false,
      runtime: "claude-code" as const,
      targetRoot: "/project/.claude/skills",
      manifestPath: "/project/.openrig/skill-loadouts/claude-code.json",
      receipts: [],
      removed: [],
      errors: [{ code: "target_conflict" as const, message: "operator-owned skill differs" }],
    }));
    const { db, inst, adapter } = setup(undefined, undefined, undefined, undefined, undefined, { skillReconciler });

    const result = await inst.instantiate(RigSpecCodec.serialize(makeRigSpec()), RIG_ROOT);

    expect(result.ok).toBe(false);
    expect(skillReconciler).toHaveBeenCalledOnce();
    expect(adapter.project).not.toHaveBeenCalled();
    if (!result.ok && "message" in result) expect(result.message).toContain("target_conflict: operator-owned skill differs");
    db.close();
  });

  it("uses the configured catalog for both preflight and launch resolution", async () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-instantiator-skill-catalog-"));
    let db: ReturnType<typeof createFullTestDb> | undefined;
    try {
      const catalog = nodePath.join(root, "managed-skills");
      const project = nodePath.join(root, "project");
      fs.mkdirSync(nodePath.join(catalog, "topology-skill"), { recursive: true });
      fs.mkdirSync(project, { recursive: true });
      fs.writeFileSync(nodePath.join(catalog, "catalog.yaml"), "schema: openrig.skill-catalog/v1\nsystem: []\n");
      fs.writeFileSync(
        nodePath.join(catalog, "topology-skill", "SKILL.md"),
        "---\nname: topology-skill\ndescription: Use when testing configured catalog launch resolution.\n---\n\n# Topology skill\n",
      );
      const gitEnv = hermeticGitEnv();
      execFileSync("git", ["-C", catalog, "init", "-q"], { env: gitEnv });
      execFileSync("git", ["-C", catalog, "config", "user.email", "test@openrig.invalid"], { env: gitEnv });
      execFileSync("git", ["-C", catalog, "config", "user.name", "OpenRig Test"], { env: gitEnv });
      execFileSync("git", ["-C", catalog, "add", "."], { env: gitEnv });
      execFileSync("git", ["-C", catalog, "commit", "-qm", "fixture"], { env: gitEnv });

      const skillReconciler = vi.fn<(input: SkillReconcileInput) => ReturnType<NonNullable<ConstructorParameters<typeof PodRigInstantiator>[0]["skillReconciler"]>>>(() => ({
        ok: true,
        applied: false,
        freshLaunchRequired: false,
        runtime: "codex",
        targetRoot: nodePath.join(project, ".agents", "skills"),
        manifestPath: nodePath.join(project, ".openrig", "skill-loadouts", "codex.json"),
        receipts: [],
        removed: [],
        errors: [],
      }));
      const files = {
        [`${RIG_ROOT}/agents/impl/agent.yaml`]: `name: impl
version: "1.0.0"
imports:
  - ref: local:../shared
resources:
  skills: []
profiles:
  default:
    uses:
      skills: [topology-skill]`,
        [`${RIG_ROOT}/agents/shared/agent.yaml`]: "name: shared\nversion: \"1.0.0\"\nresources:\n  skills: []\nprofiles: {}\n",
      };
      const setupResult = setup(undefined, undefined, undefined, undefined, undefined, {
        fsOps: mockFs(files),
        catalogPathJudgeIo: UNJUDGED_CATALOG_ROOT, skillsRootResolver: () => catalog,
        skillReconciler,
      });
      db = setupResult.db;
      const rig = makeRigSpec({
        pods: [{
          id: "dev", label: "Dev",
          members: [{ id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "codex", cwd: project }],
          edges: [],
        }],
      });

      const result = await setupResult.inst.instantiate(RigSpecCodec.serialize(rig), RIG_ROOT);

      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(skillReconciler).toHaveBeenCalledOnce();
      expect(must(skillReconciler.mock.calls[0]?.[0]).loadout.entries.map((entry: { id: string }) => entry.id)).toContain("topology-skill");
    } finally {
      db?.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["claude-code", "codex"] as const)("reports bundle precedence after real %s reconciliation", async (runtime) => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "instantiator-bundle-precedence-"));
    let db: ReturnType<typeof createFullTestDb> | undefined;
    try {
      const installed = nodePath.join(root, "installed");
      const catalog = nodePath.join(root, "catalog");
      const project = nodePath.join(root, "project");
      const skill = (body: string) => `---\nname: shared\ndescription: Skill fixture\n---\n${body}\n`;
      for (const dir of ["installed/agents/impl", "installed/agents/impl/skills/shared", "catalog/shared", "project"]) fs.mkdirSync(nodePath.join(root, dir), { recursive: true });
      fs.writeFileSync(nodePath.join(catalog, "catalog.yaml"), "schema: openrig.skill-catalog/v1\nsystem: []\n");
      fs.writeFileSync(nodePath.join(catalog, "shared/SKILL.md"), skill("Catalog"));
      fs.writeFileSync(nodePath.join(installed, "agents/impl/skills/shared/SKILL.md"), skill("Bundle"));
      fs.writeFileSync(nodePath.join(installed, "agents/impl/agent.yaml"), 'name: impl\nversion: "1.0"\nresources:\n  skills:\n    - id: shared\n      path: skills/shared\nprofiles:\n  default:\n    uses:\n      skills: [shared]\n');
      const gitEnv = hermeticGitEnv();
      execFileSync("git", ["init", "-q", catalog], { env: gitEnv });
      execFileSync("git", ["-C", catalog, "add", "."], { env: gitEnv });
      execFileSync("git", ["-C", catalog, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "catalog"], { env: gitEnv });
      const reconciler = vi.fn((input: SkillReconcileInput) => reconcileSkillLoadout({ ...input, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, fileOps: NODE_PROJECTION_FILE_OPS, clock: systemClock }));
      const fixture = setup(undefined, undefined, undefined, undefined, undefined, {
        fsOps: lexicalAgentFs({ readFile: (p: string) => fs.readFileSync(p, "utf8"), exists: fs.existsSync }),
        catalogPathJudgeIo: UNJUDGED_CATALOG_ROOT, skillsRootResolver: () => catalog, skillReconciler: reconciler,
      });
      db = fixture.db;
      const rig = makeRigSpec({ pods: [{ id: "dev", label: "Dev", edges: [], members: [
        { id: "impl", agentRef: "local:agents/impl", profile: "default", runtime, cwd: project },
      ] }] });
      const result = await fixture.inst.instantiate(RigSpecCodec.serialize(rig), installed);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(reconciler).toHaveBeenCalledOnce();
      expect((reconciler.mock.results[0]?.value as { ok?: boolean } | undefined)?.ok).toBe(true);
      const owner = must(reconciler.mock.calls[0])[0].topologyOwner;
      if (owner === undefined) throw new Error("reconciliation owner missing");
      expect(JSON.stringify(result)).toContain(`${owner}: skill_bundle_precedence`);
      expect(JSON.stringify(result)).toContain("the managed catalog was not changed");
      const selected = must(must(reconciler.mock.calls[0])[0].loadout.entries.find(e => e.id === "shared"));
      expect(selected.sourceDir).toBe(nodePath.join(installed, "agents/impl/skills/shared"));
      expect(fs.readFileSync(nodePath.join(project, runtime === "codex" ? ".agents" : ".claude", "skills/shared/SKILL.md"), "utf8")).toBe(skill("Bundle"));
      const adapter = runtime === "codex" ? fixture.codexAdapter : fixture.adapter;
      const plan = must(adapter.project.mock.calls[0])[0];
      expect(plan.entries.find(e => e.effectiveId === "shared")?.absolutePath).toContain("installed/agents/impl/skills/shared");
    } finally { db?.close(); fs.rmSync(root, { recursive: true, force: true }); }
  });

  it.each(["claude-code", "codex"] as const)("projects a selected plugin's skills for %s and keeps a same-name skill it does not own", async (runtime) => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "instantiator-plugin-skills-"));
    let db: ReturnType<typeof createFullTestDb> | undefined;
    try {
      const installed = nodePath.join(root, "installed");
      const plugin = nodePath.join(installed, "agents/impl/plugins/core");
      const project = nodePath.join(root, "project");
      const skills = nodePath.join(project, runtime === "codex" ? ".agents" : ".claude", "skills");
      const skill = (id: string, body: string) => `---\nname: ${id}\ndescription: Skill fixture\n---\n${body}\n`;
      for (const manifest of [".claude-plugin", ".codex-plugin"]) {
        fs.mkdirSync(nodePath.join(plugin, manifest), { recursive: true });
        fs.writeFileSync(nodePath.join(plugin, manifest, "plugin.json"), '{"name":"core","version":"0.1.4"}');
      }
      for (const id of ["delegating-work", "openrig-skills", "queue-handoff"]) {
        fs.mkdirSync(nodePath.join(plugin, "skills", id), { recursive: true });
        fs.writeFileSync(nodePath.join(plugin, "skills", id, "SKILL.md"), skill(id, "Plugin"));
      }
      fs.mkdirSync(nodePath.join(skills, "delegating-work"), { recursive: true });
      fs.writeFileSync(nodePath.join(skills, "delegating-work/SKILL.md"), skill("delegating-work", "The project's own"));
      fs.writeFileSync(nodePath.join(installed, "agents/impl/agent.yaml"), 'name: impl\nversion: "1.0"\nresources:\n  plugins:\n    - id: core\n      source:\n        kind: local\n        path: plugins/core\nprofiles:\n  default:\n    uses:\n      plugins: [core]\n');
      const reconciler = vi.fn((input: SkillReconcileInput) => reconcileSkillLoadout({ ...input, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, fileOps: NODE_PROJECTION_FILE_OPS, clock: systemClock }));
      const fixture = setup(undefined, undefined, undefined, undefined, undefined, {
        fsOps: lexicalAgentFs({ readFile: (p: string) => fs.readFileSync(p, "utf8"), exists: fs.existsSync }),
        catalogPathJudgeIo: UNJUDGED_CATALOG_ROOT, skillsRootResolver: () => nodePath.join(root, "no-catalog"), skillReconciler: reconciler,
      });
      db = fixture.db;
      const rig = makeRigSpec({ pods: [{ id: "dev", label: "Dev", edges: [], members: [
        { id: "impl", agentRef: "local:agents/impl", profile: "default", runtime, cwd: project },
      ] }] });
      const result = await fixture.inst.instantiate(RigSpecCodec.serialize(rig), installed);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect((reconciler.mock.results[0]?.value as { ok?: boolean } | undefined)?.ok).toBe(true);
      for (const id of ["openrig-skills", "queue-handoff"]) {
        expect(fs.readFileSync(nodePath.join(skills, id, "SKILL.md"), "utf8")).toBe(skill(id, "Plugin"));
      }
      expect(fs.readFileSync(nodePath.join(skills, "delegating-work/SKILL.md"), "utf8")).toBe(skill("delegating-work", "The project's own"));
      const owner = must(reconciler.mock.calls[0])[0].topologyOwner;
      if (owner === undefined) throw new Error("reconciliation owner missing");
      expect(JSON.stringify(result)).toContain(`${owner}: plugin_skill_kept: delegating-work`);
    } finally { db?.close(); fs.rmSync(root, { recursive: true, force: true }); }
  });

  it("starts the seat without plugin skills when they cannot be projected, and says why", async () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "instantiator-plugin-skills-refused-"));
    let db: ReturnType<typeof createFullTestDb> | undefined;
    try {
      const installed = nodePath.join(root, "installed");
      const plugin = nodePath.join(installed, "agents/impl/plugins/core");
      const project = nodePath.join(root, "project");
      fs.mkdirSync(nodePath.join(plugin, ".claude-plugin"), { recursive: true });
      fs.writeFileSync(nodePath.join(plugin, ".claude-plugin/plugin.json"), '{"name":"core","version":"0.1.4"}');
      fs.mkdirSync(nodePath.join(plugin, "skills/queue-handoff"), { recursive: true });
      fs.writeFileSync(nodePath.join(plugin, "skills/queue-handoff/SKILL.md"), "---\nname: queue-handoff\ndescription: Skill fixture\n---\nPlugin\n");
      fs.writeFileSync(nodePath.join(installed, "agents/impl/agent.yaml"), 'name: impl\nversion: "1.0"\nresources:\n  plugins:\n    - id: core\n      source:\n        kind: local\n        path: plugins/core\nprofiles:\n  default:\n    uses:\n      plugins: [core]\n');
      // The project keeps its own ignore file where OpenRig would add its exclusions.
      fs.mkdirSync(nodePath.join(project, ".claude/skills"), { recursive: true });
      fs.writeFileSync(nodePath.join(project, ".claude/skills/.gitignore"), "*.tmp\n");
      execFileSync("git", ["init", "-q", project], { env: hermeticGitEnv() });
      const reconciler = vi.fn((input: SkillReconcileInput) => reconcileSkillLoadout({ ...input, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, fileOps: NODE_PROJECTION_FILE_OPS, clock: systemClock }));
      const fixture = setup(undefined, undefined, undefined, undefined, undefined, {
        fsOps: lexicalAgentFs({ readFile: (p: string) => fs.readFileSync(p, "utf8"), exists: fs.existsSync }),
        catalogPathJudgeIo: UNJUDGED_CATALOG_ROOT, skillsRootResolver: () => nodePath.join(root, "no-catalog"), skillReconciler: reconciler,
      });
      db = fixture.db;
      const rig = makeRigSpec({ pods: [{ id: "dev", label: "Dev", edges: [], members: [
        { id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: project },
      ] }] });
      const result = await fixture.inst.instantiate(RigSpecCodec.serialize(rig), installed);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(reconciler.mock.results.map((call) => (call.value as { ok?: boolean } | undefined)?.ok)).toEqual([false, true]);
      expect(JSON.stringify(result)).toContain("plugin_skills_not_projected: git_exclusion_failed");
      expect(fs.existsSync(nodePath.join(project, ".claude/skills/queue-handoff"))).toBe(false);
      expect(fs.readFileSync(nodePath.join(project, ".claude/skills/.gitignore"), "utf8")).toBe("*.tmp\n");
    } finally { db?.close(); fs.rmSync(root, { recursive: true, force: true }); }
  });

  it("dedupes role guidance when the same file is referenced by resources.guidance and startup.files", async () => {
    const db = createFullTestDb();
    const composedRigRepo = composeRigRepository(db);
    const podRepo = new SqlitePodRepository(db);
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const tmux = mockTmux();
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    const startupOrch = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux });
    const adapter = mockAdapter();
    const fsOps = mockFs({
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: `
name: impl
version: "1.0.0"
resources:
  skills: []
  guidance:
    - id: role
      path: guidance/role.md
      target: claude_md
      merge: managed_block
startup:
  files:
    - path: guidance/role.md
      delivery_hint: guidance_merge
profiles:
  default:
    uses:
      skills: []
      guidance: [role]
      subagents: []
      runtime_resources: []
`.trim(),
      [`${RIG_ROOT}/agents/impl/guidance/role.md`]: "# role",
    });

    const inst = podRigInstantiatorOverSqlite(withSeatEffortReads({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, env: process.env, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { io: NODE_PATH_JUDGE_IO }, testSharedDocsRigsRoot),
      db, inventory: inventoryOver(db), composedRigRepo, podRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher, startupOrchestrator: startupOrch,
      fsOps, adapters: { "claude-code": adapter, codex: mockAdapter(), terminal: mockAdapter() },
      tmuxAdapter: tmux,
    }));

    const result = await inst.instantiate(RigSpecCodec.serialize(makeRigSpec()), RIG_ROOT);
    expect(result.ok).toBe(true);
    const deliveredFiles = adapter.deliverStartup.mock.calls.flatMap((call) => call[0]);
    expect(deliveredFiles.some((f) => f.path === "guidance/role.md")).toBe(false);
    const projectedPlan = adapter.project.mock.calls[0]?.[0];
    expect(projectedPlan?.entries.some((entry) => entry.category === "guidance" && entry.effectiveId === "role")).toBe(true);
    db.close();
  });

  it("injects rig identity context into launched agent startup actions", async () => {
    const { db, inst, tmuxMocks } = setup();
    const yaml = RigSpecCodec.serialize(makeRigSpec());
    const result = await inst.instantiate(yaml, RIG_ROOT);

    expect(result.ok).toBe(true);

    const sendText = tmuxMocks.sendText;
    const identityCall = sendText.mock.calls.find(([, text]) =>
      typeof text === "string" && text.includes("OpenRig session identity:"),
    );

    expect(identityCall).toBeDefined();
    expect(identityCall?.[0]).toBe("dev-impl@test-rig");
    expect(identityCall?.[1]).toMatch(/^dev-impl@test-rig\nOpenRig session identity:/);
    // Identity fields preserved
    expect(identityCall?.[1]).toContain("- rig: test-rig");
    expect(identityCall?.[1]).toContain("- pod: dev");
    expect(identityCall?.[1]).toContain("- member: impl");
    expect(identityCall?.[1]).toContain("- logical_id: dev.impl");
    expect(identityCall?.[1]).toContain("- session: dev-impl@test-rig");
    // Whoami pointer
    expect(identityCall?.[1]).toContain("rig whoami --json");

    db.close();
  });

  it("includes openrig-start.md onboarding overlay in resolved startup files", async () => {
    const { db, inst } = setup();
    const yaml = RigSpecCodec.serialize(makeRigSpec());
    const result = await inst.instantiate(yaml, RIG_ROOT);
    expect(result.ok).toBe(true);

    // Check startup context for openrig-start.md
    const ctxRows = db.prepare("SELECT * FROM node_startup_context").all() as { resolved_files_json: string }[];
    expect(ctxRows.length).toBeGreaterThan(0);
    const allFiles = ctxRows.flatMap((r) => JSON.parse(r.resolved_files_json) as { path: string }[]);
    const onboarding = allFiles.find((f) => f.path === "openrig-start.md");
    expect(onboarding).toBeDefined();

    db.close();
  });

  it("delivers the two-part default onboarding pack on fresh starts", async () => {
    const { db, inst } = setup();
    const result = await inst.instantiate(RigSpecCodec.serialize(makeRigSpec()), RIG_ROOT);
    expect(result.ok).toBe(true);

    const rows = db.prepare("SELECT resolved_files_json FROM node_startup_context").all() as { resolved_files_json: string }[];
    const files = rows.flatMap((row) => JSON.parse(row.resolved_files_json) as {
      path: string;
      required: boolean;
      appliesOn: string[];
    }[]);
    expect(files.filter((file) => file.path.startsWith("openrig-onboarding-"))).toEqual([
      expect.objectContaining({
        path: "openrig-onboarding-01.md",
        required: true,
        appliesOn: ["fresh_start"],
      }),
      expect.objectContaining({
        path: "openrig-onboarding-02.md",
        required: true,
        appliesOn: ["fresh_start"],
      }),
    ]);

    db.close();
  });

  it("omits the default onboarding pack when the typed setting is off", async () => {
    const { db, inst } = setup(undefined, undefined, undefined, () => false);
    const result = await inst.instantiate(RigSpecCodec.serialize(makeRigSpec()), RIG_ROOT);
    expect(result.ok).toBe(true);

    const rows = db.prepare("SELECT resolved_files_json FROM node_startup_context").all() as { resolved_files_json: string }[];
    const paths = rows.flatMap((row) =>
      (JSON.parse(row.resolved_files_json) as { path: string }[]).map((file) => file.path),
    );
    expect(paths).toContain("openrig-start.md");
    expect(paths.some((path) => path.startsWith("openrig-onboarding-"))).toBe(false);

    db.close();
  });

  it("does not rewrite an existing rig when onboarding is enabled for future launches", async () => {
    let onboardingEnabled = false;
    const { db, inst } = setup(undefined, undefined, undefined, () => onboardingEnabled);
    const existing = await inst.instantiate(
      RigSpecCodec.serialize(makeRigSpec({ name: "existing-rig" })),
      RIG_ROOT,
    );
    expect(existing.ok).toBe(true);
    if (!existing.ok) throw new Error(`instantiate failed: ${JSON.stringify(existing)}`);

    // The node's database id, by the rig and logical id the result carries (its node entries have no id field: this read
    // `.id` and got undefined, so both reads below matched no row and the comparison held vacuously, o9o.128).
    const existingNode = db.prepare("SELECT id FROM nodes WHERE rig_id = ? AND logical_id = ?")
      .get(existing.result.rigId, must(existing.result.nodes[0]).logicalId) as { id: string } | undefined;
    if (!existingNode) throw new Error("the instantiated node is not in the nodes table");
    const existingNodeId = existingNode.id;
    const readStartup = (nodeId: string) => db.prepare(`
      SELECT projection_entries_json, resolved_files_json, startup_actions_json, runtime
        FROM node_startup_context
       WHERE node_id = ?
    `).get(nodeId) as Record<string, unknown>;
    const before = readStartup(existingNodeId);
    expect(before, "the existing node has a stored startup context to compare").toBeDefined();

    onboardingEnabled = true;
    const future = await inst.instantiate(
      RigSpecCodec.serialize(makeRigSpec({ name: "future-rig" })),
      RIG_ROOT,
    );
    expect(future.ok).toBe(true);
    if (!future.ok) throw new Error(`instantiate failed: ${JSON.stringify(future)}`);

    expect(readStartup(existingNodeId)).toEqual(before);

    db.close();
  });

  it("always includes the default culture when the rig has no culture_file", async () => {
    const { db, inst } = setup();
    const result = await inst.instantiate(RigSpecCodec.serialize(makeRigSpec()), RIG_ROOT);
    expect(result.ok).toBe(true);

    const ctxRows = db.prepare("SELECT resolved_files_json FROM node_startup_context").all() as { resolved_files_json: string }[];
    const allFiles = ctxRows.flatMap((row) => JSON.parse(row.resolved_files_json) as {
      path: string;
      deliveryHint: string;
      required: boolean;
    }[]);
    expect(allFiles).toContainEqual(expect.objectContaining({
      path: "CULTURE-default.md",
      deliveryHint: "guidance_merge",
      required: true,
    }));

    db.close();
  });

  it("orders the default culture before the rig culture overlay", async () => {
    const { db, inst } = setup();
    const spec = makeRigSpec({ cultureFile: "CULTURE.md" });
    const result = await inst.instantiate(RigSpecCodec.serialize(spec), RIG_ROOT);
    expect(result.ok).toBe(true);

    const ctxRows = db.prepare("SELECT resolved_files_json FROM node_startup_context").all() as { resolved_files_json: string }[];
    const paths = ctxRows.flatMap((row) =>
      (JSON.parse(row.resolved_files_json) as { path: string }[]).map((file) => file.path),
    );
    expect(paths).toContain("CULTURE-default.md");
    expect(paths).toContain("CULTURE.md");
    expect(paths.indexOf("CULTURE-default.md")).toBeLessThan(paths.indexOf("CULTURE.md"));

    db.close();
  });

  // workspaces-o9o.52: a culture_file may name a file in the RUNNING install's specs folder (shipped:), so one kernel spec serves every
  // host whatever its install prefix. Before this, "shipped:..." was taken as a folder named "shipped:rigs" under the rig root.
  it("resolves a shipped: culture_file inside the running install's specs folder", async () => {
    const { db, inst } = setup();
    const spec = makeRigSpec({ cultureFile: "shipped:rigs/launch/kernel/culture/CULTURE.md" });
    const result = await inst.instantiate(RigSpecCodec.serialize(spec), RIG_ROOT);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    const files = (db.prepare("SELECT resolved_files_json FROM node_startup_context").all() as { resolved_files_json: string }[])
      .flatMap((row) => JSON.parse(row.resolved_files_json) as { path: string; absolutePath: string; ownerRoot: string }[]);
    const shipped = nodePath.resolve(import.meta.dirname, "../specs/rigs/launch/kernel/culture/CULTURE.md");
    expect(files.map((f) => f.absolutePath)).toContain(shipped);
    // Owned by the install's specs folder, so re-anchoring follows a moved or upgraded install (builtin-startup-files.ts).
    expect(files.find((f) => f.absolutePath === shipped)?.ownerRoot).toBe(nodePath.resolve(import.meta.dirname, "../specs"));
    expect(files.map((f) => f.absolutePath).some((p) => p.includes("shipped:"))).toBe(false);
    db.close();
  });

  it("CULTURE-default.md ships the lightweight operating-model floor", () => {
    const assetPath = nodePath.resolve(import.meta.dirname, "../src/domain/../../assets/guidance/CULTURE-default.md");
    expect(fs.existsSync(assetPath)).toBe(true);
    const content = fs.readFileSync(assetPath, "utf8");
    expect(content).toContain("Pragmatic truth-seeking");
    expect(content).toContain("Principles over rules");
    expect(content).toContain("Ship good, working product");
    expect(content).toContain("Match rigor to stakes");
    expect(content).not.toContain("full stop on new production");
  });

  it("openrig-start.md asset exists on disk and guards the thin-overlay contract", () => {
    const assetPath = nodePath.resolve(import.meta.dirname, "../src/domain/../../assets/guidance/openrig-start.md");
    expect(fs.existsSync(assetPath)).toBe(true);
    const content = fs.readFileSync(assetPath, "utf8");
    // The thin overlay's positive guarantees: identity first, the two peer verbs,
    // the thin-transcript warning (guards a live per-runtime recording condition),
    // and an explicit ask-don't-infer close.
    expect(content).toContain("rig whoami --json");
    expect(content).toContain("rig send");
    expect(content).toContain("rig capture");
    // (wrap-safe fragments: the source is hard-wrapped markdown)
    expect(content).toContain("transcript capture is unreliable");
    expect(content).toContain("mean the session was quiet");
    expect(content).toContain("say so rather than inferring");
    // The product decision to keep the boot overlay thin, pinned as absences: no operating-model SDLC and
    // no skill-library routing may ride the default boot overlay (they are opt-in
    // layers, delivered by profile/startup config, never hardcoded here).
    expect(content).not.toContain("mission-slice-sop");
    expect(content).not.toContain("plan-lock");
    expect(content).not.toContain("openrig-user");
    expect(content).not.toContain("openrig-skills");
    expect(content).toContain("openrig-onboarding-01.md");
    expect(content).toContain("onboarding.default_pack.enabled");
    // Thin means thin: a hard ceiling so accretion back toward the 3.6KB pre-trim
    // overlay fails loudly instead of silently.
    expect(content.length).toBeLessThan(2500);
  });

  // T4: partial failure — one node startup fails, other succeeds
  it("partial node startup failure does not corrupt other nodes", async () => {
    const files = {
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl"),
      [`${RIG_ROOT}/agents/qa/agent.yaml`]: agentYaml("qa"),
    };

    const db = createFullTestDb();
    const composedRigRepo = composeRigRepository(db);
    const podRepo = new SqlitePodRepository(db);
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const tmux = mockTmux();
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });

    // Startup orchestrator that fails for qa
    const startupOrch = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux });
    const origStartNode = startupOrch.startNode.bind(startupOrch);
    let callCount = 0;
    startupOrch.startNode = async (input) => {
      callCount++;
      if (callCount === 2) {
        // Fail the second node's startup
        forceStartupStatus(sessionRegistry, input.sessionId, "failed");
        return { ok: false, startupStatus: "failed", errors: ["simulated failure"] };
      }
      return origStartNode(input);
    };

    const adapter = mockAdapter();
    const fsOps = mockFs(files);
    const inst = podRigInstantiatorOverSqlite(withSeatEffortReads({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, env: process.env, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { io: NODE_PATH_JUDGE_IO }, testSharedDocsRigsRoot),
      db, inventory: inventoryOver(db), composedRigRepo, podRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher,
      startupOrchestrator: startupOrch, fsOps,
      adapters: { "claude-code": adapter },
    }));

    const spec = makeRigSpec({
      pods: [{
        id: "dev", label: "Dev",
        members: [
          { id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "." },
          { id: "qa", agentRef: "local:agents/qa", profile: "default", runtime: "claude-code", cwd: "." },
        ],
        edges: [],
      }],
    });
    const yaml = RigSpecCodec.serialize(spec);
    const result = await inst.instantiate(yaml, RIG_ROOT);

    expect(result.ok).toBe(true);
    if (result.ok) {
      const launched = result.result.nodes.filter((n) => n.status === "launched");
      const failed = result.result.nodes.filter((n) => n.status === "failed");
      expect(launched.length).toBe(1);
      expect(failed.length).toBe(1);
    }
    db.close();
  });

  // T5: same DB handle shared
  it("validates same DB handle", () => {
    const db = createFullTestDb();
    const db2 = createFullTestDb();
    const composedRigRepo = composeRigRepository(db);
    expect(() => podRigInstantiatorOverSqlite(withSeatEffortReads({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, env: process.env, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { io: NODE_PATH_JUDGE_IO }, testSharedDocsRigsRoot),
      db: db2, inventory: inventoryOver(db2), composedRigRepo, podRepo: new SqlitePodRepository(db2), sessionRegistry: new SessionRegistry(new SqliteSessionRecords(db2)), sessionRecords: new SqliteSessionRecords(db2),
      eventBus: new EventBus(new SqliteRigEventLog(db2)), nodeLauncher: composeNodeLauncher(composeRigRepository(db2), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db2, new SessionRegistry(new SqliteSessionRecords(db2))), launchGenerations: testLaunchGenerations(db2), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry: new SessionRegistry(new SqliteSessionRecords(db2)), sessionRecords: new SqliteSessionRecords(db2), eventBus: new EventBus(new SqliteRigEventLog(db2)), tmuxAdapter: mockTmux(), db: db2 }),
      startupOrchestrator: composeStartupOrchestrator(composeRigRepository(db2), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db: db2, launchObservations: new SqliteAppliedLaunchObservations(db2), seatHistory: testSeatHistory(db2), seatInventoryFacts: testSeatInventoryFacts(db2), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db2)), seatWriter: new SqliteSeatWriter(db2, new SessionRegistry(new SqliteSessionRecords(db2))), outboxPorts: testOutboxPorts(db2), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db2), sessionRecords: new SqliteSessionRecords(db2), eventBus: new EventBus(new SqliteRigEventLog(db2)), tmuxAdapter: mockTmux() }),
      fsOps: mockFs({}), adapters: {},
    }))).toThrow(/same db handle/);
    db.close();
    db2.close();
  });

  // T7: emits startup lifecycle events
  it("emits startup lifecycle events", async () => {
    const { db, eventBus, inst } = setup();
    const events: string[] = [];
    eventBus.subscribe((e) => events.push(e.type));
    const yaml = RigSpecCodec.serialize(makeRigSpec());
    await inst.instantiate(yaml, RIG_ROOT);
    expect(events).toContain("node.startup_pending");
    expect(events).toContain("node.startup_ready");
    db.close();
  });

  // T8: pod membership persisted
  it("persists pod membership on nodes", async () => {
    const { db, rigRepo, inst } = setup();
    const yaml = RigSpecCodec.serialize(makeRigSpec());
    const result = await inst.instantiate(yaml, RIG_ROOT);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const rig = rigRepo.getRig(result.result.rigId);
      expect(must(must(rig).nodes[0]).podId).toBeTruthy();
    }
    db.close();
  });

  // CP2-R1: Two pods with same member name create distinct nodes (qualified logical_id)
  it("two pods with same member name create distinct nodes", async () => {
    const files = {
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl"),
    };
    const { db, rigRepo, inst } = setup(files);
    const spec = makeRigSpec({
      pods: [
        { id: "dev", label: "Dev", members: [{ id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "." }], edges: [] },
        { id: "arch", label: "Arch", members: [{ id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "." }], edges: [] },
      ],
    });
    const yaml = RigSpecCodec.serialize(spec);
    const result = await inst.instantiate(yaml, RIG_ROOT);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const rig = rigRepo.getRig(result.result.rigId);
      expect(must(rig).nodes).toHaveLength(2);
      const logicalIds = must(rig).nodes.map((n) => n.logicalId).sort();
      expect(logicalIds).toEqual(["arch.impl", "dev.impl"]);
    }
    db.close();
  });

  // CP2-R2: Narrowed restore-policy persisted to both node and session
  it("persists narrowed restore-policy to node and session", async () => {
    // Agent spec has checkpoint_only default, member requests resume_if_possible (broadening — should fail)
    // Instead: spec has resume_if_possible, member narrows to relaunch_fresh
    const narrowingAgent = `name: impl\nversion: "1.0.0"\ndefaults:\n  lifecycle:\n    compaction_strategy: harness_native\n    restore_policy: resume_if_possible\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []`;
    const files = { [`${RIG_ROOT}/agents/impl/agent.yaml`]: narrowingAgent };
    const { db, rigRepo, sessionRegistry, inst } = setup(files);
    const spec = makeRigSpec({
      pods: [{ id: "dev", label: "Dev", members: [{ id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: ".", restorePolicy: "relaunch_fresh" }], edges: [] }],
    });
    const yaml = RigSpecCodec.serialize(spec);
    const result = await inst.instantiate(yaml, RIG_ROOT);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const rig = rigRepo.getRig(result.result.rigId);
      expect(must(must(rig).nodes[0]).restorePolicy).toBe("relaunch_fresh");
      // Check session too
      const sessions = sessionRegistry.getSessionsForRig(result.result.rigId);
      expect(must(sessions[0]).restorePolicy).toBe("relaunch_fresh");
    }
    db.close();
  });

  it("threads the three-level resolved mechanic through the real launch path into the cutover registration", async () => {
    const files = {
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: `
version: "0.2"
name: impl
defaults:
  runtime: claude-code
  lifecycle:
    compaction_strategy: apprentice-handover
    mechanic: default-mechanic@default-rig
resources:
  skills: []
profiles:
  default:
    lifecycle:
      mechanic: profile-mechanic@profile-rig
    uses:
      skills: []
`.trim(),
    };
    const register = vi.fn<(req: { specYaml: string }) => { jobId: string }>()
      .mockReturnValueOnce({ jobId: "prepare-job" })
      .mockReturnValueOnce({ jobId: "cutover-job" });
    const materializer = new ContinuityPolicyMaterializer({ register }, () => null);
    const { db, inst } = setup(files, undefined, undefined, undefined, materializer);
    const yaml = `
version: "0.2"
name: test-rig
pods:
  - id: dev
    label: Dev
    members:
      - id: impl
        agent_ref: local:agents/impl
        profile: default
        runtime: claude-code
        cwd: .
        mechanic: member-mechanic@member-rig
    edges: []
edges: []
`;

    const result = await inst.instantiate(yaml, RIG_ROOT);

    expect(result.ok).toBe(true);
    expect(register).toHaveBeenCalledTimes(2);
    const cutover = parseWatchdogSpec(must(register.mock.calls[1])[0].specYaml);
    expect(cutover.context).toMatchObject({
      continuity_action: { destination: "member-mechanic@member-rig" },
    });
    db.close();
  });

  it("refuses apprentice arming without a mechanic using field, layering, and SOP teaching", async () => {
    const files = {
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: `
version: "0.2"
name: impl
defaults:
  runtime: claude-code
  lifecycle:
    compaction_strategy: apprentice-handover
resources:
  skills: []
profiles:
  default:
    uses:
      skills: []
`.trim(),
    };
    const register = vi.fn().mockReturnValue({ jobId: "must-not-arm" });
    const materializer = new ContinuityPolicyMaterializer({ register }, () => "/tmp/transcript.jsonl");
    const { db, inst } = setup(files, undefined, undefined, undefined, materializer);

    const result = await inst.instantiate(RigSpecCodec.serialize(makeRigSpec()), RIG_ROOT);

    expect(result.ok).toBe(true);
    expect(register).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).toMatch(
      /mechanic.*spec-default.*profile.*member.*continuity\/apprentice-cutover\.md/i,
    );
    db.close();
  });

  // CP2-R3: Topological ordering enforced (delegates_to edge)
  it("launches nodes in topological order based on edges", async () => {
    const files = {
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl"),
      [`${RIG_ROOT}/agents/orch/agent.yaml`]: agentYaml("orch"),
    };
    const { db, inst } = setup(files);
    const spec = makeRigSpec({
      pods: [{
        id: "dev", label: "Dev",
        members: [
          { id: "worker", agentRef: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "." },
          { id: "lead", agentRef: "local:agents/orch", profile: "default", runtime: "claude-code", cwd: "." },
        ],
        edges: [{ kind: "delegates_to", from: "lead", to: "worker" }],
      }],
    });
    const yaml = RigSpecCodec.serialize(spec);
    const result = await inst.instantiate(yaml, RIG_ROOT);
    expect(result.ok).toBe(true);
    if (result.ok) {
      // lead should be launched before worker (delegates_to: lead -> worker means lead first)
      const leadIdx = result.result.nodes.findIndex((n) => n.logicalId === "dev.lead");
      const workerIdx = result.result.nodes.findIndex((n) => n.logicalId === "dev.worker");
      expect(leadIdx).toBeLessThan(workerIdx);
    }
    db.close();
  });

  // NS-T01: canonical session name {pod}-{member}@{rig}
  it("launches nodes with canonical session names", async () => {
    const { db, tmuxMocks, inst } = setup();
    const yaml = RigSpecCodec.serialize(makeRigSpec());
    const result = await inst.instantiate(yaml, RIG_ROOT);
    expect(result.ok).toBe(true);
    // tmux createSession was called with canonical name
    const createSession = tmuxMocks.createSession;
    expect(createSession).toHaveBeenCalledOnce();
    expect(must(createSession.mock.calls[0])[0]).toBe("dev-impl@test-rig");
    db.close();
  });

  // NS-T01: invalid session name characters caught at preflight within instantiation
  it("rejects invalid session name characters with per-component error at preflight", async () => {
    const files = {
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl"),
    };
    const { db, inst } = setup(files);
    const spec = makeRigSpec({
      name: "my rig",
      pods: [{
        id: "dev 1", label: "Dev",
        members: [{ id: "impl!", agentRef: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "." }],
        edges: [],
      }],
    });
    const yaml = RigSpecCodec.serialize(spec);
    const result = await inst.instantiate(yaml, RIG_ROOT);
    expect(result.ok).toBe(false);
    if (!result.ok && "errors" in result) {
      expect(result.errors.some((e: string) => e.includes("pod name") && e.includes(" "))).toBe(true);
      expect(result.errors.some((e: string) => e.includes("member name") && e.includes("!"))).toBe(true);
      expect(result.errors.some((e: string) => e.includes("rig name") && e.includes(" "))).toBe(true);
    }
    db.close();
  });

  // OF-63: `rig up` (apply) refuses a seat whose cwd is missing, before any rig record or tmux session exists.
  it("OF-63: refuses a seat whose cwd does not exist at preflight, creating no rig and no session", async () => {
    const { db, inst, tmuxMocks } = setup({ [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl") });
    const missing = nodePath.join(fs.realpathSync(os.tmpdir()), `of63-missing-${String(process.pid)}`);
    const yaml = RigSpecCodec.serialize(makeRigSpec({
      pods: [{ id: "dev", label: "Dev", members: [{ id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: missing }], edges: [] }],
    }));
    const result = await inst.instantiate(yaml, RIG_ROOT);
    expect(result.ok).toBe(false);
    if (result.ok || !("errors" in result)) throw new Error(`expected a preflight refusal, got ${JSON.stringify(result)}`);
    expect(result.code).toBe("preflight_failed");
    expect(result.errors.some((e: string) => e.includes("dev.impl") && e.includes(missing) && e.includes("does not exist"))).toBe(true);
    expect(db.prepare("select count(*) as n from rigs").get()).toEqual({ n: 0 });
    expect(fs.existsSync(missing)).toBe(false);
    expect(tmuxMocks.createSession).not.toHaveBeenCalled();
    db.close();
  });

  // NS-T03: terminal member instantiation — skips agent resolution, executes startup
  it("instantiates terminal member without agent resolution", async () => {
    const files = {
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl"),
    };
    const { db, tmuxMocks, inst } = setup(files);
    const spec = makeRigSpec({
      pods: [
        {
          id: "dev", label: "Dev",
          members: [{ id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "." }],
          edges: [],
        },
        {
          id: "infra", label: "Infrastructure",
          members: [{ id: "server", agentRef: "builtin:terminal", profile: "none", runtime: "terminal", cwd: ".", startup: { files: [], actions: [{ type: "send_text", value: "npm run dev", phase: "after_ready", idempotent: true, appliesOn: ["fresh_start"] }] } }],
          edges: [],
        },
      ],
    });
    const yaml = RigSpecCodec.serialize(spec);
    const result = await inst.instantiate(yaml, RIG_ROOT);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.nodes).toHaveLength(2);
      const launched = result.result.nodes.filter((n) => n.status === "launched");
      expect(launched).toHaveLength(2);
      // Terminal node was launched with canonical name
      const createSession = tmuxMocks.createSession;
      const sessionNames = createSession.mock.calls.map((c) => c[0]);
      expect(sessionNames).toContain("infra-server@test-rig");
    }
    db.close();
  });

  // NS-T03: terminal member restore_policy propagated to session
  it("terminal member propagates checkpoint_only restore_policy to session row", async () => {
    const files = {
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl"),
    };
    const { db, inst } = setup(files);
    const spec = makeRigSpec({
      pods: [{
        id: "infra", label: "Infra",
        members: [{ id: "server", agentRef: "builtin:terminal", profile: "none", runtime: "terminal", cwd: "." }],
        edges: [],
      }],
    });
    const yaml = RigSpecCodec.serialize(spec);
    const result = await inst.instantiate(yaml, RIG_ROOT);
    expect(result.ok).toBe(true);
    if (result.ok) {
      // Check session has checkpoint_only
      const sessions = db.prepare("SELECT restore_policy FROM sessions").all() as { restore_policy: string }[];
      expect(sessions.length).toBeGreaterThan(0);
      expect(must(sessions[0]).restore_policy).toBe("checkpoint_only");
    }
    db.close();
  });

  // NS-T03: terminal node visible in node-inventory as infrastructure
  it("terminal-instantiated node appears in inventory with nodeKind infrastructure", async () => {
    const files = {
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl"),
    };
    const { db, inst } = setup(files);
    const spec = makeRigSpec({
      pods: [{
        id: "infra", label: "Infra",
        members: [{ id: "server", agentRef: "builtin:terminal", profile: "none", runtime: "terminal", cwd: "." }],
        edges: [],
      }],
    });
    const yaml = RigSpecCodec.serialize(spec);
    const result = await inst.instantiate(yaml, RIG_ROOT);
    expect(result.ok).toBe(true);
    if (result.ok) {
      // Verify via node-inventory projection
      const inventory = inventoryOver(db).ofRig(result.result.rigId);
      expect(inventory).toHaveLength(1);
      expect(must(inventory[0]).nodeKind).toBe("infrastructure");
      expect(must(inventory[0]).runtime).toBe("terminal");
    }
    db.close();
  });

  // CP2-R5: Two-node cycle must fail instantiation
  it("rejects dependency cycle between two nodes", async () => {
    const files = {
      [`${RIG_ROOT}/agents/a/agent.yaml`]: agentYaml("a"),
      [`${RIG_ROOT}/agents/b/agent.yaml`]: agentYaml("b"),
    };
    const { db, inst } = setup(files);
    const spec = makeRigSpec({
      pods: [{
        id: "dev", label: "Dev",
        members: [
          { id: "a", agentRef: "local:agents/a", profile: "default", runtime: "claude-code", cwd: "." },
          { id: "b", agentRef: "local:agents/b", profile: "default", runtime: "claude-code", cwd: "." },
        ],
        edges: [
          { kind: "delegates_to", from: "a", to: "b" },
          { kind: "delegates_to", from: "b", to: "a" },
        ],
      }],
    });
    const yaml = RigSpecCodec.serialize(spec);
    const result = await inst.instantiate(yaml, RIG_ROOT);
    expect(result.ok).toBe(false);
    if (!result.ok && "code" in result) {
      expectCode(result, "cycle_error");
      expect(result.message).toMatch(/cycle/i);
    }
    db.close();
  });

  // OPR.0.3.2.22 Bug 2 — no orphan rig record on cycle_error.
  // Reorder fix: computePodLaunchOrder must run BEFORE createRig so a
  // detected cycle returns before any DB write happens. Before the fix,
  // every failed `rig up <builtin>` attempt left an orphan stopped-state
  // rig record that made retries report "ambiguous library-spec vs
  // restore-target" — the second-order UX trap behind the openrig-comms
  // hero-flow paper-cut.
  it("cycle_error: no orphan rig record persists (Bug 2 reorder)", async () => {
    const files = {
      [`${RIG_ROOT}/agents/a/agent.yaml`]: agentYaml("a"),
      [`${RIG_ROOT}/agents/b/agent.yaml`]: agentYaml("b"),
    };
    const { db, rigRepo, inst } = setup(files);
    const specName = "orphan-cycle-test-rig";
    const spec = makeRigSpec({
      name: specName,
      pods: [{
        id: "dev", label: "Dev",
        members: [
          { id: "a", agentRef: "local:agents/a", profile: "default", runtime: "claude-code", cwd: "." },
          { id: "b", agentRef: "local:agents/b", profile: "default", runtime: "claude-code", cwd: "." },
        ],
        edges: [
          { kind: "delegates_to", from: "a", to: "b" },
          { kind: "delegates_to", from: "b", to: "a" },
        ],
      }],
    });
    const yaml = RigSpecCodec.serialize(spec);
    const result = await inst.instantiate(yaml, RIG_ROOT);
    expect(result.ok).toBe(false);
    if (!result.ok && "code" in result) {
      expect(result.code).toBe("cycle_error");
    }
    // Load-bearing: no rig record persisted under the spec name.
    const orphans = rigRepo.findRigsByName(specName);
    expect(orphans, `expected no orphan rig records after cycle_error, found ${JSON.stringify(orphans)}`).toHaveLength(0);
    db.close();
  });

  // OPR.0.3.2.22 Bug 2 — rollback on service_boot_failed (prelaunch-hook
  // failure). Unlike cycle_error, the rig record + pods have been created
  // by the time the hook runs (the hook needs rigId), so the fix wraps
  // the failure return with rigRepo.deleteRig(rigId).
  it.each(["service_boot_failed", "compose_project_conflict"])("%s: propagates hook refusal and rolls back the created rig record", async (code) => {
    const { db, rigRepo, inst } = setup();
    const specName = "orphan-prelaunch-test-rig";
    const yaml = RigSpecCodec.serialize(makeRigSpec({ name: specName }));
    const result = await inst.instantiate(yaml, RIG_ROOT, {
      prelaunchHook: () => Promise.resolve({ ok: false, code, message: "test: service boot refused" }),
    });
    expect(result.ok).toBe(false);
    if (!result.ok && "code" in result) {
      expect(result.code).toBe(code);
    }
    const orphans = rigRepo.findRigsByName(specName);
    expect(orphans, `expected no orphan rig records after service_boot_failed, found ${JSON.stringify(orphans)}`).toHaveLength(0);
    db.close();
  });

  // workspaces-43k2.15: a failed rig up removes the rig it created through the rig record lifecycle (RigRecords.deleteRig), so
  // rig.deleted is stored for it and subscribers are told. Before, a raw RigRepository.deleteRig removed the row with no event.
  // The created ids come from a temp trigger on rigs: the rig-up creation paths store no rig.created event to read them from.
  interface Db { exec(sql: string): unknown; prepare(sql: string): { all(): unknown[] } }
  const recordCreatedRigs = (db: Db): (() => string[]) => {
    db.exec("CREATE TEMP TABLE created_rigs (id TEXT); CREATE TEMP TRIGGER capture_created_rigs AFTER INSERT ON main.rigs BEGIN INSERT INTO created_rigs VALUES (NEW.id); END;");
    return () => (db.prepare("SELECT id FROM temp.created_rigs").all() as { id: string }[]).map((r) => r.id);
  };
  const storedDeletes = (db: Db): string[] =>
    (db.prepare("SELECT rig_id AS rigId FROM events WHERE type = 'rig.deleted' ORDER BY seq").all() as { rigId: string }[]).map((r) => r.rigId);

  it.each(["service_boot_failed", "compose_project_conflict"])("workspaces-43k2.15 %s rollback: rig.deleted is stored and broadcast for the created rig", async (code) => {
    const { db, rigRepo, inst, eventBus } = setup();
    try {
      const told: string[] = [];
      eventBus.subscribe((event) => { if (event.type === "rig.deleted") told.push(event.rigId); });
      const createdRigs = recordCreatedRigs(db);
      const result = await inst.instantiate(RigSpecCodec.serialize(makeRigSpec({ name: "rollback-event-rig" })), RIG_ROOT, {
        prelaunchHook: () => Promise.resolve({ ok: false, code, message: "test: service boot refused" }),
      });
      expect(result).toMatchObject({ ok: false, code });
      const created = createdRigs();
      expect(created).toHaveLength(1);
      expect(rigRepo.getRig(mintRigId(must(created[0])))).toBeNull();
      expect(storedDeletes(db)).toEqual(created);
      expect(told).toEqual(created);
    } finally { db.close(); }
  });

  it("workspaces-43k2.15 every member failed rollback: rig.deleted is stored and broadcast for the created rig", async () => {
    const { db, rigRepo, inst, adapter, tmux, eventBus } = setup();
    try {
      tmux.probeSession = vi.fn(() => Promise.resolve({ state: "absent" as const }));
      adapter.project = vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [{ effectiveId: "x", error: "disk full" }] }));
      const told: string[] = [];
      eventBus.subscribe((event) => { if (event.type === "rig.deleted") told.push(event.rigId); });
      const createdRigs = recordCreatedRigs(db);
      const result = await inst.instantiate(RigSpecCodec.serialize(makeRigSpec({ name: "all-failed-event-rig" })), RIG_ROOT);
      expect(result.ok).toBe(false);
      const created = createdRigs();
      expect(created).toHaveLength(1);
      expect(rigRepo.getRig(mintRigId(must(created[0])))).toBeNull();
      expect(storedDeletes(db)).toEqual(created);
      expect(told).toEqual(created);
    } finally { db.close(); }
  });

  it.each(["boot-failure", "node-failure", "boot-cleanup-failure", "node-cleanup-failure", "inherited", "inherited-boot-failure"].flatMap(scenario =>
    (["leave_running", "down_and_volumes"] as const).map(policy => ({ scenario, policy })),
  ))("retains or cleans up the actual service project on failed instantiation ($scenario, $policy)", async ({ scenario, policy }) => {
    const { db, rigRepo, inst, adapter, tmux } = setup();
    try {
      tmux.probeSession = vi.fn(() => Promise.resolve({ state: "absent" as const }));
      adapter.project = vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [{ effectiveId: "x", error: "disk full" }] }));
      const commands: string[] = [];
      let currentId: string | undefined;
      const composeAdapter = new ComposeServicesAdapter(cmd => {
        commands.push(cmd);
        if (cmd.includes("down")) {
          expect(rigRepo.getServicesRecord(mintRigId(must(currentId)))).not.toBeNull();
          if (scenario.includes("cleanup-failure")) return Promise.reject(new Error("Docker unavailable during cleanup"));
        }
        if (cmd.includes("ps --format json") && (scenario.startsWith("boot-") || scenario === "inherited-boot-failure")) return Promise.reject(new Error("status failed after Compose up succeeded"));
        return Promise.resolve("");
      });
      const serviceOrchestrator = new ServiceOrchestrator({ clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, rigRepo, composeAdapter });
      const bootstrap = new BootstrapOrchestrator(bootstrapOrchestratorDeps(
        { bundleInstallFacts: new SqliteBundleInstallFacts(db, inventoryOver(db)) },
        { specFile: nodeBootstrapSpecFile, runningNameFacts: new SqliteRunningNameFacts(db, db), daemonVersion: getDaemonVersion, workspaceRepository: createNodeWorkspaceRepository(), preflightExec: nodeRuntimeProbeExec(createNodePreflightExec("bootstrap.plan.preflight")), inventory: inventoryOver(db), rigRepo, serviceOrchestrator, bootstrapRepo: stubOf<ConstructorParameters<typeof BootstrapOrchestrator>[0]["bootstrapRepo"]>({}),
          runtimeVerifier: new RuntimeVerifier({ clock: systemClock, exec: () => Promise.resolve(""), verifications: new SqliteRuntimeVerifications(db) }), installExecutor: stubOf<ConstructorParameters<typeof BootstrapOrchestrator>[0]["installExecutor"]>({}), packageInstallService: stubOf<ConstructorParameters<typeof BootstrapOrchestrator>[0]["packageInstallService"]>({}),
        },
      ));
      const predecessor = scenario.startsWith("inherited") ? rigRepo.createRig("test-rig") : undefined;
      if (predecessor) rigRepo.setServicesRecord(predecessor.id, {
        kind: "compose", specJson: "{}", rigRoot: RIG_ROOT, composeFile: "compose.yaml", projectName: "legacy-project",
      });
      const yaml = RigSpecCodec.serialize(makeRigSpec({ services: {
        kind: "compose", composeFile: "compose.yaml", downPolicy: policy,
      } }));
      type HookResult = { ok: true; rollback?: () => Promise<void> } | { ok: false; code: string; message: string; retainRig?: boolean };
      const hook = await (Object(bootstrap) as { buildServicePrelaunchHook(yaml: string, root: string, stages: unknown[], errors: string[]): Promise<((id: string, replaced: readonly string[]) => Promise<HookResult>) | undefined> })
        .buildServicePrelaunchHook(yaml, RIG_ROOT, [], []);
      expect(hook).toBeDefined();
      const result = await inst.instantiate(yaml, RIG_ROOT, { force: true, prelaunchHook: async (id, replaced) => {
        currentId = id;
        return must(hook)(id, replaced);
      } });
      expect(result.ok).toBe(false);
      const down = commands.filter(cmd => cmd.includes("down"));
      expect(down).toHaveLength(predecessor ? 0 : 1);
      expect(down.every(cmd => !cmd.includes("--volumes"))).toBe(true);
      if (scenario.includes("cleanup-failure")) {
        expect(rigRepo.getServicesRecord(mintRigId(must(currentId)))).not.toBeNull();
        expect(result).toMatchObject({ ok: false, message: expect.stringContaining("retained for recovery") as string });
      } else {
        expect(rigRepo.getRig(mintRigId(must(currentId)))).toBeNull();
      }
      if (predecessor) {
        expect(rigRepo.findUnarchivedRigsByName("test-rig").map(rig => rig.id)).toContain(predecessor.id);
        expect(commands.some(cmd => cmd.includes("-p 'legacy-project'") && cmd.includes("up -d"))).toBe(true);
        if (scenario === "inherited-boot-failure") expect(result).toMatchObject({ ok: false, message: expect.stringContaining("Compose up may have changed its runtime") as string });
      }
    } finally { db.close(); }
  });

  // NS-T05: orphan tmux sessions killed on total failure
  it("kills orphan tmux sessions on total failure", async () => {
    const files = {
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl"),
    };
    // Create a setup where startup always fails after launch
    const db = createFullTestDb();
    const composedRigRepo = composeRigRepository(db);
    const podRepo = new SqlitePodRepository(db);
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const tmuxMocks = mockTmuxMocks();
    const tmux = mockTmux(tmuxMocks);
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    // Adapter that fails at project (after launch)
    const failAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [{ effectiveId: "x", error: "disk full" }] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: vi.fn(() => Promise.resolve({ ready: true })),
      launchHarness: vi.fn((): Promise<HarnessLaunchResult> => Promise.resolve({ ok: true })),
    };
    const startupOrch = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux });
    const fsOps = mockFs(files);
    const inst = podRigInstantiatorOverSqlite(withSeatEffortReads({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, env: process.env, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { io: NODE_PATH_JUDGE_IO }, testSharedDocsRigsRoot),
      db, inventory: inventoryOver(db), composedRigRepo, podRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher, startupOrchestrator: startupOrch,
      fsOps, adapters: { "claude-code": failAdapter, "codex": failAdapter, "terminal": failAdapter },
      tmuxAdapter: tmux,
    }));

    const yaml = RigSpecCodec.serialize(makeRigSpec());
    const result = await inst.instantiate(yaml, RIG_ROOT);
    expect(result.ok).toBe(false);

    // tmux.killSession should have been called for the orphan session
    expect(tmuxMocks.killSession).toHaveBeenCalled();

    db.close();
  });

  it("removes a failed rig when its launched tmux session is already absent", async () => {
    const { db, rigRepo, inst, adapter, tmux } = setup({
      [nodePath.resolve(RIG_ROOT, "agents/impl/agent.yaml")]: agentYaml("impl"),
    });
    adapter.project.mockResolvedValue({
      projected: [], skipped: [], failed: [{ effectiveId: "x", error: "disk full" }],
    });
    tmux.probeSession = vi.fn((): Promise<SessionProbe> => Promise.resolve({ state: "absent" }));
    const killSession = vi.fn((): Promise<TmuxResult> => Promise.resolve({ ok: false, code: "guard_target_unknown", message: "ambiguous target" }));
    tmux.killSession = killSession;
    const prior = rigRepo.createRig("test-rig");

    const result = await inst.instantiate(RigSpecCodec.serialize(makeRigSpec()), RIG_ROOT);

    expect(result.ok).toBe(false);
    expect(adapter.project).toHaveBeenCalled();
    expect(killSession).not.toHaveBeenCalled();
    expect(rigRepo.findRigsByName("test-rig").map((rig) => rig.id)).toEqual([prior.id]);
    expect(rigRepo.findUnarchivedRigsByName("test-rig").map((rig) => rig.id)).toEqual([prior.id]);
    db.close();
  });

  it("retains a failed rig when the tmux server cannot be reached", async () => {
    const { db, rigRepo, inst, adapter, tmux } = setup({
      [nodePath.resolve(RIG_ROOT, "agents/impl/agent.yaml")]: agentYaml("impl"),
    });
    adapter.project.mockResolvedValue({
      projected: [], skipped: [], failed: [{ effectiveId: "x", error: "disk full" }],
    });
    tmux.probeSession = vi.fn((): Promise<SessionProbe> => Promise.resolve({
      state: "transport_unavailable", cause: "no server running on /tmp/tmux-501/default",
    }));
    const killSession = vi.fn((): Promise<TmuxResult> => Promise.resolve({ ok: true }));
    tmux.killSession = killSession;
    const prior = rigRepo.createRig("test-rig");

    const result = await inst.instantiate(RigSpecCodec.serialize(makeRigSpec()), RIG_ROOT);

    expect(result.ok).toBe(false);
    expect(adapter.project).toHaveBeenCalled();
    expect(killSession).not.toHaveBeenCalled();
    expect(rigRepo.findRigsByName("test-rig")).toHaveLength(2);
    expect(rigRepo.findUnarchivedRigsByName("test-rig")).toHaveLength(1);
    expect(rigRepo.findUnarchivedRigsByName("test-rig")[0]?.id).not.toBe(prior.id);
    db.close();
  });

  it("retains a failed rig if the tmux server vanishes between probe and kill", async () => {
    const { db, rigRepo, inst, adapter, tmux } = setup({
      [nodePath.resolve(RIG_ROOT, "agents/impl/agent.yaml")]: agentYaml("impl"),
    });
    adapter.project.mockResolvedValue({
      projected: [], skipped: [], failed: [{ effectiveId: "x", error: "disk full" }],
    });
    tmux.probeSession = vi.fn((): Promise<SessionProbe> => Promise.resolve({ state: "present" }));
    const killSession = vi.fn((): Promise<TmuxResult> => Promise.resolve({
      ok: false, code: "session_not_found", message: "no server running on /tmp/tmux-501/default", server: "not_running",
    }));
    tmux.killSession = killSession;
    const prior = rigRepo.createRig("test-rig");

    const result = await inst.instantiate(RigSpecCodec.serialize(makeRigSpec()), RIG_ROOT);

    expect(result.ok).toBe(false);
    expect(killSession).toHaveBeenCalled();
    expect(rigRepo.findRigsByName("test-rig")).toHaveLength(2);
    expect(rigRepo.findUnarchivedRigsByName("test-rig")[0]?.id).not.toBe(prior.id);
    db.close();
  });

  // workspaces-91qk: the rollback reads the kill result's typed `server` answer, never tmux's wording.
  it.each([
    ["retains", "the kill reports the terminal server not running in other words", { message: "the terminal server is down", server: "not_running" as const }, 2],
    ["removes", "the kill reports a missing session whose message mentions no server running", { message: "no server running on /tmp/tmux-501/default" }, 1],
  ] as const)("%s a failed rig when %s", async (_verb, _label, failure, rigs) => {
    const { db, rigRepo, inst, adapter, tmux } = setup({
      [nodePath.resolve(RIG_ROOT, "agents/impl/agent.yaml")]: agentYaml("impl"),
    });
    adapter.project.mockResolvedValue({
      projected: [], skipped: [], failed: [{ effectiveId: "x", error: "disk full" }],
    });
    tmux.probeSession = vi.fn((): Promise<SessionProbe> => Promise.resolve({ state: "present" }));
    const killSession = vi.fn((): Promise<TmuxResult> => Promise.resolve({ ok: false, code: "session_not_found", ...failure }));
    tmux.killSession = killSession;
    rigRepo.createRig("test-rig");

    const result = await inst.instantiate(RigSpecCodec.serialize(makeRigSpec()), RIG_ROOT);

    expect(result.ok).toBe(false);
    expect(killSession).toHaveBeenCalled();
    expect(rigRepo.findRigsByName("test-rig")).toHaveLength(rigs);
    db.close();
  });

  // Agent Starter v1 vertical M1 — forward-compat smoke. A member spec
  // carrying the new `starter_ref` field (normalized as `starterRef`)
  // must pass through pod-aware instantiation without breaking the
  // existing pipeline. M1 only lands schema + resolver scaffolding; M2
  // wires `starterRef` into the launch path. This test verifies M1 does
  // not regress existing instantiation when the new field is present.
  //
  // R2 repair: assert the serialized YAML actually contains
  // `starter_ref:` before instantiation. The R1 codec dropped the field
  // (false-proof), so this assertion was added in R2 alongside the codec
  // emission fix. Without this assertion the smoke would be a hollow
  // pass — the existing pipeline always handled YAML without
  // `starter_ref:` already.
  it("forward-compat: pod with starter_ref on a member instantiates without error AND the codec emits it (R2 repair)", async () => {
    // M2 update: the resolver now actively reads the registry when
    // starterRef is set (M2.1/M2.2 wiring). Provide a fixture registry
    // entry so the resolver succeeds; the smoke proves the field flows
    // through to launch without breaking the existing pipeline. The
    // dedicated end-to-end + abort behaviors live in
    // agent-starter-instantiator.test.ts; this test stays as a
    // forward-compat regression catch.
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const tmpRegistry = fs.mkdtempSync(path.join(os.tmpdir(), "starter-fwd-compat-"));
    fs.writeFileSync(path.join(tmpRegistry, "fixture-starter.yaml"), `draft: false
starter_id: fixture-starter
runtime: claude-code
manifest_id: openrig-builder-base
manifest_version: "0.2"
session_source:
  mode: fork
  ref:
    kind: native_id
    value: "fwd-compat-fixture"
captured_at: 2026-05-01T00:00:00Z
captured_by: fixture
ready_check_evidence: ../evidence/fixture.md
status: captured
state: 2-named
`);
    process.env["OPENRIG_AGENT_STARTER_ROOT"] = tmpRegistry;
    try {
      const { db, inst, rigRepo } = setup();
      const yaml = RigSpecCodec.serialize(makeRigSpec({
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
      }));
      // R2: prove the serialized YAML actually carries the new field, then
      // verify instantiation still succeeds with it present.
      expect(yaml).toContain("starter_ref:");
      expect(yaml).toContain("fixture-starter");
      const result = await inst.instantiate(yaml, RIG_ROOT);
      expect(result.ok).toBe(true);
      if (result.ok) {
        const rig = rigRepo.getRig(result.result.rigId);
        expect(rig).not.toBeNull();
        expect(must(rig).nodes).toHaveLength(1);
      }
      db.close();
    } finally {
      delete process.env["OPENRIG_AGENT_STARTER_ROOT"];
      fs.rmSync(tmpRegistry, { recursive: true, force: true });
    }
  });

  // --- Conveyor-Trust Minimal Fix (OPR.0.3.2.CT) ---
  //
  // QA baseline-deep-dogfood found `rig up conveyor --yes` dead-ends on
  // workspace-trust gate: instantiate_error AND failure tears down to
  // zero (rigs=0, nodes=0, sessions=0). The operator has nothing to
  // approve. PRD: missions/release-0.3.2/slices/conveyor-trust-minimal-fix/
  // IMPLEMENTATION-PRD.md.
  //
  // ROOT CAUSE: launchExistingAgentMember collapses
  // startupResult={ok:false, startupStatus:"attention_required"} to
  // status:"failed", then allFailed → tear down.
  //
  // MINIMAL FIX (HG-2, HG-5 gate-zero):
  //   - propagate attention_required through launchExistingAgentMember
  //   - allFailed tear-down ONLY when ALL nodes are TERMINALLY failed
  //     (attention_required nodes are recoverable; preserve rig + sessions)
  //   - the session's startup_status="attention_required" already exists
  //     (startupOrchestrator sets it); the rig is now visible via rig ps
  //     in attention_required state
  //   - HG-5: no trust-model / new-user UX / auto-trust changes — only
  //     the failure-handling path is touched

  it("HG-1 repro (PRE-FIX): all nodes hit trust-gate → instantiate_error + zero-collapse", async () => {
    // BEFORE the fix this test SHOULD have shown the broken zero-collapse.
    // Post-fix it documents the OLD behavior so the discriminator is clear.
    // This test passes post-fix because we now preserve the recoverable
    // state — it asserts the NEW expected shape (no tear-down).
    const { db, composedRigRepo, rigRepo, sessionRegistry, eventBus, podRepo, adapter, codexAdapter, tmux } = setup({
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl"),
      [`${RIG_ROOT}/agents/qa/agent.yaml`]: agentYaml("qa"),
    });
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    // Startup orchestrator that returns attention_required for ALL nodes
    // (simulates trust-gate on a disposable workspace).
    const startupOrch = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux });
    startupOrch.startNode = (input) => {
      forceStartupStatus(sessionRegistry, input.sessionId, "attention_required");
      return Promise.resolve({
        ok: false,
        startupStatus: "attention_required",
        errors: ["Harness launch requires attention: trust_gate"],
        evidence: "Claude is waiting for workspace trust approval before the session can become interactive.",
      });
    };
    const inst = podRigInstantiatorOverSqlite(withSeatEffortReads({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, env: process.env, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { io: NODE_PATH_JUDGE_IO }, testSharedDocsRigsRoot),
      db, inventory: inventoryOver(db), composedRigRepo, podRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher,
      startupOrchestrator: startupOrch,
      fsOps: mockFs({
        [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl"),
        [`${RIG_ROOT}/agents/qa/agent.yaml`]: agentYaml("qa"),
      }),
      adapters: { "claude-code": adapter, "codex": codexAdapter, "terminal": mockAdapter("terminal") },
      tmuxAdapter: tmux,
    }));

    const spec = makeRigSpec({
      pods: [{
        id: "dev", label: "Dev",
        members: [
          { id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "." },
          { id: "qa", agentRef: "local:agents/qa", profile: "default", runtime: "claude-code", cwd: "." },
        ],
        edges: [],
      }],
    });
    const yaml = RigSpecCodec.serialize(spec);
    const result = await inst.instantiate(yaml, RIG_ROOT);

    // HG-2: NO zero-collapse. The result returns ok:false with the new
    // attention_required code (not the old instantiate_error), AND the
    // rig + sessions are preserved on disk so operator can act.
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expectCode(result, "attention_required");
      expect(result.message).toMatch(/trust|attention/i);
    }
    // Rig + sessions PRESERVED — the operator can list them via rig ps.
    expect(rigRepo.listRigs()).toHaveLength(1);
    if (!result.ok) {
      const fullRig = rigRepo.getRig(result.rigId);
      expect(fullRig).not.toBeNull();
      expect(must(fullRig).nodes.length).toBe(2);
    }
    // Tmux sessions NOT killed (no cleanup pass on attention_required).
    expect(Reflect.get(tmux, "killSession")).not.toHaveBeenCalled();
    // Session rows carry startup_status='attention_required' (already
    // persisted by startupOrchestrator — pin it here to anchor the
    // approve-and-resume path).
    const sessions = db.prepare("SELECT startup_status FROM sessions").all() as { startup_status: string }[];
    expect(sessions.length).toBe(2);
    for (const s of sessions) {
      expect(s.startup_status).toBe("attention_required");
    }
    db.close();
  });

  // workspaces-o9o.3 review: a failed startup's pane tail reaches the rig up caller beside the error (paneTail on a
  // surviving rig's node results; paneTails on instantiate_error, whose message bootstrap persists), never inside it.
  describe("pane tails of failed startups (workspaces-o9o.3)", () => {
    const tail = "PANE-TAIL-SENTINEL [oh-my-zsh] Would you like to update? [Y/n]";
    function instantiator(fail: (logicalNodeId: string) => boolean, statusOf: (logicalNodeId: string) => "failed" | "attention_required" = () => "failed") {
      const ctx = setup({ [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl"), [`${RIG_ROOT}/agents/qa/agent.yaml`]: agentYaml("qa") });
      const nodeLauncher = composeNodeLauncher(composeRigRepository(ctx.db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(ctx.db, ctx.sessionRegistry), launchGenerations: testLaunchGenerations(ctx.db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry: ctx.sessionRegistry, sessionRecords: ctx.sessionRegistry.sessionRecords, eventBus: ctx.eventBus, tmuxAdapter: ctx.tmux, db: ctx.db });
      const startupOrch = composeStartupOrchestrator(composeRigRepository(ctx.db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db: ctx.db, launchObservations: new SqliteAppliedLaunchObservations(ctx.db), seatHistory: testSeatHistory(ctx.db), seatInventoryFacts: testSeatInventoryFacts(ctx.db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(ctx.db)), seatWriter: new SqliteSeatWriter(ctx.db, ctx.sessionRegistry), outboxPorts: testOutboxPorts(ctx.db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(ctx.db), sessionRecords: ctx.sessionRegistry.sessionRecords, eventBus: ctx.eventBus, tmuxAdapter: ctx.tmux });
      startupOrch.startNode = (input) => {
        const logicalId = must(must(ctx.rigRepo.getRig(input.rigId)).nodes.find((n) => n.id === input.nodeId)).logicalId;
        if (!fail(logicalId)) { forceStartupStatus(ctx.sessionRegistry, input.sessionId, "ready"); return Promise.resolve({ ok: true, startupStatus: "ready", continuityOutcome: "fresh" }); }
        const status = statusOf(logicalId);
        forceStartupStatus(ctx.sessionRegistry, input.sessionId, status);
        return Promise.resolve({ ok: false, startupStatus: status, errors: ["Readiness timeout after 30s — harness did not become interactive: x — pane tail not stored"], paneTail: tail });
      };
      const inst = podRigInstantiatorOverSqlite(withSeatEffortReads({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, env: process.env, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { io: NODE_PATH_JUDGE_IO }, testSharedDocsRigsRoot),
        db: ctx.db, inventory: inventoryOver(ctx.db), composedRigRepo: ctx.composedRigRepo, podRepo: ctx.podRepo, sessionRegistry: ctx.sessionRegistry, sessionRecords: ctx.sessionRegistry.sessionRecords, eventBus: ctx.eventBus, nodeLauncher,
        startupOrchestrator: startupOrch,
        fsOps: mockFs({ [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl"), [`${RIG_ROOT}/agents/qa/agent.yaml`]: agentYaml("qa") }),
        adapters: { "claude-code": ctx.adapter, "codex": ctx.codexAdapter, "terminal": mockAdapter("terminal") }, tmuxAdapter: ctx.tmux,
      }));
      const yaml = RigSpecCodec.serialize(makeRigSpec({ pods: [{ id: "dev", label: "Dev", members: [
        { id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "." },
        { id: "qa", agentRef: "local:agents/qa", profile: "default", runtime: "claude-code", cwd: "." },
      ], edges: [] }] }));
      return { ctx, run: () => inst.instantiate(yaml, RIG_ROOT) };
    }

    it("every seat failed: the tails ride paneTails, never the message", async () => {
      const { ctx, run } = instantiator(() => true);
      const result = await run();
      if (result.ok || result.code !== "instantiate_error") throw new Error(JSON.stringify(result));
      expect(result.message).not.toContain("PANE-TAIL-SENTINEL");
      expect(result.message).toContain("pane tail not stored");
      expect(result.paneTails).toEqual([{ logicalId: "dev.impl", paneTail: tail }, { logicalId: "dev.qa", paneTail: tail }]);
      ctx.db.close();
    });

    it("o9o.89: every seat needs attention: the tails ride paneTails, never the message or attentionNodes, and nothing stores them", async () => {
      const { ctx, run } = instantiator(() => true, () => "attention_required");
      const result = await run();
      if (result.ok || result.code !== "attention_required") throw new Error(JSON.stringify(result));
      expect(result.message).not.toContain("PANE-TAIL-SENTINEL");
      expect(JSON.stringify(result.attentionNodes)).not.toContain("PANE-TAIL-SENTINEL");
      expect((result as { paneTails?: unknown }).paneTails).toEqual([{ logicalId: "dev.impl", paneTail: tail }, { logicalId: "dev.qa", paneTail: tail }]);
      const tables = (ctx.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
      expect(tables.filter((t) => (ctx.db.prepare(`SELECT * FROM "${t}"`).all()).some((row) => JSON.stringify(row).includes("PANE-TAIL-SENTINEL")))).toEqual([]);
      ctx.db.close();
    });

    it("o9o.89: one seat needs attention and the other failed: both seats' tails ride paneTails", async () => {
      const { ctx, run } = instantiator(() => true, (id) => id === "dev.impl" ? "attention_required" : "failed");
      const result = await run();
      if (result.ok || result.code !== "attention_required") throw new Error(JSON.stringify(result));
      expect(result.attentionNodes.map((n) => n.logicalId)).toEqual(["dev.impl"]);
      expect((result as { paneTails?: unknown }).paneTails).toEqual([{ logicalId: "dev.impl", paneTail: tail }, { logicalId: "dev.qa", paneTail: tail }]);
      ctx.db.close();
    });

    it("one seat failed: its node result carries paneTail beside an error that does not", async () => {
      const { ctx, run } = instantiator((id) => id === "dev.qa");
      const result = await run();
      if (!result.ok) throw new Error(JSON.stringify(result));
      const qa = result.result.nodes.find((n) => n.logicalId === "dev.qa");
      expect(qa).toMatchObject({ status: "failed", paneTail: tail });
      expect(qa?.error).not.toContain("PANE-TAIL-SENTINEL");
      expect(result.result.nodes.find((n) => n.logicalId === "dev.impl")?.paneTail).toBeUndefined();
      ctx.db.close();
    });

    // workspaces-43k2.34 pins: `rig up <spec>` records the roster and rig.imported once each, roster first, after the
    // seats' startup has been written, on the launched path and on the attention path alike.
    function importEventsOf(ctx: ReturnType<typeof setup>, rigId: string) {
      const rows = ctx.db.prepare("SELECT type, payload FROM events WHERE rig_id = ? AND type IN ('topology.roster_recorded', 'rig.imported') ORDER BY seq")
        .all(rigId) as { type: string; payload: string }[];
      return rows.map((r) => Object.fromEntries(Object.entries(JSON.parse(r.payload) as Record<string, unknown>).filter(([key]) => key !== "rigId")));
    }
    function startupStatusesAtImport(ctx: ReturnType<typeof setup>): string[][] {
      const seen: string[][] = [];
      ctx.eventBus.subscribe((ev) => {
        if (ev.type !== "rig.imported") return;
        seen.push((ctx.db.prepare("SELECT startup_status FROM sessions ORDER BY session_name").all() as { startup_status: string }[]).map((s) => s.startup_status));
      });
      return seen;
    }
    function nodeIdsOf(ctx: ReturnType<typeof setup>, rigId: string): string[] {
      return (ctx.db.prepare("SELECT id FROM nodes WHERE rig_id = ? ORDER BY logical_id").all(rigId) as { id: string }[]).map((n) => n.id);
    }

    it("43k2.34: launched rig records the roster then rig.imported, once each, after every seat started", async () => {
      const { ctx, run } = instantiator(() => false);
      const seen = startupStatusesAtImport(ctx);
      const result = await run();
      if (!result.ok) throw new Error(JSON.stringify(result));
      const rigId = result.result.rigId;
      expect(importEventsOf(ctx, rigId)).toEqual([
        { type: "topology.roster_recorded", intendedNodeIds: nodeIdsOf(ctx, rigId), source: "materialized_topology" },
        { type: "rig.imported", specName: "test-rig", specVersion: "0.2" },
      ]);
      expect(seen).toEqual([["ready", "ready"]]);
      ctx.db.close();
    });

    it("43k2.34: attention rig records the roster then rig.imported, once each, after every seat reported attention", async () => {
      const { ctx, run } = instantiator(() => true, () => "attention_required");
      const seen = startupStatusesAtImport(ctx);
      const result = await run();
      if (result.ok || result.code !== "attention_required") throw new Error(JSON.stringify(result));
      expect(importEventsOf(ctx, result.rigId)).toEqual([
        { type: "topology.roster_recorded", intendedNodeIds: nodeIdsOf(ctx, result.rigId), source: "materialized_topology" },
        { type: "rig.imported", specName: "test-rig", specVersion: "0.2" },
      ]);
      expect(seen).toEqual([["attention_required", "attention_required"]]);
      ctx.db.close();
    });

    // workspaces-43k2.34: the import record failing (here the events table refuses rig.imported) is reported as a warning, not
    // swallowed; the rig and its seats stand; and the roster is not stored without rig.imported (one commit).
    function refuseRigImported(ctx: ReturnType<typeof setup>): void {
      ctx.db.exec("CREATE TRIGGER refuse_rig_imported BEFORE INSERT ON events WHEN NEW.type = 'rig.imported' BEGIN SELECT RAISE(ABORT, 'events refused rig.imported'); END");
    }
    const importNotRecorded = "The import of test-rig was not recorded (events refused rig.imported): the rig and its seats exist, but its rig.imported and roster events were not stored.";

    it("43k2.34: launched rig whose import record fails reports it as a warning, keeps its seats, and stores neither event", async () => {
      const { ctx, run } = instantiator(() => false);
      refuseRigImported(ctx);
      const result = await run();
      if (!result.ok) throw new Error(JSON.stringify(result));
      expect(result.result.warnings?.filter((w) => w.startsWith("The import of"))).toEqual([importNotRecorded]);
      expect(result.result.nodes.map((n) => n.status)).toEqual(["launched", "launched"]);
      expect(nodeIdsOf(ctx, result.result.rigId)).toHaveLength(2);
      expect(importEventsOf(ctx, result.result.rigId)).toEqual([]);
      ctx.db.close();
    });

    it("43k2.34: attention rig whose import record fails reports it as a warning and stores neither event", async () => {
      const { ctx, run } = instantiator(() => true, () => "attention_required");
      refuseRigImported(ctx);
      const result = await run();
      if (result.ok || result.code !== "attention_required") throw new Error(JSON.stringify(result));
      expect((result as { warnings?: string[] }).warnings).toEqual([importNotRecorded]);
      expect(importEventsOf(ctx, result.rigId)).toEqual([]);
      ctx.db.close();
    });
  });

  it("HG-3 attention_required result carries the attentionNodes list (operator approve→resume path)", async () => {
    const { db, composedRigRepo, sessionRegistry, eventBus, podRepo, adapter, codexAdapter, tmux } = setup({
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl"),
    });
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    const startupOrch = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux });
    startupOrch.startNode = (input) => {
      forceStartupStatus(sessionRegistry, input.sessionId, "attention_required");
      return Promise.resolve({
        ok: false,
        startupStatus: "attention_required",
        errors: ["Harness launch requires attention: trust_gate"],
        evidence: "Claude is waiting for workspace trust approval before the session can become interactive.",
      });
    };
    const inst = podRigInstantiatorOverSqlite(withSeatEffortReads({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, env: process.env, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { io: NODE_PATH_JUDGE_IO }, testSharedDocsRigsRoot),
      db, inventory: inventoryOver(db), composedRigRepo, podRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher,
      startupOrchestrator: startupOrch,
      fsOps: mockFs({ [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl") }),
      adapters: { "claude-code": adapter, "codex": codexAdapter, "terminal": mockAdapter("terminal") },
      tmuxAdapter: tmux,
    }));
    const yaml = RigSpecCodec.serialize(makeRigSpec());
    const result = await inst.instantiate(yaml, RIG_ROOT);

    expect(result.ok).toBe(false);
    if (!result.ok && result.code === "attention_required") {
      expect(result.message).toMatch(/inspect/i);
      expect(result.message).not.toMatch(/approve and resume|NOT failed/);
      expect(result.rigId).toBeDefined();
      expect(result.attentionNodes).toBeInstanceOf(Array);
      expect(result.attentionNodes.length).toBe(1);
      expect(must(result.attentionNodes[0]).logicalId).toBe("dev.impl");
      expect(must(result.attentionNodes[0]).sessionName).toContain("@test-rig");
    }
    db.close();
  });

  it("HG-2 mixed: one attention_required + one launched → rig preserved (ok:true) with attention warnings", async () => {
    const { db, composedRigRepo, rigRepo, sessionRegistry, eventBus, podRepo, adapter, codexAdapter, tmux } = setup({
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl"),
      [`${RIG_ROOT}/agents/qa/agent.yaml`]: agentYaml("qa"),
    });
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    const startupOrch = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux });
    const origStartNode = startupOrch.startNode.bind(startupOrch);
    let callCount = 0;
    startupOrch.startNode = async (input) => {
      callCount++;
      if (callCount === 2) {
        forceStartupStatus(sessionRegistry, input.sessionId, "attention_required");
        return {
          ok: false,
          startupStatus: "attention_required",
          errors: ["trust_gate on qa"],
          evidence: "trust prompt",
        };
      }
      return origStartNode(input);
    };
    const inst = podRigInstantiatorOverSqlite(withSeatEffortReads({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, env: process.env, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { io: NODE_PATH_JUDGE_IO }, testSharedDocsRigsRoot),
      db, inventory: inventoryOver(db), composedRigRepo, podRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher,
      startupOrchestrator: startupOrch,
      fsOps: mockFs({
        [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl"),
        [`${RIG_ROOT}/agents/qa/agent.yaml`]: agentYaml("qa"),
      }),
      adapters: { "claude-code": adapter, "codex": codexAdapter, "terminal": mockAdapter("terminal") },
      tmuxAdapter: tmux,
    }));

    const yaml = RigSpecCodec.serialize(makeRigSpec({
      pods: [{
        id: "dev", label: "Dev",
        members: [
          { id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "." },
          { id: "qa", agentRef: "local:agents/qa", profile: "default", runtime: "claude-code", cwd: "." },
        ],
        edges: [],
      }],
    }));
    const result = await inst.instantiate(yaml, RIG_ROOT);

    expect(result.ok).toBe(true);
    if (result.ok) {
      const attention = result.result.nodes.filter((n) => n.status === "attention_required");
      const launched = result.result.nodes.filter((n) => n.status === "launched");
      expect(launched.length).toBe(1);
      expect(attention.length).toBe(1);
      expect(must(attention[0]).logicalId).toBe("dev.qa");
    }
    // Rig preserved; sessions intact.
    expect(rigRepo.listRigs()).toHaveLength(1);
    expect(Reflect.get(tmux, "killSession")).not.toHaveBeenCalled();
    db.close();
  });

  it("HG-2 negative: all-TERMINALLY-failed still tears down (no regression to terminal-failure cleanup)", async () => {
    const { db, composedRigRepo, rigRepo, sessionRegistry, eventBus, podRepo, adapter, codexAdapter, tmux } = setup({
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl"),
    });
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    const startupOrch = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux });
    startupOrch.startNode = (input) => {
      forceStartupStatus(sessionRegistry, input.sessionId, "failed");
      return Promise.resolve({
        ok: false,
        startupStatus: "failed",
        errors: ["terminal failure (NOT trust-gate)"],
      });
    };
    const inst = podRigInstantiatorOverSqlite(withSeatEffortReads({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, env: process.env, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { io: NODE_PATH_JUDGE_IO }, testSharedDocsRigsRoot),
      db, inventory: inventoryOver(db), composedRigRepo, podRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher,
      startupOrchestrator: startupOrch,
      fsOps: mockFs({ [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl") }),
      adapters: { "claude-code": adapter, "codex": codexAdapter, "terminal": mockAdapter("terminal") },
      tmuxAdapter: tmux,
    }));
    const yaml = RigSpecCodec.serialize(makeRigSpec());
    const result = await inst.instantiate(yaml, RIG_ROOT);

    // Terminal-failure tear-down preserved (no regression to existing
    // cleanup path).
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("instantiate_error");
    }
    expect(rigRepo.listRigs()).toHaveLength(0);
    db.close();
  });

  it("HG-2 negative: at least one terminal failure + at least one attention_required → rig PRESERVED (recoverable wins over tear-down)", async () => {
    const { db, composedRigRepo, rigRepo, sessionRegistry, eventBus, podRepo, adapter, codexAdapter, tmux } = setup({
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl"),
      [`${RIG_ROOT}/agents/qa/agent.yaml`]: agentYaml("qa"),
    });
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    const startupOrch = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux });
    let callCount = 0;
    startupOrch.startNode = (input) => {
      callCount++;
      if (callCount === 1) {
        forceStartupStatus(sessionRegistry, input.sessionId, "failed");
        return Promise.resolve({ ok: false, startupStatus: "failed", errors: ["terminal failure"] });
      }
      forceStartupStatus(sessionRegistry, input.sessionId, "attention_required");
      return Promise.resolve({
        ok: false,
        startupStatus: "attention_required",
        errors: ["trust_gate"],
        evidence: "trust prompt",
      });
    };
    const inst = podRigInstantiatorOverSqlite(withSeatEffortReads({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, env: process.env, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { io: NODE_PATH_JUDGE_IO }, testSharedDocsRigsRoot),
      db, inventory: inventoryOver(db), composedRigRepo, podRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher,
      startupOrchestrator: startupOrch,
      fsOps: mockFs({
        [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl"),
        [`${RIG_ROOT}/agents/qa/agent.yaml`]: agentYaml("qa"),
      }),
      adapters: { "claude-code": adapter, "codex": codexAdapter, "terminal": mockAdapter("terminal") },
      tmuxAdapter: tmux,
    }));
    const yaml = RigSpecCodec.serialize(makeRigSpec({
      pods: [{
        id: "dev", label: "Dev",
        members: [
          { id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "." },
          { id: "qa", agentRef: "local:agents/qa", profile: "default", runtime: "claude-code", cwd: "." },
        ],
        edges: [],
      }],
    }));
    const result = await inst.instantiate(yaml, RIG_ROOT);

    // ANY attention_required means recoverable — preserve rig even if
    // other nodes terminally failed.
    expect(rigRepo.listRigs()).toHaveLength(1);
    // The operator can still see + approve the attention_required node.
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("attention_required");
    }
    db.close();
  });

  // r2-B1 (slice-06 BLOCKING 1): the REAL rig-up door is instantiate(), not
  // materializeValidatedSpec — the bootstrap apply path calls instantiate()
  // (bootstrap-orchestrator.ts), so an installer wired only into materialize
  // ships defaults on import/expand and NOT on `rig up`. This pin drives
  // instantiate() with a REAL temp spec dir carrying topology/ defaults and
  // asserts the files land under the resolved topology root on the REAL fs.
  it("r2-B1: instantiate() — the rig-up door — installs the spec's topology defaults under topology.root", async () => {
    const realFs = await import("node:fs");
    const os = await import("node:os");
    const nodePath = await import("node:path");
    const specDir = realFs.mkdtempSync(nodePath.join(os.tmpdir(), "s06-spec-"));
    const topoRoot = realFs.mkdtempSync(nodePath.join(os.tmpdir(), "s06-topo-"));
    try {
      realFs.mkdirSync(nodePath.join(specDir, "topology", "rig"), { recursive: true });
      realFs.mkdirSync(nodePath.join(specDir, "topology", "instance"), { recursive: true });
      realFs.writeFileSync(nodePath.join(specDir, "topology", "rig", "CRAFT.md"), "rig default", "utf-8");
      realFs.writeFileSync(nodePath.join(specDir, "topology", "instance", "CRAFT.md"), "instance default", "utf-8");

      const files = { [`${specDir}/agents/impl/agent.yaml`]: agentYaml("impl") };
      const { db, inst } = setup(files, undefined, () => topoRoot);
      const yaml = RigSpecCodec.serialize(makeRigSpec());
      const result = await inst.instantiate(yaml, specDir);
      expect(result.ok).toBe(true);
      // The door proof: defaults exist on the REAL filesystem after rig-up.
      expect(realFs.readFileSync(nodePath.join(topoRoot, "rigs", "test-rig", "CRAFT.md"), "utf-8")).toBe("rig default");
      expect(realFs.readFileSync(nodePath.join(topoRoot, "CRAFT.md"), "utf-8")).toBe("instance default");
      db.close();
    } finally {
      realFs.rmSync(specDir, { recursive: true, force: true });
      realFs.rmSync(topoRoot, { recursive: true, force: true });
    }
  });

  it("r2-B1 control: without a topologyRootResolver, instantiate() installs nothing and still succeeds", async () => {
    const realFs = await import("node:fs");
    const os = await import("node:os");
    const nodePath = await import("node:path");
    const specDir = realFs.mkdtempSync(nodePath.join(os.tmpdir(), "s06-spec-"));
    try {
      realFs.mkdirSync(nodePath.join(specDir, "topology", "rig"), { recursive: true });
      realFs.writeFileSync(nodePath.join(specDir, "topology", "rig", "CRAFT.md"), "x", "utf-8");
      const files = { [`${specDir}/agents/impl/agent.yaml`]: agentYaml("impl") };
      const { db, inst } = setup(files);
      const result = await inst.instantiate(RigSpecCodec.serialize(makeRigSpec()), specDir);
      expect(result.ok).toBe(true);
      db.close();
    } finally {
      realFs.rmSync(specDir, { recursive: true, force: true });
    }
  });

  it.each([
    { runtime: "claude-code" as const, managedBlocks: { "claude-code": "CLAUDE.local.md" as const }, expected: "CLAUDE.local.md" },
    { runtime: "codex" as const, managedBlocks: { codex: "seat_home" as const }, expected: "seat_home" },
    { runtime: "pi" as const, managedBlocks: { pi: "seat_home" as const }, expected: "seat_home" },
  ])("persists $runtime managed_blocks destination on instantiateOnce (workspaces-aluz)", async ({ runtime, managedBlocks, expected }) => {
    const { db, rigRepo, inst } = setup();
    try {
      const yaml = RigSpecCodec.serialize(makeRigSpec({ managedBlocks }));
      const result = await inst.instantiate(yaml, RIG_ROOT);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (!result.ok) return;
      const stored = runtime === "claude-code"
        ? rigRepo.getRigClaudeManagedBlockFile(result.result.rigId)
        : rigRepo.getRigManagedBlockDestination(result.result.rigId, runtime);
      expect(stored).toBe(expected);
    } finally {
      db.close();
    }
  });

  it("persists every rig-row metadata field on a successful instantiateOnce (workspaces-7wzh)", async () => {
    const policyPath = `${RIG_ROOT}/policies/rig-custom.md`;
    const customPolicy = [
      "---",
      "source: custom",
      "name: rig-custom",
      "surface: flag",
      "launch_posture: auto",
      "policy_schema_version: 1",
      "description: custom rig policy",
      "---",
      "body",
    ].join("\n");
    const files = {
      [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl"),
      [policyPath]: customPolicy,
    };
    const { db, rigRepo, inst } = setup(files, undefined, undefined, undefined, undefined, { specSourceTrust: FIXTURE_SPEC_SOURCE_TRUST });
    migrate(db, [workspacePrimitiveSchema]);
    try {
      const workspace = {
        workspaceRoot: RIG_ROOT,
        repos: [{ name: "main", path: RIG_ROOT, kind: "project" as const }],
        defaultRepo: "main",
      };
      const spec = makeRigSpec({
        nonInterruptive: true,
        questionPolicy: { autoAnswerAfter: 7 },
        workspace,
        managedBlocks: { "claude-code": "CLAUDE.local.md", codex: "seat_home", pi: "seat_home" },
        permissionPolicy: "policies/rig-custom.md",
      });
      const result = await inst.instantiate(RigSpecCodec.serialize(spec), RIG_ROOT, { specSourcePath: "/specs/rig.yaml" });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (!result.ok) return;
      const id = result.result.rigId;
      expect(rigRepo.getRigSpecSource(id)).toBe("/specs/rig.yaml");
      expect(rigRepo.getRigNonInterruptive(id)).toBe(true);
      expect(rigRepo.getRigQuestionAutoAnswerMinutes(id)).toBe(7);
      expect(rigRepo.getRigWorkspace(id)).toEqual(workspace);
      expect(rigRepo.getRigClaudeManagedBlockFile(id)).toBe("CLAUDE.local.md");
      expect(rigRepo.getRigManagedBlockDestination(id, "codex")).toBe("seat_home");
      expect(rigRepo.getRigManagedBlockDestination(id, "pi")).toBe("seat_home");
      expect(rigRepo.getRigPermissionPolicy(id)).toBe("policies/rig-custom.md");
      expect(rigRepo.getRigPolicyProvenance(id)).toEqual({
        origin: "custom",
        resolvedTarget: policyPath,
        declaringDir: RIG_ROOT,
        launchPosture: "auto",
        rigRef: "policies/rig-custom.md",
      });
    } finally {
      db.close();
    }
  });

  it.each([
    ["non_interruptive"],
    ["question_auto_answer_minutes"],
    ["workspace_json"],
    ["claude_managed_block_file"],
    ["codex_managed_block_destination"],
    ["pi_managed_block_destination"],
    ["permission_policy"],
    ["rig_policy_launch_posture"],
  ])("fresh instantiateOnce rolls back the rig row when writing %s aborts (workspaces-7wzh)", async (column) => {
    const { db, rigRepo, inst } = setup();
    migrate(db, [workspacePrimitiveSchema]);
    try {
      db.exec(`CREATE TRIGGER fail_rig_meta BEFORE UPDATE OF ${column} ON rigs WHEN NEW.${column} IS NOT NULL BEGIN SELECT RAISE(ABORT, 'rig-meta-fault'); END;`);
      const spec = makeRigSpec({
        nonInterruptive: true,
        questionPolicy: { autoAnswerAfter: 7 },
        workspace: { workspaceRoot: RIG_ROOT, repos: [{ name: "main", path: RIG_ROOT, kind: "project" }] },
        managedBlocks: { "claude-code": "CLAUDE.local.md", codex: "seat_home", pi: "seat_home" },
        permissionPolicy: "builtin:yolo",
      });
      const result = await inst.instantiate(RigSpecCodec.serialize(spec), RIG_ROOT);
      expect(result).toEqual({ ok: false, code: "instantiate_error", message: "rig-meta-fault" });
      expect(rigRepo.findRigsByName("test-rig")).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("workspaces-sgwi (B2/M9): instantiating and materializing a pod-aware Pi member persist declared pi.skills on the created node", async () => {
    const { db, rigRepo, inst } = setup(undefined, { pi: mockAdapter("pi") });
    try {
      const piSkills = normalizePiSkills(["!skills/**", "+skills/lessons"]);
      if (!piSkills) throw new Error("expected valid pi.skills");
      const spec = makeRigSpec({
        name: "pi-skills-rig",
        pods: [{
          id: "build",
          label: "Build",
          members: [{
            id: "impl",
            agentRef: "local:agents/impl",
            profile: "default",
            runtime: "pi",
            cwd: ".",
            piSkills,
          }],
          edges: [],
        }],
      });
      // 1. instantiate() path (inline bootstrap addNode)
      const result = await inst.instantiate(RigSpecCodec.serialize(spec), RIG_ROOT);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(JSON.stringify(result));
      const rig = rigRepo.getRig(result.result.rigId);
      const node = rig?.nodes.find((n) => n.logicalId === "build.impl");
      expect(node).toBeDefined();
      expect(rigRepo.getNodePiSkills(must(node).id)).toEqual(["!skills/**", "+skills/lessons"]);

      // 2. materialize() path (materializedMemberOptions / createMemberNode)
      const matSpec = makeRigSpec({ ...spec, name: "pi-skills-mat-rig" });
      const matRes = await inst.materialize(RigSpecCodec.serialize(matSpec), RIG_ROOT);
      expect(matRes.ok).toBe(true);
      if (!matRes.ok) throw new Error(JSON.stringify(matRes));
      const matRig = rigRepo.getRig(matRes.result.rigId);
      const matNode = matRig?.nodes.find((n) => n.logicalId === "build.impl");
      expect(matNode).toBeDefined();
      expect(rigRepo.getNodePiSkills(must(matNode).id)).toEqual(["!skills/**", "+skills/lessons"]);
    } finally {
      db.close();
    }
  });
});
