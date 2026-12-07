// workspaces-k5id — Pump and watchdog hygiene (Jim's 2026-12-07 ruling: "Return at once"):
// 1. Messages to a seat removed from a live rig (rig remove / rig shrink) end undeliverable immediately on the next
//    pump pass (both open and guard-held rows, including pre-existing stuck rows) and return to sender with reason
//    "seat <seat> was removed from rig <rig>"; stopped seats (node still present) keep waiting; replaced seats keep
//    target_replaced.
// 2. Stopped, empty, and archived rigs are never polled by parked-owner-consumer: pre-existing active jobs for stopped
//    or archived rigs are terminated on boot and on lifecycle stop, running rigs stay armed, restarting a stopped rig
//    re-arms it, and explicit operator opt-outs (state='stopped') are preserved.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createDaemon } from "../src/startup.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeRigLifecycleService } from "../src/adapters/sqlite-lifecycle-b-composition.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SqliteRigDirectory } from "../src/adapters/sqlite-rig-directory.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { MessagePump } from "../src/domain/seat-messaging/message-pump.js";
import { FarSeatDirectory } from "../src/domain/seat-messaging/far-daemon.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
import { messageId, type GateLookup, type LastHop, type LastHopResult, type SeatGate, type SeatMessage } from "../src/domain/seat-messaging/ports.js";
import type { HeldMessages, SenderReturn } from "../src/domain/seat-messaging/pump-ports.js";
import { makeRigAnchor, PARKED_OWNER_POLICY_NAME } from "../src/domain/policies/parked-owner-consumer.js";
import { PARKED_OWNER_INTERVAL_SECONDS, PARKED_OWNER_STOPPED_REASON, reconcileParkedOwnerJobs } from "../src/domain/policies/parked-owner-lifecycle.js";
import type { PolicyJob } from "../src/domain/policies/types.js";
import type { WatchdogJobs } from "../src/domain/watchdog-jobs.js";
import type { WatchdogJob } from "../src/domain/watchdog-jobs-repository.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";

const T0 = 9_000_000;
const SEAT = "build-impl5@openrig";

class NeverSeenGate implements SeatGate {
  readonly version = 3;
  lookup(): Promise<GateLookup> {
    return Promise.resolve({ kind: "not_seen" });
  }
}

class RecordingHop implements LastHop {
  readonly calls: SeatMessage[] = [];
  attempt(message: SeatMessage): Promise<LastHopResult> {
    this.calls.push(message);
    return Promise.resolve({ kind: "paused", reason: "seat_stopped" });
  }
}

describe("workspaces-k5id Claim 1 — messages to removed seats end undeliverable immediately", () => {
  let db: Database.Database;
  let composedRigRepo: ReturnType<typeof composeRigRepository>;
  let registry: SessionRegistry;
  let store: MessageStore;
  let liveRigId: string;
  let nodeId: string;
  let firstGen: string;
  let hop: RecordingHop;
  let returned: Array<{ id: string; sender: string; reason: string; evidence?: string }>;
  let now: number;

  const row = (id: string) => db.prepare("SELECT * FROM outbox_entries WHERE outbox_id = ?").get(id) as Record<string, unknown>;
  const senders: SenderReturn = {
    returnToSender: (m, reason, evidence) => {
      returned.push({ id: m.id, sender: m.sender, reason, evidence });
      return Promise.resolve({ kind: "returned", qitemId: mintQitemId(`ret-${m.id}`) });
    },
  };
  const held: HeldMessages = { status: () => "held" };
  const directory = () => new FarSeatDirectory(new DbSeatDirectory(db, new SqliteSessionRecords(db)));
  const pumpWith = (hasGate: boolean) => new MessagePump({
    store,
    directory: directory(),
    held,
    senders,
    clock: () => now,
    log: () => undefined,
    ports: { gateFor: () => (hasGate ? new NeverSeenGate() : null), hopFor: () => (hasGate ? hop : null) },
  });
  const accept = (id: string, seat = SEAT) => store.accept(
    { id: messageId(id), seat, sender: "exec-cos@openrig", body: `body of ${id}` },
    targetNodeAtAdmission(directory(), seat),
  );
  const lifecycle = () => {
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    return composeRigLifecycleService(composedRigRepo, {
      sessionRecords: new SqliteSessionRecords(db),
      host: fixedHostEnvironment(),
      db,
      rigRecords: new SqliteRigRecords(db, composedRigRepo),
      rigDirectory: new SqliteRigDirectory(db),
      discoveryRepo: new SqliteDiscoveryRepository(db),
      eventBus,
      queueRepo: new QueueRepository(eventBus, sqliteQueuePorts(db), { validateRig: () => true }),
    });
  };

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    composedRigRepo = composeRigRepository(db);
    registry = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = composedRigRepo.repository.createRig("openrig");
    liveRigId = rig.id;
    const node = composedRigRepo.repository.addNode(rig.id, mintLogicalId("build.impl5"), { runtime: "pi" });
    nodeId = node.id;
    registry.registerSession(node.id, mintSessionName(SEAT));
    registry.updateBinding(node.id, { attachmentType: "hc", tmuxSession: SEAT });
    firstGen = registry.mintOccupantTenure(node.id, "initial", "native-A").generationUuid;
    store = new MessageStore(db);
    hop = new RecordingHop();
    returned = [];
    now = T0;
  });

  afterEach(() => db.close());

  it.each([true, false])("ends an open message undeliverable at once when rig remove deletes the seat (gate: %s)", async (hasGate) => {
    accept("stuck-1");
    expect((await lifecycle().removeNode(mintRigId(liveRigId), "build.impl5")).ok).toBe(true);
    expect(new DbSeatDirectory(db, new SqliteSessionRecords(db)).fate(SEAT)).toMatchObject({
      kind: "gone",
      reason: `seat ${SEAT} was removed from rig openrig`,
    });
    await pumpWith(hasGate).tick();
    expect(hop.calls).toEqual([]);
    expect(returned).toEqual([{
      id: "stuck-1",
      sender: "exec-cos@openrig",
      reason: `seat ${SEAT} was removed from rig openrig`,
      evidence: "seat_gone",
    }]);
    expect(row("stuck-1")).toMatchObject({
      message_state: "undeliverable",
      ack_evidence: "seat_gone",
      ack_detail: "ret-stuck-1",
      message_closed_reason: `seat ${SEAT} was removed from rig openrig`,
    });
  });

  it("ends a guard-held message undeliverable at once on the next pump pass after rig remove", async () => {
    new OutboxHandler(db).retain(
      { outboxId: "held-1", senderSession: "exec-cos@openrig", destinationSession: SEAT, body: "held body" },
      { nodeId: mintNodeId(nodeId), session: SEAT, occupant: firstGen, pane: null },
    );
    expect((await lifecycle().removeNode(mintRigId(liveRigId), "build.impl5")).ok).toBe(true);
    await pumpWith(false).tick();
    expect(returned).toEqual([{
      id: "held-1",
      sender: "exec-cos@openrig",
      reason: `seat ${SEAT} was removed from rig openrig`,
      evidence: "seat_gone",
    }]);
    expect(row("held-1")).toMatchObject({
      message_state: "undeliverable",
      ack_evidence: "seat_gone",
      ack_detail: "ret-held-1",
      message_closed_reason: `seat ${SEAT} was removed from rig openrig`,
    });
  });

  it("ends open and held messages undeliverable at once when rig shrink removes a pod", async () => {
    const pod = new SqlitePodRepository(db).createPod(mintRigId(liveRigId), "surge", "Surge");
    const extra = composedRigRepo.repository.addNode(mintRigId(liveRigId), mintLogicalId("build.ux"), { runtime: "claude-code", podId: pod.id });
    registry.registerSession(extra.id, mintSessionName("build-ux@openrig"));
    registry.updateBinding(extra.id, { attachmentType: "hc", tmuxSession: "build-ux@openrig" });
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, 'node.launched', ?)")
      .run(liveRigId, extra.id, JSON.stringify({ type: "node.launched", rigId: liveRigId, nodeId: extra.id, logicalId: "build.ux", sessionName: "build-ux@openrig" }));
    accept("shrink-open", "build-ux@openrig");
    new OutboxHandler(db).retain(
      { outboxId: "shrink-held", senderSession: "exec-cos@openrig", destinationSession: "build-ux@openrig", body: "held" },
      { nodeId: extra.id, session: "build-ux@openrig", occupant: null, pane: null },
    );
    expect((await lifecycle().shrinkPod(mintRigId(liveRigId), pod.id)).ok).toBe(true);
    await pumpWith(false).tick();
    expect(returned.map((r) => [r.id, r.reason, r.evidence]).sort()).toEqual([
      ["shrink-held", "seat build-ux@openrig was removed from rig openrig", "seat_gone"],
      ["shrink-open", "seat build-ux@openrig was removed from rig openrig", "seat_gone"],
    ]);
    expect(row("shrink-open")).toMatchObject({ message_state: "undeliverable", ack_evidence: "seat_gone" });
    expect(row("shrink-held")).toMatchObject({ message_state: "undeliverable", ack_evidence: "seat_gone" });
  });

  it("ends a lifecycle-class message undeliverable with the removed-seat reason (not generic occupant-ended)", async () => {
    store.accept(
      { id: messageId("nudge-1"), seat: SEAT, sender: "exec-cos@openrig", body: "wake", occupantGeneration: firstGen, messageClass: "lifecycle" },
      targetNodeAtAdmission(directory(), SEAT),
    );
    expect((await lifecycle().removeNode(mintRigId(liveRigId), "build.impl5")).ok).toBe(true);
    await pumpWith(true).tick();
    expect(returned).toEqual([{
      id: "nudge-1",
      sender: "exec-cos@openrig",
      reason: `seat ${SEAT} was removed from rig openrig`,
      evidence: "seat_gone",
    }]);
    expect(row("nudge-1")).toMatchObject({ message_state: "undeliverable", ack_evidence: "seat_gone", message_closed_reason: `seat ${SEAT} was removed from rig openrig` });
  });

  it("negative control: a stopped seat whose node still exists keeps waiting (never returned as removed)", async () => {
    accept("stopped-seat-msg");
    db.prepare("UPDATE sessions SET status = 'exited', intentionally_stopped = 1 WHERE node_id = ?").run(nodeId);
    expect(new DbSeatDirectory(db, new SqliteSessionRecords(db)).fate(SEAT).kind).toBe("live");
    await pumpWith(true).tick();
    expect(returned).toEqual([]);
    expect(row("stopped-seat-msg").message_state).not.toBe("undeliverable");
  });

  it("negative control: when a seat is replaced by a new node, target_replaced is preserved", async () => {
    accept("replaced-msg");
    expect((await lifecycle().removeNode(mintRigId(liveRigId), "build.impl5")).ok).toBe(true);
    const replacement = composedRigRepo.repository.addNode(mintRigId(liveRigId), mintLogicalId("build.impl5"), { runtime: "pi" });
    registry.registerSession(replacement.id, mintSessionName(SEAT));
    registry.updateBinding(replacement.id, { attachmentType: "hc", tmuxSession: SEAT });
    await pumpWith(true).tick();
    expect(hop.calls).toEqual([]);
    expect(returned).toEqual([expect.objectContaining({ id: "replaced-msg", evidence: "target_replaced" })]);
    expect(row("replaced-msg")).toMatchObject({ message_state: "undeliverable", ack_evidence: "target_replaced" });
  });
});

describe("workspaces-k5id Claim 2 — stopped and archived rigs are not polled by parked-owner-consumer", () => {
  let scratch: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "k5id-watchdog-"));
    for (const k of ["OPENRIG_HOME", "OPENRIG_DB", "OPENRIG_URL", "OPENRIG_PORT", "OPENRIG_NO_KERNEL"]) {
      savedEnv[k] = process.env[k];
    }
    process.env.OPENRIG_HOME = path.join(scratch, "home");
    process.env.OPENRIG_DB = path.join(scratch, "daemon.sqlite");
    delete process.env.OPENRIG_URL;
    delete process.env.OPENRIG_PORT;
    process.env.OPENRIG_NO_KERNEL = "1";
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  it("terminates pre-existing active jobs for stopped and archived rigs on boot, skips polling them, and re-arms on restart while honoring operator opt-out", async () => {
    const dbPath = process.env.OPENRIG_DB!;
    // Seed a database BEFORE daemon boot, mirroring a host with running, stopped, archived, empty, and opt-out rigs.
    const seed = createDb(dbPath);
    migrate(seed, ALL_MIGRATIONS);
    seed.exec(`
      INSERT INTO rigs (id, name, archived_at) VALUES
        ('r-live', 'active-rig', NULL),
        ('r-stop', 'pda-qual', NULL),
        ('r-arch', 'old-rig', '2026-11-01 00:00:00'),
        ('r-empty', 'empty-rig', NULL),
        ('r-optout', 'optout-rig', NULL);
      INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES
        ('n-live', 'r-live', 'dev.a', 'pi'),
        ('n-stop', 'r-stop', 'dev.a', 'pi'),
        ('n-arch', 'r-arch', 'dev.a', 'pi'),
        ('n-optout', 'r-optout', 'dev.a', 'pi');
      INSERT INTO sessions (id, node_id, session_name, status) VALUES
        ('s-live', 'n-live', 'dev-a@active-rig', 'running'),
        ('s-stop', 'n-stop', 'dev-a@pda-qual', 'exited'),
        ('s-arch', 'n-arch', 'dev-a@old-rig', 'running'),
        ('s-optout', 'n-optout', 'dev-a@optout-rig', 'running');
      INSERT INTO watchdog_jobs (job_id, policy, spec_yaml, target_session, interval_seconds, state, registered_by_session, registered_at, terminal_reason) VALUES
        ('job-stop-stale', '${PARKED_OWNER_POLICY_NAME}', 'policy: ${PARKED_OWNER_POLICY_NAME}', '${makeRigAnchor("pda-qual")}', 120, 'active', 'daemon@kernel', '2026-12-01T00:00:00.000Z', NULL),
        ('job-arch-stale', '${PARKED_OWNER_POLICY_NAME}', 'policy: ${PARKED_OWNER_POLICY_NAME}', '${makeRigAnchor("old-rig")}', 120, 'active', 'daemon@kernel', '2026-12-01T00:00:00.000Z', NULL),
        ('job-optout', '${PARKED_OWNER_POLICY_NAME}', 'policy: ${PARKED_OWNER_POLICY_NAME}', '${makeRigAnchor("optout-rig")}', 120, 'stopped', 'daemon@kernel', '2026-12-01T00:00:00.000Z', 'operator_stopped');
    `);
    seed.close();

    const daemon = await createDaemon({ tmuxExec: () => Promise.resolve(""), dbPath });
    try {
      const activeAnchors = () => daemon.deps.watchdogJobsRepo!
        .listActive()
        .filter((j) => j.policy === PARKED_OWNER_POLICY_NAME)
        .map((j) => j.targetSession)
        .sort();

      // At boot: ONLY active-rig is armed. Stopped, archived, empty, and operator-opted-out rigs have no active job.
      expect(activeAnchors()).toEqual([makeRigAnchor("active-rig")]);
      expect(daemon.deps.watchdogJobsRepo!.getById("job-stop-stale")).toMatchObject({ state: "terminal", terminalReason: "rig_stopped" });
      expect(daemon.deps.watchdogJobsRepo!.getById("job-arch-stale")).toMatchObject({ state: "terminal", terminalReason: "rig_stopped" });
      expect(daemon.deps.watchdogJobsRepo!.getById("job-optout")).toMatchObject({ state: "stopped", terminalReason: "operator_stopped" });

      // Scheduler tick polls ONLY active-rig; stopped/archived jobs never get last_evaluation_at stamped.
      await daemon.deps.watchdogScheduler!.runTickNow();
      expect(daemon.deps.watchdogJobsRepo!.getById("job-stop-stale")?.lastEvaluationAt).toBeNull();
      expect(daemon.deps.watchdogJobsRepo!.getById("job-arch-stale")?.lastEvaluationAt).toBeNull();
      const liveJob = daemon.deps.watchdogJobsRepo!.listActive().find((j) => j.targetSession === makeRigAnchor("active-rig"));
      expect(liveJob?.lastEvaluationAt).not.toBeNull();

      // Stopping active-rig's last seat terminates its parked-owner job before the next tick polls it.
      daemon.db.prepare("UPDATE sessions SET status = 'exited' WHERE id = 's-live'").run();
      await daemon.deps.watchdogScheduler!.runTickNow();
      expect(activeAnchors()).toEqual([]);
      expect(daemon.deps.watchdogJobsRepo!.getById(liveJob!.jobId)).toMatchObject({ state: "terminal", terminalReason: "rig_stopped" });

      // Starting pda-qual again re-arms a fresh active parked-owner-consumer job, while optout-rig stays opted out.
      daemon.db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s-stop-2', 'n-stop', 'dev-a@pda-qual', 'running')").run();
      await daemon.deps.watchdogScheduler!.runTickNow();
      expect(activeAnchors()).toEqual([makeRigAnchor("pda-qual")]);
      expect(daemon.deps.watchdogJobsRepo!.getById("job-optout")).toMatchObject({ state: "stopped", terminalReason: "operator_stopped" });

      // Lifecycle events (rig.stopped) reconcile immediately without waiting for a scheduler tick.
      daemon.db.prepare("UPDATE sessions SET status = 'exited' WHERE id = 's-stop-2'").run();
      daemon.deps.eventBus.emit({ type: "rig.stopped", rigId: mintRigId("r-stop") });
      expect(activeAnchors()).toEqual([]);

      // Archived namesake rig with stale status='running' does not keep a rig running or visible to diagnoseRig.
      const policy = daemon.deps.watchdogPolicyEngine!.resolvePolicy(PARKED_OWNER_POLICY_NAME)!;
      const archEval = await policy.evaluate(stubOf<PolicyJob>({ jobId: "probe-arch", policy: PARKED_OWNER_POLICY_NAME, target: { session: makeRigAnchor("old-rig") } }));
      expect(archEval).toMatchObject({ action: "skip", reason: "no-parked-owner" });
    } finally {
      daemon.contextMonitor.stop();
      daemon.eventLoopMonitor.stop();
      daemon.db.close();
    }
  }, 60_000);

  it("domain reconcileParkedOwnerJobs leaves non-parked-owner active jobs untouched and skips already-registered running rigs", () => {
    const terminated: Array<[string, string]> = [];
    const registered: string[] = [];
    const activeJobs: WatchdogJob[] = [
      stubOf<WatchdogJob>({ jobId: "other-1", policy: "periodic-reminder", targetSession: "dev@stopped-rig", state: "active" }),
      stubOf<WatchdogJob>({ jobId: "poc-live", policy: PARKED_OWNER_POLICY_NAME, targetSession: makeRigAnchor("live-rig"), state: "active" }),
      stubOf<WatchdogJob>({ jobId: "poc-stop", policy: PARKED_OWNER_POLICY_NAME, targetSession: makeRigAnchor("stopped-rig"), state: "active" }),
    ];
    const jobsRepo = stubOf<WatchdogJobs>({
      listActive: () => activeJobs,
      markTerminal: (jobId, reason) => { terminated.push([jobId, reason]); },
      findAutoRegistration: (_policy, target) => target === makeRigAnchor("live-rig") ? activeJobs[1]! : null,
      ensureAutoRegistration: (input) => {
        expect(input.intervalSeconds).toBe(PARKED_OWNER_INTERVAL_SECONDS);
        registered.push(input.targetSession);
        return stubOf<WatchdogJob>({ jobId: "new-1", targetSession: input.targetSession, state: "active" });
      },
    });
    const result = reconcileParkedOwnerJobs(jobsRepo, { listRunningRigNames: () => ["live-rig", "fresh-rig"] });
    expect(result).toEqual({ armed: ["fresh-rig"], terminated: ["stopped-rig"] });
    expect(terminated).toEqual([["poc-stop", PARKED_OWNER_STOPPED_REASON]]);
    expect(registered).toEqual([makeRigAnchor("fresh-rig")]);
  });
});
