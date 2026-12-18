import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { composeRigLifecycleService } from "../src/adapters/sqlite-lifecycle-b-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
// #141: a YAML re-import archives the stopped earlier generation, whose pod members keep the session names the
// live replacement now owns. Shrinking the archived pod must neither be blocked by, nor reroute, the replacement's
// queue work, and must not kill its session. The owning pod's own refusal and --fallback stay. Fake tmux only.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import type { RigLifecycleService } from "../src/domain/rig-lifecycle-service.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { probeSessionFromHasSession } from "./helpers/probe-from-has-session.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SqliteRigDirectory } from "../src/adapters/sqlite-rig-directory.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const RIG = "first-project";
const SEAT = `crew-lead@${RIG}`;
const FALLBACK = "orch-lead@ops-rig";

describe("#141 shrinking an archived generation's pod vs the live replacement's work", () => {
  let db: Database.Database;
  let composedRigRepo: ReturnType<typeof composeRigRepository>;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let queueRepo: ComposedQueueRepository;
  let killSession: ReturnType<typeof vi.fn>;
  let lifecycle: RigLifecycleService;
  let stale: { rigId: string; podId: string };
  let live: { rigId: string; podId: string; sessionId: string };

  function generation(status: "running" | "exited") {
    const rig = rigRepo.createRig(RIG);
    const pod = new SqlitePodRepository(db).createPod(rig.id, "crew", "Crew");
    const node = rigRepo.addNode(rig.id, mintLogicalId("crew.lead"), { runtime: "claude-code", podId: pod.id });
    const session = sessionRegistry.registerSession(node.id, mintSessionName(SEAT));
    forceSessionStatus(sessionRegistry, session.id, status);
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: SEAT });
    return { rigId: rig.id, podId: pod.id, sessionId: session.id };
  }

  const openWork = () => queueRepo.create({ sourceSession: FALLBACK, destinationSession: SEAT, body: "replacement's work" });
  const liveStatus = () => (db.prepare("SELECT status FROM sessions WHERE id = ?").get(live.sessionId) as { status: string }).status;

  beforeEach(() => {
    db = createFullTestDb();
    composedRigRepo = composeRigRepository(db); rigRepo = composedRigRepo.repository;
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    queueRepo = composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    killSession = vi.fn(() => Promise.resolve({ ok: true as const }));
    lifecycle = composeRigLifecycleService(composedRigRepo, { sessionRecords: new SqliteSessionRecords(db), host: fixedHostEnvironment(),
      db, rigRecords: new SqliteRigRecords(db, composedRigRepo), rigDirectory: new SqliteRigDirectory(db), discoveryRepo: new SqliteDiscoveryRepository(db), eventBus, queueRepo,
      // hasSession answers only the --fallback destination check; the fallback seat is the one "live" session.
      tmuxAdapter: stubOf<TmuxAdapter>({ killSession: killSession as TmuxAdapter["killSession"], probeSession: probeSessionFromHasSession, hasSession: vi.fn((name: string) => Promise.resolve(name === FALLBACK)) }),
    });
    // The P1 shape: the stopped generation was archived and the replacement re-created the same seat.
    stale = generation("exited");
    rigRepo.archiveRig(mintRigId(stale.rigId));
    live = generation("running");
    // A running seat elsewhere that can take explicitly rerouted work.
    const ops = rigRepo.createRig("ops-rig");
    const orch = rigRepo.addNode(ops.id, mintLogicalId("orch.lead"), { runtime: "claude-code" });
    forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(orch.id, mintSessionName(FALLBACK)).id, "running");
  });
  afterEach(() => db.close());

  it("shrinking the archived pod is not blocked by the replacement's open work and keeps its session", async () => {
    const work = await openWork();

    const result = await lifecycle.shrinkPod(mintRigId(stale.rigId), stale.podId);

    expect(result).toMatchObject({ ok: true, status: "ok", sessionsKilled: 0, reroutedQitemIds: [] });
    expect(result.ok && result.nodes[0]).toMatchObject({ status: "removed", sessionKeptFor: `crew.lead@${RIG}` });
    expect(queueRepo.getById(work.qitemId)).toMatchObject({ destinationSession: SEAT, state: "pending" });
    expect(killSession).not.toHaveBeenCalled();
    expect(liveStatus()).toBe("running");
  });

  it("with --fallback, the replacement's open work does not move", async () => {
    const work = await openWork();

    const result = await lifecycle.shrinkPod(mintRigId(stale.rigId), stale.podId, { fallbackDestination: FALLBACK });

    expect(result).toMatchObject({ ok: true, status: "ok", reroutedQitemIds: [] });
    expect(queueRepo.getById(work.qitemId)).toMatchObject({ destinationSession: SEAT, state: "pending" });
    expect(killSession).not.toHaveBeenCalled();
    expect(liveStatus()).toBe("running");
  });

  it("control: shrinking the live pod still refuses its own open work without --fallback", async () => {
    const work = await openWork();

    const result = await lifecycle.shrinkPod(mintRigId(live.rigId), live.podId);

    expect(result).toMatchObject({ ok: false, code: "active_qitems", activeQitemIds: [work.qitemId] });
    expect(queueRepo.getById(work.qitemId)).toMatchObject({ destinationSession: SEAT, state: "pending" });
    expect(killSession).not.toHaveBeenCalled();
  });

  it("control: shrinking the live pod with --fallback reroutes its own work and kills its session once", async () => {
    const work = await openWork();

    const result = await lifecycle.shrinkPod(mintRigId(live.rigId), live.podId, { fallbackDestination: FALLBACK });

    expect(result).toMatchObject({ ok: true, status: "ok", sessionsKilled: 1, reroutedQitemIds: [work.qitemId] });
    expect(queueRepo.getById(work.qitemId)).toMatchObject({ destinationSession: FALLBACK });
    expect(killSession).toHaveBeenCalledExactlyOnceWith(SEAT);
  });
});

// Members of the shrink target can share one session name. Another target member doesn't take that name's work out of
// the up-front check: the shrink still refuses without --fallback and reroutes once with it. Only an unarchived owner
// OUTSIDE the target does, and it must be found even when a target member's binding would come first.
describe("#141 shrink target members sharing a session name", () => {
  const SHARED = "shared@shared-rig";
  let db: Database.Database;
  let composedRigRepo: ReturnType<typeof composeRigRepository>;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let queueRepo: ComposedQueueRepository;
  let killSession: ReturnType<typeof vi.fn>;
  let lifecycle: RigLifecycleService;
  let target: { rigId: string; podId: string };

  beforeEach(() => {
    db = createFullTestDb();
    composedRigRepo = composeRigRepository(db); rigRepo = composedRigRepo.repository;
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    queueRepo = composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    killSession = vi.fn(() => Promise.resolve({ ok: true as const }));
    lifecycle = composeRigLifecycleService(composedRigRepo, { sessionRecords: new SqliteSessionRecords(db), host: fixedHostEnvironment(),
      db, rigRecords: new SqliteRigRecords(db, composedRigRepo), rigDirectory: new SqliteRigDirectory(db), discoveryRepo: new SqliteDiscoveryRepository(db), eventBus, queueRepo,
      tmuxAdapter: stubOf<TmuxAdapter>({ killSession: killSession as TmuxAdapter["killSession"], probeSession: probeSessionFromHasSession, hasSession: vi.fn((name: string) => Promise.resolve(name === FALLBACK)) }),
    });
    const rig = rigRepo.createRig("shared-rig");
    const pod = new SqlitePodRepository(db).createPod(rig.id, "crew", "Crew");
    for (const id of ["crew.a", "crew.b"]) {
      const node = rigRepo.addNode(rig.id, mintLogicalId(id), { runtime: "claude-code", podId: pod.id });
      forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(node.id, mintSessionName(SHARED)).id, "running");
      seedSeatBinding(sessionRegistry, node.id, { tmuxSession: SHARED });
    }
    target = { rigId: rig.id, podId: pod.id };
    const ops = rigRepo.createRig("ops-rig");
    const orch = rigRepo.addNode(ops.id, mintLogicalId("orch.lead"), { runtime: "claude-code" });
    forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(orch.id, mintSessionName(FALLBACK)).id, "running");
  });
  afterEach(() => db.close());

  const openWork = () => queueRepo.create({ sourceSession: FALLBACK, destinationSession: SHARED, body: "target's work" });
  const membersLeft = () => must(rigRepo.getRig(mintRigId(target.rigId))).nodes.length;

  it("without --fallback the shrink refuses up front; every member and the work stay", async () => {
    const work = await openWork();

    const result = await lifecycle.shrinkPod(mintRigId(target.rigId), target.podId);

    expect(result).toMatchObject({ ok: false, code: "active_qitems", activeQitemIds: [work.qitemId] });
    expect(membersLeft()).toBe(2);
    expect(queueRepo.getById(work.qitemId)).toMatchObject({ destinationSession: SHARED, state: "pending" });
    expect(killSession).not.toHaveBeenCalled();
  });

  it("with --fallback the work is rerouted once and the shrink completes", async () => {
    const work = await openWork();

    const result = await lifecycle.shrinkPod(mintRigId(target.rigId), target.podId, { fallbackDestination: FALLBACK });

    expect(result).toMatchObject({ ok: true, status: "ok", reroutedQitemIds: [work.qitemId] });
    expect(membersLeft()).toBe(0);
    expect(queueRepo.getById(work.qitemId)).toMatchObject({ destinationSession: FALLBACK });
    expect(killSession).toHaveBeenCalledExactlyOnceWith(SHARED);
  });

  it("records the system as the actor when pod shrink reroutes work", async () => {
    const work = await openWork();
    const result = await lifecycle.shrinkPod(mintRigId(target.rigId), target.podId, { fallbackDestination: FALLBACK });
    expect(result).toMatchObject({ ok: true, reroutedQitemIds: [work.qitemId] });
    expect(queueRepo.listTransitions(work.qitemId).at(-1)).toMatchObject({
      state: "pending", actorSession: "system:queue-fallback",
    });
  });

  it.each(["binding", "session row"])("an unarchived owner outside the target (by %s) still keeps its work out of the check", async (via) => {
    // The target members' bindings exist first, so a lookup that returned one of them before excluding it would miss this owner.
    const other = rigRepo.addNode(rigRepo.createRig("other-rig").id, mintLogicalId("dev.other"), { runtime: "claude-code" });
    if (via === "binding") seedSeatBinding(sessionRegistry, other.id, { tmuxSession: SHARED });
    else forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(other.id, mintSessionName(SHARED)).id, "running");
    const work = await openWork();

    const result = await lifecycle.shrinkPod(mintRigId(target.rigId), target.podId);

    expect(result).toMatchObject({ ok: true, status: "ok", sessionsKilled: 0, reroutedQitemIds: [] });
    expect(queueRepo.getById(work.qitemId)).toMatchObject({ destinationSession: SHARED, state: "pending" });
    expect(killSession).not.toHaveBeenCalled();
  });
});
