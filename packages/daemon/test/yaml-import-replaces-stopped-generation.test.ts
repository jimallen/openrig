import { systemClock } from "../src/adapters/system-clock.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { composeNodeLauncher, composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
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
// #141 (recovery report) — `rig up <same yaml>` after the seats' tmux server died created a second, unarchived
// rig with the same name, so the guard saw two targets for every seat name. An explicit YAML import now
// archives prior same-name generations confirmed stopped, atomically with creating the replacement.
// Real PodRigInstantiator.instantiate over a fixture DB; tmux, runtime adapters and files are fakes.
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, vi } from "vitest";
import { resolve } from "node:path";
import { createFullTestDb } from "./helpers/test-app.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composePodRigInstantiator } from "../src/adapters/sqlite-running-name-composition.js";
import { SqliteProjectionManifest } from "../src/adapters/sqlite-projection-manifest.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import type { RigSpec } from "../src/domain/rigspec-types.js";
import { resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";
import { setOffCommands, rigWords, closesCleanly } from "./helpers/shell-argv.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SeatCredentials } from "../src/domain/seat-identity/seat-credentials.js";
import { SqliteSeatCredentialStore, cryptoSeatCredentialSource } from "../src/adapters/sqlite-seat-credentials.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { composeReconciler } from "../src/adapters/sqlite-reconciler-records.js";
import type { PersistedEvent } from "../src/domain/rig-event-types.js";
import { SeededSeatIdentityStore } from "./helpers/seeded-seat-identity-store.js";
import { parseInstant } from "../src/domain/time-values.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const RIG_ROOT = existingRigRoot("my-rig");
const AGENT_FILE = resolve(RIG_ROOT, "agents/impl/agent.yaml");
const SEAT = "dev-impl@test-rig";
type Probe = TmuxAdapter["probeSession"];

function runtimeAdapter(launchOk = true): RuntimeAdapter {
  return stubOf<RuntimeAdapter>({
    runtime: "claude-code",
    listInstalled: vi.fn(() => Promise.resolve([])),
    project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
    deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
    checkReady: vi.fn(() => Promise.resolve({ ready: true })),
    launchHarness: vi.fn(() => Promise.resolve(launchOk ? { ok: true as const } : { ok: false as const, error: "launch failed" })),
  });
}

function setup(probe: Probe | undefined, opts: { launchOk?: boolean; attention?: boolean; credentials?: boolean } = {}) {
  const db = createFullTestDb();
  const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
  const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
  const eventBus = new EventBus(new SqliteRigEventLog(db));
  const tmux = stubOf<TmuxAdapter>({
    createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    get sendMessage() { return senderAlias(this, "sendText"); },
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    hasSession: vi.fn(() => Promise.resolve(true)),
    listSessions: vi.fn(() => Promise.resolve([])),
    listWindows: vi.fn(() => Promise.resolve([])),
    listPanes: vi.fn(() => Promise.resolve([])),
    get submitInput() { return submitAlias(this); },
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    ...(probe ? { probeSession: vi.fn(probe) } : {}),
  });
  const startupOrchestrator = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux });
  if (opts.attention) {
    startupOrchestrator.startNode = (input) => {
      forceStartupStatus(sessionRegistry, input.sessionId, "attention_required");
      return Promise.resolve({ ok: false, startupStatus: "attention_required", errors: ["Harness launch requires attention: trust_gate"], evidence: "waiting for workspace trust" });
    };
  }
  const deps = withSeatEffortReads(stubOf<Parameters<typeof composePodRigInstantiator>[0]>({ env: process.env, host: fixedHostEnvironment(),
    projectionManifest: new SqliteProjectionManifest(db),
    catalogPathJudgeIo: NODE_PATH_JUDGE_IO, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS,
    db, inventory: inventoryOver(db), composedRigRepo, podRepo: new SqlitePodRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus,
    nodeLauncher: composeNodeLauncher(composeRigRepository(db), { ...(opts.credentials ? { seatCredentials: new SeatCredentials({ store: new SqliteSeatCredentialStore(db), source: cryptoSeatCredentialSource, records: sessionRegistry.sessionRecords, enforcementEnabled: false }) } : {}), cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db }),
    startupOrchestrator,
    fsOps: stubOf<NonNullable<Parameters<typeof composePodRigInstantiator>[0]["fsOps"]>>({
      readFile: (p: string) => { if (p === AGENT_FILE) return 'name: impl\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []'; throw new Error(`Not found: ${p}`); },
      exists: (p: string) => p === AGENT_FILE,
    }),
    adapters: { "claude-code": runtimeAdapter(opts.launchOk ?? true) },
    tmuxAdapter: tmux,
    archivedRigReconciler: { reconcile: (rigId) => composeReconciler(db, { sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux }).reconcileArchivedRigs(rigId) },
  }));
  const inst = composePodRigInstantiator(deps);
  const another = () => composePodRigInstantiator(deps);
  /** The first `rig up`, then the seats' server died and reconcile marked the session detached. */
  const priorGeneration = (status: "detached" | "running" | "gone" = "detached") => {
    const rig = rigRepo.createRig("test-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { role: "impl", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName(SEAT));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: SEAT, tmuxPane: "%1" });
    if (status === "detached") forceSessionStatus(sessionRegistry, session.id, "detached");
    // "gone": the row still reads running, but the seat's terminal is confirmed missing (OF-287's crashed generation).
    if (status === "gone") new SeededSeatIdentityStore(db).upsert({ nodeId: node.id, sessionName: mintSessionName(SEAT), observedAt: parseInstant(new Date(Date.now() + 60_000).toISOString()),
      verdict: "pane_missing", evidenceSource: "tmux_session", reason: "session_missing", evidence: { registeredPane: "%1", observedPid: null, observedCommand: null, matchedLayer: null } });
    return rig.id;
  };
  const yaml = RigSpecCodec.serialize({
    version: "0.2", name: "test-rig", edges: [],
    pods: [{ id: "dev", label: "Dev", edges: [], members: [{ id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "." }] }],
  });
  const archivedAt = (id: string) => (db.prepare("SELECT archived_at FROM rigs WHERE id = ?").get(id) as { archived_at: string | null } | undefined)?.archived_at;
  const rigsNamed = () => (db.prepare("SELECT id, archived_at FROM rigs WHERE name = 'test-rig' ORDER BY created_at").all() as { id: string; archived_at: string | null }[]);
  /** The rig.archived / rig.unarchived rows of the event log, in order. */
  const archiveLog = () => (db.prepare("SELECT type, rig_id AS rigId FROM events WHERE type IN ('rig.archived', 'rig.unarchived') ORDER BY seq").all() as { type: string; rigId: string }[]);
  const told: PersistedEvent[] = [];
  eventBus.subscribe((event) => { told.push(event); });
  const toldArchive = () => told.filter((e) => e.type === "rig.archived" || e.type === "rig.unarchived").map((e) => ({ type: e.type, rigId: e.rigId }));
  const sessionStatusOf = (rigId: string) => (db.prepare("SELECT s.status FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE n.rig_id = ?").all(rigId) as { status: string }[]).map((r) => r.status);
  return { db, rigRepo, inst, another, tmux, priorGeneration, yaml, archivedAt, rigsNamed, archiveLog, toldArchive, sessionStatusOf };
}

describe("#141 explicit YAML import over a stopped same-name generation", () => {
  it.each([
    ["positive session absence", () => Promise.resolve({ state: "absent" })],
    ["tmux reports no server running on the daemon's socket", () => Promise.resolve({ state: "transport_unavailable", cause: "no server running on /tmp/tmux-501/default", server: "not_running" })],
    // workspaces-91qk: the typed answer decides, whatever words the terminal used.
    ["the terminal reports its server not running in other words", () => Promise.resolve({ state: "transport_unavailable", cause: "the terminal server is down", server: "not_running" })],
  ] as [string, Probe][])("archives the prior generation when %s, and the new seat resolves", async (_label, probe) => {
    const f = setup(probe);
    const oldId = f.priorGeneration();
    const result = await f.inst.instantiate(f.yaml, RIG_ROOT);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`instantiate failed: ${result.code}`);
    const newId = result.result.rigId;
    expect(f.archivedAt(oldId)).not.toBeNull();
    expect(f.archivedAt(newId)).toBeNull();
    expect(must(f.rigRepo.getRig(oldId)).nodes).toHaveLength(1); // old records kept, addressable by ID
    expect(resolveGuardTarget(f.db, SEAT)).toMatchObject({ nodeId: must(must(f.rigRepo.getRig(newId)).nodes[0]).id });
    expect(result.result.warnings?.join("\n")).toContain(`rig unarchive ${oldId}`);
    // OF-288: the archive notice sets its unarchive command off.
    const notice = must((result.result.warnings ?? []).find((w) => w.includes("rig unarchive")));
    expect(setOffCommands(notice).map(rigWords)).toEqual([["unarchive", oldId]]);
    expect(closesCleanly(notice, must(setOffCommands(notice)[0]))).toBe(true);
    f.db.close();
  });

  it.each([
    ["its tmux session still exists", () => Promise.resolve({ state: "present" })],
    ["the cause merely mentions no server running, with no typed answer", () => Promise.resolve({ state: "transport_unavailable", cause: "no server running on /tmp/tmux-501/default" })],
    ["another tmux transport error", () => Promise.resolve({ state: "transport_unavailable", cause: "error connecting to /tmp/tmux-501/default (Permission denied)" })],
    ["the probe throws", () => Promise.reject(new Error("timed out"))],
  ] as [string, Probe][])("keeps the prior generation and creates nothing when %s", async (_label, probe) => {
    const f = setup(probe);
    const oldId = f.priorGeneration();
    const result = await f.inst.instantiate(f.yaml, RIG_ROOT);

    expect(result).toMatchObject({ ok: false, code: "generation_unconfirmed" });
    expect(!result.ok && "message" in result && result.message).toContain(oldId);
    expect(f.rigsNamed()).toEqual([{ id: oldId, archived_at: null }]);
    f.db.close();
  });

  it("rolls the archive back when creating the replacement fails", async () => {
    const f = setup(() => Promise.resolve({ state: "absent" }));
    const oldId = f.priorGeneration();
    vi.spyOn(f.rigRepo, "createRig").mockImplementation(() => { throw new Error("disk full"); });
    const result = await f.inst.instantiate(f.yaml, RIG_ROOT);

    expect(result).toMatchObject({ ok: false, code: "instantiate_error" });
    expect(f.rigsNamed()).toEqual([{ id: oldId, archived_at: null }]);
    f.db.close();
  });

  it("restores the prior generation when a service hook refuses the replacement", async () => {
    const f = setup(() => Promise.resolve({ state: "absent" }));
    const oldId = f.priorGeneration();
    const historical = f.rigRepo.createRig("test-rig");
    f.rigRepo.archiveRig(historical.id);
    const hook = vi.fn((_rigId: string, replacedRigIds: readonly string[]) => {
      expect(replacedRigIds).toEqual([oldId]);
      const archivedRow = f.db.prepare("SELECT archived_at FROM rigs WHERE id = ?").get(oldId) as { archived_at: unknown } | undefined;
      expect(typeof archivedRow?.archived_at).toBe("string");
      return Promise.resolve({ ok: false as const, code: "svc", message: "service failed" });
    });
    const result = await f.inst.instantiate(f.yaml, RIG_ROOT, { prelaunchHook: hook });

    expect(result).toMatchObject({ ok: false, code: "service_boot_failed" });
    expect(hook).toHaveBeenCalledOnce();
    expect(f.rigsNamed().find(rig => rig.id === oldId)).toEqual({ id: oldId, archived_at: null });
    f.db.close();
  });

  it("restores the prior generation when every replacement node fails and the replacement is removed", async () => {
    const f = setup(() => Promise.resolve({ state: "absent" }), { launchOk: false });
    const oldId = f.priorGeneration();
    const result = await f.inst.instantiate(f.yaml, RIG_ROOT);

    expect(result).toMatchObject({ ok: false, code: "instantiate_error" });
    expect(f.rigsNamed()).toEqual([{ id: oldId, archived_at: null }]);
    f.db.close();
  });

  it("when every replacement seat needs attention, the replacement is kept and the archive notice still reaches the user", async () => {
    const f = setup(() => Promise.resolve({ state: "absent" }), { attention: true });
    const oldId = f.priorGeneration();
    const result = await f.inst.instantiate(f.yaml, RIG_ROOT);

    expect(result).toMatchObject({ ok: false, code: "attention_required" });
    expect(f.archivedAt(oldId)).not.toBeNull();
    expect(!result.ok && "warnings" in result ? (result.warnings ?? []).join("\n") : "").toContain(`rig unarchive ${oldId}`);
    f.db.close();
  });

  it("control: a running prior generation is still refused by the running-name guard", async () => {
    const f = setup(() => Promise.resolve({ state: "absent" }));
    const oldId = f.priorGeneration("running");
    const result = await f.inst.instantiate(f.yaml, RIG_ROOT);

    expect(result).toMatchObject({ ok: false, code: "rig_name_running" });
    expect(f.rigsNamed()).toEqual([{ id: oldId, archived_at: null }]);
    f.db.close();
  });

  it("control: with no prior same-name rig nothing is archived and no probe runs", async () => {
    const f = setup(() => Promise.resolve({ state: "absent" }));
    const result = await f.inst.instantiate(f.yaml, RIG_ROOT);

    expect(result.ok).toBe(true);
    expect(result.ok && (result.result.warnings ?? []).some((w) => w.includes("Archived"))).toBe(false);
    expect(Reflect.get(f.tmux, "probeSession")).not.toHaveBeenCalled();
    f.db.close();
  });

  it("control: an adapter that cannot probe keeps today's behavior", async () => {
    const f = setup(undefined);
    const oldId = f.priorGeneration();
    const result = await f.inst.instantiate(f.yaml, RIG_ROOT);

    expect(result.ok).toBe(true);
    expect(f.rigsNamed().map((r) => r.archived_at)).toEqual([null, null]);
    expect(must(f.rigsNamed()[0]).id).toBe(oldId);
    f.db.close();
  });
});

describe("#141 P1 correction: concurrent same-name imports", () => {
  function gate() { let release!: () => void; const wait: Promise<void> = new Promise((r) => { release = r; }); return { wait, release }; }

  it("two compositions on one connection exclude the same in-flight import", async () => {
    const g = gate(); let calls = 0;
    const f = setup(async () => { calls++; if (calls === 1) await g.wait; return { state: "absent" }; });
    const another = f.another();
    f.priorGeneration();
    try {
      const first = f.inst.instantiate(f.yaml, RIG_ROOT);
      await vi.waitFor(() => { expect(calls).toBe(1); });
      const second = await another.instantiate(f.yaml, RIG_ROOT);
      g.release();
      const firstResult = await first;
      expect(second).toMatchObject({ ok: false, code: "generation_unconfirmed", message: 'Another import of rig "test-rig" is in progress. Nothing was created; retry once it finishes.' });
      expect(firstResult.ok).toBe(true);
      expect(f.rigsNamed().filter((r) => r.archived_at === null)).toHaveLength(1);
    } finally { g.release(); f.db.close(); }
  });

  it("releases the same-name reservation after a refused prelaunch hook", async () => {
    const f = setup(() => Promise.resolve({ state: "absent" }));
    try {
      f.priorGeneration();
      const first = await f.inst.instantiate(f.yaml, RIG_ROOT, { prelaunchHook: () => Promise.resolve({ ok: false, code: "fixture", message: "fixture-refusal" }) });
      expect(first.ok).toBe(false);
      if (first.ok || !("message" in first)) throw new Error("expected fixture refusal");
      expect(first.message).toContain("fixture-refusal");
      expect((await f.inst.instantiate(f.yaml, RIG_ROOT)).ok).toBe(true);
    } finally { f.db.close(); }
  });

  it("releases the same-name reservation after a prelaunch hook throws", async () => {
    const f = setup(() => Promise.resolve({ state: "absent" }));
    try {
      await expect(f.inst.instantiate(f.yaml, RIG_ROOT, { prelaunchHook: () => Promise.reject(new Error("fixture-hook-throw")) })).rejects.toThrow("fixture-hook-throw");
      const next = await f.inst.instantiate(f.yaml, RIG_ROOT);
      expect(next.ok || !("message" in next) || !next.message.includes("Another import of rig")).toBe(true);
    } finally { f.db.close(); }
  });

  it("refuses when a new same-name generation appears during the stopped check", async () => {
    const g = gate(); let calls = 0;
    const f = setup(async () => { calls++; await g.wait; return { state: "absent" }; });
    const original = f.priorGeneration();
    const first = f.inst.instantiate(f.yaml, RIG_ROOT);
    try {
      await vi.waitFor(() => { expect(calls).toBe(1); });
      const concurrent = f.rigRepo.createRig("test-rig");
      g.release();
      const result = await first;
      expect(result).toMatchObject({ ok: false, code: "generation_unconfirmed" });
      expect(new Set(f.rigsNamed().filter((rig) => rig.archived_at === null).map((rig) => rig.id))).toEqual(new Set([original, concurrent.id]));
    } finally { g.release(); await first.catch(() => undefined); f.db.close(); }
  });

  it("refuses when a confirmed-stopped generation starts running before archiving (workspaces-qz9l)", async () => {
    const g = gate(); let calls = 0;
    const f = setup(async () => { calls++; if (calls === 2) await g.wait; return { state: "absent" }; });
    const earlier = f.priorGeneration();
    const restarted = f.priorGeneration();
    const first = f.inst.instantiate(f.yaml, RIG_ROOT);
    try {
      await vi.waitFor(() => { expect(calls).toBe(2); });
      f.db.prepare("UPDATE sessions SET status = 'running' WHERE node_id IN (SELECT id FROM nodes WHERE rig_id = ?)").run(restarted);
      g.release();
      const result = await first;
      expect(result).toEqual({
        ok: false,
        code: "generation_unconfirmed",
        message: 'The rigs named "test-rig" changed while this import was checking them. Nothing was created; retry the import.',
      });
      const rows = f.rigsNamed();
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(expect.arrayContaining([
        { id: earlier, archived_at: null },
        { id: restarted, archived_at: null },
      ]));
    } finally { g.release(); await first.catch(() => undefined); f.db.close(); }
  });

  it("while one import awaits its stopped-generation probe, a same-name import is refused; one replacement results", async () => {
    const g = gate(); let calls = 0;
    const f = setup(async () => { calls++; if (calls === 1) await g.wait; return { state: "absent" }; });
    const oldId = f.priorGeneration();
    const first = f.inst.instantiate(f.yaml, RIG_ROOT);
    await vi.waitFor(() => { expect(calls).toBe(1); });
    const second = await f.inst.instantiate(f.yaml, RIG_ROOT);
    g.release();
    const firstResult = await first;

    expect(firstResult.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, code: "generation_unconfirmed" });
    expect(f.rigsNamed().filter((r) => r.archived_at === null)).toHaveLength(1);
    expect(f.archivedAt(oldId)).not.toBeNull();
    f.db.close();
  });

  it("while one import's replacement waits in its prelaunch hook, a same-name import neither archives it nor adds another", async () => {
    const g = gate(); let hookEntered = false;
    const f = setup(() => Promise.resolve({ state: "absent" }));
    const oldId = f.priorGeneration();
    const first = f.inst.instantiate(f.yaml, RIG_ROOT, { prelaunchHook: async () => { hookEntered = true; await g.wait; return { ok: true }; } });
    await vi.waitFor(() => { expect(hookEntered).toBe(true); });
    const second = await f.inst.instantiate(f.yaml, RIG_ROOT);
    g.release();
    const firstResult = await first;

    expect(firstResult.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, code: "generation_unconfirmed" });
    expect(f.rigsNamed().filter((r) => r.archived_at === null)).toEqual([{ id: firstResult.ok ? firstResult.result.rigId : "", archived_at: null }]);
    expect(f.archivedAt(oldId)).not.toBeNull();
    f.db.close();
  });

  it("rollback restores only archives this import made (another actor archived the old rig meanwhile)", async () => {
    const g = gate(); let calls = 0;
    const f = setup(async () => { calls++; await g.wait; return { state: "absent" }; });
    const oldId = f.priorGeneration();
    const first = f.inst.instantiate(f.yaml, RIG_ROOT, { prelaunchHook: () => Promise.resolve({ ok: false, code: "svc", message: "service failed" }) });
    await vi.waitFor(() => { expect(calls).toBe(1); });
    f.rigRepo.archiveRig(oldId);
    g.release();
    const result = await first;

    expect(result.ok).toBe(false);
    expect(f.archivedAt(oldId)).not.toBeNull();
    f.db.close();
  });

  it("an import of an unrelated name proceeds while another import is in flight", async () => {
    const g = gate(); let calls = 0;
    const f = setup(async () => { calls++; if (calls === 1) await g.wait; return { state: "absent" }; });
    f.priorGeneration();
    const first = f.inst.instantiate(f.yaml, RIG_ROOT);
    await vi.waitFor(() => { expect(calls).toBe(1); });
    expect(f.yaml).toContain("name: test-rig");
    const other = await f.inst.instantiate(f.yaml.replace("name: test-rig", "name: other-rig"), RIG_ROOT);
    g.release();

    expect(other.ok).toBe(true);
    expect((await first).ok).toBe(true);
    f.db.close();
  });

  it("replacement instantiateOnce rolls back archive and new rig atomically when a rig-row metadata write aborts (workspaces-7wzh)", async () => {
    const f = setup(() => Promise.resolve({ state: "absent" }));
    try {
      const oldId = f.priorGeneration();
      f.db.exec("CREATE TRIGGER fail_codex_meta BEFORE UPDATE OF codex_managed_block_destination ON rigs WHEN NEW.codex_managed_block_destination IS NOT NULL BEGIN SELECT RAISE(ABORT, 'codex-meta-fault'); END;");
      // An atomic SQLite rollback never runs a compensating DELETE FROM rigs.
      f.db.exec("CREATE TRIGGER block_compensating_delete BEFORE DELETE ON rigs BEGIN SELECT RAISE(ABORT, 'compensating-delete-used'); END;");
      const specWithMeta: RigSpec = {
        version: "0.2", name: "test-rig", edges: [],
        nonInterruptive: true,
        questionPolicy: { autoAnswerAfter: 7 },
        managedBlocks: { "claude-code": "CLAUDE.local.md", codex: "seat_home", pi: "seat_home" },
        permissionPolicy: "builtin:yolo",
        pods: [{ id: "dev", label: "Dev", edges: [], members: [{ id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "." }] }],
      };
      const yamlWithMeta = RigSpecCodec.serialize(specWithMeta);
      const result = await f.inst.instantiate(yamlWithMeta, RIG_ROOT);
      expect(result).toEqual({ ok: false, code: "instantiate_error", message: "codex-meta-fault" });
      expect(f.rigsNamed()).toEqual([{ id: oldId, archived_at: null }]);
    } finally {
      f.db.close();
    }
  });
});

// workspaces-7qaq (nzmp F010): the replaced generation is archived through the Rig lifecycle rule, as `rig archive` is: the
// rig.archived event commits with the swap, subscribers are told after the commit, and the archived rig's session rows are reconciled.
// A rollback that brings the generation back is recorded as rig.unarchived, so the log agrees with the rig table.
describe("workspaces-7qaq: a replaced generation is archived through the lifecycle rule", () => {
  it("the swap commits one rig.archived for the replaced generation, and subscribers are told", async () => {
    const f = setup(() => Promise.resolve({ state: "absent" }));
    try {
      const oldId = f.priorGeneration();
      const result = await f.inst.instantiate(f.yaml, RIG_ROOT);
      expect(result.ok).toBe(true);
      expect(f.archiveLog()).toEqual([{ type: "rig.archived", rigId: oldId }]);
      expect(f.toldArchive()).toEqual([{ type: "rig.archived", rigId: oldId }]);
    } finally { f.db.close(); }
  });

  // The bus delivers every committed row on its next drain, so a later emit would deliver rig.archived anyway; this pins that the swap
  // tells subscribers itself, before the replacement's prelaunch hook (services) runs, not whenever something else is emitted.
  it("subscribers are told of the archive before the replacement's prelaunch hook runs", async () => {
    const f = setup(() => Promise.resolve({ state: "absent" }));
    try {
      const oldId = f.priorGeneration();
      let toldAtHook: { type: string; rigId: string }[] = [];
      const result = await f.inst.instantiate(f.yaml, RIG_ROOT, { prelaunchHook: () => { toldAtHook = f.toldArchive(); return Promise.resolve({ ok: true }); } });
      expect(result.ok).toBe(true);
      expect(toldAtHook).toEqual([{ type: "rig.archived", rigId: oldId }]);
    } finally { f.db.close(); }
  });

  it("the replaced generation's session rows are reconciled after the archive (a gone seat's running row ends)", async () => {
    const f = setup(() => Promise.resolve({ state: "absent" }));
    try {
      const oldId = f.priorGeneration("gone");
      const result = await f.inst.instantiate(f.yaml, RIG_ROOT, { replaceGoneGeneration: true });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(f.archivedAt(oldId)).not.toBeNull();
      expect(f.sessionStatusOf(oldId)).toEqual(["detached"]);
    } finally { f.db.close(); }
  });

  it("a rollback that restores the generation records rig.unarchived after its rig.archived, and tells subscribers both", async () => {
    const f = setup(() => Promise.resolve({ state: "absent" }));
    try {
      const oldId = f.priorGeneration();
      const result = await f.inst.instantiate(f.yaml, RIG_ROOT, { prelaunchHook: () => Promise.resolve({ ok: false, code: "svc", message: "service failed" }) });
      expect(result).toMatchObject({ ok: false, code: "service_boot_failed" });
      expect(f.archivedAt(oldId)).toBeNull();
      expect(f.archiveLog()).toEqual([{ type: "rig.archived", rigId: oldId }, { type: "rig.unarchived", rigId: oldId }]);
      expect(f.toldArchive()).toEqual([{ type: "rig.archived", rigId: oldId }, { type: "rig.unarchived", rigId: oldId }]);
    } finally { f.db.close(); }
  });

  it("the replaced generation's seat credentials are revoked as archived, as `rig archive` revokes them; the new generation's are untouched", async () => {
    // The new generation's credential is minted by its own launch (the real NodeLauncher with SeatCredentials, as startup wires it).
    const f = setup(() => Promise.resolve({ state: "absent" }), { credentials: true });
    try {
      const oldId = f.priorGeneration();
      const oldNode = (f.db.prepare("SELECT id FROM nodes WHERE rig_id = ?").get(oldId) as { id: string }).id;
      f.db.prepare("INSERT INTO seat_credentials (node_id, generation, digest, launch_kind) VALUES (?, 'g-old', 'digest-old', 'fresh')").run(oldNode);
      const result = await f.inst.instantiate(f.yaml, RIG_ROOT);
      expect(result.ok).toBe(true);
      const newId = f.rigsNamed().find((rig) => rig.archived_at === null)?.id;
      expect(newId).toBeDefined();
      expect(newId).not.toBe(oldId);
      const rows = f.db.prepare("SELECT n.rig_id AS rigId, c.digest, c.revoke_reason AS reason, c.revoked_at IS NOT NULL AS revoked FROM seat_credentials c JOIN nodes n ON n.id = c.node_id ORDER BY c.id").all() as { rigId: string; digest: string; reason: string | null; revoked: number }[];
      expect(rows.filter((row) => row.rigId === oldId).map(({ digest, reason, revoked }) => ({ digest, reason, revoked }))).toEqual([{ digest: "digest-old", reason: "archived", revoked: 1 }]);
      // Exactly the one launch credential of the new generation's one seat, live.
      expect(rows.filter((row) => row.rigId === newId).map(({ reason, revoked }) => ({ reason, revoked }))).toEqual([{ reason: null, revoked: 0 }]);
      expect(rows).toHaveLength(2);
    } finally { f.db.close(); }
  });

  it("control: when the swap's transaction aborts, no rig.archived is stored and nobody is told", async () => {
    const f = setup(() => Promise.resolve({ state: "absent" }));
    try {
      const oldId = f.priorGeneration();
      vi.spyOn(f.rigRepo, "createRig").mockImplementation(() => { throw new Error("disk full"); });
      const result = await f.inst.instantiate(f.yaml, RIG_ROOT);
      expect(result).toMatchObject({ ok: false, code: "instantiate_error" });
      expect(f.rigsNamed()).toEqual([{ id: oldId, archived_at: null }]);
      expect(f.archiveLog()).toEqual([]);
      expect(f.toldArchive()).toEqual([]);
    } finally { f.db.close(); }
  });
});
