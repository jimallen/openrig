import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteSeatRotationStore } from "../src/adapters/sqlite-seat-attention-reconciler.js";
import { SqliteSeatIdentityRunningSeats } from "../src/adapters/sqlite-seat-identity-reconciler.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteSeatStartupFacts } from "../src/adapters/sqlite-seat-startup-facts.js";
// #1077 — dev-review's reproduction against 2d04850b: a child `claude -p --resume` inherits the launch
// marker and generation; if the launched process's own first hook is missed, the child's hook must still
// not rotate the seat's identity. Control: the parent's hook delivered first.

import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { SeatIdentityReconciler } from "../src/domain/seat-identity-reconciler.js";
import { SeededSeatIdentityStore } from "./helpers/seeded-seat-identity-store.js";
import { SeatAttentionReconciler } from "../src/domain/seat-attention-reconciler.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { activityRoutes } from "../src/routes/activity.js";
import { sessionAdminRoutes } from "../src/routes/sessions.js";
import { claudeResumeLaunchEnv } from "../src/adapters/claude-resume-launch.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { sessionRecordsContext } from "./helpers/activity-route-context.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { instantOf } from "../src/domain/time-values.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const T1 = "00000000-0000-4000-8000-000000001080";
const T2 = "00000000-0000-4000-8000-000000001081";
const relayPath = fileURLToPath(new URL("../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs", import.meta.url));

describe("resume launch marker binds the reporting process", () => {
  it.each([true, false])("a child cannot rotate the parent identity (parent first hook delivered: %s)", async delivered => {
    const db = createFullTestDb();
    try {
      const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db)), registry = new SessionRegistry(new SqliteSessionRecords(db)), eventBus = new EventBus(new SqliteRigEventLog(db));
      const rig = rigRepo.createRig("process-review");
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.worker"), { runtime: "claude-code" });
      const name = "dev-worker@process-review", session = registry.registerSession(node.id, mintSessionName(name));
      forceSessionStatus(registry, session.id, "running");
      forceStartupStatus(registry, session.id, "attention_required");
      seedSeatBinding(registry, node.id, { tmuxSession: name, tmuxPane: "%1" });
      registry.recordResumeLaunch(session.id, T1);
      updateResumeToken(registry, session.id, "claude_id", T1, "scrape");
      const generation = must(registry.currentOccupantTenure(node.id)).generationUuid;
      const activity = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus });
      const app: Hono<{ Variables: Record<string, unknown> }> = new Hono();
      app.use("*", sessionRecordsContext(new SqliteSessionRecords(db)));
      app.use("*", async (c, next) => {
        c.set("agentActivityStore", activity);
        c.set("activityHookToken", "fixture");
        c.set("sessionRegistry", registry);
        c.set("eventBus", eventBus);
        await next();
      });
      app.route("/api/activity", activityRoutes);
      const postHook = async (payload: unknown) => {
        const response = await app.request("/api/activity/hooks", { method: "POST", headers: { "content-type": "application/json", "x-openrig-activity-token": "fixture" }, body: JSON.stringify(payload) });
        expect(response.status).toBe(200);
      };
      if (delivered) await postHook({ eventFamily: "session_identity", hookEvent: "SessionStart", runtime: "claude-code", sessionName: name, nodeId: node.id, sessionId: T1, source: "resume", generation, resumeLaunch: T1 });

      // Real OS parent -> child inheritance, using only fixture environment. The
      // child invokes the production relay payload builder. No Claude is launched.
      const childScript = `const relay = require(${JSON.stringify(relayPath)}); process.stdout.write(JSON.stringify(relay.buildSessionIdentityPayload({ hook_event_name: 'SessionStart', session_id: ${JSON.stringify(T2)}, source: 'resume' })));`;
      const parentScript = `const child = require('node:child_process').spawnSync(process.execPath, ['-e', ${JSON.stringify(childScript)}], {encoding:'utf8'}); if(child.status !== 0) throw Error(child.stderr); process.stdout.write(child.stdout);`;
      const inherited = spawnSync(process.execPath, ["-e", parentScript], { encoding: "utf8", env: {
        ...claudeResumeLaunchEnv(T1), OPENRIG_SESSION_NAME: name, OPENRIG_NODE_ID: node.id,
        OPENRIG_RUNTIME: "claude-code", OPENRIG_OCCUPANT_GENERATION: generation,
      } });
      expect(inherited.status, inherited.stderr).toBe(0);
      const childPayload: unknown = JSON.parse(inherited.stdout);
      expect(childPayload).toMatchObject({ sessionId: T2, resumeLaunch: T1, generation });
      await postHook(childPayload);

      // The child has finished. The original parent still occupies the pane and
      // has never changed conversation: argv and the stable process are still T1.
      const startedAt = "Fri Oct 9 12:00:00 2026";
      const listProcesses = () => Promise.resolve([
        { pid: 100, ppid: 1, pgid: 100, tpgid: 101, executableName: "bash", command: "bash", startedAt },
        { pid: 101, ppid: 100, pgid: 101, tpgid: 101, executableName: "claude", command: `/fixture/claude --resume ${T1}`, startedAt },
      ]);
      const tmux = stubOf<TmuxAdapter>({
        listSessions: vi.fn(() => Promise.resolve([stubOf<Awaited<ReturnType<TmuxAdapter["listSessions"]>>[number]>({ name })])),
        listPanes: vi.fn(() => Promise.resolve([stubOf<Awaited<ReturnType<TmuxAdapter["listPanes"]>>[number]>({ id: "%1" })])),
        getPanePid: vi.fn(() => Promise.resolve(100)), getPaneCommand: vi.fn(() => Promise.resolve("bash")),
        hasSession: vi.fn(() => Promise.resolve(true)), probeSession: vi.fn(() => Promise.resolve({ state: "present" as const })),
        capturePaneContent: vi.fn(() => Promise.resolve("Claude Code\n❯")),
        get sendMessage() { return senderAlias(this, "sendText"); },
        sendText: vi.fn(() => Promise.resolve({ ok: true as const })), get submitInput() { return submitAlias(this); }, sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
      });
      await new SeatIdentityReconciler({ clock: c1SystemClock, seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, listProcesses }).reconcileAll();
      const identity = new SeededSeatIdentityStore(db).identityForNode(node.id);
      // Exercise the public recovery route from its own recorded mismatch,
      // rather than erase that attention class with the preceding polling probe.
      new SeededSeatIdentityStore(db).upsert({ nodeId: node.id, sessionName: name, verdict: "mismatch", evidenceSource: "pane_process", reason: "process_identity_mismatch", observedAt: instantOf(new Date()), evidence: { registeredPane: "%1", observedPid: 100, observedCommand: "bash", matchedLayer: null } });
      const clear = new SeatAttentionReconciler({ clock: c1SystemClock, seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, registry), rotationStore: new SqliteSeatRotationStore(db), sessionRegistry: registry, sessionRecords: registry.sessionRecords, eventBus, agentActivityStore: activity, tmux, listProcesses, sendVerify: () => { return Promise.reject(new Error("unexpected input")); } });
      const admin: Hono<{ Variables: Record<string, unknown> }> = new Hono();
      admin.use("*", async (c,next) => { c.set("seatAttentionReconciler", clear); c.set("terminalBearerToken", "fixture"); await next(); });
      admin.route("/api/sessions", sessionAdminRoutes);
      const cleared = await admin.request(`/api/sessions/${encodeURIComponent(name)}/clear-attention`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer fixture" }, body: "{}" });
      await cleared.json();
      const sent = await new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, registry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: registry.sessionRecords, eventBus, tmuxAdapter: tmux, listProcesses, sleep: async () => { await Promise.resolve(); } }).send(name, "offline review");
      const stored = db.prepare("SELECT resume_token, resume_launch_token, resume_rotated_from, startup_status FROM sessions WHERE id = ?").get(session.id);
      expect.soft(stored).toMatchObject({ resume_rotated_from: null });
      expect.soft(identity?.verdict).toBe("mismatch");
      expect.soft(cleared.status).toBe(422);
      expect.soft((sent as { warning?: string }).warning ?? "").toContain("without verified native identity");
    } finally { db.close(); }
  });
});
