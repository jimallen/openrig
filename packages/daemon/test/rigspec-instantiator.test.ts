import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { composeNodeLauncher, type ComposedNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SqliteRigMaterializationStore } from "../src/adapters/sqlite-rig-materialization-store.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeRigSpecPreflight } from "../src/adapters/sqlite-rigspec-composition.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeRigInstantiator } from "../src/adapters/sqlite-running-name-composition.js";
import { rigInstantiatorOverSqlite } from "./helpers/rig-instantiator.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { LegacyRigSpec as RigSpec } from "../src/domain/legacy-rigspec-types.js";
import type { PersistedEvent } from "../src/domain/rig-event-types.js"; // TODO: AS-T08b — migrate to pod-aware RigSpec
import { createFullTestDb } from "./helpers/test-app.js";
import { expectCode } from "./helpers/expect-code.js";
import { probeSessionFromHasSession } from "./helpers/probe-from-has-session.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { nodeRuntimeProbeExec } from "../src/adapters/node-runtime-probe-failure.js";
import { must } from "./helpers/must.js";

function setupDb(): Database.Database {
  return createFullTestDb();
}

function mockTmux(): TmuxAdapter {
  return stubOf<TmuxAdapter>({
    createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    listSessions: () => Promise.resolve([]),
    listWindows: () => Promise.resolve([]),
    listPanes: () => Promise.resolve([]),
    probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => Promise.resolve(false)),
  });
}

function validSpec(overrides?: Partial<RigSpec>): RigSpec {
  return {
    schemaVersion: 1,
    name: "r99",
    version: "1.0.0",
    nodes: [
      { id: "orchestrator", runtime: "claude-code", role: "orchestrator", cwd: "/" },
      { id: "worker-a", runtime: "codex", role: "worker", cwd: "/" },
      { id: "worker-b", runtime: "claude-code", role: "worker", cwd: "/" },
    ],
    edges: [
      { from: "orchestrator", to: "worker-a", kind: "delegates_to" },
      { from: "orchestrator", to: "worker-b", kind: "delegates_to" },
    ],
    ...overrides,
  };
}

describe("RigInstantiator", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let composedRigRepo: ReturnType<typeof composeRigRepository>;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;

  beforeEach(() => {
    db = setupDb();
    composedRigRepo = composeRigRepository(db);
    rigRepo = composedRigRepo.repository;
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    eventBus = new EventBus(new SqliteRigEventLog(db));
  });

  afterEach(() => {
    db.close();
  });

  function createInstantiator(opts?: { tmux?: TmuxAdapter }) {
    const tmux = opts?.tmux ?? mockTmux();
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    const preflight = composeRigSpecPreflight(composedRigRepo, { host: fixedHostEnvironment(), cwdFs: nodeCwdFs, tmuxAdapter: tmux, probeExec: nodeRuntimeProbeExec(() => Promise.resolve("")) });
    return rigInstantiatorOverSqlite({ db, inventory: inventoryOver(db), composedRigRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher, preflight });
  }

  it("valid spec -> rig created with correct name", async () => {
    const inst = createInstantiator();
    const result = await inst.instantiate(validSpec());
    expect(result.ok).toBe(true);
    if (result.ok) {
      const rig = rigRepo.getRig(result.result.rigId);
      expect(rig).not.toBeNull();
      expect(must(rig).rig.name).toBe("r99");
    }
  });

  it("nodes with correct logical_ids, roles, runtimes, extended fields", async () => {
    const spec = validSpec({
      nodes: [{ id: "worker", runtime: "claude-code", role: "worker", surfaceHint: "tab:main", packageRefs: ["pkg-a"] }],
      edges: [],
    });
    const inst = createInstantiator();
    const result = await inst.instantiate(spec);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const rig = rigRepo.getRig(result.result.rigId);
      const node = must(must(rig).nodes[0]);
      expect(node.logicalId).toBe("worker");
      expect(node.role).toBe("worker");
      expect(node.runtime).toBe("claude-code");
      expect(node.surfaceHint).toBe("tab:main");
      expect(node.packageRefs).toEqual(["pkg-a"]);
    }
  });

  it("edges with correct from/to/kind", async () => {
    const inst = createInstantiator();
    const result = await inst.instantiate(validSpec());
    expect(result.ok).toBe(true);
    if (result.ok) {
      const rig = rigRepo.getRig(result.result.rigId);
      expect(must(rig).edges).toHaveLength(2);
      expect(must(must(rig).edges[0]).kind).toBe("delegates_to");
    }
  });

  it("topological launch order (delegates_to, exact)", async () => {
    const tmux = mockTmux();
    const inst = createInstantiator({ tmux });
    const result = await inst.instantiate(validSpec());
    expect(result.ok).toBe(true);
    if (result.ok) {
      const order = result.result.nodes.map((n) => n.logicalId);
      expect(order[0]).toBe("orchestrator");
      expect(order.indexOf(mintLogicalId("orchestrator"))).toBeLessThan(order.indexOf(mintLogicalId("worker-a")));
      expect(order.indexOf(mintLogicalId("orchestrator"))).toBeLessThan(order.indexOf(mintLogicalId("worker-b")));
    }
  });

  it("spawned_by constrains order", async () => {
    const spec = validSpec({
      nodes: [
        { id: "child", runtime: "claude-code", cwd: "/" },
        { id: "parent", runtime: "claude-code", cwd: "/" },
      ],
      edges: [{ from: "child", to: "parent", kind: "spawned_by" }],
    });
    const inst = createInstantiator();
    const result = await inst.instantiate(spec);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const order = result.result.nodes.map((n) => n.logicalId);
      expect(order.indexOf(mintLogicalId("parent"))).toBeLessThan(order.indexOf(mintLogicalId("child")));
    }
  });

  it("alphabetical tiebreaker at same depth", async () => {
    const inst = createInstantiator();
    const result = await inst.instantiate(validSpec());
    expect(result.ok).toBe(true);
    if (result.ok) {
      const order = result.result.nodes.map((n) => n.logicalId);
      expect(order.indexOf(mintLogicalId("worker-a"))).toBeLessThan(order.indexOf(mintLogicalId("worker-b")));
    }
  });

  it("can_observe does NOT constrain order", async () => {
    const spec = validSpec({
      nodes: [
        { id: "orchestrator", runtime: "claude-code", role: "orchestrator", cwd: "/" },
        { id: "worker-a", runtime: "claude-code", cwd: "/" },
        { id: "worker-b", runtime: "claude-code", cwd: "/" },
      ],
      edges: [
        { from: "orchestrator", to: "worker-a", kind: "delegates_to" },
        { from: "orchestrator", to: "worker-b", kind: "delegates_to" },
        { from: "worker-b", to: "worker-a", kind: "can_observe" },
      ],
    });
    const inst = createInstantiator();
    const result = await inst.instantiate(spec);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const order = result.result.nodes.map((n) => n.logicalId);
      // worker-a before worker-b by alphabetical, can_observe does NOT reverse
      expect(order.indexOf(mintLogicalId("worker-a"))).toBeLessThan(order.indexOf(mintLogicalId("worker-b")));
    }
  });

  it("launch failure -> node 'failed', remaining processed", async () => {
    const tmux = mockTmux();
    let callCount = 0;
    vi.spyOn(tmux, "createSession").mockImplementation(() => Promise.resolve().then(() => {
      callCount++;
      if (callCount === 2) return { ok: false as const, code: "duplicate", message: "err" };
      return { ok: true as const };
    }));
    const inst = createInstantiator({ tmux });
    const result = await inst.instantiate(validSpec());
    expect(result.ok).toBe(true);
    if (result.ok) {
      const statuses = result.result.nodes.map((n) => n.status);
      expect(statuses).toContain("failed");
      expect(statuses.filter((s) => s === "launched").length).toBeGreaterThan(0);
    }
  });

  it("rig.imported persisted after launches with rigId, specName, specVersion", async () => {
    const inst = createInstantiator();
    const result = await inst.instantiate(validSpec());
    expect(result.ok).toBe(true);
    const events = db.prepare("SELECT payload FROM events WHERE type = 'rig.imported'").all() as { payload: string }[];
    expect(events).toHaveLength(1);
    const payload = JSON.parse(must(events[0]).payload) as { specName: string; specVersion: string; rigId: string };
    expect(payload.specName).toBe("r99");
    expect(payload.specVersion).toBe("1.0.0");
    if (result.ok) expect(payload.rigId).toBe(result.result.rigId);
  });

  it("partial failure: rig.imported still fires", async () => {
    const tmux = mockTmux();
    (tmux.createSession as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, code: "err", message: "fail" })
      .mockResolvedValueOnce({ ok: true });
    const inst = createInstantiator({ tmux });
    const result = await inst.instantiate(validSpec());
    expect(result.ok).toBe(true);
    const events = db.prepare("SELECT type FROM events WHERE type = 'rig.imported'").all();
    expect(events).toHaveLength(1);
  });

  it("validation_failed outcome: { ok: false, code, errors[] }", async () => {
    const inst = createInstantiator();
    const result = await inst.instantiate({ schemaVersion: 1, name: "", version: "", nodes: [], edges: [] });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("validation_failed");
      expect((result as { errors: string[] }).errors.length).toBeGreaterThan(0);
    }
    // No rig created
    expect(rigRepo.listRigs()).toHaveLength(0);
  });

  it("preflight_failed outcome: { ok: false, code, errors[], warnings[] }", async () => {
    // Create name collision
    rigRepo.createRig("r99");
    const inst = createInstantiator();
    const result = await inst.instantiate(validSpec());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("preflight_failed");
    }
  });

  it.each(["rigRepo", "sessionRegistry", "eventBus", "nodeLauncher", "preflight"] as const)(
    "composition refuses a foreign %s connection", (foreign) => {
      const otherDb = setupDb();
      try {
        const tmux = mockTmux();
        const otherRepo = composeRigRepository(otherDb);
        const otherRegistry = new SessionRegistry(new SqliteSessionRecords(otherDb));
        const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: new SqliteSessionRecords(db), eventBus, tmuxAdapter: tmux, db });
        const preflight = composeRigSpecPreflight(composedRigRepo, { host: fixedHostEnvironment(), cwdFs: nodeCwdFs, tmuxAdapter: tmux, probeExec: nodeRuntimeProbeExec(() => Promise.resolve("")) });
        const deps = { db, inventory: inventoryOver(db), composedRigRepo, sessionRegistry, sessionRecords: new SqliteSessionRecords(db), eventBus, nodeLauncher, preflight };
        const foreignDeps = {
          rigRepo: { composedRigRepo: otherRepo },
          sessionRegistry: { sessionRegistry: otherRegistry },
          eventBus: { eventBus: new EventBus(new SqliteRigEventLog(otherDb)) },
          nodeLauncher: { nodeLauncher: stubOf<ComposedNodeLauncher>({ sharesConnectionWith: (handle: unknown) => handle === otherDb }) },
          preflight: { preflight: composeRigSpecPreflight(composeRigRepository(otherDb), { host: fixedHostEnvironment(), cwdFs: nodeCwdFs, tmuxAdapter: tmux, probeExec: nodeRuntimeProbeExec(() => Promise.resolve("")) }) },
        };
        expect(() => composeRigInstantiator(deps)).not.toThrow();
        expect(() => composeRigInstantiator({ ...deps, ...foreignDeps[foreign] })).toThrow(`RigInstantiator: ${foreign} must share the same db handle`);
      } finally {
        otherDb.close();
      }
    },
  );

  it("keeps restore-policy writes on the rig connection when the session reader is foreign", async () => {
    const otherDb = setupDb();
    try {
      const tmux = mockTmux();
      const localSessions = new SqliteSessionRecords(db);
      const foreignReader = new SqliteSessionRecords(otherDb);
      const read = vi.spyOn(foreignReader, "sessionsOfRig").mockImplementation((id) => localSessions.sessionsOfRig(id));
      const foreignWrite = vi.spyOn(foreignReader, "setRestorePolicy");
      const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: localSessions, eventBus, tmuxAdapter: tmux, db });
      const preflight = composeRigSpecPreflight(composedRigRepo, { host: fixedHostEnvironment(), cwdFs: nodeCwdFs, tmuxAdapter: tmux, probeExec: nodeRuntimeProbeExec(() => Promise.resolve("")) });
      const inst = composeRigInstantiator({ db, inventory: inventoryOver(db), composedRigRepo, sessionRegistry, sessionRecords: foreignReader, eventBus, nodeLauncher, preflight });
      const result = await inst.instantiate(validSpec({ nodes: validSpec().nodes.map((node) => ({ ...node, restorePolicy: "checkpoint_only" })) }));
      if (!result.ok) throw new Error(`expected successful materialization: ${JSON.stringify(result)}`);
      expect(result.ok).toBe(true);
      expect(read).toHaveBeenCalled();
      expect(foreignWrite).not.toHaveBeenCalled();
      const sessions = localSessions.sessionsOfRig(result.result.rigId);
      expect(sessions.length).toBeGreaterThan(0);
      expect(sessions.every((session) => session.restorePolicy === "checkpoint_only")).toBe(true);
    } finally {
      otherDb.close();
    }
  });

  it("materialization records both non-interruptive choices", () => {
    const store = new SqliteRigMaterializationStore(db, composedRigRepo, new SqliteRigRecords(db, composedRigRepo));
    const enabled = store.createRigWithTopology({ name: "enabled", nonInterruptive: true, nodes: [], edges: [] });
    const disabled = store.createRigWithTopology({ name: "disabled", nonInterruptive: false, nodes: [], edges: [] });
    expect(rigRepo.getRigNonInterruptive(enabled.rigId)).toBe(true);
    expect(rigRepo.getRigNonInterruptive(disabled.rigId)).toBe(false);
  });

  it("materialization store refuses a repository on another connection", () => {
    const otherDb = setupDb();
    try {
      const otherRepo = composeRigRepository(otherDb);
      expect(() => new SqliteRigMaterializationStore(db, composedRigRepo, new SqliteRigRecords(db, composedRigRepo))).not.toThrow();
      expect(() => new SqliteRigMaterializationStore(db, otherRepo, new SqliteRigRecords(db, composedRigRepo))).toThrow("RigInstantiator: rigRepo must share the same db handle");
    } finally {
      otherDb.close();
    }
  });

  it("reports the rig repository mismatch before a later event-bus mismatch", () => {
    const otherDb = setupDb();
    try {
      const tmux = mockTmux();
      const otherRepo = composeRigRepository(otherDb);
      const otherBus = new EventBus(new SqliteRigEventLog(otherDb));
      const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: new SqliteSessionRecords(db), eventBus, tmuxAdapter: tmux, db });
      const preflight = composeRigSpecPreflight(composedRigRepo, { host: fixedHostEnvironment(), cwdFs: nodeCwdFs, tmuxAdapter: tmux, probeExec: nodeRuntimeProbeExec(() => Promise.resolve("")) });
      expect(() => composeRigInstantiator({ db, inventory: inventoryOver(db), composedRigRepo: otherRepo, sessionRegistry, sessionRecords: new SqliteSessionRecords(db), eventBus: otherBus, nodeLauncher, preflight }))
        .toThrow("RigInstantiator: rigRepo must share the same db handle");
    } finally {
      otherDb.close();
    }
  });

  it("constructor throws on mismatched db handles", () => {
    const otherDb = setupDb();
    const otherRepo = composeRigRepository(otherDb);
    const tmux = mockTmux();
    expect(() => composeRigInstantiator({
      db, inventory: inventoryOver(db), composedRigRepo: otherRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus,
      nodeLauncher: composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db }),
      preflight: composeRigSpecPreflight(composedRigRepo, { host: fixedHostEnvironment(), cwdFs: nodeCwdFs, tmuxAdapter: tmux, probeExec: nodeRuntimeProbeExec(() => Promise.resolve("")) }),
    })).toThrow(/same db handle/);
    otherDb.close();
  });

  it("constructor throws on mismatched preflight db handle", () => {
    const otherDb = setupDb();
    const otherRepo = composeRigRepository(otherDb);
    const tmux = mockTmux();
    const otherPreflight = composeRigSpecPreflight(otherRepo, { host: fixedHostEnvironment(), cwdFs: nodeCwdFs, tmuxAdapter: tmux, probeExec: nodeRuntimeProbeExec(() => Promise.resolve("")) });
    expect(() => composeRigInstantiator({
      db, inventory: inventoryOver(db), composedRigRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus,
      nodeLauncher: composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db }),
      preflight: otherPreflight,
    })).toThrow("RigInstantiator: preflight must share the same db handle");
    otherDb.close();
  });

  it("per-node status in InstantiateResult", async () => {
    const inst = createInstantiator();
    const result = await inst.instantiate(validSpec());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.nodes).toHaveLength(3);
      for (const node of result.result.nodes) {
        expect(node.logicalId).toBeDefined();
        expect(["launched", "failed"]).toContain(node.status);
      }
    }
  });

  it("DB rig retrievable via getRig after instantiate", async () => {
    const inst = createInstantiator();
    const result = await inst.instantiate(validSpec());
    expect(result.ok).toBe(true);
    if (result.ok) {
      const rig = rigRepo.getRig(result.result.rigId);
      expect(rig).not.toBeNull();
      expect(must(rig).nodes).toHaveLength(3);
      expect(must(rig).edges).toHaveLength(2);
    }
  });

  it("extended fields persisted (surface_hint, package_refs)", async () => {
    const spec = validSpec({
      nodes: [{ id: "worker", runtime: "claude-code", surfaceHint: "tab:x", packageRefs: ["pkg"] }],
      edges: [],
    });
    const inst = createInstantiator();
    const result = await inst.instantiate(spec);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const rig = rigRepo.getRig(result.result.rigId);
      expect(must(must(rig).nodes[0]).surfaceHint).toBe("tab:x");
      expect(must(must(rig).nodes[0]).packageRefs).toEqual(["pkg"]);
    }
  });

  it("restorePolicy propagated to session metadata", async () => {
    const spec = validSpec({
      nodes: [{ id: "worker", runtime: "claude-code", cwd: "/", restorePolicy: "checkpoint_only" }],
      edges: [],
    });
    const inst = createInstantiator();
    const result = await inst.instantiate(spec);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const sessions = sessionRegistry.getSessionsForRig(result.result.rigId);
      expect(sessions.length).toBeGreaterThan(0);
      expect(must(sessions[0]).restorePolicy).toBe("checkpoint_only");
    }
  });

  it("default restorePolicy -> resume_if_possible", async () => {
    const spec = validSpec({
      nodes: [{ id: "worker", runtime: "claude-code", cwd: "/" }],
      edges: [],
    });
    const inst = createInstantiator();
    const result = await inst.instantiate(spec);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const sessions = sessionRegistry.getSessionsForRig(result.result.rigId);
      expect(must(sessions[0]).restorePolicy).toBe("resume_if_possible");
    }
  });

  it("atomic materialization: edge failure -> no partial rig/nodes", async () => {
    // Sabotage edges table so edge insert fails inside the materialization transaction
    db.exec("CREATE TRIGGER block_edge BEFORE INSERT ON edges BEGIN SELECT RAISE(ABORT, 'blocked'); END;");

    const inst = createInstantiator();
    const result = await inst.instantiate(validSpec());
    expect(result.ok).toBe(false);

    // No partial rig or nodes should remain
    expect(rigRepo.listRigs()).toHaveLength(0);

    db.exec("DROP TRIGGER block_edge");
  });

  it("InstantiateResult success shape: rigId, specName, specVersion, nodes[]", async () => {
    const inst = createInstantiator();
    const result = await inst.instantiate(validSpec());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.rigId).toBeDefined();
      expect(result.result.specName).toBe("r99");
      expect(result.result.specVersion).toBe("1.0.0");
      expect(Array.isArray(result.result.nodes)).toBe(true);
    }
  });

  it("rig.imported event type in RigEvent union", async () => {
    const notifications: PersistedEvent[] = [];
    eventBus.subscribe((e) => notifications.push(e));
    const inst = createInstantiator();
    await inst.instantiate(validSpec());
    const imported = notifications.find((e) => e.type === "rig.imported");
    expect(imported).toBeDefined();
    if (imported && imported.type === "rig.imported") {
      expect(imported.specName).toBe("r99");
      expect(imported.specVersion).toBe("1.0.0");
    }
  });

  it("event persistence fails after launches -> ok: true, rig + sessions exist, no event", async () => {
    const inst = createInstantiator();
    const spec = validSpec({ nodes: [{ id: "worker", runtime: "claude-code", cwd: "/" }], edges: [] });

    // Let the materialization transaction succeed, then make the post-launch import record fail where it is persisted. Since
    // workspaces-43k2.34 the import events are stored by RigRecords.recordImported (one commit with the roster), not by eventBus.emit,
    // so the store refuses the rig.imported row.
    db.exec("CREATE TRIGGER refuse_rig_imported BEFORE INSERT ON events WHEN NEW.type = 'rig.imported' BEGIN SELECT RAISE(ABORT, 'event persistence failed'); END");

    const result = await inst.instantiate(spec);

    expect(result.ok).toBe(true);
    if (result.ok) {
      // Rig exists
      const rig = rigRepo.getRig(result.result.rigId);
      expect(rig).not.toBeNull();
      // Sessions exist
      const sessions = sessionRegistry.getSessionsForRig(result.result.rigId);
      expect(sessions.length).toBeGreaterThan(0);
      // No rig.imported event row
      const importedEvents = db.prepare("SELECT * FROM events WHERE type = 'rig.imported'").all();
      expect(importedEvents).toHaveLength(0);
      // The roster commits with it, so neither is stored, and the failure is reported rather than swallowed
      expect(db.prepare("SELECT * FROM events WHERE type = 'topology.roster_recorded'").all()).toHaveLength(0);
      expect(result.result.warnings).toEqual([
        "The import of r99 was not recorded (event persistence failed): the rig and its seats exist, but its rig.imported and roster events were not stored.",
      ]);
    }
  });

  it("restorePolicy propagation fails -> ok: true (best-effort)", async () => {
    const spec = validSpec({
      nodes: [{ id: "worker", runtime: "claude-code", cwd: "/", restorePolicy: "checkpoint_only" }],
      edges: [],
    });
    const inst = createInstantiator();

    // Sabotage sessions table after launch so restorePolicy UPDATE fails
    const origLaunchNode = inst["nodeLauncher"].launchNode.bind(inst["nodeLauncher"]);
    vi.spyOn(inst["nodeLauncher"], "launchNode").mockImplementation(async (...args) => {
      const result = await origLaunchNode(...args);
      // Sabotage after successful launch
      if (result.ok) {
        db.exec("CREATE TRIGGER block_session_update BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT, 'blocked'); END;");
      }
      return result;
    });

    const result = await inst.instantiate(spec);

    // Should still return ok: true
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.rigId).toBeDefined();
      const rig = rigRepo.getRig(result.result.rigId);
      expect(rig).not.toBeNull();
    }

    // Clean up trigger
    try { db.exec("DROP TRIGGER block_session_update"); } catch { /* may not exist */ }
  });

  it("dependency cycle -> instantiate_error", async () => {
    const spec = validSpec({
      nodes: [
        { id: "a", runtime: "claude-code", cwd: "/" },
        { id: "b", runtime: "claude-code", cwd: "/" },
      ],
      edges: [
        { from: "a", to: "b", kind: "delegates_to" },
        { from: "b", to: "a", kind: "delegates_to" },
      ],
    });
    const inst = createInstantiator();
    const result = await inst.instantiate(spec);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expectCode(result, "instantiate_error");
      expect(result.message).toContain("cycle");
    }

    // No rig should have been created (cycle detected before materialization)
    expect(rigRepo.listRigs()).toHaveLength(0);
  });

  // -- Review Fix 2: Total launch failure cleanup --

  it("all launches fail -> instantiate_error, rig deleted, no rig.imported", async () => {
    const tmux = mockTmux();
    (tmux.createSession as ReturnType<typeof vi.fn>).mockResolvedValue(
      { ok: false as const, code: "err", message: "all fail" }
    );
    const inst = createInstantiator({ tmux });
    const result = await inst.instantiate(validSpec());

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expectCode(result, "instantiate_error");
      expect(result.message).toContain("all node launches failed");
    }

    // Rig should be deleted
    expect(rigRepo.listRigs()).toHaveLength(0);

    // No rig.imported event
    const events = db.prepare("SELECT * FROM events WHERE type = 'rig.imported'").all();
    expect(events).toHaveLength(0);
  });

  it("workspaces-43k2.15 all launches fail: rig.deleted is stored and broadcast for the created rig", async () => {
    const tmux = mockTmux();
    (tmux.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: false as const, code: "err", message: "all fail" });
    const inst = createInstantiator({ tmux });
    const told: string[] = [];
    eventBus.subscribe((event) => { if (event.type === "rig.deleted") told.push(event.rigId); });
    // The created id comes from a temp trigger on rigs: this creation path stores no rig.created event to read it from.
    db.exec("CREATE TEMP TABLE created_rigs (id TEXT); CREATE TEMP TRIGGER capture_created_rigs AFTER INSERT ON main.rigs BEGIN INSERT INTO created_rigs VALUES (NEW.id); END;");
    const result = await inst.instantiate(validSpec());
    expect(result).toMatchObject({ ok: false, code: "instantiate_error" });
    const created = (db.prepare("SELECT id FROM temp.created_rigs").all() as { id: string }[]).map((r) => r.id);
    expect(created).toHaveLength(1);
    expect(rigRepo.getRig(mintRigId(must(created[0])))).toBeNull();
    const deleted = (db.prepare("SELECT rig_id AS rigId FROM events WHERE type = 'rig.deleted' ORDER BY seq").all() as { rigId: string }[]).map((r) => r.rigId);
    expect(deleted).toEqual(created);
    expect(told).toEqual(created);
  });

  it("workspaces-43k2.15 all launches fail: the rollback's delete and its rig.deleted are one commit (no event, no delete)", async () => {
    const tmux = mockTmux();
    (tmux.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: false as const, code: "err", message: "all fail" });
    const inst = createInstantiator({ tmux });
    db.exec("CREATE TEMP TABLE created_rigs (id TEXT); CREATE TEMP TRIGGER capture_created_rigs AFTER INSERT ON main.rigs BEGIN INSERT INTO created_rigs VALUES (NEW.id); END;");
    // The event store refuses rig.deleted: a delete that is one commit with its event must then leave the rig in place.
    db.exec("CREATE TEMP TRIGGER refuse_rig_deleted BEFORE INSERT ON main.events WHEN NEW.type = 'rig.deleted' BEGIN SELECT RAISE(ABORT, 'rig.deleted refused'); END;");
    await inst.instantiate(validSpec()).catch((error: unknown) => error);
    const created = (db.prepare("SELECT id FROM temp.created_rigs").all() as { id: string }[]).map((r) => r.id);
    expect(created).toHaveLength(1);
    expect(rigRepo.getRig(mintRigId(must(created[0])))).not.toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'rig.deleted'").get()).toEqual({ n: 0 });
  });

  it("partial launch failure -> ok: true, rig preserved", async () => {
    const tmux = mockTmux();
    let callCount = 0;
    vi.spyOn(tmux, "createSession").mockImplementation(() => Promise.resolve().then(() => {
      callCount++;
      if (callCount === 2) return { ok: false as const, code: "err", message: "fail" };
      return { ok: true as const };
    }));
    const inst = createInstantiator({ tmux });
    const result = await inst.instantiate(validSpec());

    expect(result.ok).toBe(true);
    if (result.ok) {
      // Rig preserved
      const rig = rigRepo.getRig(result.result.rigId);
      expect(rig).not.toBeNull();
    }
  });

  it("total failure -> no rig.imported event row", async () => {
    const tmux = mockTmux();
    (tmux.createSession as ReturnType<typeof vi.fn>).mockResolvedValue(
      { ok: false as const, code: "err", message: "fail" }
    );
    const inst = createInstantiator({ tmux });
    await inst.instantiate(validSpec());

    const events = db.prepare("SELECT * FROM events WHERE type = 'rig.imported'").all();
    expect(events).toHaveLength(0);
  });

  it("launch warnings propagate into InstantiateResult.warnings", async () => {
    const tmux = mockTmux();
    // Mock launchNode to return warnings via NodeLauncher transcript integration
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    // Override launchNode to simulate transcript warning
    const originalLaunch = nodeLauncher.launchNode.bind(nodeLauncher);
    vi.spyOn(nodeLauncher, "launchNode").mockImplementation(async (...args) => {
      const result = await originalLaunch(...args);
      if (result.ok) {
        return { ...result, warnings: ["Transcript capture failed for test-session: pipe-pane failed"] };
      }
      return result;
    });

    const preflight = composeRigSpecPreflight(composedRigRepo, { host: fixedHostEnvironment(), cwdFs: nodeCwdFs, tmuxAdapter: tmux, probeExec: nodeRuntimeProbeExec(() => Promise.resolve("")) });
    const inst = rigInstantiatorOverSqlite({ db, inventory: inventoryOver(db), composedRigRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher, preflight });
    const result = await inst.instantiate(validSpec());

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.warnings).toBeDefined();
      expect(must(result.result.warnings).length).toBeGreaterThan(0);
      expect(must(result.result.warnings)[0]).toContain("Transcript capture failed");
    }
  });

  // workspaces-39r49 L602 (M6): post-commit eventBus.notifySubscribers failure in recordRigImport surfaces as an instantiate warning without undoing the import.
  it("subscriber notification failure on rig.imported becomes an instantiate warning and keeps the rig", async () => {
    const origNotify = eventBus.notifySubscribers.bind(eventBus);
    vi.spyOn(eventBus, "notifySubscribers").mockImplementation((event) => {
      if (event.type === "rig.imported") throw new Error("subscriber boom");
      origNotify(event);
    });
    const inst = createInstantiator();
    const result = await inst.instantiate(validSpec());

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(rigRepo.getRig(result.result.rigId)).not.toBeNull();
      expect(result.result.warnings?.some((w) => w.includes("was recorded, but its subscribers were not told (subscriber boom)"))).toBe(true);
    }
  });
});
