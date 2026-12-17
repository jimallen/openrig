import { systemClock } from "../../daemon/src/adapters/system-clock.js";
import { composeNodeLauncher } from "../../daemon/src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRestoreOrchestrator } from "../../daemon/src/adapters/sqlite-restore-composition.js";
import { systemClock } from "../../daemon/src/adapters/system-clock.js";
import { SqliteSeatReader } from "../../daemon/src/adapters/sqlite-seat-reader.js";
import { SqliteAppliedLaunchObservations } from "../../daemon/src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "../../daemon/test/helpers/seat-history.js";
import { SqliteSessionNameLookup } from "../../daemon/src/adapters/sqlite-session-name-lookup.js";
import { SqliteAgentActivitySessions } from "../../daemon/src/adapters/sqlite-agent-activity-sessions.js";
import { SqlitePodRepository } from "../../daemon/src/adapters/sqlite-pod-repository.js";
import { testSeatInventoryFacts } from "../../daemon/test/helpers/seat-inventory-facts.js";
import { SqliteContinuityStates } from "../../daemon/src/adapters/sqlite-continuity-states.js";
import { SqliteNativePermissionRecords } from "../../daemon/src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../../daemon/src/domain/native-permission-store.js";
import { testSeatStartupPorts } from "../../daemon/test/helpers/seat-startup-ports.js";
import { TMP_CREDENTIAL_FILES } from "../../daemon/test/helpers/credential-files.js";
import { fixedHostEnvironment } from "../../daemon/test/helpers/host-environment.js";
import { afterEach, expect, it, vi } from "vitest";
import { Command } from "commander";
import { Hono } from "hono";
import type {} from "../../daemon/src/routes/app-context.js";
import { stubOf } from "../../daemon/test/helpers/tmux-stub.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { seatCommand, type SeatDeps } from "../src/commands/seat.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { createFullTestDb } from "../../daemon/test/helpers/test-app.js";
import { composeRigRepository } from "../../daemon/src/adapters/compose-rig-repository.js";
import { SessionRegistry } from "../../daemon/src/domain/session-registry.js";
import { EventBus } from "../../daemon/src/domain/event-bus.js";
import { SqliteSnapshotRepository } from "../../daemon/src/adapters/sqlite-snapshot-repository.js";
import { SqliteCheckpointStore } from "../../daemon/src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../../daemon/src/adapters/sqlite-snapshot-capture.js";
import { SeatAttentionReconciler } from "../../daemon/src/domain/seat-attention-reconciler.js";
import { SqliteSeatRotationStore } from "../../daemon/src/adapters/sqlite-seat-attention-reconciler.js";
import { SeatIdentityReconciler } from "../../daemon/src/domain/seat-identity-reconciler.js";
import { SqliteSeatIdentityRunningSeats } from "../../daemon/src/adapters/sqlite-seat-identity-reconciler.js";
import { SqliteSeatWriter } from "../../daemon/src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../../daemon/src/adapters/sqlite-session-records.js";
import { SqliteSeatStartupFacts } from "../../daemon/src/adapters/sqlite-seat-startup-facts.js";
import { AgentActivityStore } from "../../daemon/src/domain/agent-activity-store.js";

import { sessionAdminRoutes } from "../../daemon/src/routes/sessions.js";
import type { TmuxAdapter } from "../../daemon/src/adapters/tmux.js";
import type { NativeProcessRow } from "../../daemon/src/domain/native-process-lineage.js";
import { logicalId as mintLogicalId } from "../../daemon/src/domain/logical-id.js";
import { testLaunchGenerations } from "../../daemon/test/helpers/launch-generations.js";
import { forceSessionStatus } from "../../daemon/test/helpers/force-session-status.js";
import { forceStartupStatus } from "../../daemon/test/helpers/force-startup-status.js";
import { seedSeatBinding } from "../../daemon/test/helpers/test-seat-binding.js";
import { sessionName as mintSessionName } from "../../daemon/src/domain/session-name.js";
import { SqliteRigEventLog } from "../../daemon/src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "../../daemon/test/helpers/outbox-ports.js";
import { inventoryOver } from "../../daemon/test/helpers/seat-inventory.js";
import { must } from "./helpers/must.js";

afterEach(() => { vi.restoreAllMocks(); process.exitCode = undefined; });

// Actual Commander -> Hono route -> attention service -> restore owner -> SQLite
// inventory. Only process/tmux observations and the CLI's transport are fake.
it.each(["valid", "unknown path", "wrong token", "no token", "PID reused", "login required"])("#273 full restore clear-attention composition: %s", async mode => {
  const db = createFullTestDb();
  try {
    const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository, sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db)), eventBus = new EventBus(new SqliteRigEventLog(db));
    const snapshotRepo = new SqliteSnapshotRepository(db), checkpointStore = new SqliteCheckpointStore(db);
    const snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo, sessionRegistry, sessionRecords: new SqliteSessionRecords(db), eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
    const rig = rigRepo.createRig("versioned"), name = "worker@versioned";
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName(name));
    forceSessionStatus(sessionRegistry, session.id, "running");
    forceStartupStatus(sessionRegistry, session.id, "attention_required");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: name, tmuxPane: "%1" });
    if (mode !== "no token") sessionRegistry.sessionRecords.writeResumeToken(session.id, "claude_id", "token", "scrape");
    const attempt = eventBus.emit({ type: "restore.started", rigId: rig.id, snapshotId: "snap" });
    eventBus.emit({ type: "restore.completed", rigId: rig.id, snapshotId: "snap", result: {
      snapshotId: "snap", preRestoreSnapshotId: null, rigResult: "failed", nodes: [{ nodeId: node.id, logicalId: mintLogicalId("worker"), status: "failed" }], warnings: [],
    } });
    const historical = db.prepare("SELECT * FROM events WHERE type LIKE 'restore.%' ORDER BY seq").all();
    const startedAt = "Sun Oct  4 15:21:03 2026";
    let calls = 0;
    const listProcesses = (): Promise<NativeProcessRow[]> => {
      calls++;
      return Promise.resolve([
        { pid: 10, ppid: 1, pgid: 10, tpgid: 11, executableName: "zsh", command: "-zsh", startedAt },
        { pid: 11, ppid: 10, pgid: 11, tpgid: 11, executableName: "zsh", command: "-zsh", startedAt },
        { pid: 12, ppid: 11, pgid: 11, tpgid: 11, executableName: "2.1.289", command: `claude --session-id ${mode === "wrong token" ? "other" : "token"}`,
          startedAt: mode === "PID reused" && calls % 2 === 0 ? startedAt.replace("03", "04") : startedAt,
          executablePath: mode === "unknown path" ? undefined : "/fixture/.local/share/claude/versions/2.1.289" },
      ]);
    };
    const sendText = vi.fn(), sendKeys = vi.fn();
    const tmux = stubOf<TmuxAdapter>({
      hasSession: () => Promise.resolve(true), probeSession: () => Promise.resolve({ state: "present" as const }), listSessions: () => Promise.resolve([{ name, windows: 1, created: "", attached: false }]), listPanes: () => Promise.resolve([{ id: "%1", index: 0, cwd: "", width: 80, height: 24, active: true }]),
      getPanePid: () => Promise.resolve(10), getPaneCommand: () => Promise.resolve("zsh"),
      readAllPaneProcesses: () => Promise.resolve(new Map([["%1", { pid: 10, command: "zsh" }]])),
      capturePaneContent: () => Promise.resolve(mode === "login required" ? "Not logged in · Run /login" : "Restored conversation\n❯\n⏵⏵ accept edits on"),
      sendText, sendKeys,
    });
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { seatWriter: new SqliteSeatWriter(db, sessionRegistry), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, sessionRegistry, sessionRecords: new SqliteSessionRecords(db), launchGenerations: testLaunchGenerations(db), eventBus, tmuxAdapter: tmux, db });
    const restore = composeRestoreOrchestrator({ clock: systemClock, launchObservations: new SqliteAppliedLaunchObservations(db), seatEffortReads: new SqliteSeatReader(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), db, composedRigRepo, sessionRecords: new SqliteSessionRecords(db), eventBus, snapshotRepo, snapshotCapture, checkpointStore, nodeLauncher, tmuxAdapter: tmux,
      // These launch adapters must never be reached by read-only reconciliation.
      claudeResume: { canResume: () => false, resume: () => { throw new Error("no launch"); } },
      codexResume: { canResume: () => false, resume: () => { throw new Error("no launch"); } }, listProcesses,
    }).orchestrator;
    const clear = new SeatAttentionReconciler({ clock: systemClock, seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), rotationStore: new SqliteSeatRotationStore(db), sessionRegistry, sessionRecords: new SqliteSessionRecords(db), eventBus, agentActivityStore: new AgentActivityStore({ sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus }), tmux, listProcesses,
      reconcileRestoreOutcome: (rigId, nodeId) => restore.reconcileNodeRuntimeTruth(rigId, nodeId),
    });
    await new SeatIdentityReconciler({ clock: systemClock, seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, host: { hostKind: () => "tmux" }, listProcesses }).reconcileAll();
    expect(new SqliteSeatReader(db).identityForNode(node.id)?.verdict).toBe(["valid", "no token", "login required"].includes(mode) ? "verified" : "mismatch");
    expect(inventoryOver(db).ofRig(rig.id)[0]?.lifecycleState).toBe("attention_required");
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("seatAttentionReconciler", clear); await next(); });
    app.route("/api/sessions", sessionAdminRoutes);
    const lifecycleDeps: LifecycleDeps = { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
      spawn: vi.fn(), fetch: vi.fn(() => Promise.resolve({ ok: true })), kill: vi.fn(),
      readFile: p => p === STATE_FILE ? JSON.stringify({ pid: 123, port: 19731, db: "/fixture/test.sqlite", startedAt }) : null,
      writeFile: vi.fn(), removeFile: vi.fn(), exists: p => p === STATE_FILE, mkdirp: vi.fn(), openForAppend: () => 3, isProcessAlive: () => true,
    };
    const posted: string[] = [];
    const clientFactory: SeatDeps["clientFactory"] = () => asDaemonClient({ post: async (url: string, body: unknown) => {
      posted.push(url);
      const response = await app.request(url, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer fixture" }, body: JSON.stringify(body) });
      return { status: response.status, data: (await response.json()) as unknown };
    } });
    const output = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    const cli = new Command().exitOverride().addCommand(seatCommand({ lifecycleDeps, clientFactory }));
    await cli.parseAsync(["node", "rig", "seat", "clear-attention", name, "--json"]);
    expect(posted).toEqual([`/api/sessions/${encodeURIComponent(name)}/clear-attention`]);
    const result = JSON.parse(String(output.mock.calls.at(-1)?.[0])) as { ok: boolean };
    expect(result.ok).toBe(mode === "valid");
    expect(inventoryOver(db).ofRig(rig.id)[0]?.lifecycleState).toBe(mode === "valid" ? "running" : "attention_required");
    const reconciled = db.prepare("SELECT payload FROM events WHERE type = 'restore.outcome_reconciled'").all() as { payload: string }[];
    expect(reconciled).toHaveLength(mode === "valid" ? 1 : 0);
    if (mode === "valid") {
      const event = JSON.parse(must(reconciled[0], "reconciled event").payload) as Record<string, unknown>;
      expect(event).toMatchObject({ attemptId: attempt.seq, to: "operator_recovered", evidence: { resumeTokenUsed: true, paneState: "usable" } });
      expect((await restore.reconcileNodeRuntimeTruth(rig.id, node.id)).ok).toBe(true);
      expect(db.prepare("SELECT * FROM events WHERE type = 'restore.outcome_reconciled'").all()).toHaveLength(1);
    }
    expect(db.prepare("SELECT * FROM events WHERE type IN ('restore.started', 'restore.completed') ORDER BY seq").all()).toEqual(historical);
    expect(sendText).not.toHaveBeenCalled(); expect(sendKeys).not.toHaveBeenCalled();
  } finally { db.close(); }
});
