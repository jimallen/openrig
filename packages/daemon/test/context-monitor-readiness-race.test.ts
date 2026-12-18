import { systemClock } from "../src/adapters/system-clock.js";
import { c5WallClock } from "./helpers/c5-real-clocks.js";
import { SqliteStartupContextWriter } from "../src/adapters/sqlite-startup-context.js";
import { composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeContextMonitor } from "../src/adapters/sqlite-context-monitor-composition.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testContextUsageStore } from "./helpers/context-usage-store.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { SqliteSeatStartupFacts } from "../src/adapters/sqlite-seat-startup-facts.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";

import { compactNodeProjection } from "../../cli/src/commands/ps.js";
import type { StartupInput } from "../src/domain/startup-orchestrator.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NodeBinding, ProjectionResult, ReadinessResult, RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { clearSeatBinding, seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise: Promise<T> = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
const blocked: ReadinessResult = { ready: false, code: "trust_gate", reason: "fixture trust prompt" };

describe("ContextMonitor readiness ownership", () => {
  let db: Database.Database;
  let registry: SessionRegistry;
  let events: EventBus;
  let repo: RigRepository;
  let home: string;
  beforeEach(() => {
    db = createFullTestDb(); registry = new SessionRegistry(new SqliteSessionRecords(db)); events = new EventBus(new SqliteRigEventLog(db)); repo = new RigRepository(new SqliteRigRepositoryRecords(db));
    home = mkdtempSync(join(tmpdir(), "readiness-race-"));
  });
  afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

  function seed(runtime = "claude-code", name = "dev-agent@fixture") {
    const rig = repo.createRig(name);
    const node = repo.addNode(rig.id, mintLogicalId("agent"), { runtime });
    const session = registry.registerSession(node.id, mintSessionName(name));
    forceSessionStatus(registry, session.id, "running");
    forceStartupStatus(registry, session.id, "failed");
    seedSeatBinding(registry, node.id, { tmuxSession: name, tmuxPane: "%11" });
    return { rig, node, session };
  }
  function makeMonitor(runtime: string, checkReady: (binding: NodeBinding) => Promise<ReadinessResult>) {
    return composeContextMonitor(db, testContextUsageStore(db, { host: fixedHostEnvironment(), stateDir: home, codexHomeDir: home }), new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), new SqliteRigEventLog(db), new SqliteSeatStartupFacts(db), c5WallClock,
      undefined, undefined, { [runtime]: { checkReady } });
  }
  function state(id: string) {
    return db.prepare("SELECT status, startup_status, startup_completed_at FROM sessions WHERE id = ?").get(id);
  }

  it.each(["claude-code", "codex"].flatMap(runtime => [true, false].flatMap(ready =>
    ["replacement", "generation", "pane", "window", "binding session", "clear binding", "external", "exited", "pending", "ready", "new failed attempt"]
      .map(change => ({ runtime, ready, change })))))("discards $runtime ready=$ready after $change", async ({ runtime, ready, change }) => {
    const result: ReadinessResult = ready ? { ready: true } : blocked;
    const { rig, node, session } = seed(runtime);
    const gate = deferred<ReadinessResult>(); const entered = deferred<undefined>();
    const check = vi.fn(() => { entered.resolve(undefined); return gate.promise; });
    const monitor = makeMonitor(runtime, check);
    const poll = monitor.pollOnce(); await entered.promise;
    if (change === "replacement") registry.registerSession(node.id, session.sessionName);
    if (change === "generation") registry.mintOccupantTenure(node.id, "handover");
    if (change === "pane") seedSeatBinding(registry, node.id, { tmuxPane: "%22" });
    if (change === "window") seedSeatBinding(registry, node.id, { tmuxWindow: "@22" });
    if (change === "binding session") seedSeatBinding(registry, node.id, { tmuxSession: "dev-replacement@fixture" });
    if (change === "clear binding") clearSeatBinding(registry, node.id);
    if (change === "external") seedSeatBinding(registry, node.id, { attachmentType: "external_cli" });
    if (change === "exited") forceSessionStatus(registry, session.id, "exited");
    if (change === "pending" || change === "ready") forceStartupStatus(registry, session.id, change);
    if (change === "new failed attempt") {
      events.emit({ type: "node.startup_pending", rigId: rig.id, nodeId: node.id });
      events.emit({ type: "node.startup_failed", rigId: rig.id, nodeId: node.id, sessionId: session.id, error: "new attempt failed" });
    }
    const rows = () => db.prepare("SELECT id, status, startup_status, startup_completed_at FROM sessions ORDER BY id").all();
    const before = rows();
    gate.resolve(result); await poll;
    expect(rows(), `${runtime}: ${change}, ready=${String(result.ready)}`).toEqual(before);
  });

  it("does not probe a later seat using an obsolete poll snapshot", async () => {
    const seeds = [seed("claude-code", "dev-one@fixture"), seed("claude-code", "dev-two@fixture")];
    const entered = deferred<NodeBinding>(); const gate = deferred<undefined>();
    const check = vi.fn(async (binding: NodeBinding) => { entered.resolve(binding); await gate.promise; return blocked; });
    const poll = makeMonitor("claude-code", check).pollOnce();
    const first = await entered.promise;
    const later = must(seeds.find(({ node }) => node.id !== first.nodeId));
    forceStartupStatus(registry, later.session.id, "ready");
    gate.resolve(undefined); await poll;
    expect(check).toHaveBeenCalledTimes(1);
    expect(state(later.session.id)).toMatchObject({ startup_status: "ready" });
  });

  it.each(["pending", "ready", "failed"] as const)("a delayed probe cannot overwrite a real startup retry at %s", async status => {
    const { rig, node, session } = seed();
    const sendText = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = stubOf<TmuxAdapter>({
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText, get submitInput() { return submitAlias(this); }, sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
      capturePaneContent: vi.fn(() => Promise.resolve("❯ \n────────────────────\n⏵⏵ accept edits on (shift+tab to cycle)\n")),
    });
    const project = vi.fn((): Promise<ProjectionResult> => Promise.resolve({ projected: [], skipped: [], failed: [] }));
    const adapter: RuntimeAdapter = {
      runtime: "claude-code", listInstalled: () => Promise.resolve([]),
      project,
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      launchHarness: vi.fn(() => Promise.resolve({ ok: true as const })), checkReady: vi.fn(() => Promise.resolve({ ready: true })),
    };
    const input: StartupInput = {
      rigId: rig.id, nodeId: node.id, sessionId: session.id,
      binding: { ...must(registry.getBindingForNode(node.id)), cwd: home }, adapter, isRestore: false,
      plan: { runtime: "claude-code", cwd: home, entries: [], startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [] },
      resolvedStartupFiles: [], startupActions: [{ type: "send_text", value: "fixture role", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true }],
    };
    const orchestrator = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, registry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: registry.sessionRecords, eventBus: events, tmuxAdapter: tmux, sleep: () => Promise.resolve() });
    project.mockResolvedValueOnce({ projected: [], skipped: [], failed: [{ effectiveId: "fixture", error: "projection unavailable" }] });
    expect((await orchestrator.startNode(input)).startupStatus).toBe("failed");
    expect(sendText).not.toHaveBeenCalled();
    const probe = deferred<ReadinessResult>(); const entered = deferred<undefined>();
    const monitor = makeMonitor("claude-code", () => { entered.resolve(undefined); return probe.promise; });
    const poll = monitor.pollOnce(); await entered.promise;
    const projection = deferred<ProjectionResult>();
    if (status === "pending") project.mockReturnValueOnce(projection.promise);
    if (status === "failed") project.mockResolvedValueOnce({ projected: [], skipped: [], failed: [{ effectiveId: "fixture", error: "new projection failure" }] });
    const retry = orchestrator.startNode(input);
    if (status !== "pending") await retry;
    const before = state(session.id);
    probe.resolve(status === "failed" ? { ready: true } : blocked); await poll;
    const after = state(session.id);
    projection.resolve({ projected: [], skipped: [], failed: [] }); await retry;
    expect(before).toMatchObject({ startup_status: status });
    expect(after).toEqual(before);
    expect(sendText).toHaveBeenCalledTimes(status === "failed" ? 0 : 1);
  });

  it.each([true, false])("still applies an unchanged current probe and repeats safely (ready=%s)", async ready => {
    const { session } = seed();
    const check = vi.fn(() => Promise.resolve(ready ? { ready: true } as const : blocked));
    const monitor = makeMonitor("claude-code", check);
    await monitor.pollOnce();
    const first = state(session.id);
    expect(first).toMatchObject({ startup_status: ready ? "ready" : "attention_required" });
    await monitor.pollOnce();
    expect(state(session.id)).toEqual(first);
    expect(check).toHaveBeenCalledTimes(ready ? 1 : 2);
  });

  it.each(["claude-code", "codex"].flatMap(runtime => [true, false].map(ready => ({ runtime, ready }))))(
    "probes the recorded $runtime session despite a lasting binding mismatch (ready=$ready)", async ({ runtime, ready }) => {
      const { rig, node, session } = seed(runtime);
      seedSeatBinding(registry, node.id, { tmuxSession: "dev-other@fixture" });
      const binding = registry.getBindingForNode(node.id);
      const check = vi.fn(() => Promise.resolve(ready ? { ready: true } as const : blocked));
      const monitor = makeMonitor(runtime, check);

      await monitor.pollOnce();
      expect(state(session.id)).toMatchObject({ status: "running", startup_status: ready ? "ready" : "attention_required" });
      const inventory = inventoryOver(db).ofRig(rig.id);
      expect(inventory).toMatchObject([{ nodeId: node.id, startupStatus: ready ? "ready" : "attention_required" }]);
      expect(compactNodeProjection(inventory.map((entry) => {
        const { terminalActive, activityState, agentActivity, ...rest } = entry;
        return { ...rest, ...(terminalActive === undefined ? {} : { terminalActive }),
          ...(activityState === undefined ? {} : { activityState }), ...(agentActivity === undefined ? {} : { agentActivity }) };
      }))).toMatchObject([{ startupStatus: ready ? "ready" : "attention_required" }]);
      expect(check).toHaveBeenCalledWith(expect.objectContaining({ nodeId: node.id, tmuxSession: session.sessionName }));
      const first = state(session.id);
      await monitor.pollOnce();
      expect(state(session.id)).toEqual(first);
      expect(check).toHaveBeenCalledTimes(ready ? 1 : 2);
      expect(registry.getBindingForNode(node.id)).toEqual(binding);
    },
  );

  it("keeps a failed probe unknown and lets the next current probe recover", async () => {
    const { session } = seed();
    const check = vi.fn<() => Promise<ReadinessResult>>()
      .mockRejectedValueOnce(new Error("fixture observation unavailable")).mockResolvedValue({ ready: true });
    const monitor = makeMonitor("claude-code", check);
    const before = state(session.id);
    await monitor.pollOnce(); expect(state(session.id)).toEqual(before);
    await monitor.pollOnce(); expect(state(session.id)).toMatchObject({ startup_status: "ready" });
  });
});
