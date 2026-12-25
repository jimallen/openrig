import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { createDb } from "../src/db/connection.js";
// workspaces-8vpk (j4r2 follow-up): every queue grace, deadline or due decision reads the Instant of a stored time (storedTimeOf), not its text.
// A store may hold a time as SQLite's own UTC datetime text ("2026-11-26 11:50:00"), which the mint reads as that UTC moment. Compared with
// an ISO bound as text, a space sorts before "T", so such a time reads as earlier than any ISO time on its day; parsed with Date.parse or
// new Date it reads as LOCAL time, off by the host's UTC offset. Each case below stores the time that decides in that text and checks the
// decision at its real moment. The zone is pinned to America/New_York (UTC-5 in November), with a positive control, so the local-time
// misreading shows on any host. Sites S1..S16 are numbered as in the census (.workspaces/build-arch/evidence/8vpk/census-classified.md).
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { type QueueItem } from "../src/domain/queue-repository.js";
import { sqliteQueuePorts, composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { derivePickup, type PickupFacts } from "../src/domain/queue/queue-pickup.js";
import { WAKE_ESCALATION_TAG, resolveWakeRetryCap, resolveWakeRetryIntervalSeconds, resolveWakeUnconfirmedWindowMinutes } from "../src/domain/queue-wake-ladder.js";
import { composeReadWakeLadderBackstop as readWakeLadderBackstop, composeRunWakeLadderTick as runWakeLadderTick } from "../src/adapters/sqlite-wake-ladder-composition.js";
import {
  LADDER_ATTEMPT_PREFIX, LADDER_RUNG_PREFIX, STUCK_SWEEP_FINDING_TAG, createStuckSweepStatus, findingDedupTag, runStuckSweep,
} from "../src/domain/queue/queue-stuck-sweep.js";
import { DEFAULT_SETTINGS } from "../src/domain/user-settings/settings-store.js";
import { instantOf, sqliteUtcOf } from "../src/domain/time-values.js";
import { WORKFLOW_STEP_STUCK_THRESHOLD_SECONDS, evaluateStepDeadline, type DeadlinePacketView } from "../src/domain/workflow/workflow-deadline.js";
import { findQueueRecovery, recoveryTag } from "../src/domain/queue/queue-recovery.js";
import { qitemId as toQitemId } from "../src/domain/qitem-id.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { must } from "./helpers/must.js";

const NOW = "2026-11-26T12:00:00.000Z"; // mid-day UTC: every stored time below is on the same UTC day

describe("workspaces-8vpk: queue decisions read the stored time's Instant", () => {
  let db: Database.Database;
  let repo: ComposedQueueRepository;
  let zone: string | undefined;
  beforeEach(() => {
    zone = process.env["TZ"];
    process.env["TZ"] = "America/New_York";
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
  });
  afterEach(() => {
    db.close();
    if (zone === undefined) delete process.env["TZ"];
    else process.env["TZ"] = zone;
  });

  it("control: the pinned zone is not UTC, so SQLite's UTC text read as local time is a different moment", () => {
    expect(new Date(Date.parse("2026-11-26 11:50:00")).toISOString()).not.toBe("2026-11-26T11:50:00.000Z");
  });

  /** A claimed row whose claim and closure deadline are stored as the given texts. */
  async function claimedRow(claimedAt: string, closureRequiredAt: string): Promise<QueueItem> {
    const row = await repo.create({ sourceSession: "sender@r", destinationSession: "worker@r", body: "work" });
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    db.prepare("UPDATE queue_items SET claimed_at = ?, closure_required_at = ? WHERE qitem_id = ?").run(claimedAt, closureRequiredAt, row.qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run("2026-11-26T10:00:00.000Z", row.qitemId);
    return must(repo.getById(row.qitemId));
  }
  const overdueNotes = (qitemId: string): number =>
    (db.prepare("SELECT COUNT(*) AS n FROM queue_transitions WHERE qitem_id = ? AND transition_note = 'closure-overdue'").get(qitemId) as { n: number }).n;

  describe("S1-S3 closure-overdue (queue-repository findOverdue, recordClosureOverdue)", () => {
    it("S1: a deadline an hour from now, stored as SQLite text, is not overdue", async () => {
      const row = await claimedRow("2026-11-26T11:00:00.000Z", "2026-11-26 13:00:00");
      expect(repo.findOverdue({ now: NOW }).map((i) => i.qitemId)).not.toContain(row.qitemId);
    });

    it("S1 control: a deadline an hour ago, stored as SQLite text, is overdue", async () => {
      const row = await claimedRow("2026-11-26T10:00:00.000Z", "2026-11-26 11:00:00");
      expect(repo.findOverdue({ now: NOW }).map((i) => i.qitemId)).toContain(row.qitemId);
    });
    it("BDAH no-ms: S1 control: a deadline an hour ago, stored as ISO-Z seconds, is overdue", async () => {
      const row = await claimedRow("2026-11-26T10:00:00.000Z", "2026-11-26T11:00:00Z");
      expect(repo.findOverdue({ now: NOW }).map((i) => i.qitemId)).toContain(row.qitemId);
    });

    it("BDAH no-ms: recordClosureOverdue records an actually overdue deadline", async () => {
      const row = await claimedRow("2026-11-26T10:00:00.000Z", "2026-11-26T11:00:00Z");
      expect(repo.recordClosureOverdue(row.qitemId, { now: NOW })).not.toBeNull();
      expect(overdueNotes(row.qitemId)).toBe(1);
    });
    it("BDAH no-ms: an older notice does not suppress a new claim's overdue notice", async () => {
      const row = await claimedRow("2026-11-26T11:00:00Z", "2026-11-26T11:30:00.000Z");
      db.prepare("INSERT INTO queue_transitions(qitem_id, ts, state, actor_session, transition_note) VALUES (?, ?, 'in-progress', 'worker@r', 'closure-overdue')")
        .run(row.qitemId, "2026-11-26T10:00:00.000Z");
      expect(repo.recordClosureOverdue(row.qitemId, { now: NOW })).not.toBeNull();
      expect(overdueNotes(row.qitemId)).toBe(2);
    });

    it("S2: recordClosureOverdue records nothing for a deadline an hour from now stored as SQLite text", async () => {
      const row = await claimedRow("2026-11-26T11:00:00.000Z", "2026-11-26 13:00:00");
      expect(repo.recordClosureOverdue(row.qitemId, { now: NOW })).toBeNull();
      expect(overdueNotes(row.qitemId)).toBe(0);
    });

    it("S3: a closure-overdue already recorded after the claim, stored as SQLite text, is not recorded again", async () => {
      const row = await claimedRow("2026-11-26T11:00:00.000Z", "2026-11-26T11:30:00.000Z");
      expect(repo.recordClosureOverdue(row.qitemId, { now: NOW })).not.toBeNull();
      db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note = 'closure-overdue'").run("2026-11-26 11:40:00", row.qitemId);
      expect(repo.recordClosureOverdue(row.qitemId, { now: "2026-11-26T12:10:00.000Z" })).toBeNull();
      expect(overdueNotes(row.qitemId)).toBe(1);
    });

    it("S3: a closure-overdue recorded after a claim stored as SQLite text is not recorded again (the claim read as UTC, not local time)", async () => {
      const row = await claimedRow("2026-11-26 11:00:00", "2026-11-26T11:30:00.000Z");
      expect(repo.recordClosureOverdue(row.qitemId, { now: NOW })).not.toBeNull();
      db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note = 'closure-overdue'").run("2026-11-26T11:40:00.000Z", row.qitemId);
      expect(repo.recordClosureOverdue(row.qitemId, { now: "2026-11-26T12:10:00.000Z" })).toBeNull();
      expect(overdueNotes(row.qitemId)).toBe(1);
    });

    it("S3 control: a closure-overdue recorded before the claim, stored as SQLite text, does not suppress a new one", async () => {
      const row = await claimedRow("2026-11-26T11:00:00.000Z", "2026-11-26T11:30:00.000Z");
      expect(repo.recordClosureOverdue(row.qitemId, { now: NOW })).not.toBeNull();
      db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note = 'closure-overdue'").run("2026-11-26 10:40:00", row.qitemId);
      expect(repo.recordClosureOverdue(row.qitemId, { now: "2026-11-26T12:10:00.000Z" })).not.toBeNull();
      expect(overdueNotes(row.qitemId)).toBe(2);
    });
    it("BDAH no-ms: S3 control: a closure-overdue recorded before the claim, stored as ISO-Z seconds, does not suppress a new one", async () => {
      const row = await claimedRow("2026-11-26T11:00:00.000Z", "2026-11-26T11:30:00.000Z");
      expect(repo.recordClosureOverdue(row.qitemId, { now: NOW })).not.toBeNull();
      db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note = 'closure-overdue'").run("2026-11-26T10:40:00Z", row.qitemId);
      expect(repo.recordClosureOverdue(row.qitemId, { now: "2026-11-26T12:10:00.000Z" })).not.toBeNull();
      expect(overdueNotes(row.qitemId)).toBe(2);
    });
  });

  describe("S5 pickup (queue-pickup derivePickup, fed raw text by lastMeaningfulOf and the row)", () => {
    const facts = (over: Partial<PickupFacts>): PickupFacts =>
      ({ state: "in-progress", claimedAt: null, lastHeartbeat: null, postClaimMotionCount: 0, now: new Date(NOW), thresholdMinutes: 60, ...over });

    it("S5: a claim five hours ago, stored as SQLite text, with no motion since, is stalled", () => {
      expect(derivePickup(facts({ claimedAt: "2026-11-26 07:00:00" })).state).toBe("stalled-after-claim");
    });

    it("S5: a last meaningful change four and a half hours ago, stored as SQLite text, does not keep the claim working", () => {
      expect(derivePickup(facts({ claimedAt: "2026-11-26T07:00:00.000Z", lastMeaningfulAt: "2026-11-26 07:30:00" })).state)
        .toBe("stalled-after-claim");
    });

    it("S5: a heartbeat before the claim, stored as SQLite text, is not motion after it", () => {
      expect(derivePickup(facts({ claimedAt: "2026-11-26T09:00:00.000Z", lastHeartbeat: "2026-11-26 07:30:00" })).state)
        .toBe("stalled-after-claim");
    });

    it("S5 control: a claim ten minutes ago, stored as SQLite text, is working", () => {
      expect(derivePickup(facts({ claimedAt: "2026-11-26 11:50:00" })).state).toBe("working");
    });
    it("BDAH no-ms: S5 control: a claim ten minutes ago, stored as ISO-Z seconds, is working", () => {
      expect(derivePickup(facts({ claimedAt: "2026-11-26T11:50:00Z" })).state).toBe("working");
    });

    it("S5: a claim time the mint cannot read is stalled, and the evidence names the stored text", () => {
      const receipt = derivePickup(facts({ claimedAt: "2026-11-26T11:50:00.0Z" }));
      expect(receipt).toMatchObject({ state: "stalled-after-claim" });
      expect(receipt.evidence).toContain("2026-11-26T11:50:00.0Z");
    });
  });

  describe("S6 post-claim motion (sqlite-queue-transitions motionAfterClaim, read by the execution view and the view projector)", () => {
    /** A claimed row with one non-claim transition stored at `motionTs`, the claim stored at `claimedAt`. */
    async function motion(claimedAt: string, motionTs: string): Promise<number> {
      const row = await repo.create({ sourceSession: "sender@r", destinationSession: "worker@r", body: "work" });
      repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
      db.prepare("UPDATE queue_items SET claimed_at = ? WHERE qitem_id = ?").run(claimedAt, row.qitemId);
      db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note IS 'claimed'").run(claimedAt, row.qitemId);
      const others = db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note IS NOT 'claimed'").run(motionTs, row.qitemId);
      expect(others.changes).toBe(1);
      const ports = sqliteQueuePorts(db);
      const claimedInstant = ports.items.pickupQueueItemsForView({ includeFixtures: true, limit: 10 }).find((r) => r.qitemId === row.qitemId)?.claimedAt.at ?? null;
      return claimedInstant === null ? 0 : ports.transitions.motionAfterClaim(row.qitemId, claimedInstant);
    }

    it("S6: a transition half an hour after the claim, stored as SQLite text, is motion after it", async () => {
      expect(await motion("2026-11-26T11:00:00.000Z", "2026-11-26 11:30:00")).toBe(1);
    });
    it("BDAH no-ms: S6: a transition half an hour after the claim, stored as ISO-Z seconds, is motion after it", async () => {
      expect(await motion("2026-11-26T11:00:00.000Z", "2026-11-26T11:30:00Z")).toBe(1);
    });

    it("S6: a transition half an hour before a claim stored as SQLite text is not motion after it", async () => {
      expect(await motion("2026-11-26 11:00:00", "2026-11-26T10:30:00.000Z")).toBe(0);
    });

    // hxz2 N1 (verify-sec on 8vpk, M6 survived): the claim side. New York reads a claim stored as SQLite text five hours late, which would hide this.
    it("S6 (N1): a transition half an hour after a claim stored as SQLite text is motion after it", async () => {
      expect(await motion("2026-11-26 11:00:00", "2026-11-26T11:30:00.000Z")).toBe(1);
    });

    it("S6 control: a transition half an hour before the claim, stored as SQLite text, is not motion after it", async () => {
      expect(await motion("2026-11-26T11:00:00.000Z", "2026-11-26 10:30:00")).toBe(0);
    });
  });

  describe("S7-S11 wake ladder tick (queue-wake-ladder runWakeLadderTick), now fixed at NOW", () => {
    const ISO_HOUR_AGO = "2026-11-26T11:00:00.000Z";
    let calls: string[];
    const attemptWake = (qitemId: string): Promise<string> => { calls.push(qitemId); return Promise.resolve("failed:tmux session not found"); };
    beforeEach(() => { calls = []; });
    const tick = () => runWakeLadderTick({
      db, queueRepo: repo, attemptWake, resolveOrchestrator: () => "orch@r", retryIntervalSeconds: 300, retryCap: 3,
      unconfirmedWindowMinutes: 30, swapGraceSeconds: 180, log: () => { return; }, clock: queueClock(new Date(NOW)),
    });
    /** A handed-off baton to `dest` whose every stored time is an hour before NOW, unless given. */
    async function baton(opts: { dest?: string; result?: string; attempt?: string; created?: string } = {}): Promise<string> {
      const src = await repo.create({ sourceSession: "sender@r", destinationSession: "relay@r", body: "obligation" });
      const { created } = await repo.handoff({ qitemId: src.qitemId, fromSession: "relay@r", toSession: opts.dest ?? "worker@r", nudge: false });
      db.prepare("UPDATE queue_items SET ts_created = ?, ts_updated = ?, last_nudge_result = ?, last_nudge_attempt = ? WHERE qitem_id = ?")
        .run(opts.created ?? ISO_HOUR_AGO, ISO_HOUR_AGO, opts.result ?? "failed:tmux session not found", opts.attempt ?? ISO_HOUR_AGO, created.qitemId);
      db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id IN (?, ?)").run(ISO_HOUR_AGO, src.qitemId, created.qitemId);
      return created.qitemId;
    }
    const marker = (qitemId: string, ts: string, note = `${LADDER_ATTEMPT_PREFIX} 1/3 outcome=failed:x`) =>
      db.prepare("INSERT INTO queue_transitions(qitem_id, ts, state, actor_session, transition_note) VALUES (?, ?, 'pending', 'wake-ladder@system', ?)").run(qitemId, ts, note);
    const rungs = (qitemId: string): number =>
      (db.prepare("SELECT COUNT(*) AS n FROM queue_transitions WHERE qitem_id = ? AND transition_note LIKE ?").get(qitemId, `${LADDER_RUNG_PREFIX}%`) as { n: number }).n;

    it("S8: a failed wake last tried ten minutes ago, stored as SQLite text, is due again (interval five minutes)", async () => {
      const id = await baton({ attempt: "2026-11-26 11:50:00" });
      await tick();
      expect(calls).toEqual([id]);
    });

    it("S8 control: a failed wake last tried two minutes ago, stored as SQLite text, is not due", async () => {
      await baton({ attempt: "2026-11-26 11:58:00" });
      await tick();
      expect(calls).toEqual([]);
    });
    it("BDAH no-ms: S8 control: a failed wake last tried two minutes ago, stored as ISO-Z seconds, is not due", async () => {
      await baton({ attempt: "2026-11-26T11:58:00Z" });
      await tick();
      expect(calls).toEqual([]);
    });

    it("S7: a ladder attempt ten minutes ago, its marker stored as SQLite text, makes the next attempt due", async () => {
      const id = await baton();
      marker(id, "2026-11-26 11:50:00");
      await tick();
      expect(calls).toEqual([id]);
    });

    it("S7 control: a ladder attempt two minutes ago, its marker stored as SQLite text, holds the next attempt", async () => {
      const id = await baton();
      marker(id, "2026-11-26 11:58:00");
      await tick();
      expect(calls).toEqual([]);
    });
    it("BDAH no-ms: S7 control: a ladder attempt two minutes ago, its marker stored as ISO-Z seconds, holds the next attempt", async () => {
      const id = await baton();
      marker(id, "2026-11-26T11:58:00Z");
      await tick();
      expect(calls).toEqual([]);
    });

    it("S10: three attempts at the destination in the last five minutes, stored as SQLite text, use its whole budget", async () => {
      for (let i = 0; i < 3; i++) {
        const spent = await baton();
        marker(spent, "2026-11-26 11:58:00");
        db.prepare("UPDATE queue_items SET state = 'done' WHERE qitem_id = ?").run(spent); // counted in the budget, never ticked itself
      }
      const due = await baton();
      await tick();
      expect(calls).not.toContain(due);
    });
    it("BDAH no-ms: S10: three attempts at the destination in the last five minutes, stored as ISO-Z seconds, use its whole budget", async () => {
      for (let i = 0; i < 3; i++) {
        const spent = await baton();
        marker(spent, "2026-11-26T11:58:00Z");
        db.prepare("UPDATE queue_items SET state = 'done' WHERE qitem_id = ?").run(spent); // counted in the budget, never ticked itself
      }
      const due = await baton();
      await tick();
      expect(calls).not.toContain(due);
    });

    it("S10 control: three attempts at the destination ten minutes ago, stored as SQLite text, leave its budget free", async () => {
      for (let i = 0; i < 3; i++) {
        const spent = await baton();
        marker(spent, "2026-11-26 11:50:00");
        db.prepare("UPDATE queue_items SET state = 'done' WHERE qitem_id = ?").run(spent);
      }
      const due = await baton();
      await tick();
      expect(calls).toEqual([due]);
    });

    it("S9: an unconfirmed wake created forty minutes ago, stored as SQLite text, with no pickup, escalates (window thirty)", async () => {
      const id = await baton({ result: "delivered-ack-pending", created: "2026-11-26 11:20:00" });
      await tick();
      expect(rungs(id)).toBe(1);
    });
    it("BDAH no-ms: S9: an unconfirmed wake created forty minutes ago, stored as ISO-Z seconds, with no pickup, escalates (window thirty)", async () => {
      const id = await baton({ result: "delivered-ack-pending", created: "2026-11-26T11:20:00Z" });
      await tick();
      expect(rungs(id)).toBe(1);
    });

    it("S9 control: an unconfirmed wake created ten minutes ago, stored as SQLite text, is still inside its window", async () => {
      const id = await baton({ result: "delivered-ack-pending", created: "2026-11-26 11:50:00" });
      await tick();
      expect(rungs(id)).toBe(0);
    });

    /** A wake-escalation aggregate created at `createdAt` for a member claimed at `claimedAt`; its state after one tick. */
    async function aggregateAfterClaim(createdAt: string, claimedAt: string): Promise<string> {
      const member = await baton();
      db.prepare("UPDATE queue_items SET state = 'in-progress', claimed_at = ? WHERE qitem_id = ?").run(claimedAt, member);
      const agg = await repo.create({ sourceSession: "openrig-wake-ladder", destinationSession: "orch@r", body: "wake escalation",
        tags: [WAKE_ESCALATION_TAG, `recovery-for:${member}`] });
      db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(createdAt, agg.qitemId);
      await tick();
      return must(repo.getById(agg.qitemId)).state;
    }

    it("S11: a member claimed after its aggregate was created, the claim stored as SQLite text, retires the aggregate", async () => {
      expect(await aggregateAfterClaim("2026-11-26T11:10:00.000Z", "2026-11-26 11:30:00")).toBe("done");
    });
    it("BDAH no-ms: S11: a member claimed after its aggregate was created, the claim stored as ISO-Z seconds, retires the aggregate", async () => {
      expect(await aggregateAfterClaim("2026-11-26T11:10:00.000Z", "2026-11-26T11:30:00Z")).toBe("done");
    });

    it("S11: a member claimed before an aggregate created later, stored as SQLite text, does not retire it", async () => {
      expect(await aggregateAfterClaim("2026-11-26 11:40:00", "2026-11-26T11:30:00.000Z")).not.toBe("done");
    });

    it("S11: a member claimed after an aggregate created at a time stored as SQLite text retires it (read as UTC, not local time)", async () => {
      expect(await aggregateAfterClaim("2026-11-26 11:40:00", "2026-11-26T12:00:00.000Z")).toBe("done");
    });
    it("BDAH no-ms: S11: a member claimed after an aggregate created at a time stored as ISO-Z seconds retires it (read as UTC, not local time)", async () => {
      expect(await aggregateAfterClaim("2026-11-26T11:40:00Z", "2026-11-26T12:00:00.000Z")).toBe("done");
    });

    it("S11: a member claimed, at a time stored as SQLite text, before its aggregate was created does not retire it", async () => {
      expect(await aggregateAfterClaim("2026-11-26T11:40:00.000Z", "2026-11-26 11:30:00")).not.toBe("done");
    });

    it("S11 control: a member claimed after its aggregate, both ISO, retires it", async () => {
      expect(await aggregateAfterClaim("2026-11-26T11:10:00.000Z", "2026-11-26T11:30:00.000Z")).toBe("done");
    });
  });

  describe("S12 the waiting face's backstop (readWakeLadderBackstop), on the wall clock it reads", () => {
    const interval = resolveWakeRetryIntervalSeconds(DEFAULT_SETTINGS);
    const cap = resolveWakeRetryCap(DEFAULT_SETTINGS);
    const windowMin = resolveWakeUnconfirmedWindowMinutes(DEFAULT_SETTINGS);
    /** SQLite's UTC text for `minutes` before the wall clock, and the moment it names. */
    const ago = (minutes: number): { text: string; ms: number } => {
      const ms = Math.floor((Date.now() - minutes * 60_000) / 1000) * 1000;
      return { text: sqliteUtcOf(instantOf(new Date(ms))), ms };
    };
    async function batonAt(opts: { result: string; attempt: string; created: string; dest?: string }): Promise<string> {
      const src = await repo.create({ sourceSession: "sender@r", destinationSession: "relay@r", body: "obligation" });
      const { created } = await repo.handoff({ qitemId: src.qitemId, fromSession: "relay@r", toSession: opts.dest ?? "worker@r", nudge: false });
      db.prepare("UPDATE queue_items SET ts_created = ?, last_nudge_result = ?, last_nudge_attempt = ? WHERE qitem_id = ?")
        .run(opts.created, opts.result, opts.attempt, created.qitemId);
      return created.qitemId;
    }
    const dueAt = (id: string): number => Date.parse(must(must(readWakeLadderBackstop(db, new Date(), repo.transitionLog, sqliteQueuePorts(db).items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), toQitemId(id))).dueAt));

    it("S12: the next retry of a failed wake is one interval after its last attempt, stored as SQLite text", async () => {
      const last = ago(2);
      const id = await batonAt({ result: "failed:x", attempt: last.text, created: new Date(last.ms).toISOString() });
      expect(dueAt(id)).toBe(last.ms + interval * 1000);
    });
    it("BDAH no-ms: S12: the next retry of a failed wake is one interval after its last attempt, stored as ISO-Z seconds", async () => {
      const last = ago(2);
      const id = await batonAt({ result: "failed:x", attempt: last.text.replace(" ", "T") + "Z", created: new Date(last.ms).toISOString() });
      expect(dueAt(id)).toBe(last.ms + interval * 1000);
    });

    it("S12: an unconfirmed wake is due no earlier than its window after a creation stored as SQLite text", async () => {
      const created = ago(1);
      const id = await batonAt({ result: "delivered-ack-pending", attempt: new Date(created.ms).toISOString(), created: created.text });
      expect(dueAt(id)).toBe(Math.max(created.ms + interval * 1000, created.ms + Math.max(0, windowMin - 0.5) * 60_000));
    });
    it("BDAH no-ms: S12: an unconfirmed wake is due no earlier than its window after a creation stored as ISO-Z seconds", async () => {
      const created = ago(1);
      const id = await batonAt({ result: "delivered-ack-pending", attempt: new Date(created.ms).toISOString(), created: created.text.replace(" ", "T") + "Z" });
      expect(dueAt(id)).toBe(Math.max(created.ms + interval * 1000, created.ms + Math.max(0, windowMin - 0.5) * 60_000));
    });

    it("S12: a destination whose retry budget is spent by attempts stored as SQLite text is due after the oldest leaves the window", async () => {
      const spent = ago(1);
      for (let i = 0; i < cap; i++) {
        const other = await batonAt({ result: "failed:x", attempt: new Date(spent.ms).toISOString(), created: new Date(spent.ms).toISOString() });
        db.prepare("INSERT INTO queue_transitions(qitem_id, ts, state, actor_session, transition_note) VALUES (?, ?, 'pending', 'wake-ladder@system', ?)")
          .run(other, spent.text, `${LADDER_ATTEMPT_PREFIX} 1/${String(cap)} outcome=failed:x`);
      }
      const last = new Date(Date.now() - 2 * interval * 1000).toISOString();
      const id = await batonAt({ result: "failed:x", attempt: last, created: last });
      expect(dueAt(id)).toBe(spent.ms + interval * 1000 + 1);
    });
    it("BDAH no-ms: S12: a destination whose retry budget is spent by attempts stored as ISO-Z seconds is due after the oldest leaves the window", async () => {
      const spent = ago(1);
      for (let i = 0; i < cap; i++) {
        const other = await batonAt({ result: "failed:x", attempt: new Date(spent.ms).toISOString(), created: new Date(spent.ms).toISOString() });
        db.prepare("INSERT INTO queue_transitions(qitem_id, ts, state, actor_session, transition_note) VALUES (?, ?, 'pending', 'wake-ladder@system', ?)")
          .run(other, spent.text.replace(" ", "T") + "Z", `${LADDER_ATTEMPT_PREFIX} 1/${String(cap)} outcome=failed:x`);
      }
      const last = new Date(Date.now() - 2 * interval * 1000).toISOString();
      const id = await batonAt({ result: "failed:x", attempt: last, created: last });
      expect(dueAt(id)).toBe(spent.ms + interval * 1000 + 1);
    });
  });

  describe("S13-S14 stuck sweep (queue-stuck-sweep runStuckSweep), now fixed at NOW", () => {
    const sweep = () => runStuckSweep({ hostRegistryPath: testHostRegistryPath, loopYield: nodeLoopYield, credentialFiles: NO_CREDENTIAL_FILES, queueRepo: repo,
      status: createStuckSweepStatus(queueClock(() => new Date())), resolveOrchestrator: () => null, clock: queueClock(new Date(NOW)), log: () => { return; }, isRegisteredHost: () => false });
    const findings = (kind: "undelivered-wake" | "dangling-closure", qitemId: string): number =>
      repo.list({ limit: 500 }).filter((i) => (i.tags ?? []).includes(STUCK_SWEEP_FINDING_TAG)
        && (i.tags ?? []).includes(findingDedupTag(kind, toQitemId(qitemId)))).length;

    /** A pending row whose wake failed, swept once to file its finding, the finding then closed at `closedAt`; the row's own evidence
     *  times are then set to `updatedAt` and `attemptAt`, and the sweep runs again. Returns how many findings the row has. */
    async function refiledAfterClose(closedAt: string, updatedAt: string, attemptAt: string): Promise<number> {
      const row = await repo.create({ sourceSession: "sender@r", destinationSession: "worker@r", body: "work" });
      db.prepare("UPDATE queue_items SET last_nudge_result = 'failed:tmux session not found' WHERE qitem_id = ?").run(row.qitemId);
      await sweep();
      expect(findings("undelivered-wake", row.qitemId)).toBe(1);
      db.prepare("UPDATE queue_items SET state = 'done', ts_updated = ? WHERE tags LIKE ?")
        .run(closedAt, `%"${findingDedupTag("undelivered-wake", row.qitemId)}"%`);
      db.prepare("UPDATE queue_items SET ts_updated = ?, last_nudge_attempt = ? WHERE qitem_id = ?").run(updatedAt, attemptAt, row.qitemId);
      await sweep();
      return findings("undelivered-wake", row.qitemId);
    }

    it("S13: evidence newer than a finding closed at a time stored as SQLite text files a new finding", async () => {
      expect(await refiledAfterClose("2026-11-26 11:30:00", "2026-11-26T11:40:00.000Z", "2026-11-26T11:40:00.000Z")).toBe(2);
    });
    it("BDAH no-ms: S13: evidence newer than a finding closed at a time stored as ISO-Z seconds files a new finding", async () => {
      expect(await refiledAfterClose("2026-11-26T11:30:00Z", "2026-11-26T11:40:00.000Z", "2026-11-26T11:40:00.000Z")).toBe(2);
    });

    it("S13 control: evidence older than a finding closed at a time stored as SQLite text files nothing new", async () => {
      expect(await refiledAfterClose("2026-11-26 11:50:00", "2026-11-26T11:40:00.000Z", "2026-11-26T11:40:00.000Z")).toBe(1);
    });

    it("BDAH no-ms: latest updated evidence after a closed finding files a new finding", async () => {
      expect(await refiledAfterClose("2026-11-26T11:30:00.000Z", "2026-11-26T11:40:00Z", "2026-11-26T11:10:00.000Z")).toBe(2);
    });

    it("S13: the latest evidence is an update stored as SQLite text, older than the close, so nothing new is filed", async () => {
      expect(await refiledAfterClose("2026-11-26T11:30:00.000Z", "2026-11-26 11:20:00", "2026-11-26T11:10:00.000Z")).toBe(1);
    });

    it("S13: the latest evidence is the ISO attempt, not an earlier update stored as SQLite text, so a new finding is filed", async () => {
      expect(await refiledAfterClose("2026-11-26T11:30:00.000Z", "2026-11-26 11:05:00", "2026-11-26T11:40:00.000Z")).toBe(2);
    });

    /** A row closed as handed off to a successor this store does not hold, its last update stored as `updatedAt`. */
    async function closedToUnseenSuccessor(updatedAt: string): Promise<string> {
      const row = await repo.create({ sourceSession: "sender@r", destinationSession: "worker@r", body: "work" });
      repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
      repo.update({ qitemId: row.qitemId, actorSession: "worker@r", state: "done", closureReason: "handed_off_to",
        closureTarget: "qitem-20990101000000-deadbeef", transitionNote: "handed off to a successor not visible in this local store" });
      db.prepare("UPDATE queue_items SET ts_updated = ? WHERE qitem_id = ?").run(updatedAt, row.qitemId);
      await sweep();
      return row.qitemId;
    }

    it("S14: a close 23 hours ago, stored as SQLite text, is inside the 24-hour custody window and is checked", async () => {
      expect(findings("dangling-closure", await closedToUnseenSuccessor("2026-11-25 13:00:00"))).toBe(1);
    });
    it("BDAH no-ms: S14: a close 23 hours ago, stored as ISO-Z seconds, is inside the 24-hour custody window and is checked", async () => {
      expect(findings("dangling-closure", await closedToUnseenSuccessor("2026-11-25T13:00:00Z"))).toBe(1);
    });

    it("S14 control: a close 25 hours ago, stored as SQLite text, is outside the custody window", async () => {
      expect(findings("dangling-closure", await closedToUnseenSuccessor("2026-11-25 11:00:00"))).toBe(0);
    });

    it("S14 control: a close 23 hours ago, stored as ISO, is inside the custody window and is checked", async () => {
      expect(findings("dangling-closure", await closedToUnseenSuccessor("2026-11-25T13:00:00.000Z"))).toBe(1);
    });
  });

  describe("S15 workflow step deadline (workflow-deadline evaluateStepDeadline), now fixed at NOW", () => {
    const H = WORKFLOW_STEP_STUCK_THRESHOLD_SECONDS / 3600;
    /** SQLite's UTC text for `hours` before NOW. */
    const before = (hours: number): string => sqliteUtcOf(instantOf(new Date(Date.parse(NOW) - hours * 3_600_000)));
    const verdict = (packet: Partial<DeadlinePacketView>): string => evaluateStepDeadline(
      { instanceId: "wf-1", status: "active", currentFrontier: ["qitem-1"], currentStepId: "s" },
      [{ qitemId: toQitemId("qitem-1"), state: "in-progress", destinationSession: "w@r", tsCreated: NOW, claimedAt: null, closureRequiredAt: null, ...packet }],
      new Date(NOW),
    ).state;

    it("S15: a closure deadline an hour ago, stored as SQLite text, is overdue", () => {
      expect(verdict({ closureRequiredAt: before(1) })).toBe("overdue-claimed");
    });
    it("BDAH no-ms: S15: a closure deadline an hour ago, stored as ISO-Z seconds, is overdue", () => {
      expect(verdict({ closureRequiredAt: before(1).replace(" ", "T") + "Z" })).toBe("overdue-claimed");
    });
    it("S15: a claim one hour past the threshold, stored as SQLite text, is overdue", () => {
      expect(verdict({ claimedAt: before(H + 1) })).toBe("overdue-claimed");
    });
    it("BDAH no-ms: S15: a claim one hour past the threshold, stored as ISO-Z seconds, is overdue", () => {
      expect(verdict({ claimedAt: before(H + 1).replace(" ", "T") + "Z" })).toBe("overdue-claimed");
    });
    it("S15: an unclaimed in-progress row created one hour past the threshold, stored as SQLite text, is overdue", () => {
      expect(verdict({ tsCreated: before(H + 1) })).toBe("overdue-claimed");
    });
    it("BDAH no-ms: S15: an unclaimed in-progress row created one hour past the threshold, stored as ISO-Z seconds, is overdue", () => {
      expect(verdict({ tsCreated: before(H + 1).replace(" ", "T") + "Z" })).toBe("overdue-claimed");
    });
    it("S15: a pending row created one hour past the threshold, stored as SQLite text, is overdue", () => {
      expect(verdict({ state: "pending", tsCreated: before(H + 1) })).toBe("overdue-unclaimed");
    });
    it("BDAH no-ms: S15: a pending row created one hour past the threshold, stored as ISO-Z seconds, is overdue", () => {
      expect(verdict({ state: "pending", tsCreated: before(H + 1).replace(" ", "T") + "Z" })).toBe("overdue-unclaimed");
    });
    it("S15 control: a pending row created one hour inside the threshold, stored as SQLite text, is healthy", () => {
      expect(verdict({ state: "pending", tsCreated: before(H - 1) })).toBe("healthy");
    });
    it("S15 control: a closure deadline an hour ago, stored as ISO, is overdue", () => {
      expect(verdict({ closureRequiredAt: "2026-11-26T11:00:00.000Z" })).toBe("overdue-claimed");
    });
    it("S15: a closure deadline the mint cannot read is never overdue (the S1 meaning)", () => {
      expect(verdict({ closureRequiredAt: "2026-11-26T11:00:00.0Z" })).toBe("healthy");
    });
  });

  describe("S16 recovery currency (queue-recovery findQueueRecovery): a closed disposition stops counting once the original changed after it", () => {
    /** An original and a closed recovery for it, closed at `closedAt`; the original's last change is at `changedAt` (recorded before
     *  the disposition's own transition, so only the times can tell them apart) and its last failed wake at `failedAt`. */
    function recoveryAfter(closedAt: string, changedAt: string, failedAt: string | null = null): string | null {
      const ins = db.prepare(`INSERT INTO queue_items(qitem_id, ts_created, ts_updated, source_session, destination_session, state, tags, body,
        last_nudge_result, last_nudge_attempt) VALUES (?, '2026-11-26T09:00:00.000Z', ?, 'sender@r', 'worker@r', ?, ?, 'b', ?, ?)`);
      ins.run("source", "2026-11-26T09:00:00.000Z", "pending", "[]", failedAt ? "failed:x" : null, failedAt);
      ins.run("disposition", closedAt, "done", JSON.stringify([recoveryTag(toQitemId("source"))]), null, null);
      const t = db.prepare("INSERT INTO queue_transitions(qitem_id, ts, state, actor_session, transition_note) VALUES (?, ?, 'pending', 'owner@r', 'owner change')");
      t.run("source", changedAt);
      t.run("disposition", closedAt);
      return findQueueRecovery(sqliteQueuePorts(db).items, sqliteQueuePorts(db).transitions, toQitemId("source"))?.qitemId ?? null;
    }

    it("S16: an original changed after a disposition closed at a time stored as SQLite text is no longer covered by it", () => {
      expect(recoveryAfter("2026-11-26 11:00:00", "2026-11-26T11:30:00.000Z")).toBeNull();
    });
    it("BDAH no-ms: S16: an original changed after a disposition closed at a time stored as ISO-Z seconds is no longer covered by it", () => {
      expect(recoveryAfter("2026-11-26T11:00:00Z", "2026-11-26T11:30:00.000Z")).toBeNull();
    });
    it("S16: an original changed, at a time stored as SQLite text, before the disposition closed is still covered by it", () => {
      expect(recoveryAfter("2026-11-26T11:00:00.000Z", "2026-11-26 10:30:00")).toBe("disposition");
    });
    it("S16: a wake that failed, at a time stored as SQLite text, before the disposition closed leaves it current", () => {
      expect(recoveryAfter("2026-11-26T11:00:00.000Z", "2026-11-26T10:00:00.000Z", "2026-11-26 10:30:00")).toBe("disposition");
    });
    it("S16 control: an original changed after the disposition, both ISO, is no longer covered", () => {
      expect(recoveryAfter("2026-11-26T11:00:00.000Z", "2026-11-26T11:30:00.000Z")).toBeNull();
    });
    it("S16 control: a wake that failed after the disposition, both ISO, ends its cover", () => {
      expect(recoveryAfter("2026-11-26T11:00:00.000Z", "2026-11-26T10:00:00.000Z", "2026-11-26T11:30:00.000Z")).toBeNull();
    });
  });
});
