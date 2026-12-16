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
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from "vitest";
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
// `ask_in_modal: true` as a member field: the same plumbing contract as remote_control (remote-control-plumb.test.ts).
// It must survive every node-creation path, persist on the node (nodes.ask_in_modal) and land on the launch binding, so that
// fresh, resume, restore, fork and handover launches all carry the ask-in-modal Stop hook. What the binding turns into on the
// command line is pinned in ask-in-modal-guard.test.ts.

const RIG_ROOT = existingRigRoot("aim-rig");
const WORKSPACE = existingRigRoot("workspace");

const agentYaml = (name: string) => `name: ${name}\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []`;
const rawMember = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id, agent_ref: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: ".", ...over,
});
const rawSpec = (members: Record<string, unknown>[], name = "aim-rig"): Record<string, unknown> => ({
  version: "0.2", name, pods: [{ id: "dev", label: "Dev", members, edges: [] }], edges: [],
});

describe("ask_in_modal: schema validation + normalization", () => {
  it("accepts `true` on a claude-code member and normalizes it to askInModal: true", () => {
    const spec = rawSpec([rawMember("cos", { ask_in_modal: true })]);
    expect(RigSpecSchema.validate(spec)).toMatchObject({ valid: true, errors: [] });
    expect(must(must(RigSpecSchema.normalize(spec).pods[0]).members[0]).askInModal).toBe(true);
  });

  it("absent and `false` are legal and normalize to undefined (the launch settings are unchanged)", () => {
    for (const member of [rawMember("cos"), rawMember("cos", { ask_in_modal: false })]) {
      const spec = rawSpec([member]);
      expect(RigSpecSchema.validate(spec).valid).toBe(true);
      expect(must(must(RigSpecSchema.normalize(spec).pods[0]).members[0]).askInModal).toBeUndefined();
    }
  });

  it.each([["yes"], ["true"], [1], [0], [null], [{}]])("rejects the non-boolean %j", (value) => {
    const result = RigSpecSchema.validate(rawSpec([rawMember("cos", { ask_in_modal: value })]));
    expect(result.valid).toBe(false);
    expect(result.errors.join("\n")).toMatch(/pods\[0\]\.members\[0\]\.ask_in_modal: must be a boolean/);
  });

  it.each(["codex", "pi", "omp", "terminal"])("rejects `true` on a %s member", (runtime) => {
    const member = runtime === "terminal"
      ? { id: "t", runtime, agent_ref: "builtin:terminal", profile: "none", cwd: "/tmp", ask_in_modal: true }
      : rawMember("cos", { runtime, ask_in_modal: true });
    const result = RigSpecSchema.validate(rawSpec([member]));
    expect(result.valid).toBe(false);
    expect(result.errors.join("\n")).toMatch(/ask_in_modal: only valid when runtime is "claude-code"/);
  });

  it("`false` on a non-claude member stays legal", () => {
    expect(RigSpecSchema.validate(rawSpec([rawMember("cos", { runtime: "codex", ask_in_modal: false })])).valid).toBe(true);
  });

  it("the kernel rig refuses `true` on any member (kernel seats never ask in a modal); `false` stays legal there", () => {
    const refused = RigSpecSchema.validate(rawSpec([rawMember("cos"), rawMember("op", { ask_in_modal: true })], "kernel"));
    expect(refused.valid).toBe(false);
    expect(refused.errors.join("\n")).toMatch(/pods\[0\]\.members\[1\]\.ask_in_modal: not allowed in the kernel rig/);
    expect(RigSpecSchema.validate(rawSpec([rawMember("op", { ask_in_modal: false })], "kernel")).valid).toBe(true);
    // Control: the same member is accepted in a rig with another name.
    expect(RigSpecSchema.validate(rawSpec([rawMember("op", { ask_in_modal: true })], "kernel-like")).valid).toBe(true);
  });

  it("round-trips through the codec: serialize emits `ask_in_modal: true`; absent is not emitted", () => {
    const withFlag = RigSpecCodec.serialize(RigSpecSchema.normalize(rawSpec([rawMember("cos", { ask_in_modal: true })])));
    expect(withFlag).toMatch(/^\s+ask_in_modal: true$/m);
    expect(must(must(RigSpecSchema.normalize(RigSpecCodec.parse(withFlag) as Record<string, unknown>).pods[0]).members[0]).askInModal).toBe(true);
    const without = RigSpecCodec.serialize(RigSpecSchema.normalize(rawSpec([rawMember("cos")])));
    expect(without).not.toContain("ask_in_modal");
  });
});

describe("ask_in_modal: persistence on the node (rig repository) and export", () => {
  let db: Database.Database;
  let composedRigRepo: ReturnType<typeof composeRigRepository>;
  let rigRepo: RigRepository;
  beforeEach(() => { db = createFullTestDb(); composedRigRepo = composeRigRepository(db); rigRepo = composedRigRepo.repository; });
  afterEach(() => { db.close(); });

  it("addNode persists a declared flag; nodes that never declared it carry no key at all", () => {
    const rig = rigRepo.createRig("r");
    const on = rigRepo.addNode(rig.id, mintLogicalId("dev.on"), { runtime: "claude-code", askInModal: true });
    const off = rigRepo.addNode(rig.id, mintLogicalId("dev.off"), { runtime: "claude-code" });
    expect(db.prepare("SELECT logical_id, ask_in_modal FROM nodes ORDER BY logical_id").all())
      .toEqual([{ logical_id: "dev.off", ask_in_modal: null }, { logical_id: "dev.on", ask_in_modal: 1 }]);
    const nodes = must(rigRepo.getRig(rig.id)).nodes;
    expect(must(nodes.find((n) => n.id === on.id)).askInModal).toBe(true);
    // Snapshots serialize these Node objects: an undeclared seat must be byte-identical to before.
    expect("askInModal" in must(nodes.find((n) => n.id === off.id))).toBe(false);
  });

  it("setNodeAskInModal declares and withdraws", () => {
    const rig = rigRepo.createRig("r");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.x"), { runtime: "claude-code" });
    expect(composedRigRepo.connection.setNodeAskInModal(node.id, true)).toBe(true);
    expect(must(must(rigRepo.getRig(rig.id)).nodes[0]).askInModal).toBe(true);
    expect(composedRigRepo.connection.setNodeAskInModal(node.id, false)).toBe(true);
    expect("askInModal" in must(must(rigRepo.getRig(rig.id)).nodes[0])).toBe(false);
  });

  it("the pod-aware exporter writes the declaration back into the exported member", () => {
    const rig = rigRepo.createRig("r");
    const pod = new SqlitePodRepository(db).createPod(rig.id, "dev", "Dev", {});
    rigRepo.addNode(rig.id, mintLogicalId("dev.cos"), { runtime: "claude-code", podId: pod.id, agentRef: "local:agents/impl", profile: "default", cwd: "/w", askInModal: true });
    rigRepo.addNode(rig.id, mintLogicalId("dev.plain"), { runtime: "claude-code", podId: pod.id, agentRef: "local:agents/impl", profile: "default", cwd: "/w" });
    const spec = new RigSpecExporter({ rigRepo, sessionRegistry: new SessionRegistry(new SqliteSessionRecords(db)), sessionRecords: new SqliteSessionRecords(db), podRepo: new SqlitePodRepository(db) }).exportRig(rig.id);
    if (!("pods" in spec)) throw new Error("expected the pod-aware export");
    const members = spec.pods.flatMap((p) => p.members);
    expect(must(members.find((m) => m.id === "cos")).askInModal).toBe(true);
    expect(must(members.find((m) => m.id === "plain")).askInModal).toBeUndefined();
  });
});

describe("ask_in_modal: plumbed across the node-creation paths and onto the launch binding", () => {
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
    const row = db.prepare("SELECT ask_in_modal FROM nodes WHERE logical_id = ?").get(logicalId) as { ask_in_modal: number | null } | undefined;
    expect(row, `node ${logicalId} should exist`).toBeDefined();
    return must(row).ask_in_modal;
  };
  const launchedWith = (logicalId: string): NodeBinding => {
    const nodeId = (db.prepare("SELECT id FROM nodes WHERE logical_id = ?").get(logicalId) as { id: string }).id;
    const call = launchHarness.mock.calls.map((c) => c[0]).find((b) => b.nodeId === nodeId);
    expect(call, `launchHarness was called for ${logicalId}`).toBeDefined();
    return must(call);
  };

  it("initial pod materialize: spec -> nodes.ask_in_modal", async () => {
    const outcome = await setup.podInstantiator.materializeStructured(rawSpec([rawMember("cos", { ask_in_modal: true }), rawMember("plain")]), RIG_ROOT);
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    expect(column("dev.cos")).toBe(1);
    expect(column("dev.plain")).toBeNull();
  });

  it("rig expand (structured fragment)", async () => {
    const rig = setup.rigRepo.createRig("aim-rig");
    const expanded = await setup.rigExpansionService.expand({ task: TEST_SEAT_TASK_ID,
      rigId: rig.id, rigRoot: RIG_ROOT,
      pod: { id: "qa", label: "QA", members: [
        { id: "asks", runtime: "claude-code", agentRef: "local:agents/impl", profile: "default", cwd: ".", askInModal: true },
        { id: "quiet", runtime: "claude-code", agentRef: "local:agents/impl", profile: "default", cwd: "." },
      ], edges: [] },
    });
    expect(expanded.ok, JSON.stringify(expanded)).toBe(true);
    expect(column("qa.asks")).toBe(1);
    expect(column("qa.quiet")).toBeNull();
    expect(launchedWith("qa.asks").askInModal).toBe(true);
    expect("askInModal" in launchedWith("qa.quiet")).toBe(false);
  });

  const expandViaRoute = (rigId: string, member: Record<string, unknown>) => setup.app.request(`/api/rigs/${rigId}/expand`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ task: TEST_SEAT_TASK_ID, rigRoot: RIG_ROOT, pod: { id: "web", label: "Web", members: [member], edges: [] } }),
  });
  const routeMember = (over: Record<string, unknown>) => ({ id: "m", runtime: "claude-code", agent_ref: "local:agents/impl", profile: "default", cwd: ".", ...over });

  it.each([["ask_in_modal"], ["askInModal"]])("the HTTP expand ingress carries `%s: true` through", async (key) => {
    const rig = setup.rigRepo.createRig("aim-rig");
    const res = await expandViaRoute(rig.id, routeMember({ [key]: true }));
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
    expect(column("web.m")).toBe(1);
    expect(launchedWith("web.m").askInModal).toBe(true);
  });

  it("the HTTP expand ingress: a present-invalid value is a structured 400 with zero persistence", async () => {
    const rig = setup.rigRepo.createRig("aim-rig");
    const res = await expandViaRoute(rig.id, routeMember({ ask_in_modal: "yes" }));
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toMatch(/ask_in_modal: must be a boolean/);
    expect(db.prepare("SELECT COUNT(*) AS c FROM nodes WHERE logical_id LIKE 'web.%'").get()).toMatchObject({ c: 0 });
    expect(launchHarness).not.toHaveBeenCalled();
  });

  it("add_member: a raw `ask_in_modal: true` fragment lands on the node and the binding", async () => {
    const outcome = await setup.podInstantiator.materializeStructured(rawSpec([rawMember("seed")]), RIG_ROOT);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const added = await setup.podInstantiator.addMemberToPod(outcome.result.rigId, "dev", rawMember("added", { ask_in_modal: true }), RIG_ROOT, { admit: admitAnyTask });
    expect(added.ok, JSON.stringify(added)).toBe(true);
    expect(column("dev.added")).toBe(1);
    expect(launchedWith("dev.added").askInModal).toBe(true);
  });

  it.each([
    ["withdrawn: node declared it, the member no longer does", true, false],
    ["added: node had not declared it, the member now does", false, true],
  ])("a relaunch from the spec re-syncs the persisted declaration (%s)", async (_label, before, after) => {
    const outcome = await setup.podInstantiator.materializeStructured(rawSpec([rawMember("cos", before ? { ask_in_modal: true } : {})]), RIG_ROOT);
    expect(outcome.ok).toBe(true);
    expect(column("dev.cos")).toBe(before ? 1 : null);
    const rigId = (outcome as { ok: true; result: { rigId: string } }).result.rigId;
    const nodeId = (db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev.cos'").get() as { id: string }).id;
    const edited = RigSpecSchema.normalize(rawSpec([rawMember("cos", after ? { ask_in_modal: true } : {})]));
    const pod = must(edited.pods[0]);
    const launched = await setup.podInstantiator.launchBinding({ rigId: mintRigId(rigId), rigSpec: edited, rigRoot: RIG_ROOT, pod, member: must(pod.members[0]), qualifiedId: mintLogicalId("dev.cos"), nodeId: mintNodeId(nodeId) });
    expect(launched.status, JSON.stringify(launched)).toBe("launched");
    expect(column("dev.cos")).toBe(after ? 1 : null);
    const binding = launchedWith("dev.cos");
    if (after) expect(binding.askInModal).toBe(true);
    else expect("askInModal" in binding).toBe(false);
  });

  it("bootstrap instantiate-from-YAML (`rig up <spec>`): its own inline addNode persists it and the launch carries it", async () => {
    const yaml = RigSpecCodec.serialize(RigSpecSchema.normalize(rawSpec([rawMember("cos", { ask_in_modal: true }), rawMember("plain")])));
    const outcome = await setup.podInstantiator.instantiate(yaml, RIG_ROOT);
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    expect(column("dev.cos")).toBe(1);
    expect(column("dev.plain")).toBeNull();
    expect(launchedWith("dev.cos").askInModal).toBe(true);
    expect("askInModal" in launchedWith("dev.plain")).toBe(false);
  });
});

describe("ask_in_modal: legacy (non-pod) restore passes the persisted declaration to the resume adapter", () => {
  const dbs: ReturnType<typeof createFullTestDb>[] = [];
  afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

  it.each([
    ["neither", false, false],
    ["ask_in_modal only", false, true],
    ["remote_control and ask_in_modal", true, true],
  ])("%s", async (_label, remoteControl, askInModal) => {
    const db = createFullTestDb(); dbs.push(db);
    const composedRigRepo = composeRigRepository(db); const rigRepo = composedRigRepo.repository;
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const snapshotRepo = new SqliteSnapshotRepository(db);
    const checkpointStore = new SqliteCheckpointStore(db);
    const snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
    const rig = rigRepo.createRig("legacy-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("cos"), { runtime: "claude-code", cwd: WORKSPACE, ...(remoteControl ? { remoteControl: true } : {}), ...(askInModal ? { askInModal: true } : {}) });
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
    const restore = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture, checkpointStore,
      nodeLauncher, tmuxAdapter: tmux, claudeResume: new RecordingClaudeResume(tmux), codexResume: new NoCodexResume(tmux) })).orchestrator;
    expect((await restore.restore(snapshot.id)).ok).toBe(true);
    expect(calls).toHaveLength(1);
    // (sessionName, resumeType, resumeToken, cwd, posture, model, permissionMode, nodeId, ...tail). Today's tail for this seat is
    // [effort=null, nonInterruptive=false, kernelAuthority=false, teamPermissionDefault=true]; ask_in_modal adds slot 6 (and fills
    // slot 5 with the remote_control declaration); an undeclared seat keeps exactly today's call.
    const tail = must(calls[0]).slice(8);
    const expected = askInModal ? [null, false, false, true, remoteControl, true] : [null, false, false, true];
    expect(tail).toEqual(expected);
  });
});

describe("ask_in_modal: the pod-aware restore's FRESH relaunch (no resume token) binds the persisted declaration", () => {
  const dbs: ReturnType<typeof createFullTestDb>[] = [];
  afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

  // The same down -> snapshot -> restore chain as remote-control-lifecycle-census.test.ts, with no resume token, so restore takes the
  // fresh relaunch (the startNode binding in restore-orchestrator) instead of attemptResume.
  it.each([[true], [false]])("declared=%s", async (askInModal) => {
    const db = createFullTestDb(); dbs.push(db);
    const composedRigRepo = composeRigRepository(db); const rigRepo = composedRigRepo.repository;
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const snapshotRepo = new SqliteSnapshotRepository(db);
    const checkpointStore = new SqliteCheckpointStore(db);
    const snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
    const rig = rigRepo.createRig("fresh-restore");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("restore-pod", rig.id, "Test");
    const node = rigRepo.addNode(rig.id, mintLogicalId("exec.cos"), { runtime: "claude-code", podId: "restore-pod", cwd: WORKSPACE, ...(askInModal ? { askInModal: true } : {}) });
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
    const restore = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher, tmuxAdapter: tmux, claudeResume: new ClaudeResumeAdapter(tmux), codexResume: new CodexResumeAdapter(tmux) })).orchestrator;
    // `rig up --existing <rig> --fresh exec.cos`: the seat skips the resume attempt and is relaunched fresh (`fresh-primed`).
    const up = await restore.restore(must(down.snapshotId), { adapters: { "claude-code": adapter }, freshLogicalIds: [mintLogicalId("exec.cos")] });
    if (!up.ok) throw new Error(up.message);
    expect(up.result.nodes[0], JSON.stringify(up.result)).toMatchObject({ status: "fresh-primed" });
    expect(launchHarness).toHaveBeenCalledTimes(1);
    const binding = must(launchHarness.mock.calls[0])[0];
    if (askInModal) expect(binding.askInModal).toBe(true);
    else expect("askInModal" in binding).toBe(false);
  });
});
