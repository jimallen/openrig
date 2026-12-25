import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { createDb } from "../src/db/connection.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readNodeSliceReadiness as readSliceReadiness } from "../src/adapters/node-proof-fs.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { sqliteQueuePorts, composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";

import { SqliteWatchdogJobs as WatchdogJobsRepository } from "../src/adapters/sqlite-watchdog-jobs.js";
import { SqliteWatchdogHistory as WatchdogHistoryLog } from "../src/adapters/sqlite-watchdog-history.js";
import { WatchdogPolicyEngine } from "../src/domain/watchdog-policy-engine.js";
import { SqliteWatchdogEvaluationUnitOfWork } from "../src/adapters/sqlite-watchdog-unit-of-work.js";
import { WatchdogScheduler } from "../src/domain/watchdog-scheduler.js";
import { runStuckSweep } from "../src/domain/queue/queue-stuck-sweep.js";
import { composeQueueRecoveryOwnsWake as queueRecoveryOwnsWake, composeRunWakeLadderTick as runWakeLadderTick } from "../src/adapters/sqlite-wake-ladder-composition.js";
import { makeParkedOwnerConsumerPolicy } from "../src/domain/policies/parked-owner-consumer.js";
import { recoveryTag } from "../src/domain/queue/queue-recovery.js";
import { openSettingsStore } from "../src/adapters/node-settings-file.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { must } from "./helpers/must.js";

describe("quiet waits and bounded recovery on existing domain seams", () => {
  let db: Database.Database, bus: EventBus, queue: ComposedQueueRepository, jobs: WatchdogJobsRepository;
  let scheduler: WatchdogScheduler, stop: () => void;
  let sends: { target: string; message: string; cause: string }[];
  let worker: "working" | "idle-at-prompt" | "unknown", owner: "working" | "unknown", failed: boolean;
  const now = () => Date.now();
  const advance = (seconds: number) => vi.setSystemTime(now() + seconds * 1000);
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime("2026-09-08T00:00:00Z");
    vi.stubEnv("OPENRIG_QUEUE_PICKUP_STALL_THRESHOLD_MINUTES", "3");
    db = createDb(); migrate(db, ALL_MIGRATIONS);
    db.prepare("INSERT INTO rigs (id,name) VALUES ('r','rig')").run();
    sends = []; worker = "working"; owner = "working"; failed = false;
    bus = new EventBus(new SqliteRigEventLog(db));
    queue = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, settings: openSettingsStore(), validateRig: () => true, transport: { send: (target, message) => {
      sends.push({ target, message, cause: "queue" }); return Promise.resolve({ ok: true, verified: true });
    } } });
    queue.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
    queue.attachActivityReader(session => ({ activity: session === "worker@rig" ? worker : owner, needsInput: { count: 0, reason: null }, decidedBy: "lifecycle-hooks" }));
    jobs = new WatchdogJobsRepository(db, systemClock); queue.attachWatchdogJobsRepository(jobs);
    stop = queue.startWaitReminders();
    const historyLog = new WatchdogHistoryLog(db);
    scheduler = new WatchdogScheduler({ clock: clockFrom(() => new Date()), jobsRepo: jobs, beforeTick: () => { queue.reconcileWaitReminders(); }, policyEngine: new WatchdogPolicyEngine({ clock: clockFrom(() => new Date()),
      jobsRepo: jobs, historyLog, evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo: jobs, historyLog, eventBus: bus }),
      resolveQueueWait: input => queue.evaluateWaitReminder(input),
      onWakeAttempt: ({ jobId, deliveryStatus }) => { queue.recordWatchdogWakeAttempt(jobId, deliveryStatus); },
      deliver: ({ targetSession: target, message }, source) => {
        sends.push({ target, message, cause: source.policy }); return Promise.resolve({ status: failed ? "failed" : "ok" });
      },
    }) });
  });
  afterEach(() => { stop(); db.close(); vi.useRealTimers(); vi.unstubAllEnvs(); });
  async function waiting() {
    const blocker = await queue.create({ sourceSession: "owner@rig", destinationSession: "worker@rig", body: "Produce the result", nudge: false });
    queue.claim({ qitemId: blocker.qitemId, destinationSession: "worker@rig" });
    const waiter = await queue.create({ sourceSession: "owner@rig", destinationSession: "owner@rig", body: "Complete instructions\n" + "Evidence 😀\n".repeat(1000), nudge: false });
    queue.update({ qitemId: waiter.qitemId, actorSession: "owner@rig", state: "blocked", blockedOn: blocker.qitemId, wakeAfterSeconds: 300, wakeMaxSeconds: 2400, wakeMessage: waiter.body });
    return { blocker: blocker.qitemId, waiter: waiter.qitemId, job: must(queue.getParkWakeStatus(waiter.qitemId)).ref };
  }
  const sweep = () => runStuckSweep({ settings: openSettingsStore(), hostRegistryPath: testHostRegistryPath, loopYield: nodeLoopYield, credentialFiles: NO_CREDENTIAL_FILES, queueRepo: queue, clock: queueClock(new Date()), unclaimedAgeMinutes: 60, resolveOrchestrator: () => "orch@rig", isRegisteredHost: () => false });

  it("keeps working-owner waits quiet, wakes once for change, and repairs a missed event on the next tick", async () => {
    const { blocker, waiter, job } = await waiting();
    const original = queue["getByIdOrThrow"](waiter).body;
    for (const seconds of [300, 600, 1200]) { advance(seconds); await scheduler.runTickNow(); await sweep(); }
    expect(sends).toEqual([]);
    expect(jobs.getByIdOrThrow(job).intervalSeconds).toBe(2400);
    advance(1); queue.update({ qitemId: blocker, actorSession: "worker@rig", transitionNote: "Result evidence changed" });
    await scheduler.runTickNow(); expect(sends).toHaveLength(1);
    expect(must(sends[0]).message).toContain(`rig queue show ${waiter} --full`);
    expect(Buffer.byteLength(must(sends[0]).message)).toBeLessThan(1024);
    expect(queue["getByIdOrThrow"](waiter).body).toBe(original);
    const change = must(queue.waitingView(waiter)).lastMeaningfulChange;
    advance(1); queue.update({ qitemId: blocker, actorSession: "watchdog@system", transitionNote: "parked-owner wake reserved: fixture" });
    await scheduler.runTickNow(); expect(sends).toHaveLength(1);
    expect(must(queue.waitingView(waiter)).lastMeaningfulChange).toEqual(change);
    stop(); advance(1); queue.update({ qitemId: blocker, actorSession: "worker@rig", transitionNote: "Distinct later evidence" });
    await scheduler.runTickNow(); expect(sends).toHaveLength(2);
    stop = queue.startWaitReminders(); await scheduler.runTickNow(); expect(sends).toHaveLength(2);
    advance(2400); await scheduler.runTickNow(); expect(sends).toHaveLength(2);
  });

  it("keeps a changed wait job with a historical wake, and terminates it when unattached", async () => {
    const { waiter, job } = await waiting();
    stop();
    db.prepare("INSERT INTO queue_transition_wakes (transition_id, qitem_id, phase, wake_kind, wake_ref) SELECT COALESCE(MAX(transition_id), 0) + 1, ?, 'fired', 'watchdog', ? FROM queue_transition_wakes").run(waiter, job);
    db.prepare("UPDATE queue_items SET blocked_on = ? WHERE qitem_id = ?").run("different", waiter);
    queue.reconcileWaitReminders();
    expect(jobs.getByIdOrThrow(job).state).toBe("active");
    db.prepare("DELETE FROM queue_transition_wakes WHERE wake_kind = 'watchdog' AND wake_ref = ?").run(job);
    queue.reconcileWaitReminders();
    expect(jobs.getByIdOrThrow(job).state).toBe("terminal");
  });

  it("a failed notice escalates once within pickup grace plus sweep, remains unknown, and does not reset on reminders", async () => {
    vi.stubEnv("OPENRIG_QUEUE_STUCK_SWEEP_INTERVAL_SECONDS", "77");
    const { blocker, waiter } = await waiting(); owner = "unknown"; worker = "unknown"; failed = true;
    advance(300); await scheduler.runTickNow(); expect(sends).toHaveLength(1);
    expect(must(queue.waitingView(waiter)).liveness.confidence).toBe("unknown");
    expect(must(queue.waitingView(waiter)).nextBackstop.intervalSeconds).toBe(77);
    advance(301); await scheduler.runTickNow(); await sweep();
    const notices = queue.list({ tag: recoveryTag(waiter), limit: 100 });
    expect(notices).toHaveLength(1); expect(must(notices[0]).destinationSession).toBe("orch@rig");
    expect(must(notices[0]).body).toContain("delivery=failed");
    const count = sends.length, transitions = queue.listTransitions(must(notices[0]).qitemId).length;
    advance(2400); await scheduler.runTickNow(); await sweep();
    expect(sends).toHaveLength(count);
    expect(queue.listTransitions(must(notices[0]).qitemId)).toHaveLength(transitions);
    // A real response, not an observer refresh, clears the diagnostic.
    advance(1); queue.update({ qitemId: waiter, actorSession: "owner@rig", transitionNote: `Inspected ${blocker}; continuing the recorded wait` });
    await sweep(); expect(queue["getByIdOrThrow"](must(notices[0]).qitemId).state).toBe("done");
  });

  it("does not treat one old progress note or delivery machinery as permanent pickup", async () => {
    const { blocker } = await waiting();
    advance(1); queue.update({ qitemId: blocker, actorSession: "worker@rig", transitionNote: "Initial progress" });
    worker = "idle-at-prompt";
    // Healthy review-length pause (4 min) stays working once post-claim progress exists.
    advance(240);
    expect(queue["getByIdOrThrow"](blocker).pickup?.state).toBe("working");
    // Past the post-progress silence grace (30 min), a bookkeeping transition still cannot keep the row working.
    advance(27 * 60);
    queue.update({ qitemId: blocker, actorSession: "wake-ladder@system", transitionNote: "wake-attempt: 1/3" });
    expect(queue["getByIdOrThrow"](blocker).pickup?.state).toBe("stalled-after-claim");
    expect(queue["getByIdOrThrow"](blocker).pickup?.evidence).toContain("queue age does not prove idle");
  });

  it("onward handoff follows exact custody; a returned result coalesces arrival and resume with both receipts", async () => {
    const { blocker, waiter, job } = await waiting();
    const onward = await queue.handoff({ qitemId: blocker, fromSession: "worker@rig", toSession: "other@rig", body: "Continue producing result", nudge: true });
    await new Promise<void>(r => setImmediate(r));
    expect(queue["getByIdOrThrow"](waiter)).toMatchObject({ state: "blocked", blockedOn: onward.created.qitemId });
    expect(must(queue.getParkWakeStatus(waiter)).ref).toBe(job);
    const before = sends.length;
    const returned = await queue.handoff({ qitemId: onward.created.qitemId, fromSession: "other@rig", toSession: "owner@rig", body: "The result", nudge: true });
    await new Promise<void>(r => setImmediate(r));
    expect(sends).toHaveLength(before + 1);
    expect(must(sends.at(-1)).message).toContain(returned.created.qitemId);
    expect(must(sends.at(-1)).message).toContain(waiter);
    expect(queue["getByIdOrThrow"](waiter).state).toBe("pending");
    expect(queue["getByIdOrThrow"](returned.created.qitemId).state).toBe("pending");
    expect(jobs.getByIdOrThrow(job).state).toBe("terminal");
    expect(queue["getByIdOrThrow"](waiter).lastNudgeResult).toBe("verified");
    expect(queue["getByIdOrThrow"](returned.created.qitemId).lastNudgeResult).toBe("verified");
    await Promise.all([queue.drainPendingWakeIntents(), queue.drainPendingWakeIntents()]);
    expect(sends).toHaveLength(before + 1);
  });

  it("an unnamed timed wait stays armed and unknown instead of silently terminating", async () => {
    owner = "unknown";
    const waiter = await queue.create({ sourceSession: "owner@rig", destinationSession: "owner@rig", body: "Wait for the authored backstop", nudge: false });
    queue.update({ qitemId: waiter.qitemId, actorSession: "owner@rig", state: "blocked", wakeAfterSeconds: 300, wakeMaxSeconds: 2400 });
    const job = must(queue.getParkWakeStatus(waiter.qitemId)).ref;
    advance(300); await scheduler.runTickNow();
    expect(jobs.getByIdOrThrow(job).state).toBe("active");
    expect(sends).toHaveLength(1);
    advance(600); await scheduler.runTickNow(); expect(sends).toHaveLength(1);
  });

  it("a failed handoff has one retry owner while an independent parked obligation still wakes", async () => {
    const source = await queue.create({ sourceSession: "owner@rig", destinationSession: "owner@rig", body: "Next work", nudge: false });
    const handoff = await queue.handoff({ qitemId: source.qitemId, fromSession: "owner@rig", toSession: "worker@rig", body: "Assigned work", nudge: false });
    queue.recordNudgeAttempt(handoff.created.qitemId, "failed: synthetic unavailable");
    const independently = await queue.create({ sourceSession: "owner@rig", destinationSession: "worker@rig", body: "Different decision", nudge: false });
    const policy = makeParkedOwnerConsumerPolicy({
      diagnoseRig: () => ({ seats: [{ sessionName: mintSessionName("worker@rig"), parked: true, activity: { value: "idle-at-prompt", needsInput: { count: 0, reason: null } }, obligations: { items: queue.list({ destinationSession: "worker@rig" }).map(r => ({ qitemId: r.qitemId, state: r.state, summary: r.summary })), held: [] } }] }),
      history: { listForJob: () => [], countForJob: () => 0 },
      rows: { listTransitions: id => queue.listTransitions(id).map((t) => ({ ...t, ts: t.tsText })), appendNote: () => ({ ok: true }), recordNudgeResult: (id, result) => { queue.recordNudgeAttempt(id, result); }, listOpenIds: () => [handoff.created.qitemId, independently.qitemId], recoveryOwnsWake: id => queueRecoveryOwnsWake(db, queue.transitionLog, sqliteQueuePorts(db).items, queue.getById(id)) },
    });
    const job = jobs.register({ policy: policy.name, specYaml: "{}", targetSession: "parked-owner-consumer@rig", intervalSeconds: 120, registeredBySession: "daemon@kernel" });
    const result = await policy.evaluate({ ...job, intervalSeconds: must(job.intervalSeconds), target: { session: job.targetSession }, context: {}, occupantGeneration: null, currentGenerationTranscriptPending: false, requiredReceiptSatisfied: false, requiredReceiptDeferred: false });
    expect(result.action).toBe("send");
    if (result.action === "send") { expect(result.message).toContain(independently.qitemId); expect(result.message).not.toContain(handoff.created.qitemId); }
    const attempts: string[] = [];
    advance(300);
    await runWakeLadderTick({ settings: openSettingsStore(), db, queueRepo: queue, clock: queueClock(new Date()), attemptWake: id => { attempts.push(id); return Promise.resolve("failed: synthetic unavailable"); }, resolveOrchestrator: () => "orch@rig" });
    expect(attempts).toEqual([handoff.created.qitemId]);
  });

  it("different approvals with identical bytes remain two obligations and two deliveries", async () => {
    for (let i = 0; i < 2; i++) await queue.create({ sourceSession: "owner@rig", destinationSession: "worker@rig", body: "Approved", nudge: true });
    expect(queue.list({ destinationSession: "worker@rig", limit: 100 })).toHaveLength(2);
    expect(sends).toHaveLength(2);
  });

  it("restart drains only current pending intents and retains superseded history without claiming delivery", async () => {
    const offline = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, settings: openSettingsStore(), validateRig: () => true });
    offline.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
    const source = await offline.create({ sourceSession: "owner@rig", destinationSession: "worker@rig", body: "Old assignment", nudge: false });
    const returned = await offline.handoff({ qitemId: source.qitemId, fromSession: "worker@rig", toSession: "owner@rig", body: "Result", nudge: true });
    const replacement = await offline.handoff({ qitemId: returned.created.qitemId, fromSession: "owner@rig", toSession: "other@rig", body: "Current assignment", nudge: true });
    queue.reconcileAbandonedWakeIntents();
    await queue.drainPendingWakeIntents();
    expect(sends).toHaveLength(1);
    expect(must(sends[0]).message).toContain(replacement.created.qitemId);
    expect(must(sends[0]).target).toBe("other@rig");
    const obsolete = must(new OutboxHandler(db).getById(`wake-intent-${returned.created.qitemId}`));
    expect(obsolete.deliveryState).toBe("failed");
    expect(obsolete.tags).toContain("queue:wake-superseded");
    expect([obsolete.deliveryPath, obsolete.ackEvidence]).toEqual(["none", "superseded"]); // native comms step 1: nothing was sent
    expect(obsolete.deliveredAt).toBeNull();
    expect(queue["getByIdOrThrow"](returned.created.qitemId).lastNudgeAttempt).toBeNull();
  });

  it("consumes S01 attention revisions through the canonical reader, including a missed proof event", async () => {
    const root = mkdtempSync(join(tmpdir(), "s04-proof-"));
    try {
      const scope = join(root, "missions/trial/slices/one"); mkdirSync(scope, { recursive: true });
      writeFileSync(join(root, "project.yaml"), "kind: project\nproofPolicy:\n  judges: [worker@rig]\n");
      const spec = join(scope, "SPEC.md"); writeFileSync(spec, "## Proof contract\n- [ ] Observe the result.\n");
      const { blocker, waiter, job } = await waiting();
      const evidence = { attention: readSliceReadiness(scope).attention };
      const park = { qitemId: waiter, actorSession: "owner@rig", state: "blocked" as const, blockedOn: blocker, wakeAfterSeconds: 300, wakeMaxSeconds: 2400, wakeProgressEvidence: evidence };
      queue.update(park); advance(300); await scheduler.runTickNow(); expect(sends).toHaveLength(0);
      const schedule = jobs.getByIdOrThrow(job);
      queue.update(park); expect(jobs.getByIdOrThrow(job)).toEqual(schedule);
      writeFileSync(spec, "## Proof contract\n- [ ] Observe the corrected result.\n");
      bus.emit({ type: "proof.sources_changed", scope, revision: "event-is-only-an-invalidation" });
      await scheduler.runTickNow(); expect(sends).toHaveLength(1);
      bus.emit({ type: "proof.sources_changed", scope, revision: "reordered-or-duplicate" });
      await scheduler.runTickNow(); expect(sends).toHaveLength(1);
      stop(); writeFileSync(spec, "## Proof contract\n- [ ] Observe the final changed result.\n");
      advance(must(jobs.getByIdOrThrow(job).intervalSeconds)); await scheduler.runTickNow();
      expect(sends).toHaveLength(2);
      const specDoc = JSON.parse(jobs.getByIdOrThrow(job).specYaml) as { context: { queue_wait: { attentionRevision: string } } };
      expect(specDoc.context.queue_wait.attentionRevision).toBe(readSliceReadiness(scope).revision);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
