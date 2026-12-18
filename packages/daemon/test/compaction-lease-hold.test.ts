import { clockFromDate } from "./helpers/clock-from-date.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { c5WallClock, c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { composeContextMonitor } from "../src/adapters/sqlite-context-monitor-composition.js";
import { nodeCompactionEnforcerFiles } from "../src/adapters/node-compaction-enforcer-files.js";
import { testContextUsageStore } from "./helpers/context-usage-store.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteSeatStartupFacts } from "../src/adapters/sqlite-seat-startup-facts.js";
// OF-247 (c), from the OF-241 review (N4): the compaction enforcer's `withDeliveryGuard` (claude-compaction-enforcer.ts) holds a lifecycle lease around a whole drain or sampled
// pass, and the owner's note said the hold was "about 1 s" (true of sendPreparedCompact only). The drain's sends wait for the pane to read idle for up to
// POST_COMPACT_SEND_WAIT_MS_DEFAULT (10 s). This file MEASURES the hold on a busy, unpumped seat, on the real monitor, enforcer, transport and delivery guard over an inert
// tmux adapter, and pins what bounds it: the default wait, one stage per pass, and a release between passes. The shipped 10 s is read from the options the enforcer passes (a recording transport);
// the hold itself is measured in real time at a scaled wait (1 s), because the transport's deadline is wall-clock. Production entrypoint: startup.ts constructs ContextMonitor (30 s timer, ContextMonitor.start) and ClaudeCompactionEnforcer with the daemon's SessionTransport
// and its guard; SeatIdentityReconciler (5 s timer) reads the guard's lease table. Consequence read from the measurement: a Claude seat that crashes inside a hold is excused for the
// hold, at most about 10 s plus the send, and a hold is followed by at least the monitor interval minus that, so the reconciler's hold clock restarts at the next poll; the
// ceiling (10 min + the per-seat term) is never approached. Display only. Boundary: Claude's real screen is not driven; the busy pane is a synthetic frame.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { ContextMonitor, DEFAULT_POLL_INTERVAL_MS } from "../src/domain/context-monitor.js";
import { ClaudeCompactionEnforcer, POST_COMPACT_SEND_WAIT_MS_DEFAULT } from "../src/domain/claude-compaction-enforcer.js";
import { openSettingsStore } from "../src/adapters/node-settings-file.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { SeatDeliveryGuard } from "../src/domain/seat-delivery-guard.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const COMPACTING_PANE = "⠋ Compacting conversation\nesc to interrupt";

describe("OF-247 (c): how long the compaction enforcer holds a seat's lifecycle lease on a busy, unpumped seat", () => {
  let db: Database.Database;
  let home: string;
  let monitor: ContextMonitor | undefined;
  let enforcer: ClaudeCompactionEnforcer;
  let guard: SeatDeliveryGuard;
  let nodeId: string;
  let sessionName: string;
  let clock: number;
  let deliver: boolean;
  let activity: AgentActivityStore;
  let sends: { heldAtStart: boolean; heldMs: number; ok: boolean; waitForIdleMs: unknown }[];
  let build: () => void;
  let recordOnly: boolean;
  let waitMs: number | undefined;
  const heldNow = () => guard.lifecycleHeld(mintNodeId(nodeId));

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    home = mkdtempSync(join(tmpdir(), "compaction-lease-hold-"));
    mkdirSync(join(home, "state", "context-usage"), { recursive: true });
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigRepo.createRig("lease");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code" });
    nodeId = node.id;
    sessionName = "worker@lease";
    const session = sessionRegistry.registerSession(node.id, mintSessionName(sessionName));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: sessionName });
    clock = Date.now();
    deliver = false;
    recordOnly = false;
    waitMs = undefined;
    sends = [];
    guard = composeSeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
    activity = new AgentActivityStore({
      sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus: new EventBus(new SqliteRigEventLog(db)), clock: c5ClockFromDate(() => new Date(clock)),
      resolveOccupantGeneration: () => "gen-1", isRegisteredOccupantGeneration: () => true,
    });
    const tmux = stubOf<TmuxAdapter>({
      deliveryGuard: guard,
      hasSession: () => Promise.resolve(true), probeSession: () => Promise.resolve({ state: "present" }), getPanePid: () => Promise.resolve(null), getPaneCommand: () => Promise.resolve(null),
      capturePaneContent: vi.fn(() => Promise.resolve(COMPACTING_PANE)),
      sendText: vi.fn(() => Promise.resolve({ ok: true as const })), sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
      listSessions: () => Promise.resolve([]), listWindows: () => Promise.resolve([]), listPanes: () => Promise.resolve([]),
    });
    const realTransport = new SessionTransport({ wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
       rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux, agentActivityStore: activity,
      clock: clockFromDate(() => new Date(clock)), sleep: (ms: number) => { clock += ms; return Promise.resolve(); }, waitForIdlePollMs: 10,
    });
    const sendFake = async (name: string, text: string, opts?: Parameters<SessionTransport["send"]>[2]): Promise<Awaited<ReturnType<SessionTransport["send"]>>> => {
        if (deliver) {
          const start = Date.now(), heldAtStart = heldNow();
          const waitForIdleMs = opts?.waitForIdleMs;
          // A recording transport answers at once (a busy timeout), so the shipped default is read without waiting for it.
          const result: Awaited<ReturnType<SessionTransport["send"]>> = recordOnly
            ? stubOf<Awaited<ReturnType<SessionTransport["send"]>>>({ ok: false })
            : await realTransport.send(name, text, opts);
          sends.push({ heldAtStart, heldMs: Date.now() - start, ok: result.ok, waitForIdleMs });
          return result;
        }
        // Preparation and /compact go to a recording fake, as in compaction-drain-readiness.test.ts.
        const marker = (/<!-- openrig-compaction-complete .*? -->/.exec(text))?.[0];
        const target = /Write this attempt's complete restore map to ("(?:[^"\\]|\\.)*")/.exec(text);
        if (marker && target) {
          const file = JSON.parse(must(target[1])) as string;
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, `# Completed fixture map\n${marker}\n`);
        }
        return stubOf<Awaited<ReturnType<SessionTransport["send"]>>>({ ok: true });
    };
    // A stand-in with the two members the enforcer reads here (as compaction-drain-readiness.test.ts has it); typed as `object` first so the cast is a plain narrowing.
    const stand: object = { deliveryGuard: guard, send: sendFake };
    const transport = stand as SessionTransport;
    const settings = openSettingsStore(join(home, "settings.json"));
    settings.set("policies.claude_compaction.enabled", "true");
    settings.set("policies.claude_compaction.threshold_percent", "80");
    build = () => {
      // postCompactSendWaitMs is passed only when a row scales it: the default is what ships.
      enforcer = new ClaudeCompactionEnforcer(settings, transport, fixedHostEnvironment(), { monotonicClock: { nowMs: () => Date.now() }, clock: systemClock, files: nodeCompactionEnforcerFiles, openrigHome: home, resolveOccupantGeneration: () => "gen-1", ...(waitMs === undefined ? {} : { postCompactSendWaitMs: waitMs }) });
      monitor = composeContextMonitor(db, testContextUsageStore(db, { host: fixedHostEnvironment(), stateDir: home, codexHomeDir: home }), new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), new SqliteRigEventLog(db), new SqliteSeatStartupFacts(db), c5WallClock, undefined, enforcer);
    };
    writeFileSync(join(home, "state", "context-usage", `${sessionName}.json`), JSON.stringify({
      session_id: "fixture-session", session_name: sessionName, transcript_path: null, sampled_at: new Date().toISOString(),
      context_window: { context_window_size: 200000, used_percentage: 80, remaining_percentage: 20 },
    }));
  });

  afterEach(() => { monitor?.stop(); monitor = undefined; db.close(); rmSync(home, { recursive: true, force: true }); vi.restoreAllMocks(); });

  async function compactAndLeaveStagePending() {
    build();
    await must(monitor).pollOnce();
    await must(monitor).pollOnce();
    expect(enforcer.hasPendingPostCompactStage(mintSessionName(sessionName))).toBe(true);
    deliver = true;
    // No usage sample from here on (the drain path), and the newest hook is the Stop from before /compact: only the pane's own reading counts as idle.
    expect(activity.recordHookEvent({ runtime: "claude-code", sessionName, hookEvent: "Stop", generation: "gen-1", occurredAt: new Date(clock - 30_000).toISOString() }).ok).toBe(true);
    rmSync(join(home, "state", "context-usage", `${sessionName}.json`), { force: true });
  }

  it("the shipped wait is 10 s and the monitor's interval 30 s", () => {
    expect(POST_COMPACT_SEND_WAIT_MS_DEFAULT).toBe(10_000);
    expect(DEFAULT_POLL_INTERVAL_MS).toBe(30_000);
  });

  it("with the shipped default, one pass over a busy seat makes ONE send that waits 10 s for idle under the lease, and the stage stays pending", async () => {
    recordOnly = true;
    await compactAndLeaveStagePending();
    expect(heldNow(), "before the pass").toBe(false);
    await must(monitor).pollOnce();
    expect(sends, "sends in one pass (one stage per pass)").toHaveLength(1);
    expect(sends[0]).toMatchObject({ heldAtStart: true, ok: false, waitForIdleMs: 10_000 });
    expect(heldNow(), "after the pass").toBe(false);
    expect(enforcer.hasPendingPostCompactStage(mintSessionName(sessionName)), "the busy timeout does not advance the stage").toBe(true);
  });

  it("the lease is held for as long as the idle wait lasts, measured at a 1 s wait (real time): at least the wait, one send, released after", async () => {
    waitMs = 1_000;
    await compactAndLeaveStagePending();
    await must(monitor).pollOnce();
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ heldAtStart: true, ok: false, waitForIdleMs: 1_000 });
    expect(must(sends[0]).heldMs, "ms the send held the lease on a seat that never read idle").toBeGreaterThanOrEqual(990);
    expect(heldNow()).toBe(false);
  });

  it("a second pass makes one more send and the seat is free between passes: holds do not chain, and the monitor's interval leaves room for the reconciler's 5 s polls", async () => {
    recordOnly = true;
    await compactAndLeaveStagePending();
    await must(monitor).pollOnce();
    expect(heldNow(), "between passes").toBe(false);
    await must(monitor).pollOnce();
    expect(sends).toHaveLength(2);
    expect(sends.map((x) => x.heldAtStart)).toEqual([true, true]);
    expect(DEFAULT_POLL_INTERVAL_MS - POST_COMPACT_SEND_WAIT_MS_DEFAULT, "ms of each 30 s tick the seat is free, at most one wait being held: more than the reconciler's 5 s poll").toBeGreaterThan(5_000);
  });
});
