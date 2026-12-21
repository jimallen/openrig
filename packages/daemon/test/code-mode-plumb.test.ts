import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeRestoreOrchestrator } from "../src/adapters/sqlite-restore-composition.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { admitAnyTask, TEST_SEAT_TASK_ID } from "./helpers/admit-any-task.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, beforeEach, afterEach, afterAll, vi, type Mock } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { RigSpecSchema } from "../src/domain/rigspec-schema.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { RigSpecExporter } from "../src/domain/rigspec-exporter.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { SqliteRigTeardownStorage, nodeRigTeardownFiles } from "../src/adapters/sqlite-rig-teardown.js";
import { ClaudeResumeAdapter, type ResumeResult } from "../src/adapters/claude-resume.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { RuntimeAdapter, NodeBinding } from "../src/domain/runtime-adapter.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";
import { probeSessionFromHasSession } from "./helpers/probe-from-has-session.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
// `code_mode: true` as a member field: the same plumbing contract as remote_control (remote-control-plumb.test.ts).
// It must survive every node-creation path, persist on the node (nodes.code_mode) and land on the launch binding, so that
// fresh, resume, restore, fork and handover launches all set CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1 (workspaces-o9o.123). What the binding
// turns into on the command line is pinned in claude-code-mode-launch.test.ts.

const RIG_ROOT = existingRigRoot("cm-rig");
const WORKSPACE = existingRigRoot("workspace");

const agentYaml = (name: string) => `name: ${name}\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []`;
const rawMember = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id, agent_ref: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: ".", ...over,
});
const rawSpec = (members: Record<string, unknown>[], name = "cm-rig"): Record<string, unknown> => ({
  version: "0.2", name, pods: [{ id: "dev", label: "Dev", members, edges: [] }], edges: [],
});

// workspaces-o9o.123 review (verify-sec2, CoS acceptance): Code Mode's one-time answer is written only into the seat's own Claude
// home, so `code_mode: true` requires a per-seat claude_config_dir, refused at spec validation like code_mode with remote_control.
const OWN_HOME = { claude_config_dir: "~/.claude-seats/cos" };
// A real directory for the paths that instantiate the node (they refuse a seat home that does not exist).
const SEAT_DIR = mkdtempSync(join(tmpdir(), "cm-seat-home-"));
const SEAT_HOME = { claude_config_dir: SEAT_DIR };
afterAll(() => { rmSync(SEAT_DIR, { recursive: true, force: true }); });

describe("code_mode: schema validation + normalization", () => {
  it("accepts `true` on a claude-code member with its own claude_config_dir and normalizes it to codeMode: true", () => {
    const spec = rawSpec([rawMember("cos", { code_mode: true, ...OWN_HOME })]);
    expect(RigSpecSchema.validate(spec)).toMatchObject({ valid: true, errors: [] });
    expect(must(must(RigSpecSchema.normalize(spec).pods[0]).members[0]).codeMode).toBe(true);
  });

  it("absent normalizes to undefined and explicit `false` preserves false (workspaces-vf4pb.1)", () => {
    const absentSpec = rawSpec([rawMember("cos")]);
    expect(RigSpecSchema.validate(absentSpec).valid).toBe(true);
    expect(must(must(RigSpecSchema.normalize(absentSpec).pods[0]).members[0]).codeMode).toBeUndefined();

    const falseSpec = rawSpec([rawMember("cos", { code_mode: false })]);
    expect(RigSpecSchema.validate(falseSpec).valid).toBe(true);
    expect(must(must(RigSpecSchema.normalize(falseSpec).pods[0]).members[0]).codeMode).toBe(false);
  });

  it.each([["yes"], ["true"], [1], [0], [null], [{}]])("rejects the non-boolean %j", (value) => {
    const result = RigSpecSchema.validate(rawSpec([rawMember("cos", { code_mode: value })]));
    expect(result.valid).toBe(false);
    expect(result.errors.join("\n")).toMatch(/pods\[0\]\.members\[0\]\.code_mode: must be a boolean/);
  });

  it.each(["codex", "pi", "agy"])("accepts `true` on cross-harness runtime %s without requiring claude_config_dir (workspaces-q0ygw.5)", (runtime) => {
    const spec = rawSpec([rawMember("cos", { runtime, code_mode: true })]);
    expect(RigSpecSchema.validate(spec)).toMatchObject({ valid: true, errors: [] });
    expect(must(must(RigSpecSchema.normalize(spec).pods[0]).members[0]).codeMode).toBe(true);
  });

  it.each(["omp", "terminal"])("rejects `true` on unsupported runtime %s", (runtime) => {
    const member = runtime === "terminal"
      ? { id: "t", runtime, agent_ref: "builtin:terminal", profile: "none", cwd: "/tmp", code_mode: true }
      : rawMember("cos", { runtime, code_mode: true });
    const result = RigSpecSchema.validate(rawSpec([member]));
    expect(result.valid).toBe(false);
    expect(result.errors.join("\n")).toMatch(/code_mode: only valid when runtime is one of/);
  });

  it("`false` on a non-claude member stays legal", () => {
    expect(RigSpecSchema.validate(rawSpec([rawMember("cos", { runtime: "codex", code_mode: false })])).valid).toBe(true);
  });

  it("refuses `true` together with remote_control: true on the same member (Code Mode turns itself off under Remote Control)", () => {
    const refused = RigSpecSchema.validate(rawSpec([rawMember("cos", { code_mode: true, remote_control: true, ...OWN_HOME })]));
    expect(refused.valid).toBe(false);
    expect(refused.errors.join("\n")).toMatch(/pods\[0\]\.members\[0\]\.code_mode: cannot be combined with remote_control/);
    // Controls: either one alone is legal, and code_mode: false beside remote_control: true is legal.
    expect(RigSpecSchema.validate(rawSpec([rawMember("cos", { code_mode: true, ...OWN_HOME })])).valid).toBe(true);
    expect(RigSpecSchema.validate(rawSpec([rawMember("cos", { remote_control: true })])).valid).toBe(true);
    expect(RigSpecSchema.validate(rawSpec([rawMember("cos", { code_mode: false, remote_control: true })])).valid).toBe(true);
  });

  it("refuses `true` without a per-seat claude_config_dir (the answer is never written into the daemon's default or selected Claude home)", () => {
    const refused = RigSpecSchema.validate(rawSpec([rawMember("cos", { code_mode: true })]));
    expect(refused.valid).toBe(false);
    expect(refused.errors.join("\n")).toMatch(/pods\[0\]\.members\[0\]\.code_mode: requires the member's own claude_config_dir/);
    // Controls: with its own home it is legal; `false` needs none.
    expect(RigSpecSchema.validate(rawSpec([rawMember("cos", { code_mode: true, ...OWN_HOME })])).valid).toBe(true);
    expect(RigSpecSchema.validate(rawSpec([rawMember("cos", { code_mode: false })])).valid).toBe(true);
  });

  it("round-trips through the codec: serialize emits `code_mode: true`; absent is not emitted", () => {
    const withFlag = RigSpecCodec.serialize(RigSpecSchema.normalize(rawSpec([rawMember("cos", { code_mode: true })])));
    expect(withFlag).toMatch(/^\s+code_mode: true$/m);
    expect(must(must(RigSpecSchema.normalize(RigSpecCodec.parse(withFlag) as Record<string, unknown>).pods[0]).members[0]).codeMode).toBe(true);
    const without = RigSpecCodec.serialize(RigSpecSchema.normalize(rawSpec([rawMember("cos")])));
    expect(without).not.toContain("code_mode");
  });
});

describe("code_mode: persistence on the node (rig repository) and export", () => {
  let db: Database.Database;
  let composedRigRepo: ReturnType<typeof composeRigRepository>;
  let rigRepo: RigRepository;
  beforeEach(() => { db = createFullTestDb(); composedRigRepo = composeRigRepository(db); rigRepo = composedRigRepo.repository; });
  afterEach(() => { db.close(); });

  it("addNode persists a declared flag; nodes that never declared it carry no key at all", () => {
    const rig = rigRepo.createRig("r");
    const on = rigRepo.addNode(rig.id, mintLogicalId("dev.on"), { runtime: "claude-code", codeMode: true });
    const off = rigRepo.addNode(rig.id, mintLogicalId("dev.off"), { runtime: "claude-code" });
    expect(db.prepare("SELECT logical_id, code_mode FROM nodes ORDER BY logical_id").all())
      .toEqual([{ logical_id: "dev.off", code_mode: null }, { logical_id: "dev.on", code_mode: 1 }]);
    const nodes = must(rigRepo.getRig(rig.id)).nodes;
    expect(must(nodes.find((n) => n.id === on.id)).codeMode).toBe(true);
    // Snapshots serialize these Node objects: an undeclared seat must be byte-identical to before.
    expect("codeMode" in must(nodes.find((n) => n.id === off.id))).toBe(false);
  });

  it("setNodeCodeMode writes tri-state 1 / 0 / NULL", () => {
    const rig = rigRepo.createRig("r");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.x"), { runtime: "claude-code" });
    expect(composedRigRepo.connection.setNodeCodeMode(node.id, true)).toBe(true);
    expect(must(must(rigRepo.getRig(rig.id)).nodes[0]).codeMode).toBe(true);
    expect(composedRigRepo.connection.setNodeCodeMode(node.id, false)).toBe(true);
    expect(must(must(rigRepo.getRig(rig.id)).nodes[0]).codeMode).toBe(false);
    expect(composedRigRepo.connection.setNodeCodeMode(node.id, null)).toBe(true);
    expect("codeMode" in must(must(rigRepo.getRig(rig.id)).nodes[0])).toBe(false);
  });

  it("the pod-aware exporter writes the declaration back into the exported member", () => {
    const rig = rigRepo.createRig("r");
    const pod = new SqlitePodRepository(db).createPod(rig.id, "dev", "Dev", {});
    rigRepo.addNode(rig.id, mintLogicalId("dev.cos"), { runtime: "claude-code", podId: pod.id, agentRef: "local:agents/impl", profile: "default", cwd: "/w", codeMode: true });
    rigRepo.addNode(rig.id, mintLogicalId("dev.plain"), { runtime: "claude-code", podId: pod.id, agentRef: "local:agents/impl", profile: "default", cwd: "/w" });
    const spec = new RigSpecExporter({ rigRepo, sessionRegistry: new SessionRegistry(new SqliteSessionRecords(db)), sessionRecords: new SqliteSessionRecords(db), podRepo: new SqlitePodRepository(db) }).exportRig(rig.id);
    if (!("pods" in spec)) throw new Error("expected the pod-aware export");
    const members = spec.pods.flatMap((p) => p.members);
    expect(must(members.find((m) => m.id === "cos")).codeMode).toBe(true);
    expect(must(members.find((m) => m.id === "plain")).codeMode).toBeUndefined();
  });
});

describe("code_mode: plumbed across the node-creation paths and onto the launch binding", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;
  let launchHarness: Mock<RuntimeAdapter["launchHarness"]>;

  beforeEach(() => {
    db = createFullTestDb();
    launchHarness = vi.fn<RuntimeAdapter["launchHarness"]>(() => Promise.resolve({ ok: true as const }));
    const adapter: RuntimeAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: vi.fn(() => Promise.resolve({ ready: true })),
      launchHarness,
    };
    setup = createTestApp(db, {
      adapters: { "claude-code": adapter },
      podInstantiatorFsOps: {
        readFile: (p: string) => { if (p.includes("agents/impl")) return agentYaml("impl"); throw new Error(`Not found: ${p}`); },
        exists: (p: string) => p.includes("agents/impl"),
      },
    });
  });
  afterEach(() => { db.close(); });

  const column = (logicalId: string): number | null => {
    const row = db.prepare("SELECT code_mode FROM nodes WHERE logical_id = ?").get(logicalId) as { code_mode: number | null } | undefined;
    expect(row, `node ${logicalId} should exist`).toBeDefined();
    return must(row).code_mode;
  };
  const launchedWith = (logicalId: string): NodeBinding => {
    const nodeId = (db.prepare("SELECT id FROM nodes WHERE logical_id = ?").get(logicalId) as { id: string }).id;
    const call = launchHarness.mock.calls.map((c) => c[0]).find((b) => b.nodeId === nodeId);
    expect(call, `launchHarness was called for ${logicalId}`).toBeDefined();
    return must(call);
  };

  it("initial pod materialize: spec -> nodes.code_mode", async () => {
    const outcome = await setup.podInstantiator.materializeStructured(rawSpec([rawMember("cos", { code_mode: true, ...SEAT_HOME }), rawMember("plain")]), RIG_ROOT);
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    expect(column("dev.cos")).toBe(1);
    expect(column("dev.plain")).toBeNull();
  });

  it("rig expand (structured fragment)", async () => {
    const rig = setup.rigRepo.createRig("cm-rig");
    const expanded = await setup.rigExpansionService.expand({ task: TEST_SEAT_TASK_ID,
      rigId: rig.id, rigRoot: RIG_ROOT,
      pod: { id: "qa", label: "QA", members: [
        { id: "asks", runtime: "claude-code", agentRef: "local:agents/impl", profile: "default", cwd: ".", codeMode: true, claudeConfigDir: SEAT_DIR },
        { id: "quiet", runtime: "claude-code", agentRef: "local:agents/impl", profile: "default", cwd: "." },
      ], edges: [] },
    });
    expect(expanded.ok, JSON.stringify(expanded)).toBe(true);
    expect(column("qa.asks")).toBe(1);
    expect(column("qa.quiet")).toBeNull();
    expect(launchedWith("qa.asks").codeMode).toBe(true);
    expect("codeMode" in launchedWith("qa.quiet")).toBe(false);
  });

  const expandViaRoute = (rigId: string, member: Record<string, unknown>) => setup.app.request(`/api/rigs/${rigId}/expand`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ task: TEST_SEAT_TASK_ID, rigRoot: RIG_ROOT, pod: { id: "web", label: "Web", members: [member], edges: [] } }),
  });
  const routeMember = (over: Record<string, unknown>) => ({ id: "m", runtime: "claude-code", agent_ref: "local:agents/impl", profile: "default", cwd: ".", ...over });

  it.each([["code_mode"], ["codeMode"]])("the HTTP expand ingress carries `%s: true` through", async (key) => {
    const rig = setup.rigRepo.createRig("cm-rig");
    const res = await expandViaRoute(rig.id, routeMember({ [key]: true, ...(key === "code_mode" ? SEAT_HOME : { claudeConfigDir: SEAT_DIR }) }));
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
    expect(column("web.m")).toBe(1);
    expect(launchedWith("web.m").codeMode).toBe(true);
  });

  it("the HTTP expand ingress: a present-invalid value is a structured 400 with zero persistence", async () => {
    const rig = setup.rigRepo.createRig("cm-rig");
    const res = await expandViaRoute(rig.id, routeMember({ code_mode: "yes" }));
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toMatch(/code_mode: must be a boolean/);
    expect(db.prepare("SELECT COUNT(*) AS c FROM nodes WHERE logical_id LIKE 'web.%'").get()).toMatchObject({ c: 0 });
    expect(launchHarness).not.toHaveBeenCalled();
  });

  it("add_member: a raw `code_mode: true` fragment lands on the node and the binding", async () => {
    const outcome = await setup.podInstantiator.materializeStructured(rawSpec([rawMember("seed")]), RIG_ROOT);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const added = await setup.podInstantiator.addMemberToPod(outcome.result.rigId, "dev", rawMember("added", { code_mode: true, ...SEAT_HOME }), RIG_ROOT, { admit: admitAnyTask });
    expect(added.ok, JSON.stringify(added)).toBe(true);
    expect(column("dev.added")).toBe(1);
    expect(launchedWith("dev.added").codeMode).toBe(true);
  });

  it.each([
    ["explicitly disabled: node declared true, member now declares code_mode: false", true, false],
    ["added: node had not declared it, the member now declares code_mode: true", false, true],
  ])("a relaunch from the spec re-syncs explicit code_mode declarations (%s)", async (_label, before, after) => {
    const outcome = await setup.podInstantiator.materializeStructured(rawSpec([rawMember("cos", before ? { code_mode: true, ...SEAT_HOME } : {})]), RIG_ROOT);
    expect(outcome.ok).toBe(true);
    expect(column("dev.cos")).toBe(before ? 1 : null);
    const rigId = (outcome as { ok: true; result: { rigId: string } }).result.rigId;
    const nodeId = (db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev.cos'").get() as { id: string }).id;
    const edited = RigSpecSchema.normalize(rawSpec([rawMember("cos", after ? { code_mode: true, ...SEAT_HOME } : { code_mode: false })]));
    const pod = must(edited.pods[0]);
    const launched = await setup.podInstantiator.launchBinding({ rigId: mintRigId(rigId), rigSpec: edited, rigRoot: RIG_ROOT, pod, member: must(pod.members[0]), qualifiedId: mintLogicalId("dev.cos"), nodeId: mintNodeId(nodeId) });
    expect(launched.status, JSON.stringify(launched)).toBe("launched");
    expect(column("dev.cos")).toBe(after ? 1 : 0);
    const binding = launchedWith("dev.cos");
    // workspaces-2cmxa / review-284 ruling: Claude stays byte-identical to base, so an opt-out pins nothing on its binding.
    if (after) expect(binding.codeMode).toBe(true);
    else expect("codeMode" in binding).toBe(false);
  });

  it("bootstrap instantiate-from-YAML (`rig up <spec>`): its own inline addNode persists it and the launch carries it", async () => {
    const yaml = RigSpecCodec.serialize(RigSpecSchema.normalize(rawSpec([rawMember("cos", { code_mode: true, ...SEAT_HOME }), rawMember("plain")])));
    const outcome = await setup.podInstantiator.instantiate(yaml, RIG_ROOT);
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    expect(column("dev.cos")).toBe(1);
    expect(column("dev.plain")).toBeNull();
    expect(launchedWith("dev.cos").codeMode).toBe(true);
    expect("codeMode" in launchedWith("dev.plain")).toBe(false);
  });
});

describe("code_mode: legacy (non-pod) restore passes the persisted declaration to the resume adapter", () => {
  const dbs: ReturnType<typeof createFullTestDb>[] = [];
  afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

  it.each([
    ["neither", false, false],
    ["code_mode only", false, true],
    ["ask_in_modal and code_mode", true, true],
  ])("%s", async (_label, askInModal, codeMode) => {
    const db = createFullTestDb(); dbs.push(db);
    const composedRigRepo = composeRigRepository(db); const rigRepo = composedRigRepo.repository;
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const snapshotRepo = new SqliteSnapshotRepository(db);
    const checkpointStore = new SqliteCheckpointStore(db);
    const snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
    const rig = rigRepo.createRig("legacy-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("cos"), { runtime: "claude-code", cwd: WORKSPACE, ...(askInModal ? { askInModal: true } : {}), ...(codeMode ? { codeMode: true } : {}) });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("cos@legacy-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    forceStartupStatus(sessionRegistry, session.id, "ready", new Date().toISOString());
    db.prepare("UPDATE sessions SET resume_type = 'claude_name', resume_token = 'tok-1' WHERE id = ?").run(session.id);
    const snapshot = snapshotCapture.captureSnapshot(rig.id, "manual");
    const partialTmux: Partial<TmuxAdapter> = {
      createSession: vi.fn(() => Promise.resolve({ ok: true as const })), killSession: vi.fn(() => Promise.resolve({ ok: true as const })), listSessions: vi.fn(() => Promise.resolve([])),
      probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => Promise.resolve(false)), sendText: vi.fn(() => Promise.resolve({ ok: true as const })), sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
      listWindows: vi.fn(() => Promise.resolve([])), listPanes: vi.fn(() => Promise.resolve([])), getPaneCommand: vi.fn(() => Promise.resolve("claude")),
    };
    const tmux = partialTmux as TmuxAdapter;
    // The resume adapters as recorders: the claude one takes every token and records its arguments; the codex one takes none.
    const calls: unknown[][] = [];
    class RecordingClaudeResume extends ClaudeResumeAdapter {
      override canResume(): boolean { return true; }
      override resume(...args: Parameters<ClaudeResumeAdapter["resume"]>): Promise<ResumeResult> { calls.push(args); return Promise.resolve({ ok: true }); }
    }
    class NoCodexResume extends CodexResumeAdapter {
      override canResume(): boolean { return false; }
    }
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    const restore = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), startupSleep: () => Promise.resolve(), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture, checkpointStore,
      nodeLauncher, tmuxAdapter: tmux, claudeResume: new RecordingClaudeResume(tmux), codexResume: new NoCodexResume(tmux) })).orchestrator;
    expect((await restore.restore(snapshot.id)).ok).toBe(true);
    expect(calls).toHaveLength(1);
    // (sessionName, resumeType, resumeToken, cwd, posture, model, permissionMode, nodeId, ...tail). Today's tail for this seat is
    // [effort=null, nonInterruptive=false, kernelAuthority=false, teamPermissionDefault=true]; code_mode adds slot 7 (and fills
    // slots 5 and 6 with the remote_control and ask_in_modal declarations); an undeclared seat keeps exactly today's call.
    const tail = must(calls[0]).slice(8);
    const expected = codeMode ? [null, false, false, true, false, askInModal, true] : [null, false, false, true];
    expect(tail).toEqual(expected);
  });
});

// workspaces-o9o.123, finding 4 (CoS ruling, verify-sec2): Code Mode is a property of the CONVERSATION. The session row records the mode
// it was launched in; every resume of that conversation uses the recorded mode, and the seat's declaration applies to the next fresh
// launch only. So `rig seat apply-spec` withdrawing code_mode never strands a live Code Mode conversation (it would exit 1 on resume),
// and declaring it never forces Code Mode onto an existing one.
describe("finding 4: a restore resumes the conversation in the mode it was launched in, whatever the seat declares now", () => {
  const dbs: ReturnType<typeof createFullTestDb>[] = [];
  afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

  it.each([
    ["launched in Code Mode, then apply-spec withdrew code_mode -> the resume still carries it", true],
    ["launched without, then apply-spec declared code_mode -> the resume does not carry it", false],
  ])("legacy (non-pod) restore: %s", async (_label, launchedInCodeMode) => {
    const db = createFullTestDb(); dbs.push(db);
    const composedRigRepo = composeRigRepository(db); const rigRepo = composedRigRepo.repository;
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const snapshotRepo = new SqliteSnapshotRepository(db);
    const checkpointStore = new SqliteCheckpointStore(db);
    const snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
    const rig = rigRepo.createRig("legacy-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("cos"), { runtime: "claude-code", cwd: WORKSPACE, ...(launchedInCodeMode ? { codeMode: true } : {}) });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("cos@legacy-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    forceStartupStatus(sessionRegistry, session.id, "ready", new Date().toISOString());
    db.prepare("UPDATE sessions SET resume_type = 'claude_name', resume_token = 'tok-1' WHERE id = ?").run(session.id);
    // `rig seat apply-spec --yes` writes the three retained Claude fields exactly like this (seat-lifecycle-service, applySpec).
    rigRepo.setNodeClaudeRetainedFields(node.id, { remoteControl: false, askInModal: false, codeMode: !launchedInCodeMode });
    const snapshot = snapshotCapture.captureSnapshot(rig.id, "manual");
    const partialTmux: Partial<TmuxAdapter> = {
      createSession: vi.fn(() => Promise.resolve({ ok: true as const })), killSession: vi.fn(() => Promise.resolve({ ok: true as const })), listSessions: vi.fn(() => Promise.resolve([])),
      probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => Promise.resolve(false)), sendText: vi.fn(() => Promise.resolve({ ok: true as const })), sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
      listWindows: vi.fn(() => Promise.resolve([])), listPanes: vi.fn(() => Promise.resolve([])), getPaneCommand: vi.fn(() => Promise.resolve("claude")),
    };
    const tmux = partialTmux as TmuxAdapter;
    const calls: unknown[][] = [];
    class RecordingClaudeResume extends ClaudeResumeAdapter {
      override canResume(): boolean { return true; }
      override resume(...args: Parameters<ClaudeResumeAdapter["resume"]>): Promise<ResumeResult> { calls.push(args); return Promise.resolve({ ok: true }); }
    }
    class NoCodexResume extends CodexResumeAdapter {
      override canResume(): boolean { return false; }
    }
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    const restore = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), startupSleep: () => Promise.resolve(), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture, checkpointStore,
      nodeLauncher, tmuxAdapter: tmux, claudeResume: new RecordingClaudeResume(tmux), codexResume: new NoCodexResume(tmux) })).orchestrator;
    expect((await restore.restore(snapshot.id)).ok).toBe(true);
    expect(calls).toHaveLength(1);
    // Slot 15 of resume(...) is codeMode; an undeclared resume keeps today's four-slot tail.
    const tail = must(calls[0]).slice(8);
    expect(tail).toEqual(launchedInCodeMode ? [null, false, false, true, false, false, true] : [null, false, false, true]);
    // The restored session row records the conversation's mode, so the NEXT resume of it decides the same way.
    const newest = db.prepare("SELECT code_mode FROM sessions WHERE node_id = ? ORDER BY rowid DESC LIMIT 1").get(node.id) as { code_mode: number | null };
    expect(newest.code_mode).toBe(launchedInCodeMode ? 1 : null);
  });

  // workspaces-2cmxa: a Codex seat that opts out restores its conversation with Codex's native code mode pinned off, unless the
  // conversation was recorded in Code Mode (the conversation lock); an undeclared seat pins nothing, as before.
  // review-284 F1 ruling: the conversation's recorded mode decides, whatever the seat declares now, and off is pinned off for Codex.
  it.each([
    ["opted out, conversation recorded without Code Mode -> pinned off", false, false, false],
    ["declared on, conversation recorded without Code Mode -> pinned off", true, false, false],
    ["undeclared, conversation recorded without Code Mode -> pinned off", undefined, false, false],
    ["opted out, conversation recorded in Code Mode -> still on", false, true, true],
    ["declared on, conversation recorded in Code Mode -> on", true, true, true],
    ["undeclared, conversation recorded in Code Mode -> on", undefined, true, true],
  ] as const)("legacy Codex restore: %s", async (_label, declared, launchedInCodeMode, expected) => {
    const db = createFullTestDb(); dbs.push(db);
    // A real home, so the Codex seat's own CODEX_HOME can be made (a Codex seat never launches on the shared home).
    // Made under SEAT_DIR, which this file's afterAll removes.
    const home = mkdtempSync(join(SEAT_DIR, "cx-restore-home-"));
    const host = fixedHostEnvironment({ homeDir: home, openrigHome: join(home, ".openrig") });
    const composedRigRepo = composeRigRepository(db); const rigRepo = composedRigRepo.repository;
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const snapshotRepo = new SqliteSnapshotRepository(db);
    const checkpointStore = new SqliteCheckpointStore(db);
    const snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
    const rig = rigRepo.createRig("legacy-cx-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("impl"), { runtime: "codex", cwd: WORKSPACE, ...(declared !== undefined ? { codeMode: declared } : {}) });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("impl@legacy-cx-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    forceStartupStatus(sessionRegistry, session.id, "ready", new Date().toISOString());
    db.prepare("UPDATE sessions SET resume_type = 'codex_id', resume_token = 'cx-tok-1', code_mode = ? WHERE id = ?").run(launchedInCodeMode ? 1 : null, session.id);
    const snapshot = snapshotCapture.captureSnapshot(rig.id, "manual");
    const partialTmux: Partial<TmuxAdapter> = {
      createSession: vi.fn(() => Promise.resolve({ ok: true as const })), killSession: vi.fn(() => Promise.resolve({ ok: true as const })), listSessions: vi.fn(() => Promise.resolve([])),
      probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => Promise.resolve(false)), sendText: vi.fn(() => Promise.resolve({ ok: true as const })), sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
      listWindows: vi.fn(() => Promise.resolve([])), listPanes: vi.fn(() => Promise.resolve([])), getPaneCommand: vi.fn(() => Promise.resolve("codex")),
    };
    const tmux = partialTmux as TmuxAdapter;
    const calls: unknown[][] = [];
    class NoClaudeResume extends ClaudeResumeAdapter {
      override canResume(): boolean { return false; }
    }
    class RecordingCodexResume extends CodexResumeAdapter {
      override canResume(): boolean { return true; }
      override resume(...args: Parameters<CodexResumeAdapter["resume"]>): ReturnType<CodexResumeAdapter["resume"]> { calls.push(args); return Promise.resolve({ ok: true }); }
    }
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host, credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    const restore = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), startupSleep: () => Promise.resolve(), outboxPorts: testOutboxPorts(db), host, db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture, checkpointStore,
      nodeLauncher, tmuxAdapter: tmux, claudeResume: new NoClaudeResume(tmux), codexResume: new RecordingCodexResume(tmux) })).orchestrator;
    const restored = await restore.restore(snapshot.id);
    expect(restored.ok, JSON.stringify(restored)).toBe(true);
    expect(calls, JSON.stringify(restored)).toHaveLength(1);
    // resume(sessionName, resumeType, resumeToken, cwd, profile, posture, model, effort, nonInterruptive, kernelAuthority,
    // teamPermissionDefault, mcpServers, codeMode): codeMode is the thirteenth argument.
    expect(must(calls[0])[12]).toBe(expected);
  });

  it.each([
    ["launched in Code Mode, then withdrawn -> the resume carries it", true],
    ["launched without, then declared -> the resume does not", false],
  ])("pod-aware restore (startNode resumes with the token): %s", async (_label, launchedInCodeMode) => {
    const db = createFullTestDb(); dbs.push(db);
    const composedRigRepo = composeRigRepository(db); const rigRepo = composedRigRepo.repository;
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const snapshotRepo = new SqliteSnapshotRepository(db);
    const checkpointStore = new SqliteCheckpointStore(db);
    const snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
    const rig = rigRepo.createRig("pod-restore");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("restore-pod", rig.id, "Test");
    const node = rigRepo.addNode(rig.id, mintLogicalId("exec.cos"), { runtime: "claude-code", podId: "restore-pod", cwd: WORKSPACE, ...(launchedInCodeMode ? { codeMode: true } : {}) });
    const name = "exec-cos@pod-restore";
    const old = sessionRegistry.registerSession(node.id, mintSessionName(name));
    forceSessionStatus(sessionRegistry, old.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: name, tmuxPane: "%old" });
    db.prepare("UPDATE sessions SET resume_type = 'claude_id', resume_token = 'conv-1' WHERE id = ?").run(old.id);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    rigRepo.setNodeClaudeRetainedFields(node.id, { remoteControl: false, askInModal: false, codeMode: !launchedInCodeMode });
    let live = true;
    const partialTmux: Partial<TmuxAdapter> = {
      hasSession: vi.fn(() => Promise.resolve(live)),
      probeSession: vi.fn(() => Promise.resolve({ state: live ? "present" as const : "absent" as const })),
      killSession: vi.fn(() => { live = false; return Promise.resolve({ ok: true as const }); }),
      createSession: vi.fn(() => { live = true; return Promise.resolve({ ok: true as const }); }),
      listSessions: vi.fn(() => Promise.resolve([])), listWindows: vi.fn(() => Promise.resolve([])),
      listPanes: vi.fn(() => Promise.resolve([{ id: "%new", index: 0, cwd: "/", width: 80, height: 24, active: true }])),
      getPaneCommand: vi.fn(() => Promise.resolve("claude")), capturePaneContent: vi.fn(() => Promise.resolve("")),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: vi.fn(() => Promise.resolve({ ok: true as const })), sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    };
    const tmux = partialTmux as TmuxAdapter;
    const down = await new RigTeardownOrchestrator({ platform: process.platform, sessionRecords: new SqliteSessionRecords(db), storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles, rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo), eventBus, snapshotCapture, tmuxAdapter: tmux }).teardown(rig.id);
    expect(down.errors).toEqual([]);
    // (A pod-aware restore never falls back to a fresh launch on its own: startNode's fallback is pinned in startup-orchestrator.test.ts.)
    const launchHarness = vi.fn<RuntimeAdapter["launchHarness"]>((_b, opts) => Promise.resolve({ ok: true as const, ...(opts.resumeToken ? { resumeToken: opts.resumeToken, resumeType: "claude_id" } : {}) }));
    const adapter: RuntimeAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: vi.fn(() => Promise.resolve({ ready: true })),
      launchHarness,
    };
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    const restore = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), startupSleep: () => Promise.resolve(), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher, tmuxAdapter: tmux, claudeResume: new ClaudeResumeAdapter(tmux, { settleMs: 1 }), codexResume: new CodexResumeAdapter(tmux, { settleMs: 1 }) })).orchestrator;
    const up = await restore.restore(must(down.snapshotId), { adapters: { "claude-code": adapter } });
    if (!up.ok) throw new Error(up.message);
    const resumeCall = launchHarness.mock.calls.find((c) => c[1].resumeToken === "conv-1");
    expect(resumeCall, JSON.stringify(launchHarness.mock.calls.map((c) => c[1]))).toBeDefined();
    if (launchedInCodeMode) expect(must(resumeCall)[0].codeMode).toBe(true);
    else expect("codeMode" in must(resumeCall)[0]).toBe(false);
    // The restored row records the conversation's mode, so its next resume decides the same way.
    const newest = db.prepare("SELECT code_mode FROM sessions WHERE node_id = ? ORDER BY rowid DESC LIMIT 1").get(node.id) as { code_mode: number | null };
    expect(newest.code_mode).toBe(launchedInCodeMode ? 1 : null);
  });
});

describe("code_mode: the pod-aware restore's FRESH relaunch (no resume token) binds the persisted declaration", () => {
  const dbs: ReturnType<typeof createFullTestDb>[] = [];
  afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

  // The same down -> snapshot -> restore chain as remote-control-lifecycle-census.test.ts, with no resume token, so restore takes the
  // fresh relaunch (the startNode binding in restore-orchestrator) instead of attemptResume.
  it.each([[true], [false]])("declared=%s", async (codeMode) => {
    const db = createFullTestDb(); dbs.push(db);
    const composedRigRepo = composeRigRepository(db); const rigRepo = composedRigRepo.repository;
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const snapshotRepo = new SqliteSnapshotRepository(db);
    const checkpointStore = new SqliteCheckpointStore(db);
    const snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
    const rig = rigRepo.createRig("fresh-restore");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("restore-pod", rig.id, "Test");
    const node = rigRepo.addNode(rig.id, mintLogicalId("exec.cos"), { runtime: "claude-code", podId: "restore-pod", cwd: WORKSPACE, ...(codeMode ? { codeMode: true } : {}) });
    const name = "exec-cos@fresh-restore";
    const old = sessionRegistry.registerSession(node.id, mintSessionName(name));
    forceSessionStatus(sessionRegistry, old.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: name, tmuxPane: "%old" });
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    let live = true;
    const partialTmux: Partial<TmuxAdapter> = {
      hasSession: vi.fn(() => Promise.resolve(live)),
      probeSession: vi.fn(() => Promise.resolve({ state: live ? "present" as const : "absent" as const })),
      killSession: vi.fn(() => { live = false; return Promise.resolve({ ok: true as const }); }),
      createSession: vi.fn(() => { live = true; return Promise.resolve({ ok: true as const }); }),
      listSessions: vi.fn(() => Promise.resolve([])),
      listWindows: vi.fn(() => Promise.resolve([])),
      listPanes: vi.fn(() => Promise.resolve([{ id: "%new", index: 0, cwd: "/", width: 80, height: 24, active: true }])),
      getPaneCommand: vi.fn(() => Promise.resolve("claude")),
      capturePaneContent: vi.fn(() => Promise.resolve("")),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
      get submitInput() { return submitAlias(this); },
      sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    };
    const tmux = partialTmux as TmuxAdapter;
    const down = await new RigTeardownOrchestrator({ platform: process.platform, sessionRecords: new SqliteSessionRecords(db), storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles, rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo), eventBus, snapshotCapture, tmuxAdapter: tmux }).teardown(rig.id);
    expect(down.errors).toEqual([]);
    const launchHarness = vi.fn<RuntimeAdapter["launchHarness"]>(() => Promise.resolve({ ok: true as const }));
    const adapter: RuntimeAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: vi.fn(() => Promise.resolve({ ready: true })),
      launchHarness,
    };
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    const restore = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), startupSleep: () => Promise.resolve(), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher, tmuxAdapter: tmux, claudeResume: new ClaudeResumeAdapter(tmux, { settleMs: 1 }), codexResume: new CodexResumeAdapter(tmux, { settleMs: 1 }) })).orchestrator;
    // `rig up --existing <rig> --fresh exec.cos`: the seat skips the resume attempt and is relaunched fresh (`fresh-primed`).
    const up = await restore.restore(must(down.snapshotId), { adapters: { "claude-code": adapter }, freshLogicalIds: [mintLogicalId("exec.cos")] });
    if (!up.ok) throw new Error(up.message);
    expect(up.result.nodes[0], JSON.stringify(up.result)).toMatchObject({ status: "fresh-primed" });
    expect(launchHarness).toHaveBeenCalledTimes(1);
    const binding = must(launchHarness.mock.calls[0])[0];
    if (codeMode) expect(binding.codeMode).toBe(true);
    else expect("codeMode" in binding).toBe(false);
  });
});
