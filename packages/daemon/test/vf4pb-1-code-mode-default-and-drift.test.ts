// workspaces-vf4pb.1: Default-on Code Mode policy, launch-path preservation, and loud code_mode drift alarms.
// Written RED-at-base (dd1d0b67c4) before implementation; every test pins one real gap or ruling from #44539.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";
import { admitAnyTask, TEST_SEAT_TASK_ID } from "./helpers/admit-any-task.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { must } from "./helpers/must.js";
import { RigSpecSchema } from "../src/domain/rigspec-schema.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { RigSpecExporter } from "../src/domain/rigspec-exporter.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqliteSnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteRigTeardownStorage, nodeRigTeardownFiles } from "../src/adapters/sqlite-rig-teardown.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRestoreOrchestrator } from "../src/adapters/sqlite-restore-composition.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { EventBus } from "../src/domain/event-bus.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NodeBinding, RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { HEALTH_DETECTORS } from "../src/domain/health/health-policy.js";
import { resolveEffectiveCodeMode, resolveSpecCodeModeDeclaration } from "../src/domain/provider/ports.js";
import { specClaudeFields } from "../src/domain/seat/seat-spec-apply.js";
import { evaluateCodeModeDrift } from "../src/domain/code-mode-drift.js";
import { codexCommandIsAppServer, codexCommandResumeToken } from "../src/domain/native-process-lineage.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { decideApplySeatSpec } from "../src/domain/seat/ports.js";
import { seatPersistence, testLifecycleDeps } from "./helpers/seat-persistence.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { inventoryOver } from "./helpers/seat-inventory.js";

const RIG_ROOT = existingRigRoot("vf4pb1-rig");
const WORKSPACE = existingRigRoot("vf4pb1-ws");
const SEAT_HOME_DIR = mkdtempSync(join(tmpdir(), "vf4pb1-claude-home-"));
afterAll(() => {
  rmSync(SEAT_HOME_DIR, { recursive: true, force: true });
});

const agentYaml = (name: string): string =>
  `name: ${name}\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []`;

const rawMember = (id: string, runtime: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  agent_ref: "local:agents/impl",
  profile: "default",
  runtime,
  cwd: ".",
  ...over,
});

const rawSpec = (members: Record<string, unknown>[], name = "vf4pb1-rig"): Record<string, unknown> => ({
  version: "0.2",
  name,
  pods: [{ id: "dev", label: "Dev", members, edges: [] }],
  edges: [],
});

function recordingAdapter(runtime: string): {
  adapter: RuntimeAdapter;
  launchHarness: Mock<RuntimeAdapter["launchHarness"]>;
  preflightFreshLaunch: Mock<NonNullable<RuntimeAdapter["preflightFreshLaunch"]>>;
} {
  const launchHarness = vi.fn<RuntimeAdapter["launchHarness"]>(() => Promise.resolve({ ok: true as const }));
  const preflightFreshLaunch = vi.fn<NonNullable<RuntimeAdapter["preflightFreshLaunch"]>>(() =>
    Promise.resolve({ ok: true as const }),
  );
  const adapter: RuntimeAdapter = {
    runtime,
    listInstalled: vi.fn(() => Promise.resolve([])),
    project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
    deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
    checkReady: vi.fn(() => Promise.resolve({ ready: true })),
    launchHarness,
    preflightFreshLaunch,
  };
  return { adapter, launchHarness, preflightFreshLaunch };
}

interface HealthFindingSummary {
  detector: string;
  severity: string;
  summary: string;
  seatId?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseHealthFindings(raw: unknown): HealthFindingSummary[] {
  if (!isPlainRecord(raw) || !Array.isArray(raw["records"])) return [];
  const out: HealthFindingSummary[] = [];
  for (const item of raw["records"]) {
    if (!isPlainRecord(item)) continue;
    const scope = isPlainRecord(item["scope"]) ? item["scope"] : null;
    out.push({
      detector: typeof item["detector"] === "string" ? item["detector"] : "",
      severity: typeof item["severity"] === "string" ? item["severity"] : "",
      summary: typeof item["summary"] === "string" ? item["summary"] : "",
      ...(scope && typeof scope["seatId"] === "string" ? { seatId: scope["seatId"] } : {}),
    });
  }
  return out;
}

describe("workspaces-vf4pb.1: 3-state code_mode persistence (schema, codec, repository, exporter)", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = createFullTestDb();
  });
  afterEach(() => {
    db.close();
  });

  it("preserves explicit code_mode: false through schema normalize, codec serialize/parse, repository, and exporter", () => {
    const spec = rawSpec([
      rawMember("on", "codex", { code_mode: true }),
      rawMember("off", "codex", { code_mode: false }),
      rawMember("def", "codex"),
    ]);
    expect(RigSpecSchema.validate(spec)).toMatchObject({ valid: true, errors: [] });
    const normalized = RigSpecSchema.normalize(spec);
    const members = must(normalized.pods[0]).members;
    expect(must(members.find((m) => m.id === "on")).codeMode).toBe(true);
    expect(must(members.find((m) => m.id === "off")).codeMode).toBe(false);
    expect(must(members.find((m) => m.id === "def")).codeMode).toBeUndefined();

    const yaml = RigSpecCodec.serialize(normalized);
    expect(yaml).toMatch(/^\s+code_mode: true$/m);
    expect(yaml).toMatch(/^\s+code_mode: false$/m);
    const parsedYaml = RigSpecCodec.parse(yaml);
    if (!isPlainRecord(parsedYaml)) throw new Error("expected parsed YAML object");
    const reparsed = RigSpecSchema.normalize(parsedYaml);
    const reparsedMembers = must(reparsed.pods[0]).members;
    expect(must(reparsedMembers.find((m) => m.id === "off")).codeMode).toBe(false);
    expect(must(reparsedMembers.find((m) => m.id === "def")).codeMode).toBeUndefined();

    const composed = composeRigRepository(db);
    const rigRepo = composed.repository;
    const rig = rigRepo.createRig("tri-state");
    const pod = new SqlitePodRepository(db).createPod(rig.id, "dev", "Dev", {});
    const nOn = rigRepo.addNode(rig.id, mintLogicalId("dev.on"), {
      runtime: "codex", podId: pod.id, agentRef: "local:agents/impl", profile: "default", cwd: "/w", codeMode: true,
    });
    const nOff = rigRepo.addNode(rig.id, mintLogicalId("dev.off"), {
      runtime: "codex", podId: pod.id, agentRef: "local:agents/impl", profile: "default", cwd: "/w", codeMode: false,
    });
    const nDef = rigRepo.addNode(rig.id, mintLogicalId("dev.def"), {
      runtime: "codex", podId: pod.id, agentRef: "local:agents/impl", profile: "default", cwd: "/w",
    });

    expect(db.prepare("SELECT logical_id, code_mode FROM nodes ORDER BY logical_id").all()).toEqual([
      { logical_id: "dev.def", code_mode: null },
      { logical_id: "dev.off", code_mode: 0 },
      { logical_id: "dev.on", code_mode: 1 },
    ]);

    const loaded = must(rigRepo.getRig(rig.id)).nodes;
    expect(must(loaded.find((n) => n.id === nOn.id)).codeMode).toBe(true);
    expect(must(loaded.find((n) => n.id === nOff.id)).codeMode).toBe(false);
    expect("codeMode" in must(loaded.find((n) => n.id === nDef.id))).toBe(false);

    const exported = new RigSpecExporter({
      rigRepo,
      sessionRegistry: new SessionRegistry(new SqliteSessionRecords(db)),
      sessionRecords: new SqliteSessionRecords(db),
      podRepo: new SqlitePodRepository(db),
    }).exportRig(rig.id);
    if (!("pods" in exported)) throw new Error("expected pod-aware export");
    const exportedMembers = exported.pods.flatMap((p) => p.members);
    expect(must(exportedMembers.find((m) => m.id === "on")).codeMode).toBe(true);
    expect(must(exportedMembers.find((m) => m.id === "off")).codeMode).toBe(false);
    expect(must(exportedMembers.find((m) => m.id === "def")).codeMode).toBeUndefined();
  });
});

describe("workspaces-vf4pb.1: default-on Code Mode and preservation across every launch path", () => {
  let db: Database.Database;
  let codexRec: ReturnType<typeof recordingAdapter>;
  let piRec: ReturnType<typeof recordingAdapter>;
  let agyRec: ReturnType<typeof recordingAdapter>;
  let claudeRec: ReturnType<typeof recordingAdapter>;
  let setup: ReturnType<typeof createTestApp>;

  beforeEach(() => {
    db = createFullTestDb();
    codexRec = recordingAdapter("codex");
    piRec = recordingAdapter("pi");
    agyRec = recordingAdapter("agy");
    claudeRec = recordingAdapter("claude-code");
    setup = createTestApp(db, {
      adapters: {
        codex: codexRec.adapter,
        pi: piRec.adapter,
        agy: agyRec.adapter,
        "claude-code": claudeRec.adapter,
      },
      podInstantiatorFsOps: {
        readFile: (p: string) => {
          if (p.includes("agents/impl")) return agentYaml("impl");
          throw new Error(`Not found: ${p}`);
        },
        exists: (p: string) => p.includes("agents/impl"),
      },
    });
  });

  afterEach(() => {
    db.close();
  });

  function lastBindingFor(rec: ReturnType<typeof recordingAdapter>, logicalId: string): NodeBinding {
    const row = db.prepare<[string], { id: string }>("SELECT id FROM nodes WHERE logical_id = ?").get(logicalId);
    expect(row, `node ${logicalId} should exist`).toBeDefined();
    const calls = rec.launchHarness.mock.calls.map((c) => c[0]).filter((b) => b.nodeId === must(row).id);
    expect(calls.length, `launchHarness called for ${logicalId}`).toBeGreaterThan(0);
    return must(calls[calls.length - 1]);
  }

  it("rig up (instantiate): undeclared codex/pi/agy and claude-with-home default ON; explicit false and Claude remote_control stay OFF", async () => {
    const spec = rawSpec([
      rawMember("cx", "codex"),
      rawMember("cxoff", "codex", { code_mode: false }),
      rawMember("pi1", "pi"),
      rawMember("ag1", "agy"),
      rawMember("clhome", "claude-code", { claude_config_dir: SEAT_HOME_DIR }),
      rawMember("clrc", "claude-code", { claude_config_dir: SEAT_HOME_DIR, remote_control: true }),
      rawMember("clnohome", "claude-code"),
      rawMember("cloff", "claude-code", { claude_config_dir: SEAT_HOME_DIR, code_mode: false }),
    ]);
    const yaml = RigSpecCodec.serialize(RigSpecSchema.normalize(spec));
    const outcome = await setup.podInstantiator.instantiate(yaml, RIG_ROOT);
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);

    expect(lastBindingFor(codexRec, "dev.cx").codeMode).toBe(true);
    expect(lastBindingFor(codexRec, "dev.cxoff").codeMode).toBe(false);
    expect(lastBindingFor(piRec, "dev.pi1").codeMode).toBe(true);
    expect(lastBindingFor(agyRec, "dev.ag1").codeMode).toBe(true);
    expect(lastBindingFor(claudeRec, "dev.clhome").codeMode).toBe(true);
    expect("codeMode" in lastBindingFor(claudeRec, "dev.clrc")).toBe(false);
    expect("codeMode" in lastBindingFor(claudeRec, "dev.clnohome")).toBe(false);
    expect("codeMode" in lastBindingFor(claudeRec, "dev.cloff")).toBe(false);
  });

  it("rig expand and add_member (rig-here add-seat / surge): undeclared codex defaults ON and explicit code_mode: false stays OFF", async () => {
    const rig = setup.rigRepo.createRig("surge-rig");
    const expanded = await setup.rigExpansionService.expand({
      task: TEST_SEAT_TASK_ID,
      rigId: rig.id,
      rigRoot: RIG_ROOT,
      pod: {
        id: "qa",
        label: "QA",
        members: [
          { id: "qa1", runtime: "codex", agentRef: "local:agents/impl", profile: "default", cwd: "." },
          { id: "qaoff", runtime: "codex", agentRef: "local:agents/impl", profile: "default", cwd: ".", codeMode: false },
        ],
        edges: [],
      },
    });
    expect(expanded.ok, JSON.stringify(expanded)).toBe(true);
    expect(lastBindingFor(codexRec, "qa.qa1").codeMode).toBe(true);
    expect(lastBindingFor(codexRec, "qa.qaoff").codeMode).toBe(false);

    const added = await setup.podInstantiator.addMemberToPod(
      rig.id,
      "qa",
      rawMember("qa2", "codex"),
      RIG_ROOT,
      { admit: admitAnyTask },
    );
    expect(added.ok, JSON.stringify(added)).toBe(true);
    expect(lastBindingFor(codexRec, "qa.qa2").codeMode).toBe(true);

    const addedOff = await setup.podInstantiator.addMemberToPod(
      rig.id,
      "qa",
      rawMember("qa3", "codex", { code_mode: false }),
      RIG_ROOT,
      { admit: admitAnyTask },
    );
    expect(addedOff.ok, JSON.stringify(addedOff)).toBe(true);
    expect(lastBindingFor(codexRec, "qa.qa3").codeMode).toBe(false);
  });

  it("launchBinding / recordSpecLaunchConfig does NOT wipe operator set-code-mode off when spec omits code_mode", async () => {
    const outcome = await setup.podInstantiator.materializeStructured(
      rawSpec([rawMember("impl", "codex")]),
      RIG_ROOT,
    );
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    if (!outcome.ok) return;

    // Operator disables Code Mode explicitly (nodes.code_mode = 0).
    const offRes = await setup.app.request("/api/seat/set-code-mode/dev-impl%40vf4pb1-rig", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ state: "off", reason: "operator opt-out", operator: "jim@local" }),
    });
    expect(offRes.status).toBe(200);
    expect(await offRes.json()).toMatchObject({ ok: true, from: true, to: false, changed: true });
    expect(db.prepare("SELECT code_mode FROM nodes WHERE logical_id = 'dev.impl'").get()).toEqual({ code_mode: 0 });

    // Spec relaunch with code_mode omitted must preserve nodes.code_mode = 0 and launch WITHOUT codeMode.
    const specWithoutField = RigSpecSchema.normalize(rawSpec([rawMember("impl", "codex")]));
    const pod = must(specWithoutField.pods[0]);
    const nodeId = must(db.prepare<[], { id: string }>("SELECT id FROM nodes WHERE logical_id = 'dev.impl'").get()).id;
    const launched = await setup.podInstantiator.launchBinding({
      rigId: mintRigId(outcome.result.rigId),
      rigSpec: specWithoutField,
      rigRoot: RIG_ROOT,
      pod,
      member: must(pod.members[0]),
      qualifiedId: mintLogicalId("dev.impl"),
      nodeId: mintNodeId(nodeId),
    });
    expect(launched.status, JSON.stringify(launched)).toBe("launched");
    expect(db.prepare("SELECT code_mode FROM nodes WHERE logical_id = 'dev.impl'").get()).toEqual({ code_mode: 0 });
    expect(lastBindingFor(codexRec, "dev.impl").codeMode).toBe(false);
  });

  it("restore fresh relaunch (fresh-primed) defaults ON for undeclared codex and respects explicit code_mode: false", async () => {
    for (const explicitFalse of [false, true]) {
      const rdb = createFullTestDb();
      try {
        const composedRigRepo = composeRigRepository(rdb);
        const rigRepo = composedRigRepo.repository;
        const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(rdb));
        const eventBus = new EventBus(new SqliteRigEventLog(rdb));
        const snapshotRepo = new SqliteSnapshotRepository(rdb);
        const checkpointStore = new SqliteCheckpointStore(rdb);
        const snapshotCapture = new SqliteSnapshotCapture({
          db: rdb,
          podRepo: new SqlitePodRepository(rdb),
          composedRigRepo: composeRigRepository(rdb),
          sessionRegistry,
          sessionRecords: sessionRegistry.sessionRecords,
          eventBus,
          snapshotRepo,
          checkpointStore,
          continuityStates: new SqliteContinuityStates(rdb),
        });
        const rig = rigRepo.createRig("fresh-restore-cx");
        rdb.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("dev-pod", rig.id, "Dev");
        const node = rigRepo.addNode(rig.id, mintLogicalId("dev.cx"), {
          runtime: "codex",
          podId: "dev-pod",
          cwd: WORKSPACE,
          ...(explicitFalse ? { codeMode: false } : {}),
        });
        const name = "dev-cx@fresh-restore-cx";
        const old = sessionRegistry.registerSession(node.id, mintSessionName(name));
        forceSessionStatus(sessionRegistry, old.id, "running");
        seedSeatBinding(sessionRegistry, node.id, { tmuxSession: name, tmuxPane: "%old" });
        rdb.prepare(
          "INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)",
        ).run(node.id, "[]", "[]", "[]", "codex");

        let live = true;
        const tmux = stubOf<TmuxAdapter>({
          hasSession: vi.fn(() => Promise.resolve(live)),
          probeSession: vi.fn(() => Promise.resolve({ state: live ? ("present" as const) : ("absent" as const) })),
          killSession: vi.fn(() => {
            live = false;
            return Promise.resolve({ ok: true as const });
          }),
          createSession: vi.fn(() => {
            live = true;
            return Promise.resolve({ ok: true as const });
          }),
          listSessions: vi.fn(() => Promise.resolve([])),
          listWindows: vi.fn(() => Promise.resolve([])),
          listPanes: vi.fn(() => Promise.resolve([{ id: "%new", index: 0, cwd: "/", width: 80, height: 24, active: true }])),
          getPaneCommand: vi.fn(() => Promise.resolve("codex")),
          capturePaneContent: vi.fn(() => Promise.resolve("")),
          get sendMessage() {
            return senderAlias(this, "sendText");
          },
          sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
          get submitInput() {
            return submitAlias(this);
          },
          sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
        });
        const down = await new RigTeardownOrchestrator({
          platform: process.platform,
          sessionRecords: new SqliteSessionRecords(rdb),
          storage: new SqliteRigTeardownStorage(rdb),
          files: nodeRigTeardownFiles,
          rigRepo,
          rigRecords: new SqliteRigRecords(rdb, composedRigRepo),
          eventBus,
          snapshotCapture,
          tmuxAdapter: tmux,
        }).teardown(rig.id);
        expect(down.errors).toEqual([]);

        const rec = recordingAdapter("codex");
        const restoreHost = fixedHostEnvironment({ openrigHome: join(SEAT_HOME_DIR, ".openrig") });
        const nodeLauncher = composeNodeLauncher(composeRigRepository(rdb), {
          cwdFs: nodeCwdFs,
          projectRigFiles: nodeProjectRigFiles,
          seatWriter: new SqliteSeatWriter(rdb, sessionRegistry),
          launchGenerations: testLaunchGenerations(rdb),
          host: restoreHost,
          credentialFiles: TMP_CREDENTIAL_FILES,
          codexSeatHomeFs: nodeCodexSeatHomeFs,
          sessionRegistry,
          sessionRecords: sessionRegistry.sessionRecords,
          eventBus,
          tmuxAdapter: tmux,
          db: rdb,
        });
        const restore = composeRestoreOrchestrator(
          withSeatEffortReads({
            launchObservations: new SqliteAppliedLaunchObservations(rdb),
            seatHistory: testSeatHistory(rdb),
            seatInventoryFacts: testSeatInventoryFacts(rdb),
            nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(rdb)),
            ...testSeatStartupPorts(rdb),
            seatWriter: new SqliteSeatWriter(rdb, sessionRegistry),
            startupSleep: () => Promise.resolve(),
            outboxPorts: testOutboxPorts(rdb),
            host: restoreHost,
            db: rdb,
            composedRigRepo,
            sessionRecords: sessionRegistry.sessionRecords,
            eventBus,
            snapshotRepo,
            snapshotCapture,
            checkpointStore,
            nodeLauncher,
            tmuxAdapter: tmux,
            claudeResume: new ClaudeResumeAdapter(tmux, { settleMs: 1 }),
            codexResume: new CodexResumeAdapter(tmux, { settleMs: 1 }),
          }),
        ).orchestrator;

        const up = await restore.restore(must(down.snapshotId), {
          adapters: { codex: rec.adapter },
          freshLogicalIds: [mintLogicalId("dev.cx")],
        });
        if (!up.ok) throw new Error(up.message);
        expect(up.result.nodes[0], JSON.stringify(up.result.nodes[0])).toMatchObject({ status: "fresh-primed" });
        const binding = must(rec.launchHarness.mock.calls[0])[0];
        if (explicitFalse) expect(binding.codeMode).toBe(false);
        else expect(binding.codeMode).toBe(true);
      } finally {
        rdb.close();
      }
    }
  });
});

describe("workspaces-vf4pb.1: loud code_mode drift in rig ps inventory and rig health", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = createFullTestDb();
  });
  afterEach(() => {
    db.close();
  });

  it("flags running seats whose sessions.code_mode disagrees with effective declared code_mode in both inventory and health", async () => {
    expect([...HEALTH_DETECTORS]).toContain("seat.code-mode-drift");

    const setup = createTestApp(db);
    const rig = setup.rigRepo.createRig("drift-rig");

    // 1. Codex seat with undeclared code_mode (default ON) running WITHOUT Code Mode -> DRIFTED!
    const nDriftedDefault = setup.rigRepo.addNode(rig.id, mintLogicalId("verify.qa2"), {
      runtime: "codex",
      cwd: WORKSPACE,
    });
    db.prepare(
      "INSERT INTO sessions (id, node_id, session_name, status, startup_status, code_mode) VALUES ('s-drift-def', ?, 'verify-qa2@drift-rig', 'running', 'ready', NULL)",
    ).run(nDriftedDefault.id);

    // 2. Codex seat with explicit code_mode=0 (OFF) running WITH Code Mode -> DRIFTED!
    const nDriftedExplicitOff = setup.rigRepo.addNode(rig.id, mintLogicalId("build.off"), {
      runtime: "codex",
      cwd: WORKSPACE,
      codeMode: false,
    });
    db.prepare(
      "INSERT INTO sessions (id, node_id, session_name, status, startup_status, code_mode) VALUES ('s-drift-off', ?, 'build-off@drift-rig', 'running', 'ready', 1)",
    ).run(nDriftedExplicitOff.id);

    // 3. Aligned Codex seat (default ON, launched ON) -> ALIGNED!
    const nAligned = setup.rigRepo.addNode(rig.id, mintLogicalId("build.ok"), {
      runtime: "codex",
      cwd: WORKSPACE,
    });
    db.prepare(
      "INSERT INTO sessions (id, node_id, session_name, status, startup_status, code_mode) VALUES ('s-aligned', ?, 'build-ok@drift-rig', 'running', 'ready', 1)",
    ).run(nAligned.id);

    // 4. Claude seat with remote_control=true (stays OFF) launched WITHOUT Code Mode -> ALIGNED!
    const nClaudeRc = setup.rigRepo.addNode(rig.id, mintLogicalId("exec.cos"), {
      runtime: "claude-code",
      cwd: WORKSPACE,
      remoteControl: true,
      claudeConfigDir: SEAT_HOME_DIR,
    });
    db.prepare(
      "INSERT INTO sessions (id, node_id, session_name, status, startup_status, code_mode) VALUES ('s-rc', ?, 'exec-cos@drift-rig', 'running', 'ready', NULL)",
    ).run(nClaudeRc.id);

    // 5. Stopped Codex seat -> NOT APPLICABLE (no false drift alarm).
    const nStopped = setup.rigRepo.addNode(rig.id, mintLogicalId("build.down"), {
      runtime: "codex",
      cwd: WORKSPACE,
    });
    db.prepare(
      "INSERT INTO sessions (id, node_id, session_name, status, startup_status, code_mode) VALUES ('s-down', ?, 'build-down@drift-rig', 'exited', 'ready', NULL)",
    ).run(nStopped.id);

    // Check NodeInventoryEntry (rig ps source of truth)
    const entries = setup.seatInventory.ofRig(rig.id);
    const byLogical = (id: string) => must(entries.find((e) => e.logicalId === id));
    const driftOf = (id: string) => byLogical(id).codeModeDrift;

    expect(driftOf("verify.qa2")).toMatchObject({
      state: "drifted",
      declared: true,
      launched: false,
      declarationSource: "default",
    });
    expect(driftOf("build.off")).toMatchObject({
      state: "drifted",
      declared: false,
      launched: true,
      declarationSource: "explicit",
    });
    expect(driftOf("build.ok")).toMatchObject({
      state: "aligned",
      declared: true,
      launched: true,
      declarationSource: "default",
    });
    expect(driftOf("exec.cos")).toMatchObject({
      state: "aligned",
      declared: false,
      launched: false,
    });
    expect(driftOf("build.down")).toMatchObject({
      state: "not_applicable",
    });

    // Check GET /api/health (rig health source of truth)
    const healthRes = await setup.app.request("/api/health?limit=50");
    expect(healthRes.status).toBe(200);
    const driftFindings = parseHealthFindings(await healthRes.json()).filter((r) => r.detector === "seat.code-mode-drift");
    expect(driftFindings).toHaveLength(2);
    expect(driftFindings.map((r) => r.seatId ?? "").sort()).toEqual(
      [nDriftedDefault.id, nDriftedExplicitOff.id].sort(),
    );
    for (const finding of driftFindings) {
      expect(finding.severity).toBe("warning");
      expect(finding.summary).toContain("Code Mode drift");
    }
  });
});

describe("workspaces-vf4pb.1: pure policy & drift matrix + fresh relaunch + in-place restart preservation", () => {
  it("resolveEffectiveCodeMode covers every runtime, opt-out, Claude remote_control, kernel, and home rule", () => {
    expect(resolveEffectiveCodeMode({ runtime: "codex" })).toBe(true);
    expect(resolveEffectiveCodeMode({ runtime: "pi" })).toBe(true);
    expect(resolveEffectiveCodeMode({ runtime: "agy" })).toBe(true);
    expect(resolveEffectiveCodeMode({ runtime: "codex", declared: false })).toBe(false);
    expect(resolveEffectiveCodeMode({ runtime: "pi", declared: false })).toBe(false);
    expect(resolveEffectiveCodeMode({ runtime: "agy", declared: false })).toBe(false);
    expect(resolveEffectiveCodeMode({ runtime: "claude-code", claudeConfigDir: "/seat-home" })).toBe(true);
    expect(resolveEffectiveCodeMode({ runtime: "claude-code", claudeConfigDir: "/seat-home", declared: false })).toBe(false);
    expect(resolveEffectiveCodeMode({ runtime: "claude-code", claudeConfigDir: "/seat-home", remoteControl: true })).toBe(false);
    expect(resolveEffectiveCodeMode({ runtime: "claude-code", claudeConfigDir: "/seat-home", rigName: "kernel" })).toBe(false);
    expect(resolveEffectiveCodeMode({ runtime: "claude-code", claudeConfigDir: null })).toBe(false);
    expect(resolveEffectiveCodeMode({ runtime: "claude-code", declared: true })).toBe(true);
    expect(resolveEffectiveCodeMode({ runtime: "terminal" })).toBe(false);
    expect(resolveEffectiveCodeMode({ runtime: "stub" })).toBe(false);
    expect(resolveEffectiveCodeMode({ runtime: null })).toBe(false);
  });

  it("evaluateCodeModeDrift distinguishes aligned, drifted (default & explicit), and not_applicable", () => {
    expect(evaluateCodeModeDrift({
      runtime: "codex", rigName: "openrig", sessionStatus: "running", nodeCodeMode: null, sessionCodeMode: false,
    })).toMatchObject({ state: "drifted", declared: true, launched: false, declarationSource: "default" });
    expect(evaluateCodeModeDrift({
      runtime: "codex", rigName: "openrig", sessionStatus: "running", nodeCodeMode: false, sessionCodeMode: true,
    })).toMatchObject({ state: "drifted", declared: false, launched: true, declarationSource: "explicit" });
    expect(evaluateCodeModeDrift({
      runtime: "codex", rigName: "openrig", sessionStatus: "running", nodeCodeMode: null, sessionCodeMode: true,
    })).toMatchObject({ state: "aligned", declared: true, launched: true, declarationSource: "default" });
    expect(evaluateCodeModeDrift({
      runtime: "claude-code", rigName: "openrig", sessionStatus: "running", nodeCodeMode: null, nodeRemoteControl: true, nodeClaudeConfigDir: "/home", sessionCodeMode: false,
    })).toMatchObject({ state: "aligned", declared: false, launched: false, declarationSource: "default" });
    expect(evaluateCodeModeDrift({
      runtime: "codex", rigName: "openrig", sessionStatus: "exited", nodeCodeMode: null, sessionCodeMode: false,
    })).toMatchObject({ state: "not_applicable" });
    expect(evaluateCodeModeDrift({
      runtime: "terminal", rigName: "openrig", sessionStatus: "running", nodeCodeMode: null, sessionCodeMode: false,
    })).toMatchObject({ state: "not_applicable" });
  });

  it("SeatLifecycleService.restartInPlace carries sessions.code_mode onto buildResumeCommand binding (never drops Code Mode on keep-conversation restart)", async () => {
    // review-284 F1: the keep-conversation restart pins the recorded mode whatever the seat declares; off is pinned off for Codex.
    for (const [launchedInCodeMode, declared] of [[true, undefined], [false, false], [false, undefined], [false, true]] as const) {
      const rdb = createFullTestDb();
      try {
        const composed = composeRigRepository(rdb);
        const rigRepo = composed.repository;
        const sessionRecords = new SqliteSessionRecords(rdb);
        const sessionRegistry = new SessionRegistry(sessionRecords);
        const eventBus = new EventBus(new SqliteRigEventLog(rdb));
        const rig = rigRepo.createRig("r");
        const node = rigRepo.addNode(rig.id, mintLogicalId("dev.codex"), {
          runtime: "codex",
          cwd: WORKSPACE,
          ...(declared !== undefined ? { codeMode: declared } : {}),
        });
        const sessionName = mintSessionName("dev-codex@r");
        const session = sessionRegistry.registerSession(node.id, sessionName);
        // The launch records the mode it ran with (startup-orchestrator recordCodeMode); registration alone keeps the declaration.
        sessionRecords.recordCodeMode(session.id, launchedInCodeMode);
        forceSessionStatus(sessionRegistry, session.id, "running");
        seedSeatBinding(sessionRegistry, node.id, { tmuxSession: sessionName, tmuxPane: "%0" });
        const token = "019a0000-0000-7000-8000-000000000099";
        updateResumeToken(sessionRegistry, session.id, "codex_id", token);
        expect(sessionRecords.sessionCodeModeOf(session.id)).toBe(launchedInCodeMode);

        const seenBindings: NodeBinding[] = [];
        const codexAdapter = {
          runtime: "codex",
          listInstalled: vi.fn(() => Promise.resolve([])),
          project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
          deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
          checkReady: vi.fn(() => Promise.resolve({ ready: true })),
          launchHarness: vi.fn(() => Promise.resolve({ ok: true as const })),
          buildResumeCommand: vi.fn((binding: NodeBinding) => {
            seenBindings.push(binding);
            const core = `codex --no-daemon resume ${token}`;
            return Promise.resolve({ ok: true as const, core, command: core });
          }),
          sendResumeCommand: vi.fn(() => Promise.resolve({ ok: true as const })),
          verifyResumeInPane: vi.fn(() => Promise.resolve({ ok: true as const })),
        };
        const tmux = stubOf<TmuxAdapter>({
          hasSession: vi.fn(() => Promise.resolve(true)),
          probeSession: vi.fn(() => Promise.resolve({ state: "present" as const })),
          listPanes: vi.fn(() => Promise.resolve([{ id: "%0", index: 0, cwd: WORKSPACE, width: 80, height: 24, active: true }])),
          getPanePid: vi.fn(() => Promise.resolve(101)),
          getSessionEnv: vi.fn(() => Promise.resolve(undefined)),
          capturePaneContent: vi.fn(() => Promise.resolve("")),
          sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
          sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
          killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
          createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
          listSessions: vi.fn(() => Promise.resolve([])),
          listWindows: vi.fn(() => Promise.resolve([])),
          getPaneCommand: vi.fn(() => Promise.resolve("codex")),
        });
        const host = fixedHostEnvironment({ openrigHome: join(SEAT_HOME_DIR, ".openrig") });
        const lifecycle = new SeatLifecycleService(testLifecycleDeps({
          ...seatPersistence(rdb, composed),
          ...testSeatStartupPorts(rdb),
          inventory: inventoryOver(rdb),
          rigRepo,
          sessionRecords,
          seats: new SqliteSeatReader(rdb),
          seatWriter: new SqliteSeatWriter(rdb, sessionRegistry),
          eventBus,
          tmuxAdapter: tmux,
          host,
          runtimeAdapters: { codex: codexAdapter },
          clock: systemClock,
          listProcesses: () => Promise.resolve([
            {
              pid: 101,
              ppid: 1,
              pgid: 101,
              tpgid: 101,
              executableName: "codex",
              command: `/usr/bin/codex --no-daemon resume ${token}`,
              startedAt: "Mon Oct 12 21:00:00 2026",
            },
          ]),
          inPlaceRestartIo: {
            readProcess: () => Promise.resolve({ cwd: WORKSPACE, exe: "/usr/bin/codex", env: { CODEX_HOME: join(SEAT_HOME_DIR, ".codex") }, apiKeyEnvNames: [] }),
            seatCwdFault: () => null,
            findRollout: () => null,
            signalPid: () => Promise.resolve({ ok: true as const }),
            signalPaneProcess: () => Promise.resolve({ ok: true as const }),
            isPaneDead: () => Promise.resolve(false),
            readRestartCause: () => null,
            clearRestartCause: () => ({ cleared: true }),
            prepareRestartCause: () => ({ ok: true as const, id: "attempt-1" }),
          },
        }));

        const plan = await lifecycle.restartInPlace({ seatRef: "dev-codex@r", plan: true });
        expect(seenBindings, JSON.stringify(plan)).toHaveLength(1);
        expect(must(seenBindings[0]).codeMode, `recorded ${String(launchedInCodeMode)}, declared ${String(declared)}`).toBe(launchedInCodeMode);
      } finally {
        rdb.close();
      }
    }
  });

  it("upgrade transition on existing pre-upgrade NULL row: live NULL session stays conversation-locked and alarms drift until fresh launch or explicit opt-out", async () => {
    const rdb = createFullTestDb();
    try {
      const codexRec = recordingAdapter("codex");
      const setup = createTestApp(rdb, {
        adapters: { codex: codexRec.adapter },
        podInstantiatorFsOps: {
          readFile: (p: string) => {
            if (p.includes("agents/impl")) return agentYaml("impl");
            throw new Error(`Not found: ${p}`);
          },
          exists: (p: string) => p.includes("agents/impl"),
        },
      });
      // Simulate a pre-upgrade rig row already in SQLite: nodes.code_mode = NULL, live session sessions.code_mode = NULL.
      const rig = setup.rigRepo.createRig("pre-upgrade-rig");
      rdb.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd, code_mode) VALUES ('n-legacy-cx', ?, 'build.impl', 'codex', ?, NULL)").run(rig.id, WORKSPACE);
      rdb.prepare("INSERT INTO sessions (id, node_id, session_name, status, startup_status, resume_type, resume_token, code_mode) VALUES ('00000000000000000000000001', 'n-legacy-cx', 'build-impl@pre-upgrade-rig', 'running', 'ready', 'codex_thread', 'thr-legacy-1', NULL)").run();

      // 1. Existing NULL row is now interpreted as default-on, so live NULL session immediately triggers loud drift in both rig ps and rig health.
      const entryBefore = must(setup.seatInventory.ofRig(rig.id).find((e) => e.nodeId === "n-legacy-cx"));
      expect(entryBefore.codeModeDrift).toMatchObject({
        state: "drifted",
        declared: true,
        launched: false,
        declarationSource: "default",
      });
      const healthBefore = parseHealthFindings(await (await setup.app.request("/api/health?limit=50")).json());
      expect(healthBefore.filter((r) => r.detector === "seat.code-mode-drift" && r.seatId === "n-legacy-cx")).toHaveLength(1);

      // 2. Resumed-conversation lock stays unchanged: existing conversation 'thr-legacy-1' still reads false.
      expect(setup.sessionRecords.conversationCodeModeOf("thr-legacy-1")).toBe(false);
      expect(setup.sessionRecords.sessionCodeModeOf("00000000000000000000000001")).toBe(false);

      // 3. Operator explicit opt-out writes 0 and immediately clears the drift alarm without restarting the live seat.
      const optOutRes = await setup.app.request("/api/seat/set-code-mode/build-impl%40pre-upgrade-rig", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state: "off", reason: "keep legacy seat standard", operator: "jim@local" }),
      });
      expect(optOutRes.status).toBe(200);
      expect(rdb.prepare("SELECT code_mode FROM nodes WHERE id = 'n-legacy-cx'").get()).toEqual({ code_mode: 0 });
      const entryAfterOptOut = must(setup.seatInventory.ofRig(rig.id).find((e) => e.nodeId === "n-legacy-cx"));
      expect(entryAfterOptOut.codeModeDrift).toMatchObject({
        state: "aligned",
        declared: false,
        launched: false,
        declarationSource: "explicit",
      });
      const healthAfterOptOut = parseHealthFindings(await (await setup.app.request("/api/health?limit=50")).json());
      expect(healthAfterOptOut.filter((r) => r.detector === "seat.code-mode-drift" && r.seatId === "n-legacy-cx")).toHaveLength(0);

      // 4. Switching back ON re-raises drift on the old live session, and registering a fresh launched session stamps code_mode=1 and clears drift.
      const reEnableRes = await setup.app.request("/api/seat/set-code-mode/build-impl%40pre-upgrade-rig", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state: "on", reason: "adopt Code Mode on next fresh launch", operator: "jim@local" }),
      });
      expect(reEnableRes.status).toBe(200);
      expect(must(setup.seatInventory.ofRig(rig.id).find((e) => e.nodeId === "n-legacy-cx")).codeModeDrift).toMatchObject({
        state: "drifted",
        declared: true,
        launched: false,
        declarationSource: "explicit",
      });
      const freshSession = setup.sessionRegistry.registerSession(mintNodeId("n-legacy-cx"), mintSessionName("build-impl@pre-upgrade-rig"));
      forceSessionStatus(setup.sessionRegistry, freshSession.id, "running");
      expect(setup.sessionRecords.sessionCodeModeOf(freshSession.id)).toBe(true);
      expect(must(setup.seatInventory.ofRig(rig.id).find((e) => e.nodeId === "n-legacy-cx")).codeModeDrift).toMatchObject({
        state: "aligned",
        declared: true,
        launched: true,
        declarationSource: "explicit",
      });
    } finally {
      rdb.close();
    }
  });

  it("F001: decideApplySeatSpec and writeClaudeRetainedFields preserve tri-state nodes.code_mode (1 / 0 / NULL)", () => {
    const rdb = createFullTestDb();
    try {
      const composed = composeRigRepository(rdb);
      const rigRepo = composed.repository;
      const rig = rigRepo.createRig("f001-rig");
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.cl"), {
        runtime: "claude-code",
        cwd: WORKSPACE,
        claudeConfigDir: SEAT_HOME_DIR,
      });

      const baseMember = {
        id: "cl",
        agentRef: "local:agents/impl",
        profile: "default",
        runtime: "claude-code",
        cwd: ".",
        claudeConfigDir: SEAT_HOME_DIR,
      };
      const retainedNow = () => ({
        ...rigRepo.getNodeClaudeRetainedFields(node.id),
        codeModeDeclaration: rigRepo.getNodeCodeModeDeclaration(node.id),
      });

      // 1. NULL (default-on) + spec `code_mode: false` -> changed: true, writes 0 (explicit opt-out).
      const d1 = decideApplySeatSpec({
        phase: "decision",
        member: { ...baseMember, codeMode: false },
        retainedIdentity: { agentRef: node.agentRef, profile: node.profile },
        facts: { kind: "claude-code", retained: retainedNow() },
      });
      expect(d1.fields.find((f) => f.field === "code_mode")).toEqual({
        field: "code_mode",
        retained: [],
        spec: ["false"],
        changed: true,
      });
      expect(d1.retainedWrite.runtime).toBe("claude-code");
      if (d1.retainedWrite.runtime === "claude-code") {
        expect(rigRepo.setNodeClaudeRetainedFields(node.id, d1.retainedWrite.fields)).toBe(true);
      }
      expect(rdb.prepare<[], { code_mode: number | null }>("SELECT code_mode FROM nodes WHERE logical_id = 'dev.cl'").get()).toEqual({ code_mode: 0 });
      expect(rigRepo.getNodeCodeModeDeclaration(node.id)).toBe(false);

      // 2. Explicit opt-out (0) + spec omitting code_mode while turning on ask_in_modal -> preserves 0 (never wipes opt-out to NULL).
      const d2 = decideApplySeatSpec({
        phase: "decision",
        member: { ...baseMember, askInModal: true },
        retainedIdentity: { agentRef: node.agentRef, profile: node.profile },
        facts: { kind: "claude-code", retained: retainedNow() },
      });
      expect(d2.fields.find((f) => f.field === "code_mode")).toEqual({
        field: "code_mode",
        retained: ["false"],
        spec: ["false"],
        changed: false,
      });
      if (d2.retainedWrite.runtime === "claude-code") {
        expect(rigRepo.setNodeClaudeRetainedFields(node.id, d2.retainedWrite.fields)).toBe(true);
      }
      expect(rdb.prepare<[], { code_mode: number | null }>("SELECT code_mode FROM nodes WHERE logical_id = 'dev.cl'").get()).toEqual({ code_mode: 0 });

      // 3. Explicit 1 + spec `code_mode: false` -> writes 0 (NOT NULL).
      expect(composed.connection.setNodeCodeMode(node.id, true)).toBe(true);
      const d3 = decideApplySeatSpec({
        phase: "decision",
        member: { ...baseMember, codeMode: false },
        retainedIdentity: { agentRef: node.agentRef, profile: node.profile },
        facts: { kind: "claude-code", retained: retainedNow() },
      });
      expect(d3.fields.find((f) => f.field === "code_mode")?.changed).toBe(true);
      if (d3.retainedWrite.runtime === "claude-code") {
        expect(rigRepo.setNodeClaudeRetainedFields(node.id, d3.retainedWrite.fields)).toBe(true);
      }
      expect(rdb.prepare<[], { code_mode: number | null }>("SELECT code_mode FROM nodes WHERE logical_id = 'dev.cl'").get()).toEqual({ code_mode: 0 });
    } finally {
      rdb.close();
    }
  });

  it("F002: StartupOrchestrator.startNode enforces Claude home default-on and kernel Claude refusal directly", async () => {
    const rdb = createFullTestDb();
    try {
      const setup = createTestApp(rdb);
      const userRig = setup.rigRepo.createRig("user-rig");
      const clHomeNode = setup.rigRepo.addNode(userRig.id, mintLogicalId("dev.cl"), {
        runtime: "claude-code",
        cwd: WORKSPACE,
        claudeConfigDir: SEAT_HOME_DIR,
      });
      const kernelRig = setup.rigRepo.createRig("kernel");
      const kernelNode = setup.rigRepo.addNode(kernelRig.id, mintLogicalId("exec.cos"), {
        runtime: "claude-code",
        cwd: WORKSPACE,
        claudeConfigDir: SEAT_HOME_DIR,
      });

      const clHomeSession = setup.sessionRegistry.registerSession(clHomeNode.id, mintSessionName("dev-cl@user-rig"));
      const kernelSession = setup.sessionRegistry.registerSession(kernelNode.id, mintSessionName("exec-cos@kernel"));

      const claudeRec = recordingAdapter("claude-code");
      const orchestrator = must(setup.appDependencies.startupOrchestrator);

      const plan = { runtime: "claude-code", cwd: WORKSPACE, entries: [], startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [] };

      // 1. Direct startNode with binding.codeMode === undefined on claude-code with claudeConfigDir -> defaults ON.
      const resUser = await orchestrator.startNode({
        rigId: userRig.id,
        nodeId: clHomeNode.id,
        sessionId: clHomeSession.id,
        binding: { id: "b-u", nodeId: clHomeNode.id, tmuxSession: mintSessionName("dev-cl@user-rig"), tmuxWindow: null, tmuxPane: null, updatedAt: clHomeSession.createdAt, cwd: WORKSPACE },
        adapter: claudeRec.adapter,
        plan,
        resolvedStartupFiles: [],
        startupActions: [],
        isRestore: false,
        sessionName: mintSessionName("dev-cl@user-rig"),
      });
      expect(resUser.ok).toBe(true);
      expect(must(claudeRec.launchHarness.mock.calls[0])[0].codeMode).toBe(true);

      // 2. Direct startNode on kernel Claude seat even with binding.codeMode === true -> refuses Code Mode (OFF).
      const resKernel = await orchestrator.startNode({
        rigId: kernelRig.id,
        nodeId: kernelNode.id,
        sessionId: kernelSession.id,
        binding: { id: "b-k", nodeId: kernelNode.id, tmuxSession: mintSessionName("exec-cos@kernel"), tmuxWindow: null, tmuxPane: null, updatedAt: kernelSession.createdAt, cwd: WORKSPACE, codeMode: true },
        adapter: claudeRec.adapter,
        plan,
        resolvedStartupFiles: [],
        startupActions: [],
        isRestore: false,
        sessionName: mintSessionName("exec-cos@kernel"),
      });
      expect(resKernel.ok).toBe(true);
      expect("codeMode" in must(claudeRec.launchHarness.mock.calls[1])[0]).toBe(false);
      expect(setup.sessionRecords.sessionCodeModeOf(kernelSession.id)).toBe(false);
    } finally {
      rdb.close();
    }
  });

  it("F003: continuesConversation registration and attention_required resume never stamp default-on sessions.code_mode = 1", async () => {
    const rdb = createFullTestDb();
    try {
      const setup = createTestApp(rdb);
      const rig = setup.rigRepo.createRig("f003-rig");
      const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.cx"), {
        runtime: "codex",
        cwd: WORKSPACE,
      });
      // Prior standard-mode conversation (sessions.code_mode = NULL).
      rdb.prepare("INSERT INTO sessions (id, node_id, session_name, status, startup_status, resume_type, resume_token, code_mode) VALUES ('00000000000000000000000001', ?, 'dev-cx@f003-rig', 'exited', 'ready', 'codex_id', 'conv-std-1', NULL)").run(node.id);

      // Registering a resume session (continuesConversation: true) must NOT eagerly stamp code_mode = 1.
      const resuming = setup.sessionRecords.registerSession(node.id, mintSessionName("dev-cx@f003-rig"), {
        continuesConversation: true,
      });
      expect(setup.sessionRecords.sessionCodeModeOf(resuming.id)).toBe(false);

      // Resuming conv-std-1 through StartupOrchestrator when launchHarness pauses on attention_required keeps sessions.code_mode = NULL.
      const launchHarness = vi.fn<RuntimeAdapter["launchHarness"]>(() =>
        Promise.resolve({ ok: false as const, error: "auth prompt", recovery: "attention_required" as const }),
      );
      const adapter: RuntimeAdapter = {
        runtime: "codex",
        listInstalled: vi.fn(() => Promise.resolve([])),
        project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
        deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
        checkReady: vi.fn(() => Promise.resolve({ ready: true })),
        launchHarness,
      };
      const orchestrator = must(setup.appDependencies.startupOrchestrator);
      const plan = { runtime: "codex", cwd: WORKSPACE, entries: [], startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [] };
      const res = await orchestrator.startNode({
        rigId: rig.id,
        nodeId: node.id,
        sessionId: resuming.id,
        binding: { id: "b-r", nodeId: node.id, tmuxSession: mintSessionName("dev-cx@f003-rig"), tmuxWindow: null, tmuxPane: null, updatedAt: resuming.createdAt, cwd: WORKSPACE },
        adapter,
        plan,
        resolvedStartupFiles: [],
        startupActions: [],
        isRestore: true,
        sessionName: mintSessionName("dev-cx@f003-rig"),
        resumeToken: "conv-std-1",
        resumeType: "codex_id",
        allowFreshFallback: false,
      });
      expect(res.ok).toBe(false);
      expect(res.startupStatus).toBe("attention_required");
      // review-284 F1 ruling: a Codex conversation recorded off resumes pinned off (--disable), so the record matches what runs.
      expect(must(launchHarness.mock.calls[0])[0].codeMode).toBe(false);
      expect(setup.sessionRecords.sessionCodeModeOf(resuming.id)).toBe(false);

      forceSessionStatus(setup.sessionRegistry, resuming.id, "running");
      expect(must(setup.seatInventory.ofRig(rig.id).find((e) => e.nodeId === node.id)).codeModeDrift).toMatchObject({
        state: "drifted",
        declared: true,
        launched: false,
        declarationSource: "default",
      });
    } finally {
      rdb.close();
    }
  });

  it("DDD-r2 F001 & F002: recordSpecLaunchConfig clears stale code_mode=1 when remote_control=true, and startNode falls back to persisted nodes.remote_control", async () => {
    const rdb = createFullTestDb();
    try {
      const claudeRec = recordingAdapter("claude-code");
      const setup = createTestApp(rdb, {
        adapters: { "claude-code": claudeRec.adapter },
        podInstantiatorFsOps: {
          readFile: (p: string) => {
            if (p.includes("agents/impl")) return agentYaml("impl");
            throw new Error(`Not found: ${p}`);
          },
          exists: (p: string) => p.includes("agents/impl"),
        },
      });
      // Materialize Claude seat with explicit code_mode=true + own home.
      const mat = await setup.podInstantiator.materializeStructured(
        rawSpec([rawMember("cos", "claude-code", { code_mode: true, claude_config_dir: SEAT_HOME_DIR })], "rc-clear-rig"),
        RIG_ROOT,
      );
      expect(mat.ok, JSON.stringify(mat)).toBe(true);
      if (!mat.ok) return;
      const nodeId = must(rdb.prepare<[], { id: string }>("SELECT id FROM nodes WHERE logical_id = 'dev.cos'").get()).id;
      expect(rdb.prepare<[], { code_mode: number | null; remote_control: number | null }>("SELECT code_mode, remote_control FROM nodes WHERE logical_id = 'dev.cos'").get()).toEqual({ code_mode: 1, remote_control: null });

      // Relaunch from spec that enables remote_control: true (omitting code_mode): must clear code_mode=1 so both never coexist.
      const rcSpec = RigSpecSchema.normalize(rawSpec([rawMember("cos", "claude-code", { remote_control: true, claude_config_dir: SEAT_HOME_DIR })], "rc-clear-rig"));
      const pod = must(rcSpec.pods[0]);
      const launched = await setup.podInstantiator.launchBinding({
        rigId: mintRigId(mat.result.rigId),
        rigSpec: rcSpec,
        rigRoot: RIG_ROOT,
        pod,
        member: must(pod.members[0]),
        qualifiedId: mintLogicalId("dev.cos"),
        nodeId: mintNodeId(nodeId),
      });
      expect(launched.status, JSON.stringify(launched)).toBe("launched");
      expect(rdb.prepare<[], { code_mode: number | null; remote_control: number | null }>("SELECT code_mode, remote_control FROM nodes WHERE logical_id = 'dev.cos'").get()).toEqual({ code_mode: null, remote_control: 1 });
      expect("codeMode" in must(claudeRec.launchHarness.mock.calls[claudeRec.launchHarness.mock.calls.length - 1])[0]).toBe(false);

      // Direct StartupOrchestrator.startNode omitting binding.remoteControl and binding.codeMode must still respect persisted nodes.remote_control = 1.
      const s2 = setup.sessionRecords.registerSession(mintNodeId(nodeId), mintSessionName("dev-cos@rc-clear-rig"));
      const orchestrator = must(setup.appDependencies.startupOrchestrator);
      const plan = { runtime: "claude-code", cwd: WORKSPACE, entries: [], startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [] };
      const res = await orchestrator.startNode({
        rigId: mintRigId(mat.result.rigId),
        nodeId: mintNodeId(nodeId),
        sessionId: s2.id,
        binding: { id: "b-rc", nodeId: mintNodeId(nodeId), tmuxSession: mintSessionName("dev-cos@rc-clear-rig"), tmuxWindow: null, tmuxPane: null, updatedAt: s2.createdAt, cwd: WORKSPACE },
        adapter: claudeRec.adapter,
        plan,
        resolvedStartupFiles: [],
        startupActions: [],
        isRestore: false,
        sessionName: mintSessionName("dev-cos@rc-clear-rig"),
      });
      expect(res.ok).toBe(true);
      expect("codeMode" in must(claudeRec.launchHarness.mock.calls[claudeRec.launchHarness.mock.calls.length - 1])[0]).toBe(false);
      expect(setup.sessionRecords.sessionCodeModeOf(s2.id)).toBe(false);
    } finally {
      rdb.close();
    }
  });

  it("recognizes Codex --enable/--disable flags ahead of resume and app-server (vf4pb.4 + vf4pb.1 compatibility)", () => {
    expect(codexCommandResumeToken("codex --no-daemon -m gpt-5.5 --enable code_mode_host resume thread-abc-123")).toBe("thread-abc-123");
    expect(codexCommandResumeToken("codex --disable some_feature resume thread-xyz-999")).toBe("thread-xyz-999");
    expect(codexCommandIsAppServer("codex --enable code_mode_host app-server --listen unix:///tmp/codex.sock")).toBe(true);
  });

  it("review-261 F1: set-code-mode off persists nodes.code_mode=0 even when Claude is already effectively off (no home or remote_control=1) and survives later home/RC changes", async () => {
    const rdb = createFullTestDb();
    try {
      const claudeRec = recordingAdapter("claude-code");
      const { app, sessionRecords, appDependencies } = createTestApp(rdb, {
        adapters: { "claude-code": claudeRec.adapter },
      });
      rdb.prepare("INSERT INTO rigs (id, name) VALUES ('r-f1', 'f1-rig')").run();
      rdb.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('n-nohome', 'r-f1', 'dev.nohome', 'claude-code', ?)").run(WORKSPACE);
      rdb.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd, remote_control, claude_config_dir) VALUES ('n-rc', 'r-f1', 'dev.rc', 'claude-code', ?, 1, ?)").run(WORKSPACE, SEAT_HOME_DIR);

      // Both start undeclared (NULL) and effectively off (no home / remote_control=1).
      expect(rdb.prepare<[], { code_mode: number | null }>("SELECT code_mode FROM nodes WHERE id = 'n-nohome'").get()).toEqual({ code_mode: null });
      expect(rdb.prepare<[], { code_mode: number | null }>("SELECT code_mode FROM nodes WHERE id = 'n-rc'").get()).toEqual({ code_mode: null });

      // Operator explicitly opts out BOTH seats via HTTP route -> must persist nodes.code_mode = 0.
      const resNoHome = await app.request("/api/seat/set-code-mode/dev-nohome%40f1-rig", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state: "off", reason: "opt out before adding home", operator: "jim@local" }),
      });
      expect(resNoHome.status).toBe(200);
      expect(await resNoHome.json()).toMatchObject({ ok: true, from: false, to: false, changed: true });
      expect(rdb.prepare<[], { code_mode: number | null }>("SELECT code_mode FROM nodes WHERE id = 'n-nohome'").get()).toEqual({ code_mode: 0 });

      const resRc = await app.request("/api/seat/set-code-mode/dev-rc%40f1-rig", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state: "off", reason: "opt out while RC is on", operator: "jim@local" }),
      });
      expect(resRc.status).toBe(200);
      expect(await resRc.json()).toMatchObject({ ok: true, from: false, to: false, changed: true });
      expect(rdb.prepare<[], { code_mode: number | null }>("SELECT code_mode FROM nodes WHERE id = 'n-rc'").get()).toEqual({ code_mode: 0 });

      // Repeating off once nodes.code_mode is already 0 is a no-op (changed: false).
      const repeatOff = await app.request("/api/seat/set-code-mode/dev-nohome%40f1-rig", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state: "off", reason: "repeat off", operator: "jim@local" }),
      });
      expect(repeatOff.status).toBe(200);
      expect(await repeatOff.json()).toMatchObject({ ok: true, from: false, to: false, changed: false });

      // Later adding a Claude home to n-nohome and clearing remote_control on n-rc MUST keep Code Mode OFF on fresh launch!
      rdb.prepare("UPDATE nodes SET claude_config_dir = ? WHERE id = 'n-nohome'").run(SEAT_HOME_DIR);
      rdb.prepare("UPDATE nodes SET remote_control = 0 WHERE id = 'n-rc'").run();

      const orchestrator = must(appDependencies.startupOrchestrator);
      const plan = { runtime: "claude-code", cwd: WORKSPACE, entries: [], startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [] };
      for (const [nodeId, seatName] of [
        ["n-nohome", "dev-nohome@f1-rig"],
        ["n-rc", "dev-rc@f1-rig"],
      ] as const) {
        const s = sessionRecords.registerSession(mintNodeId(nodeId), mintSessionName(seatName));
        const launched = await orchestrator.startNode({
          rigId: mintRigId("r-f1"),
          nodeId: mintNodeId(nodeId),
          sessionId: s.id,
          binding: { id: `b-${nodeId}`, nodeId: mintNodeId(nodeId), tmuxSession: mintSessionName(seatName), tmuxWindow: null, tmuxPane: null, updatedAt: s.createdAt, cwd: WORKSPACE },
          adapter: claudeRec.adapter,
          plan,
          resolvedStartupFiles: [],
          startupActions: [],
          isRestore: false,
          sessionName: mintSessionName(seatName),
        });
        expect(launched.ok).toBe(true);
        expect("codeMode" in must(claudeRec.launchHarness.mock.calls[claudeRec.launchHarness.mock.calls.length - 1])[0]).toBe(false);
        expect(sessionRecords.sessionCodeModeOf(s.id)).toBe(false);
      }
    } finally {
      rdb.close();
    }
  });

  it("review-261 F2: spec refresh and apply-spec preserve explicit nodes.code_mode=0 across remote_control on -> off transitions", async () => {
    // Pure policy check: existing false survives remote_control: true when code_mode is omitted; stale true still clears to null.
    expect(resolveSpecCodeModeDeclaration({ memberCodeMode: undefined, memberRemoteControl: true, existingCodeMode: false })).toBe(false);
    expect(resolveSpecCodeModeDeclaration({ memberCodeMode: undefined, memberRemoteControl: true, existingCodeMode: true })).toBeNull();
    expect(resolveSpecCodeModeDeclaration({ memberCodeMode: undefined, memberRemoteControl: false, existingCodeMode: false })).toBe(false);

    // seat-spec-apply (`specClaudeFields`) check: existing codeModeDeclaration=false survives remote_control=true -> remote_control=false.
    const rcOnFields = specClaudeFields(
      { remoteControl: true },
      { remoteControl: false, chrome: false, askInModal: false, codeMode: false, codeModeDeclaration: false },
    );
    expect(rcOnFields.remoteControl).toBe(true);
    expect(rcOnFields.codeMode).toBe(false);
    expect(rcOnFields.codeModeDeclaration).toBe(false);

    const rcOffFields = specClaudeFields({ remoteControl: false }, rcOnFields);
    expect(rcOffFields.remoteControl).toBe(false);
    expect(rcOffFields.codeMode).toBe(false);
    expect(rcOffFields.codeModeDeclaration).toBe(false);

    // End-to-end spec refresh (`recordSpecLaunchConfig` via `launchBinding`): nodes.code_mode=0 survives remote_control: true -> omitted.
    const rdb = createFullTestDb();
    try {
      const claudeRec = recordingAdapter("claude-code");
      const setup = createTestApp(rdb, {
        adapters: { "claude-code": claudeRec.adapter },
        podInstantiatorFsOps: {
          readFile: (p: string) => {
            if (p.includes("agents/impl")) return agentYaml("impl");
            throw new Error(`Not found: ${p}`);
          },
          exists: (p: string) => p.includes("agents/impl"),
        },
      });
      const mat = await setup.podInstantiator.materializeStructured(
        rawSpec([rawMember("cos", "claude-code", { code_mode: false, claude_config_dir: SEAT_HOME_DIR })], "rc-optout-rig"),
        RIG_ROOT,
      );
      expect(mat.ok, JSON.stringify(mat)).toBe(true);
      if (!mat.ok) return;
      const nodeId = must(rdb.prepare<[], { id: string }>("SELECT id FROM nodes WHERE logical_id = 'dev.cos'").get()).id;
      expect(rdb.prepare<[string], { code_mode: number | null; remote_control: number | null }>("SELECT code_mode, remote_control FROM nodes WHERE id = ?").get(nodeId)).toEqual({ code_mode: 0, remote_control: null });

      // Spec refresh with remote_control: true and omitted code_mode -> must preserve code_mode = 0 (never erase to NULL).
      const rcOnSpec = RigSpecSchema.normalize(rawSpec([rawMember("cos", "claude-code", { remote_control: true, claude_config_dir: SEAT_HOME_DIR })], "rc-optout-rig"));
      const podOn = must(rcOnSpec.pods[0]);
      const launchOn = await setup.podInstantiator.launchBinding({
        rigId: mintRigId(mat.result.rigId),
        rigSpec: rcOnSpec,
        rigRoot: RIG_ROOT,
        pod: podOn,
        member: must(podOn.members[0]),
        qualifiedId: mintLogicalId("dev.cos"),
        nodeId: mintNodeId(nodeId),
      });
      expect(launchOn.status, JSON.stringify(launchOn)).toBe("launched");
      expect(rdb.prepare<[string], { code_mode: number | null; remote_control: number | null }>("SELECT code_mode, remote_control FROM nodes WHERE id = ?").get(nodeId)).toEqual({ code_mode: 0, remote_control: 1 });

      // Stop the seat before the next relaunch from spec removing remote_control (still omitting code_mode).
      rdb.prepare("DELETE FROM bindings WHERE node_id = ?").run(nodeId);
      rdb.prepare("UPDATE sessions SET status = 'exited' WHERE node_id = ?").run(nodeId);
      const rcOffSpec = RigSpecSchema.normalize(rawSpec([rawMember("cos", "claude-code", { claude_config_dir: SEAT_HOME_DIR })], "rc-optout-rig"));
      const podOff = must(rcOffSpec.pods[0]);
      const launchOff = await setup.podInstantiator.launchBinding({
        rigId: mintRigId(mat.result.rigId),
        rigSpec: rcOffSpec,
        rigRoot: RIG_ROOT,
        pod: podOff,
        member: must(podOff.members[0]),
        qualifiedId: mintLogicalId("dev.cos"),
        nodeId: mintNodeId(nodeId),
      });
      expect(launchOff.status, JSON.stringify(launchOff)).toBe("launched");
      expect(rdb.prepare<[string], { code_mode: number | null; remote_control: number | null }>("SELECT code_mode, remote_control FROM nodes WHERE id = ?").get(nodeId)).toEqual({ code_mode: 0, remote_control: null });
      expect("codeMode" in must(claudeRec.launchHarness.mock.calls[claudeRec.launchHarness.mock.calls.length - 1])[0]).toBe(false);
    } finally {
      rdb.close();
    }
  });
});
