import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFromDate } from "./helpers/clock-from-date.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { AgentActivityStore, pickLatestByOrdering } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { SqliteSeatHistoryFacts } from "../src/adapters/sqlite-seat-history-facts.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteQueuedMessages } from "../src/adapters/sqlite-queued-messages.js";
import { MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { deriveSeatPosture, refineSeatPosture, type SeatTerminalStatus } from "../src/domain/seat-posture.js";
import { classifyPaneActivity, SessionTransport } from "../src/domain/session-transport.js";
import { CodexSeatHop, type CodexHopDeps } from "../src/adapters/seat-hops.js";
import { conversationId, turnId, type CodexSeatServer } from "../src/domain/seat-messaging/codex-seat-server.js";
import { MessagePump } from "../src/domain/seat-messaging/message-pump.js";
import { nodeSleep, nodeTimerPort } from "../src/adapters/node-timer.js";
import { messageId, type SeatGate } from "../src/domain/seat-messaging/ports.js";
import { listQueued } from "../src/domain/seat-messaging/queued-messages.js";
import { SeatMessagingHealthSource } from "../src/domain/seat-messaging/message-health.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { instantOf } from "../src/domain/time-values.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { stubOf } from "./helpers/tmux-stub.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const SEAT = "build-impl2@openrig";
const T0 = Date.parse("2026-12-16T18:13:20.000Z");

describe("workspaces-e3915 D1: mid-turn SessionStart does not drop open-turn posture", () => {
  let db: Database.Database;
  let store: AgentActivityStore;
  let liveGen: string | null = "gen-1";

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    liveGen = "gen-1";
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const rig = rigs.createRig("openrig");
    const node = rigs.addNode(rig.id, mintLogicalId("build.impl2"), { role: "worker", runtime: "codex" });
    const sessions = new SessionRegistry(new SqliteSessionRecords(db));
    seedSeatBinding(sessions, node.id, { attachmentType: "hc", tmuxSession: SEAT });
    forceSessionStatus(sessions, sessions.registerSession(node.id, mintSessionName(SEAT)).id, "running");
    store = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()),
      sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)),
      eventBus: new EventBus(new SqliteRigEventLog(db)),
      resolveOccupantGeneration: () => liveGen,
      isRegisteredOccupantGeneration: (_n, g) => g === "gen-1" || g === "gen-2",
    });
  });

  afterEach(() => {
    db.close();
  });

  it.each(["compact", null] as const)(
    "preserves open-turn posture and refines via hc status after mid-turn SessionStart (subtype=%s)",
    async (subtype) => {
      expect(store.recordHookEvent({ sessionName: SEAT, runtime: "codex", hookEvent: "UserPromptSubmit", subtype: null, generation: "gen-1", occurredAt: new Date(T0).toISOString() }).ok).toBe(true);
      // 3h29m into the same turn, Codex auto-compacts and fires SessionStart.
      const compactAt = T0 + 3 * HOUR + 29 * MIN;
      expect(store.recordHookEvent({ sessionName: SEAT, runtime: "codex", hookEvent: "SessionStart", subtype, generation: "gen-1", occurredAt: new Date(compactAt).toISOString() }).ok).toBe(true);

      // 47 minutes after compaction (4h16m after UserPromptSubmit): posture must be unknown-open-turn, not unknown/stale_runtime_hook.
      const checkAt = new Date(T0 + 4 * HOUR + 16 * MIN);
      const latest = store.getLatestForNode({ sessionName: SEAT, now: checkAt });
      const posture = deriveSeatPosture(latest, "codex", checkAt);
      expect(posture.kind).toBe("unknown-open-turn");
      expect(posture.line).not.toBe("unknown: stale runtime hook");

      // refineSeatPosture consults hc status and reports busy: working since 18:13Z (hc status).
      const hcWorking: SeatTerminalStatus = { live: true, status: "working", sinceMs: T0 };
      const refined = await refineSeatPosture(posture, "codex", SEAT, () => Promise.resolve(hcWorking), checkAt);
      expect(refined.kind).toBe("busy");
      expect(refined.source).toBe("hc_status");
      expect(refined.line).toBe("busy: working since 18:13Z (hc status)");
    },
  );

  it("keeps busy immediately when UserPromptSubmit is still fresh after mid-turn SessionStart", () => {
    store.recordHookEvent({ sessionName: SEAT, runtime: "codex", hookEvent: "UserPromptSubmit", subtype: null, generation: "gen-1", occurredAt: new Date(T0).toISOString() });
    store.recordHookEvent({ sessionName: SEAT, runtime: "codex", hookEvent: "SessionStart", subtype: "compact", generation: "gen-1", occurredAt: new Date(T0 + MIN).toISOString() });
    const checkAt = new Date(T0 + 2 * MIN);
    const posture = deriveSeatPosture(store.getLatestForNode({ sessionName: SEAT, now: checkAt }), "codex", checkAt);
    expect(posture.kind).toBe("busy");
  });

  it("does NOT inherit an open turn on fresh launch, new generation, after Stop, or explicit /clear", () => {
    // 1. Fresh launch: SessionStart only -> unknown
    store.recordHookEvent({ sessionName: SEAT, runtime: "codex", hookEvent: "SessionStart", subtype: "startup", generation: "gen-1", occurredAt: new Date(T0).toISOString() });
    expect(deriveSeatPosture(store.getLatestForNode({ sessionName: SEAT, now: new Date(T0 + MIN) }), "codex", new Date(T0 + MIN)).kind).toBe("unknown");

    // 2. Turn opens, then closes with Stop, then SessionStart -> unknown (not open-turn)
    store.recordHookEvent({ sessionName: SEAT, runtime: "codex", hookEvent: "UserPromptSubmit", subtype: null, generation: "gen-1", occurredAt: new Date(T0 + 2 * MIN).toISOString() });
    store.recordHookEvent({ sessionName: SEAT, runtime: "codex", hookEvent: "Stop", subtype: null, generation: "gen-1", occurredAt: new Date(T0 + 3 * MIN).toISOString() });
    store.recordHookEvent({ sessionName: SEAT, runtime: "codex", hookEvent: "SessionStart", subtype: "compact", generation: "gen-1", occurredAt: new Date(T0 + 4 * MIN).toISOString() });
    expect(deriveSeatPosture(store.getLatestForNode({ sessionName: SEAT, now: new Date(T0 + 10 * MIN) }), "codex", new Date(T0 + 10 * MIN)).kind).toBe("unknown");

    // 3. Explicit /clear -> unknown (session reset)
    store.recordHookEvent({ sessionName: SEAT, runtime: "codex", hookEvent: "UserPromptSubmit", subtype: null, generation: "gen-1", occurredAt: new Date(T0 + 11 * MIN).toISOString() });
    store.recordHookEvent({ sessionName: SEAT, runtime: "codex", hookEvent: "SessionStart", subtype: "clear", generation: "gen-1", occurredAt: new Date(T0 + 12 * MIN).toISOString() });
    expect(deriveSeatPosture(store.getLatestForNode({ sessionName: SEAT, now: new Date(T0 + 18 * MIN) }), "codex", new Date(T0 + 18 * MIN)).kind).toBe("unknown");

    // 4. New occupant generation -> does not inherit gen-1 open turn
    store.recordHookEvent({ sessionName: SEAT, runtime: "codex", hookEvent: "UserPromptSubmit", subtype: null, generation: "gen-1", occurredAt: new Date(T0 + 20 * MIN).toISOString() });
    liveGen = "gen-2";
    store.recordHookEvent({ sessionName: SEAT, runtime: "codex", hookEvent: "SessionStart", subtype: null, generation: "gen-2", occurredAt: new Date(T0 + 21 * MIN).toISOString() });
    expect(deriveSeatPosture(store.getLatestForNode({ sessionName: SEAT, now: new Date(T0 + 28 * MIN) }), "codex", new Date(T0 + 28 * MIN)).kind).toBe("unknown");
  });

  it("classifies Codex '• Waiting for background terminal…' above empty composer as mid-work, not idle", () => {
    const pane = [
      "• Waiting for background terminal…",
      "  └ env -i HOME=/home/jima/tmp",
      "",
      "› Ask Codex to do anything",
    ].join("\n");
    const verdict = classifyPaneActivity(pane, { runtime: "codex" });
    expect(verdict.state).toBe("agent_active");
    expect(verdict.reason).toBe("mid_work_pattern");
  });

  it("preserves openToolCalls across a mid-turn SessionStart (workspaces-39r49 L763 M2)", () => {
    expect(store.recordHookEvent({ sessionName: SEAT, runtime: "codex", hookEvent: "UserPromptSubmit", subtype: null, generation: "gen-1", occurredAt: new Date(T0).toISOString() }).ok).toBe(true);
    expect(store.recordHookEvent({ sessionName: SEAT, runtime: "codex", hookEvent: "PreToolUse", subtype: "Bash", toolCallId: "call-before-compact", generation: "gen-1", occurredAt: new Date(T0 + MIN).toISOString() }).ok).toBe(true);
    expect(store.recordHookEvent({ sessionName: SEAT, runtime: "codex", hookEvent: "SessionStart", subtype: "compact", generation: "gen-1", occurredAt: new Date(T0 + 2 * MIN).toISOString() }).ok).toBe(true);

    const open = store.openToolCalls({ sessionName: SEAT });
    expect(open.map((call) => call.callId)).toContain("call-before-compact");
  });

  it("pickLatestByOrdering does not treat a newer-generation SessionStart as mid-turn of a prior generation (workspaces-39r49 L763 M4)", () => {
    const picked = pickLatestByOrdering([
      { id: "gen2-start", activity: { rawEvent: "SessionStart", rawSubtype: null, generation: "gen-2", eventAt: instantOf(new Date(T0 + MIN)) } },
      { id: "gen1-prompt", activity: { rawEvent: "UserPromptSubmit", rawSubtype: null, generation: "gen-1", eventAt: instantOf(new Date(T0)) } },
    ]);
    expect(picked?.id).toBe("gen2-start");
  });
});

describe("workspaces-e3915 D2: Codex native-queued message visibility without forced steering", () => {
  let db: Database.Database;
  let now: number;
  let store: MessageStore;
  let queuedTexts: string[];
  let runningTurn: ReturnType<typeof turnId> | null;
  let seenIds: Set<string>;
  let enqueueSpy: ReturnType<typeof vi.fn<CodexSeatServer["enqueue"]>>;
  let steerSpy: ReturnType<typeof vi.fn<CodexSeatServer["steer"]>>;
  let sessions: SessionRegistry;
  let pump: MessagePump;
  let nodeId: ReturnType<RigRepository["addNode"]>["id"];
  let occupantGen: string;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    now = T0;
    queuedTexts = [];
    runningTurn = turnId("turn-open-1");
    seenIds = new Set();
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const rig = rigs.createRig("openrig");
    const node = rigs.addNode(rig.id, mintLogicalId("build.impl2"), { role: "worker", runtime: "codex" });
    nodeId = node.id;
    sessions = new SessionRegistry(new SqliteSessionRecords(db));
    seedSeatBinding(sessions, node.id, { attachmentType: "hc", tmuxSession: SEAT });
    const session = sessions.registerSession(node.id, mintSessionName(SEAT), "initial", "gen-1");
    forceSessionStatus(sessions, session.id, "running");
    occupantGen = "gen-1";
    store = new MessageStore(db);

    enqueueSpy = vi.fn<CodexSeatServer["enqueue"]>((_seat, _conv, text) => {
      queuedTexts.push(text);
      return Promise.resolve("written" as const);
    });
    steerSpy = vi.fn<CodexSeatServer["steer"]>(() => Promise.resolve("written" as const));
    const server: CodexSeatServer = {
      look: () => Promise.resolve({
        kind: "open",
        conversation: { id: conversationId("thread-1"), runningTurn, queued: [...queuedTexts], atInputPoint: runningTurn === null && queuedTexts.length === 0 },
      }),
      enqueue: enqueueSpy,
      steer: steerSpy,
    };
    const hopDeps: CodexHopDeps = {
      rows: store,
      guard: {
        target: () => ({ nodeId, session: SEAT, occupant: occupantGen, pane: "t18x" }),
        operation: async (_s, fn) => fn(),
        outsideLifecycle: async (_s, fn) => fn(() => true),
      },
      client: { call: vi.fn() },
      input: { submitText: vi.fn(), sendKeys: vi.fn() },
      socket: server,
      inRollout: (_seat, m) => seenIds.has(m.id),
      inGate: (_seat, m) => seenIds.has(m.id),
    };
    const hop = new CodexSeatHop(hopDeps);
    const gate: SeatGate = {
      family: "hook",
      version: 3,
      lookup: (_seat, id) => Promise.resolve(
        seenIds.has(id)
          ? { kind: "seen", record: { id, recordedAt: instantOf(new Date(now)), recordedAtText: new Date(now).toISOString(), nonce: store.nonceOf(id) } }
          : { kind: "not_seen" },
      ),
    };
    pump = new MessagePump({
      store,
      ports: { gateFor: () => gate, hopFor: () => hop },
      directory: stubOf<ConstructorParameters<typeof MessagePump>[0]["directory"]>({ fate: () => ({ kind: "live", occupantGeneration: occupantGen }) }),
      held: { status: () => "held" },
      senders: { returnToSender: () => Promise.resolve({ kind: "no_return_path", reason: "none" }) },
      clock: { now: () => instantOf(new Date(now)) },
      log: (line) => { throw new Error(`unexpected pump log: ${line}`); },
      sleep: nodeSleep,
      timers: nodeTimerPort,
    });
  });

  afterEach(() => {
    db.close();
  });

  it("enqueues routine message once (never steers), records pauseReason=native_queued without attempt climb, exposes age & waitReason in queued listing + rig send + health, and settles on turn end", async () => {
    const target = targetNodeAtAdmission(testOutboxPorts(db).seatDirectory, SEAT);
    const id1 = messageId("5e78f0ca-59c5-42c1-801e-1496d53a1fd8");
    const id2 = messageId("trailing-routine-0002");
    store.accept({ id: id1, seat: SEAT, sender: "exec-cos@openrig", body: "routine head", messageClass: "content", lane: 2 }, target);
    // Stamp ts_dispatched to T0 so age math is deterministic on our injected clock.
    db.prepare("UPDATE outbox_entries SET ts_dispatched = ? WHERE outbox_id = ?").run(new Date(T0).toISOString(), id1);

    // Attempt 1: enqueues into Codex native queue behind runningTurn (never steers!).
    await pump.tick();
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(steerSpy).not.toHaveBeenCalled();
    expect(store.headOf(SEAT)).toMatchObject({ id: id1, attempts: 1, pauseReason: "native_queued", lastRefusal: null });

    // Second routine message arrives 8 minutes later.
    store.accept({ id: id2, seat: SEAT, sender: "exec-cos@openrig", body: "routine trailing", messageClass: "content", lane: 2 }, target);
    db.prepare("UPDATE outbox_entries SET ts_dispatched = ? WHERE outbox_id = ?").run(new Date(T0 + 8 * MIN).toISOString(), id2);

    // Simulate 4h16m of pump ticks past 2m, 5m, 15m backoffs: attempts must NOT climb, routine must NEVER steer.
    for (let elapsed = 2 * MIN; elapsed <= 4 * HOUR + 16 * MIN; elapsed += 15 * MIN) {
      now = T0 + elapsed;
      await pump.tick();
    }
    now = T0 + 4 * HOUR + 16 * MIN;
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(steerSpy).not.toHaveBeenCalled();
    expect(store.headOf(SEAT)).toMatchObject({ id: id1, attempts: 1, pauseReason: "native_queued", lastRefusal: null });

    // 1. Daemon queued listing (GET /api/seat/queued/:seat -> listQueued): names native_queued + ageMs + behind_head.
    const listing = listQueued(new SqliteQueuedMessages(db), SEAT, 20, clockFromDate(() => new Date(now)));
    expect(listing.items).toHaveLength(2);
    expect(listing.items[0]).toMatchObject({
      id: id1,
      attempts: 1,
      pauseReason: "native_queued",
      waitReason: { kind: "paused", reason: "native_queued" },
      ageMs: 4 * HOUR + 16 * MIN,
    });
    expect(listing.items[1]).toMatchObject({
      id: id2,
      attempts: 0,
      waitReason: { kind: "behind_head", headId: id1, headPauseReason: "native_queued" },
    });

    // 2. rig send (SessionTransport.send -> handToPump): reports native_queued + age in warning AND structured payload.
    // The injected wall clock and the stored row timestamp share an epoch far from the real clock.
    const wallNow = Date.parse("2001-02-03T04:05:06.000Z");
    db.prepare("UPDATE outbox_entries SET ts_dispatched = ? WHERE outbox_id = ?").run(new Date(wallNow - (4 * HOUR + 16 * MIN + 5_000)).toISOString(), id1);
    const outboxPorts = testOutboxPorts(db);
    const sessionRecords = new SqliteSessionRecords(db);
    const activityStore = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()),
      sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)),
      eventBus: new EventBus(new SqliteRigEventLog(db)),
      resolveOccupantGeneration: () => occupantGen,
      isRegisteredOccupantGeneration: (_n, g) => g === occupantGen,
    });
    activityStore.recordHookEvent({ sessionName: SEAT, runtime: "codex", hookEvent: "UserPromptSubmit", subtype: null, generation: occupantGen, occurredAt: new Date(T0).toISOString() });
    activityStore.recordHookEvent({ sessionName: SEAT, runtime: "codex", hookEvent: "SessionStart", subtype: "compact", generation: occupantGen, occurredAt: new Date(T0 + 3 * HOUR + 29 * MIN).toISOString() });
    const transport = new SessionTransport({ waitClock: nodeMonotonicClock,
      tmuxAdapter: stubOf<TmuxAdapter>({
        messageHandOff: stubOf<NonNullable<TmuxAdapter["messageHandOff"]>>({
          takes: () => true,
          accept: (input, t) => {
            const { freezeBody, ...rest } = input;
            const accepted = store.accept(freezeBody === undefined ? rest : { ...rest, freezeBody }, t ?? target);
            return { kind: "accepted", id: accepted.id, ...(accepted.supersession ? { supersession: accepted.supersession } : {}) };
          },
          adoptClaimed: () => { return; },
          awaitReceived: () => Promise.resolve("open"),
        }),
      }),
      rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)),
      sessionRecords,
      seatHistory: new SqliteSeatHistoryFacts(db),
      seatInventoryFacts: testSeatInventoryFacts(db),
      seatWriter: new SqliteSeatWriter(db, sessions),
      outboxPorts,
      agentActivityStore: activityStore,
      seatTerminalStatus: () => Promise.resolve({ live: true, status: "working", sinceMs: T0 }),
      host: fixedHostEnvironment(),
      clock: clockFromDate(() => new Date(now)),
      wallClock: clockFromDate(() => new Date(wallNow)),
    });
    const sendRes = await transport.send(SEAT, "third routine note", { actorSession: "exec-cos@openrig" });
    expect(sendRes.ok).toBe(true);
    expect(sendRes.warning).toContain("native_queued");
    expect(sendRes.warning).toContain("4h16m");
    expect(sendRes.warning).toContain("busy: working since 18:13Z (hc status)");
    expect(sendRes.nativeQueued).toMatchObject({ headId: id1, age: "4h16m" });
    expect(sendRes.nativeQueued?.ageMs).toBeGreaterThanOrEqual(4 * HOUR + 16 * MIN);
    // Restore deterministic T0 timestamp for the injected-clock health check below.
    db.prepare("UPDATE outbox_entries SET ts_dispatched = ? WHERE outbox_id = ?").run(new Date(T0).toISOString(), id1);

    // 3. Health notice names native_queued and head age past MESSAGE_STUCK_AFTER_MS.
    const health = new SeatMessagingHealthSource(store, { gateFor: () => null, hopFor: () => null }, clockFromDate(() => new Date(now)));
    const notices = health.coverage().flatMap((c) => (c.status === "notice" ? [c.reason] : [])).join("\n");
    expect(notices).toContain("native_queued");
    expect(notices).toContain(id1);
    expect(notices).toContain("rig send --urgent");
    expect(notices).toContain("--steer on rig queue create|handoff|handoff-and-complete");

    // 4. Urgent message still steers past the native_queued routine head without altering routine delivery semantics.
    const urgentId = messageId("urgent-steer-0001");
    store.accept({ id: urgentId, seat: SEAT, sender: "exec-cos@openrig", body: "urgent stop", messageClass: "content", lane: 2, urgency: "urgent" }, target);
    now += MIN;
    await pump.tick();
    expect(steerSpy).toHaveBeenCalledTimes(1);

    // 5. Turn ends and Codex dequeues id1 -> gate sees it -> row settles as received.
    runningTurn = null;
    queuedTexts.length = 0;
    seenIds.add(id1);
    now += MIN;
    await pump.tick();
    expect(store.outcomeOf(id1)).toBe("received");
  });

  it("reports native_queued with sub-minute age in rig send even before HELD_NOTICE_AFTER_MS", async () => {
    const target = targetNodeAtAdmission(testOutboxPorts(db).seatDirectory, SEAT);
    const id1 = messageId("fresh-head-0001");
    store.accept({ id: id1, seat: SEAT, sender: "exec-cos@openrig", body: "routine head", messageClass: "content", lane: 2 }, target);
    const wallNow = Date.now();
    db.prepare("UPDATE outbox_entries SET ts_dispatched = ? WHERE outbox_id = ?").run(new Date(wallNow - 20_000).toISOString(), id1);

    await pump.tick();

    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock,
      tmuxAdapter: stubOf<TmuxAdapter>({
        messageHandOff: stubOf<NonNullable<TmuxAdapter["messageHandOff"]>>({
          takes: () => true,
          accept: (input, t) => {
            const { freezeBody, ...rest } = input;
            const accepted = store.accept(freezeBody === undefined ? rest : { ...rest, freezeBody }, t ?? target);
            return { kind: "accepted", id: accepted.id, ...(accepted.supersession ? { supersession: accepted.supersession } : {}) };
          },
          adoptClaimed: () => { return; },
          awaitReceived: () => Promise.resolve("open"),
        }),
      }),
      rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)),
      sessionRecords: new SqliteSessionRecords(db),
      seatHistory: new SqliteSeatHistoryFacts(db),
      seatInventoryFacts: testSeatInventoryFacts(db),
      seatWriter: new SqliteSeatWriter(db, sessions),
      outboxPorts: testOutboxPorts(db),
      host: fixedHostEnvironment(),
    });

    const sendRes = await transport.send(SEAT, "second routine note", { actorSession: "exec-cos@openrig" });
    expect(sendRes.ok).toBe(true);
    expect(sendRes.heldMessages).toBeUndefined();
    expect(sendRes.nativeQueued).toMatchObject({ headId: id1, age: "<1m" });
    expect(sendRes.nativeQueued?.ageMs).toBeGreaterThanOrEqual(19_000);
    expect(sendRes.nativeQueued?.ageMs).toBeLessThan(60_000);
    expect(sendRes.warning).toContain("head native_queued for <1m");
  });
});
