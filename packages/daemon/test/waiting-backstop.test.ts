import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { createDb } from "../src/db/connection.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { sqliteQueuePorts, composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { composeRunWakeLadderTick as runWakeLadderTick, composeQueueRecoveryOwnsWake as queueRecoveryOwnsWake, composeReadWakeLadderBackstop as readWakeLadderBackstop } from "../src/adapters/sqlite-wake-ladder-composition.js";
import type { WakeBackstopItem } from "../src/domain/queue-items.js";
import { parseInstant, storedTimeOf } from "../src/domain/time-values.js";
import { recoveryTag } from "../src/domain/queue/queue-recovery.js";

import { SqliteWatchdogJobs as WatchdogJobsRepository } from "../src/adapters/sqlite-watchdog-jobs.js";
import { openSettingsStore } from "../src/adapters/node-settings-file.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { must } from "./helpers/must.js";

describe("waiting face names the next action the existing ladder can actually take", () => {
  let db: Database.Database, queue: ComposedQueueRepository, sends: string[];
  const advance = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime("2026-09-08T00:00:00Z");
    vi.stubEnv("OPENRIG_QUEUE_WAKE_RETRY_INTERVAL_SECONDS", "300");
    vi.stubEnv("OPENRIG_QUEUE_WAKE_RETRY_CAP", "3");
    vi.stubEnv("OPENRIG_QUEUE_WAKE_UNCONFIRMED_WINDOW_MINUTES", "30");
    db = createDb(); migrate(db, ALL_MIGRATIONS);
    db.prepare("INSERT INTO rigs (id,name) VALUES ('r','rig')").run(); sends = [];
    suspendOverride = undefined;
    queue = makeQueue();
  });
  // The wake-suspend override is a value the composition root hands the repository and the ladder (workspaces-egy6.13), not an environment read.
  let suspendOverride: string | undefined;
  function makeQueue() {
    const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, settings: openSettingsStore(), validateRig: () => true, ...(suspendOverride ? { wakeSuspendOverride: suspendOverride } : {}), transport: { send: target => {
      sends.push(target); return Promise.resolve(target === "healthy@rig" ? { ok: true, verified: true } : { ok: false, error: "synthetic unavailable" });
    } } });
    repo.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
    return repo;
  }
  afterEach(() => { db.close(); vi.useRealTimers(); vi.unstubAllEnvs(); });
  async function handoff(target = "worker@rig") {
    const source = await queue.create({ sourceSession: "owner@rig", destinationSession: "owner@rig", body: "Prepare result", nudge: false });
    const id = (await queue.handoff({ qitemId: source.qitemId, fromSession: "owner@rig", toSession: target, body: "Continue exact work", nudge: true })).created.qitemId;
    // Backstop assertions describe a completed wake attempt, not the earlier persistence receipt.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(queue["getByIdOrThrow"](id).lastNudgeResult).not.toBeNull();
    return id;
  }
  const view = (id: string) => must(queue["getByIdOrThrow"](mintQitemId(id)).waiting);
  const tick = () => runWakeLadderTick({ settings: openSettingsStore(), db, queueRepo: queue, ...(suspendOverride ? { wakeSuspendOverride: suspendOverride } : {}), clock: queueClock(new Date()), resolveOrchestrator: () => null, log: () => { return; } });

  it.each([
    ["missing at construction", "ownership"], ["missing at construction", "backstop"],
    ["dropped after construction", "ownership"], ["dropped after construction", "backstop"],
  ] as const)("propagates %s for parked-owner %s", async (order, consumer) => {
    const id = await handoff();
    queue.claim({ qitemId: id, destinationSession: "worker@rig" });
    queue.recordNudgeAttempt(id, "failed:synthetic");
    const row = queue.getById(mintQitemId(id));
    expect(row).not.toBeNull();
    const before = sqliteQueuePorts(db).transitions;
    expect(queueRecoveryOwnsWake(db, before, sqliteQueuePorts(db).items, row)).toBe(false);
    expect(readWakeLadderBackstop(db, new Date(), before, sqliteQueuePorts(db).items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), mintQitemId(id), openSettingsStore())).toBeNull();
    db.exec("DROP TABLE queue_transitions");
    const transitions = order === "missing at construction" ? sqliteQueuePorts(db).transitions : before;
    const read = consumer === "ownership"
      ? () => queueRecoveryOwnsWake(db, transitions, sqliteQueuePorts(db).items, row)
      : () => readWakeLadderBackstop(db, new Date(), transitions, sqliteQueuePorts(db).items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), mintQitemId(id), openSettingsStore());
    expect(read).toThrow(/no such table: queue_transitions/);
  });

  it("uses injected backstop item facts and propagates their read failure", async () => {
    const id = await handoff();
    const items = sqliteQueuePorts(db).items;
    const facts: WakeBackstopItem = { qitemId: id, state: "pending", sourceSession: "owner@rig", destinationSession: "worker@rig", claimedAt: null, handedOffFrom: "source", lastHeartbeat: null, lastNudgeResult: "failed:synthetic", lastNudgeAttempt: storedTimeOf("2026-09-07T23:59:00Z"), tsCreated: storedTimeOf("2026-09-07T23:00:00Z") };
    const read = vi.fn((): WakeBackstopItem | null => null);
    Reflect.set(items, "wakeBackstopItemOf", read);
    expect(readWakeLadderBackstop(db, new Date(), queue.transitionLog, items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), id, openSettingsStore())).toBeNull();
    expect(read).toHaveBeenCalledWith(id);
    read.mockReturnValue(facts);
    expect(readWakeLadderBackstop(db, new Date(), queue.transitionLog, items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), id, openSettingsStore())).toMatchObject({ owner: "worker@rig", mechanism: "queue-wake-ladder:retry" });
    read.mockReturnValue({ ...facts, claimedAt: storedTimeOf("bad-claim") });
    expect(readWakeLadderBackstop(db, new Date(), queue.transitionLog, items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), id, openSettingsStore())).toBeNull();
    read.mockImplementation(() => { throw new Error("backstop item read failed"); });
    expect(() => readWakeLadderBackstop(db, new Date(), queue.transitionLog, items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), id, openSettingsStore())).toThrow("backstop item read failed");
  });

  it("treats a damaged non-empty heartbeat as pickup evidence in the waiting backstop", async () => {
    const id = await handoff();
    queue.recordNudgeAttempt(id, "delivered-ack-pending");
    const readBackstop = () => readWakeLadderBackstop(
      db,
      new Date(), queue.transitionLog,
      sqliteQueuePorts(db).items,
      sqliteQueuePorts(db).recoveryOwner,
      new SqliteSessionNameLookup(db),
      id,
      openSettingsStore(),
    );
    expect(readBackstop()).toMatchObject({ mechanism: "queue-wake-ladder:operator" });
    db.prepare("UPDATE queue_items SET last_heartbeat = ? WHERE qitem_id = ?").run("not-a-timestamp", id);
    expect(readBackstop()).toBeNull();
    expect(view(id).nextBackstop.mechanism).toBe("queue-stuck-sweep:unclaimed");
  });

  it("uses the injected parked-owner failure answer for ownership and backstop", async () => {
    const id = await handoff();
    queue.claim({ qitemId: id, destinationSession: "worker@rig" });
    queue.recordNudgeAttempt(id, "failed:synthetic");
    const row = queue.getById(mintQitemId(id));
    const hasParkedOwnerWakeFailure = vi.fn((item: ReturnType<typeof mintQitemId>) => item === id);
    const history = { lastMeaningfulOf: (item: ReturnType<typeof mintQitemId>) => queue.transitionLog.lastMeaningfulOf(item),
      pickupNotesOf: (item: ReturnType<typeof mintQitemId>) => queue.transitionLog.pickupNotesOf(item),
      ladderHistoryAfter: (item: ReturnType<typeof mintQitemId>, after: number) => queue.transitionLog.ladderHistoryAfter(item, after),
      transitionTimesForDestination: (destination: string, prefix: string, sinceMs: number) => queue.transitionLog.transitionTimesForDestination(destination, prefix, sinceMs), hasParkedOwnerWakeFailure };
    expect(queueRecoveryOwnsWake(db, history, sqliteQueuePorts(db).items, row)).toBe(true);
    expect(readWakeLadderBackstop(db, new Date(), history, sqliteQueuePorts(db).items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), mintQitemId(id), openSettingsStore())?.mechanism).toBe("queue-wake-ladder:retry");
    expect(hasParkedOwnerWakeFailure).toHaveBeenCalledWith(id);
    hasParkedOwnerWakeFailure.mockReturnValue(false);
    expect(queueRecoveryOwnsWake(db, history, sqliteQueuePorts(db).items, row)).toBe(false);
    expect(readWakeLadderBackstop(db, new Date(), history, sqliteQueuePorts(db).items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), mintQitemId(id), openSettingsStore())).toBeNull();
    hasParkedOwnerWakeFailure.mockImplementation(() => { throw new Error("park failure read failed"); });
    expect(() => queueRecoveryOwnsWake(db, history, sqliteQueuePorts(db).items, row)).toThrow("park failure read failed");
    expect(() => readWakeLadderBackstop(db, new Date(), history, sqliteQueuePorts(db).items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), mintQitemId(id), openSettingsStore())).toThrow("park failure read failed");
  });

  it("uses injected pickup notes for ownership and backstop and propagates a failed read", async () => {
    const id = await handoff();
    queue.recordNudgeAttempt(id, "delivered-ack-pending");
    const row = queue.getById(mintQitemId(id));
    const pickupNotesOf = vi.fn((item: ReturnType<typeof mintQitemId>): (string | null)[] => item === id ? ["created", "handoff", "wake-attempt: 1", "delivery-termination: done"] : []);
    const history = { lastMeaningfulOf: (item: ReturnType<typeof mintQitemId>) => queue.transitionLog.lastMeaningfulOf(item),
      ladderHistoryAfter: (item: ReturnType<typeof mintQitemId>, after: number) => queue.transitionLog.ladderHistoryAfter(item, after),
      hasParkedOwnerWakeFailure: (item: ReturnType<typeof mintQitemId>) => queue.transitionLog.hasParkedOwnerWakeFailure(item),
      transitionTimesForDestination: (destination: string, prefix: string, sinceMs: number) => queue.transitionLog.transitionTimesForDestination(destination, prefix, sinceMs), pickupNotesOf };
    expect(queueRecoveryOwnsWake(db, history, sqliteQueuePorts(db).items, row)).toBe(true);
    expect(readWakeLadderBackstop(db, new Date(), history, sqliteQueuePorts(db).items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), mintQitemId(id), openSettingsStore())).not.toBeNull();
    expect(pickupNotesOf).toHaveBeenCalledWith(id);
    pickupNotesOf.mockReturnValue([""]);
    expect(queueRecoveryOwnsWake(db, history, sqliteQueuePorts(db).items, row)).toBe(false);
    expect(readWakeLadderBackstop(db, new Date(), history, sqliteQueuePorts(db).items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), mintQitemId(id), openSettingsStore())).toBeNull();
    pickupNotesOf.mockImplementation(() => { throw new Error("pickup notes failed"); });
    expect(() => queueRecoveryOwnsWake(db, history, sqliteQueuePorts(db).items, row)).toThrow("pickup notes failed");
  });

  it("short-circuits pickup evidence on lastHeartbeat without reading transition history", async () => {
    const id = await handoff();
    queue.recordNudgeAttempt(id, "delivered-ack-pending");
    db.prepare("UPDATE queue_items SET last_heartbeat = ? WHERE qitem_id = ?").run("2026-09-08T00:05:00.000Z", id);
    const row = queue.getById(mintQitemId(id));
    const pickupNotesOf = vi.fn((): (string | null)[] => []);
    const history = {
      lastMeaningfulOf: (item: ReturnType<typeof mintQitemId>) => queue.transitionLog.lastMeaningfulOf(item),
      ladderHistoryAfter: (item: ReturnType<typeof mintQitemId>, after: number) => queue.transitionLog.ladderHistoryAfter(item, after),
      hasParkedOwnerWakeFailure: (item: ReturnType<typeof mintQitemId>) => queue.transitionLog.hasParkedOwnerWakeFailure(item),
      transitionTimesForDestination: (destination: string, prefix: string, sinceMs: number) => queue.transitionLog.transitionTimesForDestination(destination, prefix, sinceMs),
      pickupNotesOf,
    };
    expect(queueRecoveryOwnsWake(db, history, sqliteQueuePorts(db).items, row)).toBe(false);
    expect(readWakeLadderBackstop(db, new Date(), history, sqliteQueuePorts(db).items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), id, openSettingsStore())).toBeNull();
    expect(pickupNotesOf).not.toHaveBeenCalled();
    advance(1900);
    expect((await tick()).actions).toEqual([]);
  });

  it("uses injected ladder history and propagates a failed read", async () => {
    const id = await handoff();
    const ladderHistoryAfter = vi.fn((item: ReturnType<typeof mintQitemId>, after: number) => item === id && after >= 0 ? [{ ts: { at: null, text: "bad" }, note: "ladder-exhausted: test" }] : []);
    const history = { lastMeaningfulOf: (item: ReturnType<typeof mintQitemId>) => queue.transitionLog.lastMeaningfulOf(item), pickupNotesOf: (item: ReturnType<typeof mintQitemId>) => queue.transitionLog.pickupNotesOf(item), hasParkedOwnerWakeFailure: (item: ReturnType<typeof mintQitemId>) => queue.transitionLog.hasParkedOwnerWakeFailure(item), transitionTimesForDestination: (destination: string, prefix: string, sinceMs: number) => queue.transitionLog.transitionTimesForDestination(destination, prefix, sinceMs), ladderHistoryAfter };
    const recoveryOwner = sqliteQueuePorts(db).recoveryOwner;
    const resolveOwner = vi.spyOn(recoveryOwner, "resolve").mockReturnValue("injected-lead@rig");
    const backstop = readWakeLadderBackstop(db, new Date(), history, sqliteQueuePorts(db).items, recoveryOwner, new SqliteSessionNameLookup(db), mintQitemId(id), openSettingsStore());
    expect(backstop?.owner).toBe("injected-lead@rig");
    expect(backstop?.mechanism).toContain("queue-wake-ladder:exhausted");
    expect(resolveOwner).toHaveBeenCalledWith("worker@rig");
    expect(ladderHistoryAfter).toHaveBeenCalledWith(id, expect.any(Number));
    const failed = { ...history, ladderHistoryAfter: () => { throw new Error("ladder history failed"); } };
    expect(() => readWakeLadderBackstop(db, new Date(), failed, sqliteQueuePorts(db).items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), mintQitemId(id), openSettingsStore())).toThrow("ladder history failed");
  });

  it("uses the recovery-owner port for the next orchestrator rung", async () => {
    const id = await handoff();
    const history = {
      lastMeaningfulOf: (item: ReturnType<typeof mintQitemId>) => queue.transitionLog.lastMeaningfulOf(item),
      pickupNotesOf: (item: ReturnType<typeof mintQitemId>) => queue.transitionLog.pickupNotesOf(item),
      hasParkedOwnerWakeFailure: (item: ReturnType<typeof mintQitemId>) => queue.transitionLog.hasParkedOwnerWakeFailure(item),
      transitionTimesForDestination: (destination: string, prefix: string, sinceMs: number) => queue.transitionLog.transitionTimesForDestination(destination, prefix, sinceMs),
      ladderHistoryAfter: () => Array.from({ length: 3 }, () => ({ ts: storedTimeOf("2026-09-08T00:00:00Z"), note: "wake-attempt: 1/3 outcome=failed" })),
    };
    const recoveryOwner = sqliteQueuePorts(db).recoveryOwner;
    const resolveOwner = vi.spyOn(recoveryOwner, "resolve").mockReturnValue("injected-lead@rig");
    const backstop = readWakeLadderBackstop(db, new Date(), history, sqliteQueuePorts(db).items, recoveryOwner, new SqliteSessionNameLookup(db), mintQitemId(id), openSettingsStore());
    expect(backstop?.owner).toBe("injected-lead@rig");
    expect(backstop?.mechanism).toBe("queue-wake-ladder:orchestrator");
    expect(resolveOwner).toHaveBeenCalledWith("worker@rig");
  });

  it("separates failed retry and verified unclaimed grace, and advances only after the actual attempt", async () => {
    const good = await handoff("healthy@rig"), failed = await handoff();
    expect(view(good).nextBackstop).toMatchObject({ mechanism: "queue-stuck-sweep:unclaimed", dueAt: "2026-09-08T01:00:00.000Z" });
    expect(view(failed).nextBackstop).toMatchObject({ owner: "worker@rig", mechanism: "queue-wake-ladder:retry", dueAt: "2026-09-08T00:05:00.000Z" });
    expect(view(failed).laterBackstop?.mechanism).toBe("queue-stuck-sweep:unclaimed");
    const snapshot = db.serialize(); view(failed); view(failed); expect(db.serialize()).toEqual(snapshot);
    const before = sends.length; advance(299); expect((await tick()).actions).toEqual([]); expect(sends).toHaveLength(before);
    advance(2); expect((await tick()).actions).toContainEqual({ qitemId: failed, action: "retry", target: "worker@rig" });
    expect(sends).toHaveLength(before + 1);
    expect(view(failed).nextBackstop.dueAt).toBe("2026-09-08T00:10:01.000Z");
  });

  it("shows the existing suspension deadline and resumes at it without mutating policy", async () => {
    const id = await handoff();
    suspendOverride = "worker@rig:2026-09-08T00:20:00.000Z"; queue = makeQueue();
    expect(view(id).nextBackstop).toMatchObject({ mechanism: "queue-wake-ladder:retry", dueAt: "2026-09-08T00:20:00.000Z", suspendedUntil: "2026-09-08T00:20:00.000Z" });
    const count = sends.length; advance(301); expect((await tick()).actions).toContainEqual({ qitemId: id, action: "suspend" });
    expect(sends).toHaveLength(count); advance(899);
    expect((await tick()).actions).toContainEqual({ qitemId: id, action: "retry", target: "worker@rig" });
    expect(view(id).nextBackstop.suspendedUntil).toBeUndefined();
    expect(view(id).nextBackstop.dueAt).toBe("2026-09-08T00:25:00.000Z");
  });

  it("derives post-swap suspension from the current seat binding", async () => {
    db.prepare("INSERT INTO nodes (id,rig_id,logical_id) VALUES ('worker-node','r','work.seat')").run();
    db.prepare("INSERT INTO bindings (id,node_id,tmux_session) VALUES ('worker-binding','worker-node','worker@rig')").run();
    db.prepare("INSERT INTO sessions (id,node_id,session_name,status) VALUES ('worker-session','worker-node','worker@rig','running')").run();
    const id = await handoff(); advance(301);
    db.prepare("UPDATE nodes SET handover_at = ? WHERE id = 'worker-node'").run(new Date().toISOString());
    expect(view(id).nextBackstop).toMatchObject({ owner: "worker@rig", dueAt: "2026-09-08T00:08:01.000Z", suspendedUntil: "2026-09-08T00:08:01.000Z" });
    expect(view(id).nextBackstop.note).toContain("post-swap grace");
    const count = sends.length; await tick(); expect(sends).toHaveLength(count);
    advance(180); expect((await tick()).actions).toContainEqual({ qitemId: id, action: "retry", target: "worker@rig" });
  });

  it("does not promise a ladder retry for a prior-node/replaced row that runWakeLadderTick skips", async () => {
    db.prepare("INSERT INTO nodes (id,rig_id,logical_id) VALUES ('old-worker-node','r','work.seat')").run();
    db.prepare("INSERT INTO bindings (id,node_id,tmux_session) VALUES ('old-worker-binding','old-worker-node','worker@rig')").run();
    db.prepare("INSERT INTO sessions (id,node_id,session_name,status) VALUES ('old-worker-session','old-worker-node','worker@rig','running')").run();
    const id = await handoff();
    // Non-vacuity: while old-worker-node is live, both backstop readers promise queue-wake-ladder:retry.
    expect(readWakeLadderBackstop(db, new Date(), queue.transitionLog, sqliteQueuePorts(db).items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), id, openSettingsStore())?.mechanism).toBe("queue-wake-ladder:retry");
    expect(view(id).nextBackstop.mechanism).toBe("queue-wake-ladder:retry");

    // Replace old-worker-node with a new node reusing the same session name.
    db.prepare("DELETE FROM sessions WHERE node_id = 'old-worker-node'").run();
    db.prepare("DELETE FROM bindings WHERE node_id = 'old-worker-node'").run();
    db.prepare("DELETE FROM nodes WHERE id = 'old-worker-node'").run();
    db.prepare("INSERT INTO nodes (id,rig_id,logical_id) VALUES ('new-worker-node','r','work.seat')").run();
    db.prepare("INSERT INTO bindings (id,node_id,tmux_session) VALUES ('new-worker-binding','new-worker-node','worker@rig')").run();
    db.prepare("INSERT INTO sessions (id,node_id,session_name,status) VALUES ('new-worker-session','new-worker-node','worker@rig','running')").run();

    // Both composeReadWakeLadderBackstop and readWaitingView agree with runWakeLadderTick: no retry promised.
    expect(readWakeLadderBackstop(db, new Date(), queue.transitionLog, sqliteQueuePorts(db).items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), id, openSettingsStore())).toBeNull();
    expect(view(id).nextBackstop.mechanism).toBe("queue-stuck-sweep:unclaimed");
    const count = sends.length;
    advance(600);
    expect((await tick()).actions).toEqual([]);
    expect(sends).toHaveLength(count);
  });

  it("uses injected recovery disposition facts lazily and propagates their read failure", async () => {
    const id = await handoff();
    const items = sqliteQueuePorts(db).items;
    const read = vi.fn((): { destinationSession: string; tags: string | null } | null => ({ destinationSession: "injected@rig", tags: '["wake-prompt-refusal"]' }));
    Reflect.set(items, "recoveryDispositionOf", read);
    expect(readWakeLadderBackstop(db, new Date(), queue.transitionLog, items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), id, openSettingsStore())?.mechanism).toBe("queue-wake-ladder:retry");
    expect(read).not.toHaveBeenCalled();
    const recovery = await queue.create({ sourceSession: "owner@rig", destinationSession: "orch@rig", body: "Inspect", tags: [recoveryTag(id)], nudge: false });
    expect(readWakeLadderBackstop(db, new Date(), queue.transitionLog, items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), id, openSettingsStore())).toMatchObject({ owner: "injected@rig", mechanism: "queue-recovery:delegated" });
    expect(read).toHaveBeenCalledWith(recovery.qitemId);
    read.mockReturnValue({ destinationSession: "injected@rig", tags: "[]" });
    expect(readWakeLadderBackstop(db, new Date(), queue.transitionLog, items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), id, openSettingsStore())?.mechanism).toBe("queue-wake-ladder:retry");
    read.mockImplementation(() => { throw new Error("disposition read failed"); });
    expect(() => readWakeLadderBackstop(db, new Date(), queue.transitionLog, items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), id, openSettingsStore())).toThrow("disposition read failed");
    queue.update({ qitemId: recovery.qitemId, actorSession: "orch@rig", state: "done", closureReason: "no-follow-on" });
    read.mockReturnValue(null);
    expect(() => readWakeLadderBackstop(db, new Date(), queue.transitionLog, items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), id, openSettingsStore())).toThrow("Cannot read properties of undefined (reading 'destination_session')");
  });

  it("honors a closed recovery and exposes retry again only after a new meaningful source event", async () => {
    const id = await handoff();
    const recovery = await queue.create({ sourceSession: "owner@rig", destinationSession: "orch@rig", body: "Inspect failed delivery", tags: [recoveryTag(id)], nudge: false });
    queue.update({ qitemId: recovery.qitemId, actorSession: "orch@rig", state: "done", closureReason: "no-follow-on" });
    expect(view(id).nextBackstop).toMatchObject({ owner: "orch@rig", mechanism: "queue-recovery:resolved", dueAt: null, recovery: { qitemId: recovery.qitemId, state: "done" } });
    const count = sends.length; advance(301); expect((await tick()).actions).toEqual([]); expect(sends).toHaveLength(count);
    queue.update({ qitemId: id, actorSession: "owner@rig", transitionNote: "New evidence: delivery can now be retried" });
    expect(view(id).nextBackstop.mechanism).toBe("queue-wake-ladder:retry");
    expect((await tick()).actions).toContainEqual({ qitemId: id, action: "retry", target: "worker@rig" });
  });

  it("uses injected destination attempt times for both retry budget and backstop", async () => {
    vi.stubEnv("OPENRIG_QUEUE_WAKE_RETRY_INTERVAL_SECONDS", "40");
    vi.stubEnv("OPENRIG_QUEUE_WAKE_RETRY_CAP", "1");
    const id = await handoff(); advance(41);
    const attempts = vi.fn((destination: string, prefix: string) => destination === "worker@rig" && prefix === "wake-attempt:" ? [parseInstant("2026-09-08T00:00:01.000Z")] : []);
    Reflect.set(queue.transitionLog, "transitionTimesForDestination", attempts);
    expect(view(id).nextBackstop.dueAt).toBe("2026-09-08T00:00:41.001Z");
    const count = sends.length; await tick(); expect(sends).toHaveLength(count);
    expect(attempts).toHaveBeenCalledWith("worker@rig", "wake-attempt:", expect.any(Number));
    attempts.mockImplementation(() => { throw new Error("attempt history failed"); });
    expect((await tick()).outcome).toBe("failed");
    attempts.mockReturnValue([]);
    await tick(); expect(sends).toHaveLength(count + 1);
  });

  it("ignores invalid destination wake-attempt timestamps in both the retry budget and waiting backstop", async () => {
    vi.stubEnv("OPENRIG_QUEUE_WAKE_RETRY_INTERVAL_SECONDS", "40");
    vi.stubEnv("OPENRIG_QUEUE_WAKE_RETRY_CAP", "1");
    const id = await handoff();
    const other = await queue.create({ sourceSession: "owner@rig", destinationSession: "worker@rig", body: "older", nudge: false });
    db.prepare(
      "INSERT INTO queue_transitions (qitem_id, ts, state, actor_session, transition_note) VALUES (?, ?, 'pending', 'wake-ladder@system', 'wake-attempt: 1/1 outcome=failed:synthetic')",
    ).run(other.qitemId, "not-a-timestamp");
    advance(41);
    expect(view(id).nextBackstop).toMatchObject({ owner: "worker@rig", mechanism: "queue-wake-ladder:retry", dueAt: "2026-09-08T00:00:40.000Z" });
    const count = sends.length;
    const result = await tick();
    expect(result.actions).toContainEqual({ qitemId: id, action: "retry", target: "worker@rig" });
    expect(sends).toHaveLength(count + 1);
  });

  it("uses configured retry cadence and the shared destination budget", async () => {
    vi.stubEnv("OPENRIG_QUEUE_WAKE_RETRY_INTERVAL_SECONDS", "40");
    vi.stubEnv("OPENRIG_QUEUE_WAKE_RETRY_CAP", "1");
    const first = await handoff(), second = await handoff();
    expect(view(first).nextBackstop.dueAt).toBe("2026-09-08T00:00:40.000Z");
    advance(41); const count = sends.length; await tick(); expect(sends).toHaveLength(count + 1);
    const untried = queue.listTransitions(first).some(t => t.transitionNote?.startsWith("wake-attempt:")) ? second : first;
    expect(view(untried).nextBackstop.dueAt).toBe("2026-09-08T00:01:21.001Z");
    expect(view(untried).nextBackstop.owner).toBe("worker@rig");
  });

  it("shows confirmation escalation rather than retry, and current recovery after the rung completes", async () => {
    const id = await handoff(); queue.recordNudgeAttempt(id, "delivered-ack-pending");
    expect(view(id).nextBackstop).toMatchObject({ mechanism: "queue-wake-ladder:operator", dueAt: "2026-09-08T00:29:30.000Z" });
    const count = sends.length; advance(301); expect((await tick()).actions).toEqual([]); expect(sends).toHaveLength(count);
    advance(1500); const actions = (await tick()).actions;
    expect(actions.some(a => a.action === "retry")).toBe(false);
    expect(actions).toContainEqual({ qitemId: id, action: "escalate-operator" });
    expect(view(id).nextBackstop).toMatchObject({ mechanism: "queue-recovery:delegated", dueAt: null });
    expect(view(id).nextBackstop.recovery?.state).toBe("pending");
  });

  it.each(["daemon@kernel", "daemon@system"])("%s delivery bookkeeping preserves the episode; author notes and state changes still advance it", async (actorSession) => {
    const id = await handoff();
    const before = sqliteQueuePorts(db).transitions.lastMeaningfulOf(id);
    for (const transitionNote of [
      "delivery-deferral-armed notification_key=episode minutes=30",
      "slack-owner-notification-posted notification_key=episode message_ts=1",
      "delivery-termination: notification_key=episode no-fallback",
    ]) {
      advance(1);
      queue.update({ qitemId: id, actorSession, transitionNote });
      expect(sqliteQueuePorts(db).transitions.lastMeaningfulOf(id)).toEqual(before);
    }
    // Identical prose from an author remains testimony; no keyword classifier.
    queue.update({ qitemId: id, actorSession: "owner@rig", transitionNote: "delivery-termination: author investigated the actual outcome" });
    const authored = sqliteQueuePorts(db).transitions.lastMeaningfulOf(id);
    expect(must(authored).id).toBeGreaterThan(must(before).id);
    queue.update({ qitemId: id, actorSession, state: "blocked", blockedOn: "operator decision" });
    expect(must(sqliteQueuePorts(db).transitions.lastMeaningfulOf(id)).id).toBeGreaterThan(must(authored).id);
  });

  // ── #344: a guard-refused wake must keep the unclaimed baton's retry path ──

  it("counts a typing-guard refusal after a closed recovery as fresh evidence, reopening the retry path (#344)", async () => {
    // Every wake this episode is refused by the typing guard: no pane input is
    // written, and the nudge records the retained vocabulary.
    queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, settings: openSettingsStore(),
      validateRig: () => true,
      transport: { send: () => Promise.resolve({ ok: false, outcome: "retained" }) },
    });
    const source = await queue.create({ sourceSession: "owner@rig", destinationSession: "owner@rig", body: "Prepare result", nudge: false });
    const id = (await queue.handoff({ qitemId: source.qitemId, fromSession: "owner@rig", toSession: "worker@rig", body: "Continue exact work", nudge: false })).created.qitemId;
    // A terminal recovery disposition closes BEFORE the next wake attempt.
    const recovery = await queue.create({ sourceSession: "owner@rig", destinationSession: "orch@rig", body: "Inspect failed delivery", tags: [recoveryTag(id)], nudge: false });
    queue.update({ qitemId: recovery.qitemId, actorSession: "orch@rig", state: "done", closureReason: "no-follow-on" });
    // The ladder's later retry is refused again — the refusal is NEWER than the
    // recovery and must count as evidence about the original obligation.
    advance(60);
    queue.recordNudgeAttempt(id, "retained:typing_guard");
    expect(view(id).nextBackstop).toMatchObject({
      mechanism: "queue-wake-ladder:retry",
      dueAt: "2026-09-08T00:06:00.000Z",
    });
    advance(301);
    expect((await tick()).actions).toContainEqual({ qitemId: id, action: "retry", target: "worker@rig" });
  });

  it("keeps an unclaimed baton whose wake was guard-refused inside the retry ladder (#344)", async () => {
    queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, settings: openSettingsStore(),
      validateRig: () => true,
      transport: { send: () => Promise.resolve({ ok: false, outcome: "retained" }) },
    });
    queue.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
    const id = await handoff();
    // The handoff nudge was refused by the typing guard: retained:typing_guard.
    expect(queue["getByIdOrThrow"](id).lastNudgeResult).toBe("retained:typing_guard");
    // A safe refusal still protects the prompt, but the baton keeps a retry path
    // (each retry is another guard probe; when the prompt clears it verifies).
    expect(view(id).nextBackstop).toMatchObject({
      mechanism: "queue-wake-ladder:retry",
      dueAt: "2026-09-08T00:05:00.000Z",
    });
    advance(301);
    expect((await tick()).actions).toContainEqual({ qitemId: id, action: "retry", target: "worker@rig" });
  });

  it("does not let a retained nudge claim ownership of a claimed parked-owner row (#344 follow-up)", async () => {
    // The retained class is scoped to unclaimed batons. A CLAIMED in-progress row
    // whose last wake was retained must stay not-owned: the ladder's claimed-row
    // retry readback selects `failed:%` only, so owning it here would let the
    // parked-owner watchdog skip a row that nothing retries.
    queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, settings: openSettingsStore(),
      validateRig: () => true,
      transport: { send: () => Promise.resolve({ ok: false, outcome: "retained" }) },
    });
    queue.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
    const id = await handoff();
    // Move it to the claimed parked-owner shape: in-progress, claimed, with the
    // consumer's FAILED origin note the claimed arm keys on.
    queue.claim({ qitemId: id, destinationSession: "worker@rig" });
    queue.recordNudgeAttempt(id, "retained:typing_guard");
    queue.update({ qitemId: id, actorSession: "worker@rig", transitionNote: "parked-owner wake delivery failed: retained:typing_guard" });
    const row = queue["getByIdOrThrow"](id);
    expect(row.state).toBe("in-progress");
    expect(row.claimedAt).not.toBeNull();
    expect(queueRecoveryOwnsWake(db, sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, row)).toBe(false);
    expect((await tick()).actions).not.toContainEqual({ qitemId: id, action: "retry", target: "worker@rig" });
  });

  it("projects a parked row's timer when the scheduler will fire it, not now or 1970 (#860)", async () => {
    const row = await queue.create({ sourceSession: "owner@rig", destinationSession: "worker@rig", body: "Wait for the vendor", nudge: false });
    const jobs = new WatchdogJobsRepository(db, systemClock);
    const job = jobs.register({
      policy: "periodic-reminder",
      specYaml: "policy: periodic-reminder\ntarget:\n  session: worker@rig\nmessage: resume\n",
      targetSession: "worker@rig",
      intervalSeconds: 600,
      registeredBySession: "worker@rig",
    });
    queue.update({ qitemId: row.qitemId, actorSession: "worker@rig", state: "blocked", blockedOn: "external:vendor",
      transitionNote: "continuation: resume when the vendor answers", wakeWatchdogId: job.jobId });
    // Never evaluated: the reminder fires one interval after registration.
    expect(view(row.qitemId).nextBackstop).toMatchObject({ mechanism: `watchdog:${job.jobId}`, dueAt: "2026-09-08T00:10:00.000Z" });
    // A blocker change writes the epoch as a wake-now marker: due now.
    jobs.updateSchedule(job.jobId, job.specYaml, 600, new Date(0).toISOString());
    expect(view(row.qitemId).nextBackstop.dueAt).toBe("2026-09-08T00:00:00.000Z");
    db.prepare("UPDATE watchdog_jobs SET scan_interval_seconds = ? WHERE job_id = ?").run(1.5, job.jobId);
    expect(view(row.qitemId).nextBackstop).toMatchObject({ mechanism: `watchdog:${job.jobId} stored_numeric_unavailable`, dueAt: null });
  });
});
