import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
import { storedTimeOf } from "../src/domain/time-values.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { createDb } from "../src/db/connection.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { sqliteQueuePorts, composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { makeParkedOwnerConsumerPolicy, makeRigAnchor, PARKED_OWNER_POLICY_NAME, REFUSED_PREFIX } from "../src/domain/policies/parked-owner-consumer.js";
import type { PolicyJob } from "../src/domain/policies/types.js";
import type { WatchdogHistoryEntry } from "../src/domain/watchdog-history-log.js";
import { classifyPromptAfterRefusal } from "../src/domain/queue-wake-ladder.js";
import { composeRunWakeLadderTick as runWakeLadderTick, composeQueueRecoveryOwnsWake as queueRecoveryOwnsWake, composeReadWakeLadderBackstop as readWakeLadderBackstop } from "../src/adapters/sqlite-wake-ladder-composition.js";
import { LADDER_ATTEMPT_PREFIX, LADDER_EXHAUSTED_PREFIX } from "../src/domain/queue/queue-stuck-sweep.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { CLAUDE_ACTIVITY_RUNG_INVENTORY, type ActivityEvidence } from "../src/domain/activity-taxonomy.js";
import { openSettingsStore } from "../src/adapters/node-settings-file.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { bindSqliteConnection } from "../src/adapters/sqlite-connection-identity.js";
import { must } from "./helpers/must.js";

const seat = "worker@fixture";
const epoch = Date.parse("2026-01-01T00:00:00.000Z");
const at = (seconds: number) => new Date(epoch + seconds * 1000);
const retiredNote = "prompt escalation retired: prompt cleared or original episode ended; not a delivery receipt";
const kinds = ["claimed-normal", "claimed-failed", "pending-failed", "pending-retained"] as const;
type Kind = typeof kinds[number];
const modes = ["no-alert", "newer-clear", "unknown", "manual-close-then-clear"] as const;

// Real queue/policy/ladder composition, injected arbitration and recording sinks.
// No daemon, terminal, Slack or provider is started. Virtual cadence is not a
// measurement of production scheduling or native prompt handling.
describe("original wake continuation after prompt clearing", () => {
  let db: Database.Database;
  let repo: ComposedQueueRepository;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at(0));
    // Readback and execution deliberately resolve the SAME configuration.
    vi.stubEnv("OPENRIG_QUEUE_WAKE_RETRY_INTERVAL_SECONDS", "60");
    vi.stubEnv("OPENRIG_QUEUE_WAKE_RETRY_CAP", "3");
    vi.stubEnv("OPENRIG_WAKE_SUSPEND", "");
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, settings: openSettingsStore(), validateRig: () => true });
  });
  afterEach(() => { db.close(); vi.useRealTimers(); vi.unstubAllEnvs(); });

  async function fixture(kind: Kind, withRefusal = true) {
    let original;
    if (kind.startsWith("pending")) {
      const source = await repo.create({ sourceSession: "sender@fixture", destinationSession: "relay@fixture", body: "same work", nudge: false });
      original = (await repo.handoff({ qitemId: source.qitemId, fromSession: "relay@fixture", toSession: seat, nudge: false })).created;
    } else {
      original = await repo.create({ sourceSession: "sender@fixture", destinationSession: seat, body: "same work", nudge: false });
      repo.claim({ qitemId: original.qitemId, destinationSession: seat });
    }
    const id = original.qitemId;
    const history: WatchdogHistoryEntry[] = [];
    const wakes: { via: string; qitemId: string; second: number }[] = [];
    let observed: Parameters<typeof classifyPromptAfterRefusal>[0];
    const observe = (state: "blocked" | "clear" | "unknown", second: number) => {
      observed = { activity: state === "unknown" ? "unknown" : "idle-at-prompt",
        needsInput: { count: state === "blocked" ? 1 : 0, reason: state === "blocked" ? "fixture prompt" : null },
        needsInputEvidence: state === "unknown" ? null : { rung: "needs-input-chrome", observedAt: at(second).toISOString() } };
    };
    const policy = makeParkedOwnerConsumerPolicy({
      diagnoseRig: () => ({ seats: [{ sessionName: mintSessionName(seat), parked: true,
        activity: { value: "idle-at-prompt", needsInput: observed?.needsInput ?? { count: 0, reason: null } },
        obligations: { items: [{ qitemId: id, state: must(repo.getById(id)).state, summary: "work" }], held: [] },
      }] }),
      history: { listForJob: () => history, countForJob: () => history.length },
      rows: {
        listTransitions: x => repo.listTransitions(x).map((t) => ({ ...t, ts: t.tsText })),
        appendNote: (x, note) => { repo.update({ qitemId: x, actorSession: "watchdog@system", transitionNote: note }); return { ok: true }; },
        recordNudgeResult: (x, result) => { repo.recordNudgeAttempt(x, result); },
        listOpenIds: () => [id], recoveryOwnsWake: x => queueRecoveryOwnsWake(db, sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, repo.getById(x)),
      },
    });
    const job = { jobId: "fixture-job", policy: PARKED_OWNER_POLICY_NAME, target: { session: makeRigAnchor("fixture") }, context: {} } as PolicyJob;
    observe("blocked", 1);
    if (withRefusal) {
      if (kind.startsWith("claimed")) {
        const first = await policy.evaluate(job);
        expect(first.action).toBe("send");
        history.push({ historyId: "fixture-history", jobId: job.jobId, evaluatedAt: storedTimeOf(at(0).toISOString()), outcome: "sent",
          skipReason: null, deliveryTargetSession: seat, deliveryStatus: "failed", deliveryMessage: "wake",
          evaluationNotes: { ...first.notes, deliveryReason: `Refused: '${seat}' is at an interactive prompt (target_needs_input). No text was sent.` } });
        await policy.evaluate(job);
      } else {
        // Same persisted pending-baton specimen as prompt-blocked-alert.test.ts.
        const key = `${seat}|fixture#1`;
        for (const transitionNote of [`parked-owner wake reserved: ${key}; obligations ${id}`, `${REFUSED_PREFIX} ${key}; Refused: interactive prompt`]) {
          sqliteQueuePorts(db).transitions.append({ qitemId: id, state: "pending", actorSession: "watchdog@system", transitionNote });
        }
      }
    }
    if (kind !== "claimed-normal") {
      repo.recordNudgeAttempt(id, kind === "pending-retained" ? "retained:typing_guard" : "failed:fixture");
      if (kind === "claimed-failed") sqliteQueuePorts(db).transitions.append({ qitemId: id, state: "in-progress", actorSession: "watchdog@system", transitionNote: "parked-owner wake delivery failed: fixture" });
    }
    const tick = async (second: number) => {
      vi.setSystemTime(at(second));
      const result = await runWakeLadderTick({ settings: openSettingsStore(), db, queueRepo: repo, resolveOrchestrator: () => null,
        readPromptState: (_dest, refusedAt) => classifyPromptAfterRefusal(observed, refusedAt), clock: queueClock(at(second)),
        deliveryEngine: { dispatchEscalation: () => Promise.resolve({ decision: "undeliverable:no-registered-human", resolved: false }) },
        attemptWake: (qitemId, target) => {
          expect(target).toBe(seat);
          wakes.push({ via: "ladder", qitemId, second });
          repo.recordNudgeAttempt(qitemId, "failed:fixture");
          return Promise.resolve("failed:fixture");
        }, log: () => { return; },
      });
      expect(result.outcome).not.toBe("failed");
    };
    const evaluate = async (second: number) => {
      const result = await policy.evaluate(job);
      if (result.action === "send") wakes.push({ via: "policy", qitemId: id, second });
      return result;
    };
    if (withRefusal) {
      await tick(10);
      expect(wakes).toEqual([]);
      expect(queueRecoveryOwnsWake(db, sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, repo.getById(id))).toBe(true);
    }
    const alert = repo.list({ limit: 1000 }).find(row => row.tags?.includes("wake-prompt-refusal"));
    if (withRefusal) expect(alert).toBeDefined();
    const setObserved = (state: Parameters<typeof classifyPromptAfterRefusal>[0]) => { observed = state; };
    return { id, alert, tick, evaluate, observe, setObserved, wakes };
  }

  for (const kind of kinds) for (const mode of modes) it(`${kind}: ${mode}`, async () => {
    const f = await fixture(kind, mode !== "no-alert");
    const { qitemId, body, state, destinationSession, claimedAt, handedOffFrom } = must(repo.getById(f.id));
    if (mode === "manual-close-then-clear") {
      vi.setSystemTime(at(15));
      repo.update({ qitemId: must(f.alert).qitemId, actorSession: must(f.alert).destinationSession, state: "done", closureReason: "no-follow-on" });
    }
    f.observe(mode === "unknown" ? "unknown" : "clear", 20);
    for (const second of [20, 59, 60, 61, 120, 121, 180]) {
      await f.tick(second);
      await f.evaluate(second);
      const backstop = readWakeLadderBackstop(db, new Date(), sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), f.id, openSettingsStore());
      if (mode === "unknown" || mode === "manual-close-then-clear") {
        expect(backstop).toMatchObject({ mechanism: mode === "unknown" ? "queue-recovery:delegated" : "queue-recovery:resolved", dueAt: null });
        expect(queueRecoveryOwnsWake(db, sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, repo.getById(f.id))).toBe(true);
      } else if (kind === "claimed-normal") {
        expect(backstop).toBeNull();
        expect(queueRecoveryOwnsWake(db, sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, repo.getById(f.id))).toBe(false);
      } else if (second < 180) {
        expect(backstop).toMatchObject({ owner: seat, mechanism: "queue-wake-ladder:retry", intervalSeconds: 60,
          dueAt: at((Math.floor(second / 60) + 1) * 60).toISOString() });
      }
    }
    expect(repo.getById(f.id)).toMatchObject({ qitemId, body, state, destinationSession, claimedAt, handedOffFrom });
    if (mode === "newer-clear") {
      expect(repo.getById(must(f.alert).qitemId)?.state).toBe("done");
      expect(repo.listTransitions(must(f.alert).qitemId)).toContainEqual(expect.objectContaining({ actorSession: must(f.alert).sourceSession, transitionNote: retiredNote }));
      expect(repo.listTransitions(f.id).some(t => t.transitionNote?.includes("interactive prompt cleared"))).toBe(true);
    }
    if (mode === "unknown") expect(repo.getById(must(f.alert).qitemId)?.state).toBe("pending");
    if (mode === "unknown" || mode === "manual-close-then-clear") expect(f.wakes).toEqual([]);
    else expect(f.wakes).toEqual(kind === "claimed-normal"
      ? [{ via: "policy", qitemId, second: 20 }]
      : [60, 120, 180].map(second => ({ via: "ladder", qitemId, second })));
  });

  const overrideItemReads = (overrides: Partial<typeof repo.itemReads>): void => {
    const wrapped = Object.assign(Object.create(repo.itemReads) as typeof repo.itemReads, overrides);
    bindSqliteConnection(wrapped, db);
    Reflect.set(repo, "itemReads", wrapped);
  };

  it("uses injected damaged closed prompt facts and keeps the prompt-pass failure boundary", async () => {
    const f = await fixture("pending-failed");
    const read = vi.fn((query: { tags: readonly string[]; states?: readonly string[] }) => query.states ? [] : [{ qitemId: mintQitemId("injected-closed"), state: "done", tsCreated: { text: "bad", at: null } }]);
    overrideItemReads({ damagedTaggedItems: read });
    read.mockImplementation(() => { throw new Error("closed damaged lookup failed"); });
    const logs: string[] = [];
    const result = await runWakeLadderTick({ db, queueRepo: repo, clock: queueClock(at(19)), log: line => logs.push(line) });
    expect(result.outcome).not.toBe("failed");
    expect(logs.some(line => line.includes("prompt refusal pass failed") && line.includes("closed damaged lookup failed"))).toBe(true);
    read.mockImplementation(query => query.states ? [] : [{ qitemId: mintQitemId("injected-closed"), state: "done", tsCreated: { text: "bad", at: null } }]);
    f.observe("unknown", 20); await f.tick(20);
    expect(read).toHaveBeenCalled();
    expect(repo.getById(must(f.alert).qitemId)?.state).toBe("done");
  });

  it("uses injected damaged open prompt facts and keeps the prompt-pass failure boundary", async () => {
    await fixture("pending-failed");
    const read = vi.fn((query: { tags: readonly string[]; states?: readonly string[] }) => query.states ? [{ qitemId: mintQitemId("injected-open"), state: "pending", tsCreated: { text: "bad", at: null } }] : []);
    overrideItemReads({ damagedTaggedItems: read });
    const logs: string[] = [];
    const result = await runWakeLadderTick({ db, queueRepo: repo, clock: queueClock(at(20)), readPromptState: () => "unknown", log: line => logs.push(line) });
    expect(result.outcome).not.toBe("failed");
    expect(logs.some(line => line.includes("injected-open") && line.includes("tags")), logs.join("\n")).toBe(true);
    read.mockImplementation(query => { if (query.states) throw new Error("damaged lookup failed"); return []; });
    const errors: string[] = [];
    const after = await runWakeLadderTick({ db, queueRepo: repo, clock: queueClock(at(30)), log: line => errors.push(line) });
    expect(after.outcome).not.toBe("failed");
    expect(errors.some(line => line.includes("prompt refusal pass failed") && line.includes("damaged lookup failed"))).toBe(true);
  });

  it("routes prompt episode tag writes through the injected writer", async () => {
    const f = await fixture("pending-failed");
    const key = `${seat}|fixture#2`;
    for (const transitionNote of [`parked-owner wake reserved: ${key}; obligations ${f.id}`, `${REFUSED_PREFIX} ${key}; Refused: interactive prompt`]) {
      sqliteQueuePorts(db).transitions.append({ qitemId: f.id, state: "pending", actorSession: "watchdog@system", transitionNote });
    }
    const write = vi.fn(() => { throw new Error("prompt tag write failed"); });
    Reflect.set(repo, "itemWrites", { replaceWakeAggregateTags: write });
    const before = must(repo.getById(must(f.alert).qitemId)).tags;
    const logs: string[] = [];
    const result = await runWakeLadderTick({ db, queueRepo: repo, clock: queueClock(at(20)), readPromptState: () => "blocked", resolveOrchestrator: () => null, log: line => logs.push(line) });
    expect(result.outcome).not.toBe("failed");
    expect(repo.getById(must(f.alert).qitemId)?.tags).toEqual(before);
    expect(write).toHaveBeenCalled();
    expect(logs.some(line => line.includes("prompt refusal pass failed") && line.includes("prompt tag write failed"))).toBe(true);
  });

  it("uses injected prompt candidates and preserves the caught prompt-pass failure", async () => {
    const f = await fixture("pending-failed");
    const read = vi.fn(() => []);
    overrideItemReads({ promptRefusalCandidates: read });
    f.observe("unknown", 20); await f.tick(20);
    expect(repo.getById(must(f.alert).qitemId)?.state).toBe("done");
    expect(read).toHaveBeenCalled();
    read.mockImplementation(() => { throw new Error("candidate read failed"); });
    const logs: string[] = [];
    const result = await runWakeLadderTick({ db, queueRepo: repo, clock: queueClock(at(30)), log: line => logs.push(line) });
    expect(result.outcome).not.toBe("failed");
    expect(logs.some(line => line.includes("prompt refusal pass failed") && line.includes("candidate read failed"))).toBe(true);
  });

  it("uses injected closed-episode facts and preserves the caught prompt-pass failure", async () => {
    const f = await fixture("pending-failed");
    const read = vi.fn(() => true);
    overrideItemReads({ hasClosedPromptDisposition: read });
    f.observe("unknown", 20); await f.tick(20);
    expect(repo.getById(must(f.alert).qitemId)?.state).toBe("done");
    expect(read).toHaveBeenCalled();
    read.mockImplementation(() => { throw new Error("closed episode read failed"); });
    const logs: string[] = [];
    const result = await runWakeLadderTick({ db, queueRepo: repo, clock: queueClock(at(30)), log: line => logs.push(line) });
    expect(result.outcome).not.toBe("failed");
    expect(logs.some(line => line.includes("prompt refusal pass failed") && line.includes("closed episode read failed"))).toBe(true);
  });

  it("uses injected open prompt aggregate IDs and preserves the caught prompt-pass failure", async () => {
    const f = await fixture("pending-failed");
    const read = vi.fn(() => []);
    overrideItemReads({ openPromptAggregateIds: read });
    f.observe("clear", 20); await f.tick(20);
    expect(repo.getById(must(f.alert).qitemId)?.state).toBe("pending");
    expect(read).toHaveBeenCalledWith("wake-prompt-refusal");
    read.mockImplementation(() => { throw new Error("prompt aggregate read failed"); });
    const logs: string[] = [];
    const result = await runWakeLadderTick({ db, queueRepo: repo, clock: queueClock(at(30)), log: line => logs.push(line) });
    expect(result.outcome).not.toBe("failed");
    expect(logs.some(line => line.includes("prompt refusal pass failed") && line.includes("prompt aggregate read failed"))).toBe(true);
  });

  it.each([
    ["promptRefusalCandidates", "candidate read failed"],
    ["hasClosedPromptDisposition", "closed episode read failed"],
    ["openPromptAggregateIds", "prompt aggregate read failed"],
  ] as const)("still retries an independent failed baton when %s throws", async (method, message) => {
    await fixture("pending-failed");
    const otherSource = await repo.create({ sourceSession: "sender@fixture", destinationSession: "relay@fixture", body: "independent work", nudge: false });
    const independent = (await repo.handoff({ qitemId: otherSource.qitemId, fromSession: "relay@fixture", toSession: "other@fixture", nudge: false })).created;
    repo.recordNudgeAttempt(independent.qitemId, "failed:fixture");
    const read = vi.fn(() => { throw new Error(message); });
    overrideItemReads({ [method]: read });
    const logs: string[] = [];
    const retried: string[] = [];
    vi.setSystemTime(at(70));
    const result = await runWakeLadderTick({
      settings: openSettingsStore(),
      db,
      queueRepo: repo,
      clock: queueClock(at(70)),
      log: line => logs.push(line),
      attemptWake: (qitemId, target) => {
        retried.push(`${qitemId}->${target}`);
        return Promise.resolve("failed:fixture");
      },
    });
    expect(read).toHaveBeenCalled();
    expect(logs.some(line => line.includes("prompt refusal pass failed") && line.includes(message))).toBe(true);
    expect(result.outcome).toBe("actions");
    expect(result.actions).toContainEqual({ qitemId: independent.qitemId, action: "retry", target: "other@fixture" });
    expect(retried).toEqual([`${independent.qitemId}->other@fixture`]);
  });

  it("uses the injected retired-prompt answer across ownership, waiting and execution", async () => {
    const f = await fixture("pending-failed");
    const retired = vi.fn(() => false);
    overrideItemReads({ isRetiredPromptRecovery: retired });
    const verifiedRow = { ...must(repo.getById(f.id)), lastNudgeResult: "verified" };
    const noRecovery: typeof repo.itemReads = Object.assign(Object.create(repo.itemReads) as typeof repo.itemReads, { recoveryCandidatesOf: () => [] });
    bindSqliteConnection(noRecovery, db);
    expect(queueRecoveryOwnsWake(db, repo.transitionLog, noRecovery, verifiedRow)).toBe(false);
    expect(retired).not.toHaveBeenCalled();
    expect(queueRecoveryOwnsWake(db, repo.transitionLog, repo.itemReads, verifiedRow)).toBe(true);
    expect(readWakeLadderBackstop(db, new Date(), repo.transitionLog, repo.itemReads, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), f.id, openSettingsStore())?.mechanism).toBe("queue-recovery:delegated");
    expect(retired).not.toHaveBeenCalled(); // open recoveries need no retirement lookup
    vi.setSystemTime(at(15));
    repo.update({ qitemId: must(f.alert).qitemId, actorSession: must(f.alert).destinationSession, state: "done", closureReason: "no-follow-on" });
    expect(queueRecoveryOwnsWake(db, repo.transitionLog, repo.itemReads, verifiedRow)).toBe(true);
    expect(readWakeLadderBackstop(db, new Date(), repo.transitionLog, repo.itemReads, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), f.id, openSettingsStore())?.mechanism).toBe("queue-recovery:resolved");
    retired.mockReturnValue(true);
    expect(queueRecoveryOwnsWake(db, repo.transitionLog, repo.itemReads, verifiedRow)).toBe(false);
    expect(retired).toHaveBeenCalledWith(must(f.alert).qitemId, "wake-prompt-refusal", retiredNote);
    expect(readWakeLadderBackstop(db, new Date(), repo.transitionLog, repo.itemReads, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), f.id, openSettingsStore())?.mechanism).toBe("queue-wake-ladder:retry");
    retired.mockImplementation(() => { throw new Error("retirement lookup failed"); });
    expect(() => queueRecoveryOwnsWake(db, repo.transitionLog, repo.itemReads, verifiedRow)).toThrow("retirement lookup failed");
    expect(() => readWakeLadderBackstop(db, new Date(), repo.transitionLog, repo.itemReads, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), f.id, openSettingsStore())).toThrow("retirement lookup failed");
    const tickResult = await runWakeLadderTick({ settings: openSettingsStore(), db, queueRepo: repo, clock: queueClock(at(60)), log: () => { return; } });
    expect(tickResult).toMatchObject({ outcome: "failed", error: "retirement lookup failed" });
    retired.mockReturnValue(true);
    f.observe("clear", 20); await f.tick(120);
    expect(f.wakes).toContainEqual({ via: "ladder", qitemId: f.id, second: 120 });
  });

  it.each(["wrong-actor", "wrong-note", "missing-tag", "still-open"])("does not exempt a recovery with %s", async variant => {
    const f = await fixture("pending-failed");
    vi.setSystemTime(at(15));
    repo.update({ qitemId: must(f.alert).qitemId,
      actorSession: variant === "wrong-actor" ? "other@fixture" : must(f.alert).sourceSession,
      ...(variant === "still-open" ? {} : { state: "done" as const, closureReason: "no-follow-on" as const }),
      transitionNote: variant === "wrong-note" ? `${retiredNote} extra` : retiredNote });
    if (variant === "missing-tag") db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?")
      .run(JSON.stringify(must(must(f.alert).tags).filter(t => t !== "wake-prompt-refusal")), must(f.alert).qitemId);
    f.observe("unknown", 20);
    await f.tick(120);
    expect(f.wakes).toEqual([]);
    expect(queueRecoveryOwnsWake(db, sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, repo.getById(f.id))).toBe(true);
    expect(readWakeLadderBackstop(db, new Date(), sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), f.id, openSettingsStore())?.mechanism).toBe(variant === "still-open" ? "queue-recovery:delegated" : "queue-recovery:resolved");
  });

  // OF-117 (review-u06 unpinned guards): readWakeLadderBackstop reads the recovery disposition's tags at two places (the
  // prompt-alert test and the wake-escalation test). The disposition is found by SQL json_each, which also matches a tags
  // column that is valid JSON of the wrong shape (an object whose VALUES are the tags), so the reader meets it. It is display
  // only: the damaged list reads as "no tags", it never throws, and the original ladder's retry stays visible.
  describe("a disposition whose tags are not a list of strings is read as having no tags (display only), never a throw", () => {
    function damageAlertTags(f: Awaited<ReturnType<typeof fixture>>) {
      const asObject = Object.fromEntries(must(must(f.alert).tags).map((tag, index) => [`k${String(index)}`, tag]));
      db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(JSON.stringify(asObject), must(f.alert).qitemId);
    }

    it("prompt-alert guard: control, the intact disposition says the recovery owns the continuation", async () => {
      const f = await fixture("pending-failed");
      expect(readWakeLadderBackstop(db, new Date(), sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), f.id, openSettingsStore())?.mechanism).toBe("queue-recovery:delegated");
    });

    it("prompt-alert guard: damaged tags do not hide the alert tag by throwing; the ladder's own retry is shown", async () => {
      const f = await fixture("pending-failed");
      damageAlertTags(f);
      expect(() => readWakeLadderBackstop(db, new Date(), sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), f.id, openSettingsStore())).not.toThrow();
      expect(readWakeLadderBackstop(db, new Date(), sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), f.id, openSettingsStore())).toMatchObject({ owner: seat, mechanism: "queue-wake-ladder:retry", intervalSeconds: 60 });
    });

    it("wake-escalation guard: with the retries spent, damaged tags read as 'not escalated' and the recovery is shown as owning the wake", async () => {
      const f = await fixture("pending-failed");
      for (let n = 1; n <= 3; n++) sqliteQueuePorts(db).transitions.append({ qitemId: f.id, state: "pending", actorSession: "wake-ladder@system", transitionNote: `${LADDER_ATTEMPT_PREFIX} ${String(n)}/3 outcome=failed:fixture` });
      damageAlertTags(f);
      expect(() => readWakeLadderBackstop(db, new Date(), sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), f.id, openSettingsStore())).not.toThrow();
      expect(readWakeLadderBackstop(db, new Date(), sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), f.id, openSettingsStore())).toMatchObject({ mechanism: "queue-recovery:delegated", dueAt: null });
    });
  });

  it("keeps the original retry count and last-attempt cadence after clear", async () => {
    const f = await fixture("pending-failed");
    vi.setSystemTime(at(15));
    for (let n = 1; n <= 2; n++) sqliteQueuePorts(db).transitions.append({ qitemId: f.id, state: "pending", actorSession: "wake-ladder@system", transitionNote: `${LADDER_ATTEMPT_PREFIX} ${String(n)}/3 outcome=failed:fixture` });
    f.observe("clear", 20); await f.tick(20);
    expect(readWakeLadderBackstop(db, new Date(), sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), f.id, openSettingsStore())).toMatchObject({ mechanism: "queue-wake-ladder:retry", dueAt: at(75).toISOString() });
    await f.tick(74); expect(f.wakes).toEqual([]);
    await f.tick(75); await f.tick(135); await f.tick(195);
    expect(f.wakes).toEqual([{ via: "ladder", qitemId: f.id, second: 75 }]);
  });

  it("preserves the shared destination budget at its inclusive boundary", async () => {
    const f = await fixture("pending-failed");
    const sibling = await repo.create({ sourceSession: "sender@fixture", destinationSession: seat, body: "other work", nudge: false });
    vi.setSystemTime(at(15));
    for (let n = 1; n <= 3; n++) sqliteQueuePorts(db).transitions.append({ qitemId: sibling.qitemId, state: "pending", actorSession: "wake-ladder@system", transitionNote: `${LADDER_ATTEMPT_PREFIX} ${String(n)}/3 outcome=failed:fixture` });
    f.observe("clear", 20); await f.tick(20);
    expect(readWakeLadderBackstop(db, new Date(), sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), f.id, openSettingsStore())).toMatchObject({ mechanism: "queue-wake-ladder:retry", dueAt: at(75.001).toISOString() });
    await f.tick(75); expect(f.wakes).toEqual([]);
    await f.tick(75.001); expect(f.wakes).toEqual([{ via: "ladder", qitemId: f.id, second: 75.001 }]);
  });

  it("does not restart an exhausted original ladder after a clear observation", async () => {
    const f = await fixture("pending-failed");
    vi.setSystemTime(at(15));
    sqliteQueuePorts(db).transitions.append({ qitemId: f.id, state: "pending", actorSession: "wake-ladder@system", transitionNote: `${LADDER_EXHAUSTED_PREFIX} fixture` });
    f.observe("clear", 20);
    for (const second of [20, 60, 120, 180]) { await f.tick(second); await f.evaluate(second); }
    expect(f.wakes).toEqual([]);
    expect(readWakeLadderBackstop(db, new Date(), sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), f.id, openSettingsStore())?.mechanism).toContain("queue-wake-ladder:exhausted");
    expect(repo.listTransitions(f.id).filter(t => t.transitionNote?.startsWith(LADDER_EXHAUSTED_PREFIX))).toHaveLength(1);
  });

  // The daemon classifies the refused seat from the oracle's arbitrated state (src/index.ts
  // readPromptState). These drive a real SeatActivityService for a Claude seat, whose
  // needs-input rungs are all declared authoritative, after a refusal at second 0.
  describe("a prompt episode retires only on needs-input evidence observed after the refusal", () => {
    const node = "worker-node";
    async function episode(drive: (report: (e: Omit<ActivityEvidence, "seatNodeId" | "sessionName" | "seq">) => void) => void) {
      const f = await fixture("pending-failed");
      const svc = new SeatActivityService({ tmux: { readPaneLastActivity: () => Promise.resolve(null) }, defaultWindowSeconds: 3, clock: { now: () => c1InstantOf((() => new Date())()) } });
      svc.declareRungInventory({ seatNodeId: mintNodeId(node), sessionName: mintSessionName(seat) }, CLAUDE_ACTIVITY_RUNG_INVENTORY);
      let n = 0;
      vi.setSystemTime(at(20));
      drive((e) => { svc.reportEvidence({ seatNodeId: node, sessionName: seat, seq: ++n, ...e } as ActivityEvidence); });
      f.setObserved(svc.getSeatState(mintNodeId(node)));
      await f.tick(20);
      await f.tick(60);
      return f;
    }
    const hookClear = (second: number) => ({ rung: "lifecycle-hooks" as const, sourceId: "claude-code:hooks",
      observedAt: at(second).toISOString(), activity: "idle-at-prompt" as const, needsInput: { count: 0, reason: null } });

    it("a declared needs-input rung that never reported keeps the episode open", async () => {
      const f = await episode((report) => { report({ rung: "window-sampling", sourceId: "tmux:window-activity", observedAt: at(20).toISOString(), activity: "working" }); });
      expect(repo.getById(must(f.alert).qitemId)?.state).toBe("pending");
    });

    it("working/idle-only evidence (self-report busy) keeps the episode open", async () => {
      const f = await episode((report) => { report({ rung: "self-report", sourceId: "claude:pid-json", observedAt: at(20).toISOString(), activity: "working" }); });
      expect(repo.getById(must(f.alert).qitemId)?.state).toBe("pending");
    });

    it("an older explicit clear plus a newer busy/idle update keeps the episode open", async () => {
      const f = await episode((report) => {
        report(hookClear(-5));
        report({ rung: "self-report", sourceId: "claude:pid-json", observedAt: at(20).toISOString(), activity: "working" });
      });
      expect(repo.getById(must(f.alert).qitemId)?.state).toBe("pending");
    });

    it("an explicit clear observed after the refusal retires the episode", async () => {
      const f = await episode((report) => { report(hookClear(20)); });
      expect(repo.getById(must(f.alert).qitemId)?.state).toBe("done");
      expect(repo.listTransitions(must(f.alert).qitemId)).toContainEqual(expect.objectContaining({ actorSession: must(f.alert).sourceSession, transitionNote: retiredNote }));
    });
  });
});
