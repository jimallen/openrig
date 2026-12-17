import { systemClock } from "../src/adapters/system-clock.js";
import { getSeatCwdFault } from "../src/domain/cwd-resolution.js";
import { composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { SqliteStartupContextWriter } from "../src/adapters/sqlite-startup-context.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { seatPersistence } from "./helpers/seat-persistence.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { MemorySeatStartupRecords, memoryStartupRigNames } from "./helpers/memory-seat-startup-records.js";
// fixture runtime L2a: the seat decisions a runtime without a fresh start, and that withholds startup content, changes.
//   - D4 (census row 14): the startup orchestrator sends no identity prompt, preload, action or proof challenge.
//   - A4 (census row 25): `--fresh` is refused at the ONE shared fresh decision, so restore, restore-check, the plan
//     and `rig seat launch --fresh` refuse with the same words (T21b), and every other runtime is unchanged (T29).
//   - T29b: the stop-for-decision remedies for such a seat never name a `--fresh` command.
//   - census row 15: every handover source is refused for it, the dry-run plan included.
// The decisions read the adapter's declaration (`freshStart`, `startupContent`), never the runtime's name, so the
// harness rows below use the existing claude-code fixtures with an adapter that declares what fixture declares.

import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, mockTmuxAdapter } from "./helpers/test-app.js";
import { createRestoreHarness, type RestoreHarness } from "./helpers/restore-fresh-harness.js";
import { createRestoreCheckService } from "../src/routes/restore-check.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { SeatHandoverService } from "./helpers/seat-services.js";
import { resolveFreshSeatStartup } from "../src/domain/seat-startup-source.js";
import { decideListedFreshSeat, predictListedSeatRefusals } from "../src/domain/fresh-seat-restore-decision.js";
import type { RuntimeAdapter, NodeBinding } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { StartupAction } from "../src/domain/startup-block.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const withholding = (over: Partial<RuntimeAdapter> = {}): RuntimeAdapter => ({
  runtime: "fixture",
  freshStart: "unsupported",
  startupContent: "withhold",
  listInstalled: vi.fn(() => Promise.resolve([])),
  project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
  deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
  checkReady: vi.fn(() => Promise.resolve({ ready: true })),
  launchHarness: vi.fn((_b: NodeBinding, o: Parameters<RuntimeAdapter["launchHarness"]>[1]) => Promise.resolve({ ok: true as const, ...(o.resumeToken ? { resumeToken: o.resumeToken, resumeType: "pi_session_file" as const } : {}) })),
  ...over,
});

describe("D4: the startup orchestrator withholds startup content from a withholding runtime (T15)", () => {
  let db: Database.Database | undefined;
  afterEach(() => { db?.close(); db = undefined; });

  function run(adapter: RuntimeAdapter, isRestore: boolean, resumeToken?: string) {
    const activeDb = createFullTestDb();
    db = activeDb;
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(activeDb));
    const eventBus = new EventBus(new SqliteRigEventLog(activeDb));
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(activeDb));
    const rig = rigRepo.createRig("test-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("impl"), { runtime: adapter.runtime });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("r01-impl"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    const sendText = vi.fn(() => Promise.resolve({ ok: true as const }));
    const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = Object.assign(mockTmuxAdapter(), {
      sendText, sendKeys, hasSession: vi.fn(() => Promise.resolve(true)),
      capturePaneContent: vi.fn(() => Promise.resolve("❯ \n")), listPanes: vi.fn(() => Promise.resolve([])),
    });
    const orch = composeStartupOrchestrator(composeRigRepository(activeDb), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db: activeDb, launchObservations: new SqliteAppliedLaunchObservations(activeDb), seatHistory: testSeatHistory(activeDb), seatInventoryFacts: testSeatInventoryFacts(activeDb), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(activeDb)), seatWriter: new SqliteSeatWriter(activeDb, sessionRegistry), outboxPorts: testOutboxPorts(activeDb), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps,
      startupContext: new SqliteStartupContextWriter(activeDb), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, sleep: async () => { await Promise.resolve(); },
    });
    const binding: NodeBinding = { id: "b1", nodeId: node.id, tmuxSession: mintSessionName("r01-impl"), tmuxWindow: null, tmuxPane: null, updatedAt: timeTextOf(""), cwd: "." };
    const actions: StartupAction[] = [
      { type: "startup_proof", value: "authenticated", phase: "after_ready", appliesOn: ["fresh_start", "restore"], idempotent: true },
      { type: "send_text", value: "IDENTITY-CANARY", phase: "after_ready", appliesOn: ["fresh_start", "restore"], idempotent: true, builtin: "session_identity" },
      { type: "send_text", value: "PRELOAD-CANARY load your skills", phase: "after_ready", appliesOn: ["fresh_start", "restore"], idempotent: true },
      { type: "slash_command", value: "/AFTER-FILES-CANARY", phase: "after_files", appliesOn: ["fresh_start", "restore"], idempotent: true },
    ];
    const files = [{ path: "role.md", absolutePath: "/nowhere/role.md", ownerRoot: "/nowhere", deliveryHint: "send_text" as const, required: true, appliesOn: ["fresh_start" as const, "restore" as const] }];
    return {
      sendText, sendKeys, db: activeDb, nodeId: node.id,
      result: orch.startNode({
        rigId: rig.id, nodeId: node.id, sessionId: session.id, binding, adapter,
        plan: { runtime: adapter.runtime, cwd: ".", entries: [], startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [] },
        resolvedStartupFiles: files, startupActions: actions, isRestore, ...(resumeToken ? { resumeToken, resumeType: "pi_session_file" as const } : {}),
      }),
    };
  }

  const events = (d: Database.Database, nodeId: string, type: string) =>
    (d.prepare("SELECT COUNT(*) AS n FROM events WHERE node_id = ? AND type = ?").get(nodeId, type) as { n: number }).n;

  it.each([
    ["a first launch", false, undefined],
    ["a restore replay (resume)", true, "/tmp/fixture.jsonl"],
  ] as const)("%s: 0 pastes, 0 keys, 0 challenges; the files go only to the adapter; it says what it withheld", async (_name, isRestore, token) => {
    const adapter = withholding();
    const { sendText, sendKeys, result, db: d, nodeId } = run(adapter, isRestore, token);
    const outcome = await result;
    expect(outcome.ok).toBe(true);
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
    expect(events(d, nodeId, "node.startup_challenged")).toBe(0);
    if (!isRestore) expect(events(d, nodeId, "node.startup_proof_skipped")).toBe(1);
    expect(outcome.warnings?.join("\n")).toContain("3 startup actions were withheld");
    // The adapter is still asked to deliver the post-launch file (it delivers nothing and says so); never the pane.
    expect((adapter.deliverStartup as ReturnType<typeof vi.fn>).mock.calls.flatMap((c) => c[0] as unknown[]).length).toBeGreaterThan(0);
  });

  it("control: the same input to a delivering adapter does paste (the gate is the declaration, nothing else)", async () => {
    const { sendText, sendKeys, result, db: d, nodeId } = run(withholding({ startupContent: undefined, runtime: "fixture" }), false);
    await result;
    expect(sendText.mock.calls.length + sendKeys.mock.calls.length).toBeGreaterThan(0);
    expect(events(d, nodeId, "node.startup_challenged")).toBe(1);
  });
});

describe("A4: --fresh is refused at the one shared fresh decision", () => {
  it("resolveFreshSeatStartup refuses before any source is read; a supporting adapter goes on to read one (T29 control)", async () => {
    const specReader = { readSeatStartupFromSpec: vi.fn(() => Promise.resolve({ kind: "unrecorded" as const })), projectSeatSkills: () => ({ ok: true as const, warnings: [] }) };
    const fullDb = createFullTestDb(); // in memory; the stored-context read of the control row needs real tables
    const deps = (adapter: RuntimeAdapter) => ({ ...testSeatStartupPorts(fullDb), rigRepo: { getRigSpecSource: () => "/spec" }, specReader, runtimeAdapters: { fixture: adapter } });
    const input = { rigId: mintRigId("r"), nodeId: mintNodeId("n"), logicalId: mintLogicalId("dev.research"), runtime: "fixture", cwd: ".", sessionName: "s", startupFrom: "spec" as const, refusalGuidance: "g" };
    const refused = await resolveFreshSeatStartup(deps(withholding()), input);
    expect(refused).toMatchObject({ ok: false, code: "fresh_start_unsupported" });
    expect(JSON.stringify(refused)).not.toContain("--fresh");
    expect(specReader.readSeatStartupFromSpec).not.toHaveBeenCalled();
    await resolveFreshSeatStartup(deps(withholding({ freshStart: undefined })), input);
    expect(specReader.readSeatStartupFromSpec).toHaveBeenCalledTimes(1);
  });

  it("T21b: restore's decision and every prediction's give the same refusal text for the seat", async () => {
    const rig = { rig: { name: "team" }, nodes: [{ id: mintNodeId("n1"), logicalId: mintLogicalId("dev.research"), podId: "p", runtime: "fixture", cwd: "." }] };
    const deps = { startupRecords: new MemorySeatStartupRecords(), rigNames: memoryStartupRigNames, rigRepo: { getRig: () => rig, getRigSpecSource: () => "/spec" }, specReader: null, runtimeAdapters: { fixture: withholding() } };
    const restoreSays = await decideListedFreshSeat(deps, {
      rigId: mintRigId("r"), nodeId: mintNodeId("n1"), logicalId: mintLogicalId("dev.research"), rigName: "team", runtime: "fixture", cwd: ".", sessionName: "dev-research@team",
      startupFrom: "spec", snapshotCopy: null, exists: () => true,
    });
    const predicted = await predictListedSeatRefusals(deps, { rigId: mintRigId("r"), freshLogicalIds: [mintLogicalId("dev.research")], startupFrom: "spec", snapshot: null, exists: () => true });
    expect(restoreSays.refusal).toContain("has no fresh start");
    expect(predicted.get(mintLogicalId("dev.research"))).toBe(restoreSays.refusal);
  });

  describe("the real restore and the real restore-check over one seat (harness), listed with --fresh", () => {
    let h: RestoreHarness | undefined;
    afterEach(() => { h?.cleanup(); h = undefined; });

    async function both(adapter: RuntimeAdapter) {
      const harness = createRestoreHarness();
      h = harness;
      const seat = await harness.launchRig();
      const snapshotId = await harness.down(seat.rigId);
      const service = createRestoreCheckService(harness.rigRepo, new SqliteSessionRecords(harness.db), inventoryOver(harness.db), harness.snapshotRepo, new SqliteRigEventLog(harness.db), undefined, { ...testSeatStartupPorts(harness.db), runtimeAdapters: { "claude-code": adapter }, specReader: harness.inst, sessionRecords: new SqliteSessionRecords(harness.db) });
      const check = await service.checkWithLiveness({ rig: "team", noQueue: true, noHooks: true, freshLogicalIds: [mintLogicalId("dev.impl")] });
      const pre = must(check.checks.find((c) => c.check === "rig.team.restore-preconditions"));
      const createSession = vi.spyOn(harness.tmux, "createSession");
      const launchesBefore = createSession.mock.calls.length;
      const out = await harness.restore.restore(snapshotId, { adapters: { "claude-code": adapter }, fsOps: { exists: (p: string) => fs.existsSync(p) }, freshLogicalIds: [mintLogicalId("dev.impl")] });
      if (!out.ok) throw new Error(`restore did not run: ${JSON.stringify(out)}`);
      const node = must(out.result.nodes.find((n) => n.logicalId === "dev.impl"));
      return { pre, node, launched: createSession.mock.calls.length - launchesBefore };
    }

    it("refused alike: restore starts nothing and reports the refusal; the check is red with restore's own words", async () => {
      const { pre, node, launched } = await both({ ...createRestoreHarnessAdapterLike(), freshStart: "unsupported" });
      expect(node.status).toBe("failed");
      const refusal = /^Fresh start refused: (.*) No session was started\.$/s.exec(node.error ?? "")?.[1];
      expect(refusal).toContain("has no fresh start");
      expect(launched).toBe(0);
      expect(pre.status).toBe("red");
      expect(pre.evidence).toContain(must(refusal));
    });

    it("control: the same seat with an adapter that supports a fresh start restores fresh and the check is not red", async () => {
      const { pre, node } = await both(createRestoreHarnessAdapterLike());
      expect(node.status).not.toBe("failed");
      expect(pre.status).not.toBe("red");
    });
  });
});

/** The harness's own adapter shape (it launches and is always ready), without the harness instance. */
function createRestoreHarnessAdapterLike(): RuntimeAdapter {
  return {
    runtime: "claude-code",
    listInstalled: () => Promise.resolve([]),
    project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
    deliverStartup: (files) => Promise.resolve({ delivered: files.length, failed: [] }),
    launchHarness: () => Promise.resolve({ ok: true, resumeToken: "native-uuid", resumeType: "claude_session_id" }),
    checkReady: () => Promise.resolve({ ready: true }),
  };
}



describe("census row 15: a seat whose runtime has no fresh start has no handover", () => {
  let db: Database.Database | undefined;
  afterEach(() => { db?.close(); db = undefined; });

  it.each(["fresh", "fork", "rebuild", "discovered:whatever"])("source %s is refused before anything (dry run too); a codex seat is not", async (source) => {
    const activeDb = createFullTestDb();
    db = activeDb;
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(activeDb));
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(activeDb));
    const tmuxCalls: string[] = [];
    const tmux: TmuxAdapter = new Proxy(mockTmuxAdapter(), { get: (_t, name) => () => { tmuxCalls.push(String(name)); return Promise.resolve({ ok: true }); } });
    const service = new SeatHandoverService({ clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, seatCwdFault: (cwd) => getSeatCwdFault(cwd, nodeCwdFs),  nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(activeDb)), launchObservations: new SqliteAppliedLaunchObservations(activeDb), launchGenerations: testLaunchGenerations(activeDb), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs,
      ...seatPersistence(activeDb), inventory: inventoryOver(activeDb), rigRepo, sessionRegistry, sessionRecords: new SqliteSessionRecords(activeDb), discoveryRepo: new SqliteDiscoveryRepository(activeDb), eventBus: new EventBus(new SqliteRigEventLog(activeDb)), tmuxAdapter: tmux,
      runtimeAdapters: { fixture: withholding(), codex: { ...withholding(), runtime: "codex", freshStart: "supported", startupContent: "deliver" } }, sleep: async () => { await Promise.resolve(); },
    });
    const rig = rigRepo.createRig("seat-rig");
    for (const [logical, runtime] of [["dev.research", "fixture"], ["dev.impl", "codex"]] as const) {
      const node = rigRepo.addNode(rig.id, mintLogicalId(logical), { runtime, cwd: "/project" });
      const session = sessionRegistry.registerSession(node.id, mintSessionName(`${logical.replace(".", "-")}@seat-rig`));
      forceSessionStatus(sessionRegistry, session.id, "running");
      seedSeatBinding(sessionRegistry, node.id, { tmuxSession: `${logical.replace(".", "-")}@seat-rig`, tmuxPane: "%0" });
    }
    const rows = () => JSON.stringify(["nodes", "sessions", "bindings", "events"].map((t) => activeDb.prepare(`SELECT * FROM ${t} ORDER BY 1`).all()));
    const before = rows();
    for (const dryRun of [false, true]) {
      const result = await service.handover({ seatRef: "dev-research@seat-rig", reason: "test", source, dryRun });
      expect(result).toMatchObject({ ok: false, code: "handover_unsupported_runtime" });
    }
    expect(tmuxCalls).toEqual([]);
    expect(rows()).toBe(before);
    const codex = await service.handover({ seatRef: "dev-impl@seat-rig", reason: "test", source, dryRun: true });
    expect(codex).not.toMatchObject({ code: "handover_unsupported_runtime" });
  });
});
