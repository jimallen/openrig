import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { SqliteSeatRotationStore } from "../src/adapters/sqlite-seat-attention-reconciler.js";
import { SqliteSeatIdentityRunningSeats } from "../src/adapters/sqlite-seat-identity-reconciler.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeRestoreOrchestrator } from "../src/adapters/sqlite-restore-composition.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { SqliteSeatStartupFacts } from "../src/adapters/sqlite-seat-startup-facts.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { Hono } from "hono";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { activityRoutes } from "../src/routes/activity.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SeatAttentionReconciler } from "../src/domain/seat-attention-reconciler.js";
import { sessionAdminRoutes } from "../src/routes/sessions.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { SqliteRigTeardownStorage, nodeRigTeardownFiles } from "../src/adapters/sqlite-rig-teardown.js";
import { SeatIdentityReconciler } from "../src/domain/seat-identity-reconciler.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import type { ClaudeManagedLaunch } from "../src/domain/provider/claude/claude-managed-launch.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { sessionRecordsContext } from "./helpers/activity-route-context.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
// #1077 maintainer review of 6266c2fa (pull/1080#issuecomment-6089024117): a recorded rotation
// T1 -> T2 vouches only for the process whose first hook qualified it. After the rotation is
// recorded, a different process started on T1 (a replacement), or a deeper Claude under the
// qualified one naming a third conversation, must leave identity, clear-attention, send and
// strict restore unproved, as on main. So must a replacement that sends the late first hook itself
// (dev-review against 21c55946): the hook's process counts only when it is the one the launch path
// observed starting on T1. Real teardown, restore, hook and clear-attention routes, identity
// reconcile and SessionTransport; native observations are fixtures. Processes are compared by pid
// and start time.

// Shape of Fleet's Claude 2.1.220 auto-mode screen after full down/up:
// the header has scrolled out; the empty prompt and mode footer remain.
const autoScreen = "Restored conversation\n────────────────\n❯\u00a0\n────────────────\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents\n   ✘ Auto-update failed: no write permission to npm prefix · Run claude doctor\n  ● high · /effort\n";
// With the pane labelled claude and Claude's TUI header on screen, strict restore rests on the
// process-lineage search alone.
const tuiScreen = "Claude Code\n❯ \n";
const token = "00000000-0000-4000-8000-000000000006";
const third = "00000000-0000-4000-8000-000000000003";

describe("a recorded Claude resume rotation after the qualifying process", () => {
  const dbs: ReturnType<typeof createFullTestDb>[] = [];
  afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

  // first-hook: the launch's first hook arrives while restore runs. late-hook: that post was lost
  // and the relay's claim file removed, so a later post from the same process counts as first.
  it.each([
    ["first-hook", "same"], ["late-hook", "same"],
    ["first-hook", "replaced"], ["late-hook", "replaced"],
    ["first-hook", "deeper-third"],
    // #1080 maintainer review of 6e36b94d: Claude run by Node (argv[1] is the claude script), and
    // an older process entry with no OS executable name or process group, are Claude beneath too.
    ["first-hook", "deeper-node-hosted"], ["first-hook", "deeper-no-os-name"],
    // CodeRabbit on d0419ff7: Node options before the claude script.
    ["first-hook", "deeper-node-options"],
    // dev-review's reproduction against 21c55946: the replacement comes before the late hook, so
    // that hook is the replacement's own; only the launch's own observation tells them apart.
    ["late-hook", "replaced-before-hook"],
    // dev-review's reproduction against e130f584: the adapter's readiness check pins 102, then sees
    // 202 instead and refuses; the launch's record must stay 102, not a later read of 202.
    ["late-hook", "replaced-during-readiness"],
  ] as const)("%s, then %s process", async (hookTiming, after) => {
    const db = createFullTestDb(); dbs.push(db);
    const composedRigRepo = composeRigRepository(db); const rigRepo = composedRigRepo.repository;
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const snapshotRepo = new SqliteSnapshotRepository(db);
    const checkpointStore = new SqliteCheckpointStore(db);
    const snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
    const rig = rigRepo.createRig("restore-test");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("restore-pod", rig.id, "Test");
    const node = rigRepo.addNode(rig.id, mintLogicalId("test.c"), { runtime: "claude-code", podId: "restore-pod" });
    new NativePermissionStore(new SqliteNativePermissionRecords(db)).write(node.id, { runtime: "claude-code", mode: "auto" }, "fixture", "retained Fleet posture");
    const name = "test-c@restore-test";
    const old = sessionRegistry.registerSession(node.id, mintSessionName(name));
    forceSessionStatus(sessionRegistry, old.id, "running");
    updateResumeToken(sessionRegistry, old.id, "claude_id", token, "scrape");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: name, tmuxPane: "%old" });
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    const rotated = "00000000-0000-4000-8000-000000001077";
    const activity = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus });
    const hooks: Hono<{ Variables: Record<string, unknown> }> = new Hono();
    hooks.use("*", sessionRecordsContext(new SqliteSessionRecords(db)));
    hooks.use("*", async (c, next) => {
      c.set("tmuxAdapter", tmux);
      c.set("listProcesses", hookProcesses);
      c.set("agentActivityStore", activity);
      c.set("activityHookToken", "fixture");
      c.set("sessionRegistry", sessionRegistry);
      c.set("eventBus", eventBus);
      await next();
    });
    hooks.route("/api/activity", activityRoutes);
    const row = () => db.prepare("SELECT id, resume_token, resume_provenance, resume_rotated_from, startup_status FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(node.id) as Record<string, unknown>;
    const hook = async () => {
      const response = await hooks.request("/api/activity/hooks", { method: "POST",
        headers: { "content-type": "application/json", "x-openrig-activity-token": "fixture" },
        body: JSON.stringify({ eventFamily: "session_identity", hookEvent: "SessionStart", sessionName: name, nodeId: node.id,
          runtime: "claude-code", generation: must(sessionRegistry.currentOccupantTenure(node.id)).generationUuid,
          source: "resume", resumeLaunch: launchMarker, resumeLaunchFirst: true, hookPid: 111, sessionId: rotated }) });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ tokenPersisted: true });
    };
    let launchMarker: string | undefined;
    const launched = (cmd: string) => { launchMarker = /OPENRIG_RESUME_LAUNCH='?([^' ]+)/.exec(cmd)?.[1]; };
    let live = true;
    const tmux = stubOf<TmuxAdapter>({
      hasSession: vi.fn(() => Promise.resolve(live)),
      probeSession: vi.fn(() => Promise.resolve({ state: live ? ("present" as const) : ("absent" as const) })),
      killSession: vi.fn(() => { live = false; return Promise.resolve({ ok: true as const }); }),
      createSession: vi.fn(() => { live = true; return Promise.resolve({ ok: true as const }); }),
      listSessions: vi.fn(() => Promise.resolve(live ? [stubOf<Awaited<ReturnType<TmuxAdapter["listSessions"]>>[number]>({ name })] : [])),
      listWindows: vi.fn(() => Promise.resolve([])),
      listPanes: vi.fn(() => Promise.resolve(["%new"].map(id => ({ id, index: 0, cwd: "/", width: 80, height: 24, active: true })))),
      getPanePid: vi.fn(() => Promise.resolve(100)),
      getPaneCommand: vi.fn(() => Promise.resolve(phase === "after" && after.startsWith("deeper") ? "claude" : "sh")),
      capturePaneContent: vi.fn(() => Promise.resolve(phase === "after" && after.startsWith("deeper") ? tuiScreen : autoScreen)),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: vi.fn((_session: string, cmd: string) => { launched(cmd); return Promise.resolve({ ok: true as const }); }),
      sendShellCommand: vi.fn(async (_session: string, cmd: string) => { launched(cmd); if (hookTiming === "first-hook") await hook(); return { ok: true as const }; }),
      get submitInput() { return submitAlias(this); },
      sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    });
    const startedAt = "Thu Oct  1 05:53:16 2026";
    // The launch path records its own process (102) once the launch returns. The adapter's readiness
    // check cannot see it in time (or, replaced-during-readiness, sees 102 once and then 202), so the
    // seat ends in attention and recovers only through clear-attention's strict restore reconcile.
    let phase: "launched" | "after" = "launched";
    let hooked = false;
    let readinessSamples = 0;
    const replaced = () => (after === "replaced" && phase === "after") || (after === "replaced-before-hook" && hooked)
      || (after === "replaced-during-readiness" && readinessSamples > 1);
    const claude = (pid: number, ppid: number, conversation: string, began: string) =>
      ({ pid, ppid, pgid: 101, tpgid: 101, executableName: "claude", command: `/opt/claude.exe --permission-mode auto --resume ${conversation} --name ${name}`, startedAt: began });
    const deeper = () => after === "deeper-node-hosted" || after === "deeper-node-options"
      ? { ...claude(103, 102, third, "Thu Oct  1 06:10:00 2026"), executableName: "node",
        command: `node ${after === "deeper-node-options" ? "--no-warnings " : ""}/usr/local/bin/claude --resume ${third}` }
      : after === "deeper-no-os-name"
        ? { pid: 103, ppid: 102, command: `claude --resume ${third}` }
        : claude(103, 102, third, "Thu Oct  1 06:10:00 2026");
    const paneRows = () => [
      { pid: 100, ppid: 1, pgid: 100, tpgid: 101, executableName: "bash", command: "-bash", startedAt },
      { pid: 101, ppid: 100, pgid: 101, tpgid: 101, executableName: "sh", command: "/bin/sh /tmp/fixture-launch.txt", startedAt },
      ...(replaced() ? [claude(202, 101, token, "Thu Oct  1 06:10:00 2026")] : [claude(102, 101, token, startedAt)]),
      ...(phase === "after" && after.startsWith("deeper") ? [deeper()] : []),
    ];
    const listProcesses = () => Promise.resolve(paneRows());
    // The relay of a SessionStart hook runs under the pane's Claude through a shell.
    const hookProcesses = () => Promise.resolve([...paneRows(),
      { pid: 110, ppid: replaced() ? 202 : 102, pgid: 110, tpgid: 101, executableName: "sh", command: "/bin/sh -c node relay.cjs", startedAt },
      { pid: 111, ppid: 110, pgid: 110, tpgid: 101, executableName: "node", command: "node relay.cjs", startedAt }]);
    const down = await new RigTeardownOrchestrator({ platform: process.platform, sessionRecords: new SqliteSessionRecords(db), storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles, rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo), eventBus, snapshotCapture, tmuxAdapter: tmux }).teardown(rig.id);
    expect(down.errors).toEqual([]);
    const managed = stubOf<ClaudeManagedLaunch>({ prepare: () => Promise.resolve(stubOf<Awaited<ReturnType<ClaudeManagedLaunch["prepare"]>>>({ command: (args: readonly string[], env: Record<string, string> = {}) => [...Object.entries(env).map(([k, v]) => `${k}=${v}`), "claude", ...args].join(" "), assertCurrent: () => { return; }, configDir: "/fixture", executable: "/opt/claude.exe" })) });
    const readiness = () => {
      if (after !== "replaced-during-readiness") return Promise.resolve([]);
      readinessSamples += 1;
      return Promise.resolve(paneRows());
    };
    const adapter = new ClaudeCodeAdapter({ tmux, listProcesses: readiness, sleep: async () => { await Promise.resolve(); }, claudeManagedLaunch: managed,
      fsOps: { exists: () => false, readFile: () => "", writeFile: () => { return; }, mkdirp: () => { return; }, copyFile: () => { return; } } });
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    const restore = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher, tmuxAdapter: tmux, claudeResume: new ClaudeResumeAdapter(tmux, { listProcesses, maxWaitMs: 0, sleep: async () => { await Promise.resolve(); }, claudeManagedLaunch: managed }),
      codexResume: new CodexResumeAdapter(tmux), listProcesses })).orchestrator;
    const up = await restore.restore(must(down.snapshotId), { adapters: { "claude-code": adapter } });
    expect(up.ok).toBe(true);
    if (!up.ok) throw new Error(up.message);
    expect(must(up.result.nodes[0]).status).toBe("attention_required");
    if (hookTiming === "late-hook") {
      // The first post was lost and the claim removed: a later post counts as first.
      hooked = after === "replaced-before-hook";
      await hook();
    }
    // The rotation is recorded against the process that qualified it, before anything changes.
    expect(row()).toMatchObject({ resume_token: rotated, resume_provenance: "hook", resume_rotated_from: token });
    phase = "after";
    await new SeatIdentityReconciler({ clock: c1SystemClock, seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, listProcesses }).reconcileAll();
    const identity = new SqliteSeatReader(db).identityForNode(node.id);
    const clear = new SeatAttentionReconciler({ clock: c1SystemClock, seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), rotationStore: new SqliteSeatRotationStore(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, agentActivityStore: activity, tmux, listProcesses,
      reconcileRestoreOutcome: (rigId, nodeId) => restore.reconcileNodeRuntimeTruth(rigId, nodeId),
      sendVerify: () => { return Promise.reject(new Error("unexpected input from clear-attention")); } });
    const admin: Hono<{ Variables: Record<string, unknown> }> = new Hono();
    admin.use("*", async (c, next) => {
      c.set("seatAttentionReconciler", clear);
      c.set("terminalBearerToken", "fixture"); await next();
    });
    admin.route("/api/sessions", sessionAdminRoutes);
    const cleared = await admin.request(`/api/sessions/${encodeURIComponent(name)}/clear-attention`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer fixture" }, body: "{}" });
    const clearBody = await cleared.json();
    const strict = await restore.reconcileNodeRuntimeTruth(rig.id, node.id);
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, listProcesses, sleep: async () => { await Promise.resolve(); } });
    const sent = await transport.send(name, "isolated QA restore message");
    const warning = ((sent as { warning?: string }).warning ?? "");
    const same = after === "same";
    expect(cleared.status, JSON.stringify(clearBody)).toBe(same ? 200 : 422);
    expect(strict.ok, JSON.stringify(strict)).toBe(same);
    if (after.startsWith("deeper")) {
      // The pane label and screen are main's own evidence (no rotation involved), so only the
      // restore proof is in question here; two Claude conversations are a delivery conflict.
      expect(strict).toMatchObject({ code: "process_lineage_mismatch" });
      // Delivery's own foreground-conflict check is main's and recognises a native Claude only.
      if (after === "deeper-third") expect(sent.ok && !warning).toBe(false);
      return;
    }
    expect(identity?.verdict, JSON.stringify(identity)).toBe(same ? "verified" : "mismatch");
    expect(sent.ok).toBe(true);
    expect(warning.includes("without verified native identity")).toBe(!same);
  });
});
