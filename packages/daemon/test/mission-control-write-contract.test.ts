import { clockReading } from "./helpers/clock-reading.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { missionControlActionsSchema } from "../src/db/migrations/037_mission_control_actions.js";
import { queueItemSummarySchema } from "../src/db/migrations/044_queue_item_summary.js";
import { queueItemEvidenceRefSchema } from "../src/db/migrations/048_queue_item_evidence_ref.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import {
  MissionControlWriteContract,
  MissionControlWriteContractError,
} from "../src/domain/mission-control/mission-control-write-contract.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { SqliteMissionControlActionStore } from "../src/adapters/sqlite-mission-control-action-store.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteMissionControlWriteStore } from "../src/adapters/sqlite-mission-control-write-store.js";
import { must } from "./helpers/must.js";

describe("MissionControlWriteContract (PL-005 Phase A; atomic 7-verb)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let queueRepo: ComposedQueueRepository;
  let actionLog: MissionControlActionLog;
  let writeContract: MissionControlWriteContract;

  beforeEach(() => {
    db = createDb();
    migrate(db, [
      coreSchema,
      eventsSchema,
      queueItemsSchema,
      queueTransitionsSchema,
      missionControlActionsSchema,
      queueItemSummarySchema,
      queueItemEvidenceRefSchema,
    ]);
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
    bus = new EventBus(new SqliteRigEventLog(db));
    queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    actionLog = new MissionControlActionLog(new SqliteMissionControlActionStore(db));
    writeContract = new MissionControlWriteContract({ clock: clockReading(() => new Date()), store: new SqliteMissionControlWriteStore({ db, eventBus: bus, queueRepo, actionLog }), queueRepo: queueRepo });
  });

  afterEach(() => db.close());

  async function seedQitem(): Promise<string> {
    const created = await queueRepo.create({
      sourceSession: "src@rig",
      destinationSession: "dst@rig",
      body: "test work",
      tier: "human-gate",
      summary: "test summary (FR-4 human-routed fixture)",
      evidenceRef: "proof/test-evidence.md",
    });
    return created.qitemId;
  }

  it("approve closes qitem with closure_reason=no-follow-on + records audit + emits event", async () => {
    const events: { type: string }[] = [];
    bus.subscribe((e) => events.push(e));
    const qitemId = await seedQitem();
    const result = await writeContract.act({
      verb: "approve",
      qitemId: mintQitemId(qitemId),
      actorSession: "human-operator@kernel",
    });
    expect(result.actionId).toMatch(/^[0-9A-Z]{26}$/);
    expect(queueRepo.getById(mintQitemId(qitemId))?.state).toBe("done");
    expect(queueRepo.getById(mintQitemId(qitemId))?.closureReason).toBe("no-follow-on");
    expect(actionLog.listForQitem(mintQitemId(qitemId))).toHaveLength(1);
    expect(actionLog.listForQitem(mintQitemId(qitemId))[0]?.actionVerb).toBe("approve");
    expect(events.some((e) => e.type === "mission_control.action_executed")).toBe(true);
    expect(events.some((e) => e.type === "queue.updated")).toBe(true);
  });

  it("deny closes qitem with closure_reason=denied", async () => {
    const qitemId = await seedQitem();
    await writeContract.act({
      verb: "deny",
      qitemId: mintQitemId(qitemId),
      actorSession: "human@r",
      reason: "wrong scope",
    });
    expect(queueRepo.getById(mintQitemId(qitemId))?.closureReason).toBe("denied");
  });

  it("hold transitions qitem to blocked + sets closure_reason=blocked_on + blocked_on column", async () => {
    const qitemId = await seedQitem();
    await writeContract.act({
      verb: "hold",
      qitemId: mintQitemId(qitemId),
      actorSession: "human@r",
      reason: "external-gate-x",
    });
    const closed = queueRepo.getById(mintQitemId(qitemId));
    expect(closed?.state).toBe("blocked");
    expect(closed?.closureReason).toBe("blocked_on");
    expect(closed?.blockedOn).toBe("external-gate-x");
  });

  it("drop closes qitem with closure_reason=canceled", async () => {
    const qitemId = await seedQitem();
    await writeContract.act({
      verb: "drop",
      qitemId: mintQitemId(qitemId),
      actorSession: "human@r",
      reason: "stale work",
    });
    expect(queueRepo.getById(mintQitemId(qitemId))?.closureReason).toBe("canceled");
  });

  it("handoff is atomic 4-step: source closes + destination created + audit + event in same transaction", async () => {
    const qitemId = await seedQitem();
    const result = await writeContract.act({
      verb: "handoff",
      qitemId: mintQitemId(qitemId),
      actorSession: "human@r",
      destinationSession: "next@r",
      notify: false,
    });
    expect(result.createdQitemId).not.toBeNull();
    const closed = queueRepo.getById(mintQitemId(qitemId));
    expect(closed?.state).toBe("handed-off");
    expect(closed?.closureReason).toBe("handed_off_to");
    expect(closed?.handedOffTo).toBe("next@r");
    const created = queueRepo.getById(must(result.createdQitemId));
    expect(created?.destinationSession).toBe("next@r");
    expect(created?.state).toBe("pending");
  });

  it("route mirrors handoff but tags the new packet with mission-control:route", async () => {
    const qitemId = await seedQitem();
    const result = await writeContract.act({
      verb: "route",
      qitemId: mintQitemId(qitemId),
      actorSession: "human@r",
      destinationSession: "other@r",
      notify: false,
    });
    expect(result.createdQitemId).not.toBeNull();
    const created = queueRepo.getById(must(result.createdQitemId));
    expect(created?.tags).toContain("mission-control:route");
  });

  it("annotate has no queue mutation but writes audit + event", async () => {
    const qitemId = await seedQitem();
    const beforeState = queueRepo.getById(mintQitemId(qitemId))?.state;
    await writeContract.act({
      verb: "annotate",
      qitemId: mintQitemId(qitemId),
      actorSession: "human@r",
      annotation: "operator note",
    });
    expect(queueRepo.getById(mintQitemId(qitemId))?.state).toBe(beforeState); // unchanged
    const list = actionLog.listForQitem(mintQitemId(qitemId));
    expect(list[0]?.actionVerb).toBe("annotate");
    expect(list[0]?.annotation).toBe("operator note");
  });

  it("annotate rejects unknown qitem instead of creating a ghost audit row", async () => {
    const auditCountBefore = actionLog.countAll();
    try {
      await writeContract.act({
        verb: "annotate",
        qitemId: mintQitemId("qitem-missing"),
        actorSession: "human@r",
        annotation: "operator note",
      });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(MissionControlWriteContractError);
      expect((err as MissionControlWriteContractError).code).toBe("qitem_not_found");
    }
    expect(actionLog.countAll()).toBe(auditCountBefore);
  });

  it("annotate rejects terminal qitems like other Mission Control actions", async () => {
    const qitemId = await seedQitem();
    await writeContract.act({ verb: "approve", qitemId: mintQitemId(qitemId), actorSession: "human@r" });
    const auditCountBefore = actionLog.countAll();
    try {
      await writeContract.act({
        verb: "annotate",
        qitemId: mintQitemId(qitemId),
        actorSession: "human@r",
        annotation: "late note",
      });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(MissionControlWriteContractError);
      expect((err as MissionControlWriteContractError).code).toBe("qitem_already_terminal");
    }
    expect(actionLog.countAll()).toBe(auditCountBefore);
  });

  it("rejects mutations on terminal items with qitem_already_terminal", async () => {
    const qitemId = await seedQitem();
    await writeContract.act({ verb: "approve", qitemId: mintQitemId(qitemId), actorSession: "human@r" });
    try {
      await writeContract.act({ verb: "approve", qitemId: mintQitemId(qitemId), actorSession: "human@r" });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(MissionControlWriteContractError);
      expect((err as MissionControlWriteContractError).code).toBe("qitem_already_terminal");
    }
  });

  it("rejects route/handoff without destinationSession", async () => {
    const qitemId = await seedQitem();
    try {
      await writeContract.act({ verb: "handoff", qitemId: mintQitemId(qitemId), actorSession: "human@r" });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(MissionControlWriteContractError);
      expect((err as MissionControlWriteContractError).code).toBe("destination_required");
    }
  });

  it("ATOMIC ROLLBACK: handoff with invalid destination rolls back source close + audit + new qitem", async () => {
    const failingRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => false });
    const failingContract = new MissionControlWriteContract({ clock: clockReading(() => new Date()), store: new SqliteMissionControlWriteStore({
      db,
      eventBus: bus,
      queueRepo: failingRepo,
      actionLog,
    }), queueRepo: failingRepo });
    const qitemId = await seedQitem();
    const beforeState = queueRepo.getById(mintQitemId(qitemId))?.state;
    const auditCountBefore = actionLog.countAll();
    const queueCountBefore = db.prepare(`SELECT COUNT(*) AS n FROM queue_items`).get() as { n: number };

    let threw = false;
    try {
      await failingContract.act({
        verb: "handoff",
        qitemId: mintQitemId(qitemId),
        actorSession: "human@r",
        destinationSession: "rejected@r",
      });
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    // Rollback: source unchanged, no audit row, no orphan qitem.
    expect(queueRepo.getById(mintQitemId(qitemId))?.state).toBe(beforeState);
    expect(actionLog.countAll()).toBe(auditCountBefore);
    const queueCountAfter = db.prepare(`SELECT COUNT(*) AS n FROM queue_items`).get() as { n: number };
    expect(queueCountAfter.n).toBe(queueCountBefore.n);
  });
});

// OPR.0.4.4.19 FR-7 — resolve + unpark (the packet's one genuine design cell).
describe("resolve verb (OPR.0.4.4.19 FR-7)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let queueRepo: ComposedQueueRepository;
  let actionLog: MissionControlActionLog;
  let writeContract: MissionControlWriteContract;
  let sentNudges: { session: string; text: string }[];
  let failTransport: "failed" | "throws" | false;

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, missionControlActionsSchema]);
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
    bus = new EventBus(new SqliteRigEventLog(db));
    sentNudges = [];
    failTransport = false;
    queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock,
      validateRig: () => true,
      transport: {
        send: (session: string, text: string) => {
          // An outright failure is the transport's typed answer; a throw carries no delivery answer (43k2.54 pass 2).
          if (failTransport === "failed") return Promise.resolve({ ok: false, reason: "session_not_found", error: "transport down" });
          if (failTransport === "throws") return Promise.reject(new Error("transport down"));
          sentNudges.push({ session, text });
          return Promise.resolve({ ok: true, verified: true });
        },
      },
    });
    actionLog = new MissionControlActionLog(new SqliteMissionControlActionStore(db));
    writeContract = new MissionControlWriteContract({ clock: clockReading(() => new Date()), store: new SqliteMissionControlWriteStore({ db, eventBus: bus, queueRepo, actionLog }), queueRepo: queueRepo });
  });

  afterEach(() => db.close());

  async function parkedQitem(): Promise<string> {
    const created = await queueRepo.create({
      sourceSession: "orch@rig",
      destinationSession: "driver@rig",
      body: "build the thing",
      nudge: false,
    });
    queueRepo.claim({ qitemId: created.qitemId, destinationSession: "driver@rig" });
    queueRepo.update({
      qitemId: created.qitemId,
      actorSession: "driver@rig",
      state: "blocked",
      blockedOn: "human-review@kernel",
      summary: "Which timing rule ships?",
      evidenceRef: "missions/x/OPTIONS.md",
    });
    return created.qitemId;
  }

  it("happy path: one transaction — blocked->in-progress, decision in transition_note + actor, audit row, events, owner nudge with decision text; NON-CLOSURE", async () => {
    const events: { type: string }[] = [];
    bus.subscribe((e) => events.push(e));
    const qitemId = await parkedQitem();
    const decision = "Ship it with the 2-regime rule; timing per option B";

    const result = await writeContract.act({
      verb: "resolve",
      qitemId: mintQitemId(qitemId),
      actorSession: "human-review@kernel",
      decision,
    });

    const item = must(queueRepo.getById(mintQitemId(qitemId)));
    // Rail 4: back to the parked owner; no ownership change, no closure.
    expect(item.state).toBe("in-progress");
    expect(item.destinationSession).toBe("driver@rig");
    expect(item.closureReason).toBeNull();
    // Rail 2: decision text queryable forever in the transition log.
    const transitions = queueRepo.transitionLog.listForQitem(mintQitemId(qitemId));
    const resolveTransition = transitions.find((t) => t.transitionNote === decision);
    expect(resolveTransition).toBeDefined();
    expect(must(resolveTransition).actorSession).toBe("human-review@kernel");
    // Audit row (append-only) records the resolve.
    const audits = actionLog.listForQitem(mintQitemId(qitemId));
    expect(audits.some((a) => a.actionVerb === "resolve" && a.reason === decision)).toBe(true);
    // F-pre/P2 refresh contract: queue.updated emitted for the unpark.
    expect(events.some((e) => e.type === "queue.updated")).toBe(true);
    expect(events.some((e) => e.type === "mission_control.action_executed")).toBe(true);
    // Owner nudge carries the decision text.
    expect(sentNudges).toHaveLength(1);
    expect(must(sentNudges[0]).session).toBe("driver@rig");
    expect(must(sentNudges[0]).text).toContain(decision);
    expect(result.createdQitemId).toBeNull(); // never a new potato
  });

  it("empty/whitespace decision text is rejected (enforcement symmetry)", async () => {
    const qitemId = await parkedQitem();
    await expect(
      writeContract.act({ verb: "resolve", qitemId: mintQitemId(qitemId), actorSession: "human@kernel", decision: "   " })
    ).rejects.toMatchObject({ code: "decision_required" });
    await expect(
      writeContract.act({ verb: "resolve", qitemId: mintQitemId(qitemId), actorSession: "human@kernel" })
    ).rejects.toMatchObject({ code: "decision_required" });
  });

  it("resolve against a non-parked qitem is rejected naming the expected park shape", async () => {
    const created = await queueRepo.create({
      sourceSession: "a@rig", destinationSession: "b@rig", body: "x", nudge: false,
    });
    await expect(
      writeContract.act({ verb: "resolve", qitemId: created.qitemId, actorSession: "human@kernel", decision: "d" })
    ).rejects.toMatchObject({ code: "qitem_not_leg1_parked" });
  });

  it("resolve against a qitem blocked on ANOTHER QITEM is rejected (leg-1 shape only)", async () => {
    const blocker = await queueRepo.create({ sourceSession: "a@rig", destinationSession: "b@rig", body: "blocker", nudge: false });
    const item = await queueRepo.create({ sourceSession: "a@rig", destinationSession: "b@rig", body: "x", nudge: false });
    queueRepo.update({ qitemId: item.qitemId, actorSession: "b@rig", state: "blocked", blockedOn: blocker.qitemId });
    await expect(
      writeContract.act({ verb: "resolve", qitemId: item.qitemId, actorSession: "human@kernel", decision: "d" })
    ).rejects.toMatchObject({ code: "qitem_not_leg1_parked" });
  });

  it("idempotence: re-resolving an already-resolved item is a no-op error, not a double transition", async () => {
    const qitemId = await parkedQitem();
    await writeContract.act({ verb: "resolve", qitemId: mintQitemId(qitemId), actorSession: "human@kernel", decision: "first" });
    const transitionsAfterFirst = queueRepo.transitionLog.listForQitem(mintQitemId(qitemId)).length;
    await expect(
      writeContract.act({ verb: "resolve", qitemId: mintQitemId(qitemId), actorSession: "human@kernel", decision: "second" })
    ).rejects.toMatchObject({ code: "qitem_not_leg1_parked" });
    expect(queueRepo.transitionLog.listForQitem(mintQitemId(qitemId))).toHaveLength(transitionsAfterFirst);
  });

  it("BR-8: the resolve commits even when the owner nudge transport fails", async () => {
    const qitemId = await parkedQitem();
    failTransport = "failed";
    const result = await writeContract.act({
      verb: "resolve", qitemId: mintQitemId(qitemId), actorSession: "human@kernel", decision: "commit anyway",
    });
    expect(must(queueRepo.getById(mintQitemId(qitemId))).state).toBe("in-progress");
    // Nudge outcome recorded via the existing last_nudge_* mechanics.
    expect(must(queueRepo.getById(mintQitemId(qitemId))).lastNudgeResult).toMatch(/^failed:/);
    expect(result.notifyAttempted).toBe(true);
  });

  it("BR-8: a nudge transport that throws (no delivery answer) still lets the resolve commit, and records it unconfirmed, never failed", async () => {
    const qitemId = await parkedQitem();
    failTransport = "throws";
    const result = await writeContract.act({
      verb: "resolve", qitemId: mintQitemId(qitemId), actorSession: "human@kernel", decision: "commit anyway",
    });
    const row = must(queueRepo.getById(mintQitemId(qitemId)));
    expect(row.state).toBe("in-progress");
    // The throw may have followed a landed paste, so it is not retried as a failure: presented as "claimed".
    expect(row.lastNudgeResult).toBe("claimed");
    expect(result.notifyAttempted).toBe(true);
  });

  it("the write contract has NO closure mapping for resolve: closure_reason stays null after resolve", async () => {
    const qitemId = await parkedQitem();
    await writeContract.act({ verb: "resolve", qitemId: mintQitemId(qitemId), actorSession: "human@kernel", decision: "d" });
    const item = must(queueRepo.getById(mintQitemId(qitemId)));
    expect(item.state).toBe("in-progress");
    expect(item.closureReason).toBeNull();
    expect(item.closureTarget).toBeNull();
  });
});
