import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
import { clockFromDate } from "./helpers/clock-from-date.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
// A wake the send gate holds (a latest person-waiting hook over an unreadable pane) must still reach someone.
// The gate reads the store's retained hook; the wake ladder must read the same evidence through the production
// reader, also after the activity service is rebuilt and for a hook source the oracle does not yet trust (Codex).
// Harness adapted from review50-r2's PR #1001 review (real hook route, SQLite store, activity service, transport,
// parked-owner policy, queue and ladder; only terminal I/O and the final orchestrator delivery are inert).
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { it, expect, vi, afterEach } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { instantOf } from "../src/domain/time-values.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { activityRoutes } from "../src/routes/activity.js";
import { sqliteQueuePorts, composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { makeParkedOwnerConsumerPolicy, makeRigAnchor, PARKED_OWNER_POLICY_NAME, REFUSED_PREFIX } from "../src/domain/policies/parked-owner-consumer.js";
import { classifyPromptAfterRefusal } from "../src/domain/queue-wake-ladder.js";
import { composeRunWakeLadderTick as runWakeLadderTick, composePromptStateReader as makePromptStateReader, composeQueueRecoveryOwnsWake as queueRecoveryOwnsWake } from "../src/adapters/sqlite-wake-ladder-composition.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSeatLookup } from "../src/adapters/sqlite-seat-lookup.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { ArbitratedSeatState } from "../src/domain/activity-taxonomy.js";
import type { AgentActivity } from "../src/domain/agent-activity.js";
import { storedTimeOf } from "../src/domain/time-values.js";
import { stubOf } from "./helpers/tmux-stub.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function fixture(runtime = "claude-code") {
  const db = createFullTestDb(); databases.push(db);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db)), sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db)), bus = new EventBus(new SqliteRigEventLog(db));
  const rig = rigRepo.createRig("r1001"), node = rigRepo.addNode(rig.id, mintLogicalId("worker.a"), { role: "worker", runtime });
  const name = "worker-a@r1001", session = sessionRegistry.registerSession(node.id, mintSessionName(name));
  forceSessionStatus(sessionRegistry, session.id, "running"); seedSeatBinding(sessionRegistry, node.id, { tmuxSession: name });
  const generation = must(sessionRegistry.currentOccupantTenure(node.id)).generationUuid;
  const clock = { value: new Date() }, now = () => clock.value;
  let currentGeneration: string | null = generation;
  const store = new AgentActivityStore({ sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus: bus, clock: c5ClockFromDate(now),
    resolveOccupantGeneration: () => currentGeneration,
    isRegisteredOccupantGeneration: (id, g) => Boolean(db.prepare("SELECT 1 FROM occupant_tenures WHERE node_id=? AND generation_uuid=?").get(id, g)),
  });
  const paste = vi.fn(() => Promise.resolve({ ok: true as const })), enter = vi.fn(() => Promise.resolve({ ok: true as const }));
  const tmux = stubOf<TmuxAdapter>({ hasSession: () => Promise.resolve(true), probeSession: () => Promise.resolve({ state: "present" as const }),
    getPaneCommand: () => Promise.resolve(runtime === "codex" ? "codex" : "claude"), getPanePid: () => Promise.resolve(null),
    listPanes: () => Promise.resolve([]), hasSessionEnv: () => Promise.resolve(false), capturePaneContent: () => Promise.resolve("unrecognized provider content"),
    get sendMessage() { return senderAlias(this, "sendText"); },
    sendText: paste, get submitInput() { return submitAlias(this); }, sendKeys: enter, readPaneLastActivity: () => Promise.resolve().then(() => now().getTime() / 1000 - 120),
  });
  const newOracle = () => new SeatActivityService({ tmux, defaultWindowSeconds: 3, clock: { now: () => c1InstantOf((now)()) } });
  let oracle = newOracle();
  const app: Hono<{ Variables: Record<string, unknown> }> = new Hono();
  app.use("*", async (c, next) => {
    for (const [key, value] of Object.entries({ agentActivityStore: store, seatActivityService: oracle,
      activityHookToken: "local-fixture-token", sessionRegistry, eventBus: bus, seatLookup: new SqliteSeatLookup(db) })) c.set(key, value);
    await next();
  });
  app.route("/activity", activityRoutes);
  async function hook(event: string, subtype: string | null, ageMs: number) {
    const r = await app.request("/activity/hooks", { method: "POST", headers: { "content-type": "application/json",
      "x-openrig-activity-token": "local-fixture-token" }, body: JSON.stringify({ runtime, sessionName: name,
        generation, hookEvent: event, subtype, occurredAt: new Date(now().getTime() - ageMs).toISOString() }) });
    expect(r.status).toBe(200);
  }
  const transport = new SessionTransport({ wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux, agentActivityStore: store,
    clock: clockFromDate(now), sleep: () => Promise.resolve(undefined), activityEndpointFile: () => null });
  // The production composition (index.ts): the oracle first, then the gate's retained-hook evidence.
  const readPromptState = makePromptStateReader({ sessionNames: new SqliteSessionNameLookup(db), db,
    getSeatState: (nodeId) => oracle.getSeatState(nodeId),
    getLatestHook: (sessionName) => store.getLatestForNode({ sessionName }) });
  return { db, bus, node, name, store, hook, transport, paste, enter, clock, readPromptState,
    oracle: () => oracle, reconstruct: () => { oracle = newOracle(); },
    changeGeneration: (g: string | null) => { currentGeneration = g; } };
}

async function refuseAndClimb(f: ReturnType<typeof fixture>, oracleAlone?: "unknown") {
  await f.oracle().pollAllRunningTmuxSeats(testSeatInventoryFacts(f.db));
  const repo = composeQueueRepository(f.db, f.bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
  const row = await repo.create({ sourceSession: "planner@r1001", destinationSession: f.name,
    body: "finish synthetic assigned work", summary: "synthetic obligation", nudge: false });
  repo.claim({ qitemId: row.qitemId, destinationSession: f.name });
  type ParkedHistoryItem = ReturnType<Parameters<typeof makeParkedOwnerConsumerPolicy>[0]["history"]["listForJob"]>[number];
  const history: ParkedHistoryItem[] = [];
  const policy = makeParkedOwnerConsumerPolicy({
    // The parked diagnosis is not under test; the refusal and what follows it are.
    diagnoseRig: () => ({ seats: [{ sessionName: mintSessionName(f.name), parked: true,
      activity: { value: "idle-at-prompt", needsInput: { count: 0, reason: null } },
      obligations: { items: [{ qitemId: row.qitemId, state: "in-progress", summary: row.summary }], held: [] } }] }),
    history: { listForJob: () => history, countForJob: () => history.length },
    rows: { listTransitions: (id) => repo.listTransitions(id).map((t) => ({ ...t, ts: t.tsText })),
      appendNote: (id, note) => { repo.update({ qitemId: id, actorSession: "watchdog@system", transitionNote: note }); return { ok: true }; },
      recordNudgeResult: (id, result) => { repo.recordNudgeAttempt(id, result); }, listOpenIds: () => [row.qitemId],
      recoveryOwnsWake: (id) => queueRecoveryOwnsWake(f.db, sqliteQueuePorts(f.db).transitions, sqliteQueuePorts(f.db).items, repo.getById(id)),
    },
  });
  const job = stubOf<Parameters<typeof policy.evaluate>[0]>({ jobId: "fixture-job", policy: PARKED_OWNER_POLICY_NAME, target: { session: makeRigAnchor("r1001") }, context: {} });
  const wake = await policy.evaluate(job);
  expect(wake.action).toBe("send");
  const sent = await f.transport.send(f.name, "synthetic assigned-work wake");
  expect(sent).toMatchObject({ ok: false, reason: "target_needs_input" });
  history.push(stubOf<ParkedHistoryItem>({ historyId: "history", jobId: job.jobId, evaluatedAt: storedTimeOf(new Date().toISOString()), outcome: "sent", skipReason: null,
    deliveryTargetSession: f.name, deliveryStatus: "failed", deliveryMessage: "synthetic wake",
    evaluationNotes: { ...(wake as { notes?: Record<string, unknown> }).notes, deliveryReason: sent.error } }));
  await policy.evaluate(job);
  const refused = repo.listTransitions(row.qitemId).find((t) => t.transitionNote?.startsWith(REFUSED_PREFIX));
  expect(refused).toBeTruthy();
  const targets: string[] = [];
  for (const ageMs of [60_000, 3_600_000, 86_400_000]) {
    f.clock.value = new Date(Date.now() + ageMs);
    await f.oracle().pollAllRunningTmuxSeats(testSeatInventoryFacts(f.db));
    // These cases need the gate's evidence: the in-memory oracle alone has none.
    if (oracleAlone) expect(classifyPromptAfterRefusal(f.oracle().getSeatState(f.node.id), must(refused).tsText)).toBe(oracleAlone);
    const result = await runWakeLadderTick({ db: f.db, queueRepo: repo, clock: queueClock(f.clock.value),
      resolveOrchestrator: () => "lead@r1001", readPromptState: f.readPromptState,
      retryIntervalSeconds: 1, attemptWake: (_id, target) => { targets.push(target); return Promise.resolve("verified"); }, log: () => { return; } });
    expect(result.outcome).not.toBe("failed");
  }
  expect(f.paste).not.toHaveBeenCalled();
  expect(f.enter).not.toHaveBeenCalled();
  expect(repo.getById(row.qitemId)?.state).toBe("in-progress");
  return { targets, repo, policy, job };
}

it.each([false, true])("a held Claude wake escalates to the orchestrator (activity service rebuilt=%s)", async (rebuilt) => {
  const f = fixture();
  await f.hook("Notification", "permission_prompt", 600_000);
  if (rebuilt) f.reconstruct(); // same durable DB and occupant, a new daemon service
  expect((await refuseAndClimb(f, rebuilt ? "unknown" : undefined)).targets).toContain("lead@r1001");
});

it("a held Codex wake escalates to the orchestrator (a PermissionRequest hook the oracle may not trust yet)", async () => {
  const f = fixture("codex");
  await f.hook("PermissionRequest", null, 600_000);
  expect((await refuseAndClimb(f, "unknown")).targets).toContain("lead@r1001");
});

// review50-r2 F2: a later, generation-valid clearing hook ends the held episode from the same evidence,
// so the prompt alert retires and the parked owner can receive its next wake.
it.each([["codex", "PermissionRequest", null], ["claude-code", "Notification", "permission_prompt"]] as const)(
  "a later Stop ends the held %s episode: the alert retires and the next wake is sent", async (runtime, event, subtype) => {
    const f = fixture(runtime);
    await f.hook(event, subtype, 600_000);
    f.reconstruct();
    const { targets, repo, policy, job } = await refuseAndClimb(f, "unknown");
    expect(targets).toContain("lead@r1001");
    const alerts = () => repo.list({ state: ["pending", "in-progress", "blocked"], limit: 1000 })
      .filter((r) => r.tags?.includes("wake-prompt-refusal"));
    expect(alerts()).toHaveLength(1);
    f.clock.value = new Date(f.clock.value.getTime() + 10_000);
    await f.hook("Stop", null, 0);
    await f.oracle().pollAllRunningTmuxSeats(testSeatInventoryFacts(f.db));
    expect((await f.transport.send(f.name, "synthetic follow-on after Stop")).ok).toBe(true);
    await runWakeLadderTick({ db: f.db, queueRepo: repo, clock: queueClock(f.clock.value),
      resolveOrchestrator: () => "lead@r1001", readPromptState: f.readPromptState, retryIntervalSeconds: 1,
      attemptWake: (_id, target) => { targets.push(target); return Promise.resolve("verified"); }, log: () => { return; } });
    expect(alerts()).toHaveLength(0);
    expect((await policy.evaluate(job)).action).toBe("send");
  });

it("the reader keeps the oracle's verdicts; only a newer, generation-valid moved-on hook clears", async () => {
  const f = fixture();
  const refusedAt = new Date(f.clock.value.getTime() - 30_000).toISOString();
  await f.hook("Notification", "permission_prompt", 600_000);
  expect(f.readPromptState(f.name, refusedAt)).toBe("blocked");
  // A successor generation's oracle-free read does not revive the previous occupant's hook.
  f.changeGeneration("successor-generation");
  expect(f.readPromptState(f.name, refusedAt)).toBe("unknown");
  f.changeGeneration(null);
  expect(f.readPromptState(f.name, refusedAt)).toBe("unknown");
  // The hook route also feeds each fixture's oracle; these reads isolate the store fallback (no oracle).
  const fallbackOnly = (fx: ReturnType<typeof fixture>) =>
    makePromptStateReader({ sessionNames: new SqliteSessionNameLookup(fx.db), db: fx.db, getLatestHook: (sessionName) => fx.store.getLatestForNode({ sessionName }) });
  const g = fixture();
  await g.hook("Notification", "permission_prompt", 600_000);
  await g.hook("UserPromptSubmit", null, 20_000); // answered after the refusal: the hold ends, the episode clears
  expect(fallbackOnly(g)(g.name, refusedAt)).toBe("clear");
  const older = fixture();
  await older.hook("Notification", "permission_prompt", 600_000);
  await older.hook("Stop", null, 60_000); // older than the refusal: cannot clear it
  expect(fallbackOnly(older)(older.name, refusedAt)).toBe("unknown");
  const foreign = fixture();
  await foreign.hook("Notification", "permission_prompt", 600_000);
  await foreign.hook("Stop", null, 0);
  foreign.changeGeneration("successor-generation"); // a mismatched occupant's hook cannot clear it either
  expect(fallbackOnly(foreign)(foreign.name, refusedAt)).toBe("unknown");
  // An oracle verdict, when it has one, still decides.
  const clearReader = makePromptStateReader({ sessionNames: new SqliteSessionNameLookup(g.db), db: g.db,
    getSeatState: () => stubOf<ArbitratedSeatState>({ activity: "idle-at-prompt", needsInput: { count: 0, reason: null },
      needsInputEvidence: { rung: "lifecycle-hooks", observedAt: g.clock.value.toISOString() } }),
    getLatestHook: () => stubOf<AgentActivity>({ state: "needs_input", evidenceSource: "runtime_hook", reason: "permission_prompt", sampledAt: instantOf(g.clock.value), evidence: null }) });
  expect(clearReader(g.name, refusedAt)).toBe("clear");
});
