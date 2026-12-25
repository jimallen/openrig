import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { composeQueueRepository, sqliteQueuePorts, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { openSettingsStore } from "../src/adapters/node-settings-file.js";
import { runStuckSweep } from "../src/domain/queue/queue-stuck-sweep.js";
import { recoveryTag } from "../src/domain/queue/queue-recovery.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { CODEX_ACTIVITY_RUNG_INVENTORY } from "../src/domain/activity-taxonomy.js";
import { readCodexHcSelfReportEvidence } from "../src/adapters/codex-hc-self-report.js";
import { composeViewProjector } from "../src/adapters/sqlite-custom-views.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import type { QitemId } from "../src/domain/qitem-id.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { must } from "./helpers/must.js";

describe("workspaces-dp7jb: healthy long work does not raise repeated stalled-after-claim recoveries", () => {
  let db: Database.Database;
  let repo: ComposedQueueRepository;
  let ownerState: "working" | "idle-at-prompt" | "unknown";

  const advanceMinutes = (minutes: number): void => {
    vi.setSystemTime(Date.now() + minutes * 60_000);
  };

  const sweep = () =>
    runStuckSweep({
      settings: openSettingsStore(),
      hostRegistryPath: testHostRegistryPath,
      loopYield: nodeLoopYield, credentialFiles: NO_CREDENTIAL_FILES,
      queueRepo: repo,
      clock: queueClock(new Date()),
      unclaimedAgeMinutes: 60,
      resolveOrchestrator: () => "exec-cos@eztrack",
      isRegisteredHost: () => false,
    });

  const recoveriesFor = (qitemId: QitemId) =>
    repo.list({ tag: recoveryTag(qitemId), limit: 100 });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime("2026-12-14T00:00:00.000Z");
    vi.stubEnv("OPENRIG_QUEUE_PICKUP_STALL_THRESHOLD_MINUTES", "3");
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('r-ez', 'eztrack')").run();
    ownerState = "idle-at-prompt";
    const bus = new EventBus(new SqliteRigEventLog(db));
    repo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock,
      settings: openSettingsStore(),
      validateRig: () => true,
      transport: { send: () => Promise.resolve({ ok: true, verified: true }) },
    });
    repo.attachWatchdogJobsRepository(new SqliteWatchdogJobs(db, systemClock));
    repo.attachActivityReader(() => ({
      activity: ownerState,
      needsInput: { count: 0, reason: null },
      decidedBy: "self-report",
    }));
  });

  afterEach(() => {
    db.close();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("eztrack symptom: a claimed row whose owner notes every 5-10 min while idle-at-prompt between turns raises zero recoveries", async () => {
    const row = await repo.create({
      sourceSession: "exec-cos@eztrack",
      destinationSession: "verify-sec@eztrack",
      body: "Independent security review",
      nudge: false,
    });
    repo.claim({ qitemId: row.qitemId, destinationSession: "verify-sec@eztrack" });

    // Owner posts progress note at +4 min, then sits idle-at-prompt while background battery runs.
    advanceMinutes(4);
    repo.update({
      qitemId: row.qitemId,
      actorSession: "verify-sec@eztrack",
      transitionNote: "verify-sec: diary probes done; mutation battery running in background",
    });

    // Sweep at +11 min (7 min quiet since note): healthy long work, no recovery.
    advanceMinutes(7);
    await sweep();
    expect(recoveriesFor(row.qitemId)).toHaveLength(0);

    // Second note at +12 min, sweep at +21 min (9 min quiet): still healthy, no recovery.
    advanceMinutes(1);
    repo.update({
      qitemId: row.qitemId,
      actorSession: "verify-sec@eztrack",
      transitionNote: "verify-sec: battery done; full re-run running now",
    });
    advanceMinutes(9);
    await sweep();
    expect(recoveriesFor(row.qitemId)).toHaveLength(0);

    // Third note at +22 min, sweep at +26 min (4 min quiet): still healthy, no recovery.
    advanceMinutes(1);
    repo.update({
      qitemId: row.qitemId,
      actorSession: "verify-sec@eztrack",
      transitionNote: "verify-sec: reaching UI run next",
    });
    advanceMinutes(4);
    await sweep();
    expect(recoveriesFor(row.qitemId)).toHaveLength(0);
    expect(repo.getById(row.qitemId)?.pickup?.state).toBe("working");
  });

  it("working-on-hc owner raises zero recoveries across long silent work and after dropping to idle with 5-min notes", async () => {
    const seatNodeId = mintNodeId("node-verify-hc");
    const session = mintSessionName("verify-qa@eztrack");
    const svc = new SeatActivityService({
      tmux: { readPaneLastActivity: () => Promise.resolve(null) },
      defaultWindowSeconds: 3,
      clock: { now: () => c1InstantOf((() => new Date())()) },
    });
    svc.declareRungInventory({ seatNodeId, sessionName: session }, CODEX_ACTIVITY_RUNG_INVENTORY);
    let hcState: "working" | "idle" = "working";
    const reportHc = () => {
      const ev = readCodexHcSelfReportEvidence({
        terminal: {
          address: "hc://term-1",
          name: session,
          state: "live",
          labels: { "openrig.seat": session },
          argv: ["codex"],
          cwd: "/tmp",
          created_ms: Date.now(),
          screen: "",
          cols: 80,
          rows: 24,
          status: { state: hcState },
          status_ms: Date.now(),
        },
        sessionName: session,
        seatNodeId,
        nowMs: Date.now(),
        heardAtMs: Date.now(),
      });
      if (ev) svc.reportEvidence(ev);
    };
    repo.attachActivityReader((s) => (s === session ? svc.getSeatStateBySession(s) : null));

    const row = await repo.create({
      sourceSession: "exec-cos@eztrack",
      destinationSession: session,
      body: "Long review on hc terminal",
      nudge: false,
    });
    repo.claim({ qitemId: row.qitemId, destinationSession: session });
    reportHc();

    // 60 min of silent working-on-hc: zero notes, zero recoveries.
    for (let i = 0; i < 6; i++) {
      advanceMinutes(10);
      reportHc();
      await sweep();
      expect(recoveriesFor(row.qitemId)).toHaveLength(0);
    }

    // Seat finishes turn (idle-at-prompt) and posts notes every 5 minutes for 20 minutes: zero recoveries.
    hcState = "idle";
    reportHc();
    for (let i = 0; i < 4; i++) {
      repo.update({ qitemId: row.qitemId, actorSession: session, transitionNote: `progress step ${String(i + 1)}` });
      advanceMinutes(5);
      reportHc();
      await sweep();
      expect(recoveriesFor(row.qitemId)).toHaveLength(0);
    }
  });

  it("initial pickup failure (zero post-claim motion) still triggers at the 3-minute threshold and dedups to one recovery id", async () => {
    const row = await repo.create({
      sourceSession: "exec-cos@eztrack",
      destinationSession: "verify-sec@eztrack",
      body: "Unpicked-up work",
      nudge: false,
    });
    repo.claim({ qitemId: row.qitemId, destinationSession: "verify-sec@eztrack" });
    // Even if the claim transition row's timestamp is 2ms later than queue_items.claimed_at,
    // it is still the claim itself, NOT post-claim progress.
    const claimedAt = must(must(repo.getById(row.qitemId)).claimedAt);
    const plus2ms = new Date(Date.parse(claimedAt) + 2).toISOString();
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note = 'claimed'").run(plus2ms, row.qitemId);

    // Inside 3 min: still working.
    advanceMinutes(2);
    expect(repo.getById(row.qitemId)?.pickup?.state).toBe("working");
    await sweep();
    expect(recoveriesFor(row.qitemId)).toHaveLength(0);

    // At 4 min (> 3 min initial pickup threshold): stalled-after-claim, naming claim anchor.
    advanceMinutes(2);
    const stalled = must(repo.getById(row.qitemId));
    expect(stalled.pickup?.state).toBe("stalled-after-claim");
    expect(stalled.pickup?.evidence).toContain(`since claim at ${claimedAt}`);

    const first = await sweep();
    const created = first.findings.find((f) => f.qitemId === row.qitemId && f.kind === "stalled-after-claim");
    expect(created?.action).toBe("created");
    const recsAfterFirst = recoveriesFor(row.qitemId);
    expect(recsAfterFirst).toHaveLength(1);

    // Next sweep refreshes the SAME recovery id (never mints a second one).
    advanceMinutes(5);
    const second = await sweep();
    const refreshed = second.findings.find((f) => f.qitemId === row.qitemId && f.kind === "stalled-after-claim");
    expect(refreshed?.action).toBe("refreshed");
    expect(refreshed?.findingQitemId).toBe(created?.findingQitemId);
    expect(recoveriesFor(row.qitemId)).toHaveLength(1);
  });

  it("a truly abandoned row after post-claim progress stalls after the post-progress grace, reporting age from the anchor (not claim) and naming the anchor", async () => {
    const row = await repo.create({
      sourceSession: "exec-cos@eztrack",
      destinationSession: "verify-sec@eztrack",
      body: "Abandoned mid-review",
      nudge: false,
    });
    repo.claim({ qitemId: row.qitemId, destinationSession: "verify-sec@eztrack" });

    // Owner notes at +20 min, then abandons the row while idle-at-prompt.
    advanceMinutes(20);
    const noteAt = new Date().toISOString();
    repo.update({
      qitemId: row.qitemId,
      actorSession: "verify-sec@eztrack",
      transitionNote: "verify-sec: half done",
    });

    // At +49 min (29 min since note): still inside post-progress grace, and waiting.nextBackstop.dueAt agrees (noteAt + 30 min).
    advanceMinutes(29);
    const insideGrace = must(repo.getById(row.qitemId));
    expect(insideGrace.pickup?.state).toBe("working");
    expect(insideGrace.waiting?.nextBackstop.dueAt).toBe(new Date(Date.parse(noteAt) + 30 * 60_000).toISOString());
    await sweep();
    expect(recoveriesFor(row.qitemId)).toHaveLength(0);

    // Bookkeeping transition at +50 min must NOT reset the anchor.
    advanceMinutes(1);
    repo.update({
      qitemId: row.qitemId,
      actorSession: "wake-ladder@system",
      transitionNote: "wake-attempt: 1/3",
    });

    // At +52 min (32 min since note, 52 min since claim): stalled-after-claim.
    advanceMinutes(2);
    const stalled = must(repo.getById(row.qitemId));
    expect(stalled.pickup?.state).toBe("stalled-after-claim");
    expect(stalled.pickup?.evidence).toContain(`since last meaningful transition at ${noteAt}`);
    expect(stalled.pickup?.evidence).toContain("32 min");

    // ViewProjector pickup view must agree with rowToItem.
    const ports = sqliteQueuePorts(db);
    const projector = composeViewProjector(db, ports.transitions, ports.items, {
      settings: openSettingsStore(),
      clock: systemClock,
    });
    const pickupView = projector.show("pickup");
    const projected = pickupView.rows.find((r) => r["qitem_id"] === row.qitemId);
    expect(projected?.["pickup_state"]).toBe("stalled-after-claim");
    expect(String(projected?.["pickup_evidence"])).toContain(`since last meaningful transition at ${noteAt}`);

    // Sweep finding age and summary count from the anchor (32 min), NOT from claim (52 min).
    await sweep();
    const recs = recoveriesFor(row.qitemId);
    expect(recs).toHaveLength(1);
    expect(must(recs[0]).summary).toContain("(32 min)");
    expect(must(recs[0]).body).toContain("age: 32 min");
    expect(must(recs[0]).body).toContain(`since last meaningful transition at ${noteAt}`);
    expect(must(recs[0]).body).not.toContain("age: 52 min");
  });

  it("after CoS closes a stall recovery and the owner resumes posting 5-min notes, no repeated recovery storm fires with new ids", async () => {
    const row = await repo.create({
      sourceSession: "exec-cos@eztrack",
      destinationSession: "verify-sec@eztrack",
      body: "Long review",
      nudge: false,
    });
    repo.claim({ qitemId: row.qitemId, destinationSession: "verify-sec@eztrack" });

    // Initial stall (4 min, zero post-claim motion) raises one recovery.
    advanceMinutes(4);
    await sweep();
    const initial = recoveriesFor(row.qitemId);
    expect(initial).toHaveLength(1);

    // CoS closes the recovery by hand, then owner resumes with notes every 5 minutes.
    repo.update({
      qitemId: must(initial[0]).qitemId,
      actorSession: "exec-cos@eztrack",
      state: "done",
      closureReason: "no-follow-on",
      transitionNote: "seat is active",
    });

    for (let i = 0; i < 4; i++) {
      advanceMinutes(1);
      repo.update({
        qitemId: row.qitemId,
        actorSession: "verify-sec@eztrack",
        transitionNote: `review checkpoint ${String(i + 1)}`,
      });
      advanceMinutes(4);
      await sweep();
      expect(recoveriesFor(row.qitemId)).toHaveLength(1);
    }
  });

  it("heartbeat anchor names last heartbeat and uses post-progress grace", async () => {
    const row = await repo.create({
      sourceSession: "exec-cos@eztrack",
      destinationSession: "verify-sec@eztrack",
      body: "Heartbeat anchored work",
      nudge: false,
    });
    repo.claim({ qitemId: row.qitemId, destinationSession: "verify-sec@eztrack" });
    advanceMinutes(10);
    const hbAt = new Date().toISOString();
    db.prepare("UPDATE queue_items SET last_heartbeat = ? WHERE qitem_id = ?").run(hbAt, row.qitemId);

    // 10 min after heartbeat: still inside 30-min post-progress grace.
    advanceMinutes(10);
    expect(repo.getById(row.qitemId)?.pickup?.state).toBe("working");

    // 31 min after heartbeat: stalled, naming the heartbeat anchor and age from heartbeat.
    advanceMinutes(21);
    const stalled = must(repo.getById(row.qitemId));
    expect(stalled.pickup?.state).toBe("stalled-after-claim");
    expect(stalled.pickup?.evidence).toContain(`since last heartbeat at ${hbAt}`);
    await sweep();
    const recs = recoveriesFor(row.qitemId);
    expect(recs).toHaveLength(1);
    expect(must(recs[0]).body).toContain("age: 31 min");
    expect(must(recs[0]).body).toContain(`since last heartbeat at ${hbAt}`);
  });

  it("one-anchor parity: when queue_items.claimed_at and the claim transition ts differ by 2ms, waiting.nextBackstop.dueAt matches the exact moment runStuckSweep first acts", async () => {
    const row = await repo.create({
      sourceSession: "exec-cos@eztrack",
      destinationSession: "verify-sec@eztrack",
      body: "Claim timestamp drift parity",
      nudge: false,
    });
    repo.claim({ qitemId: row.qitemId, destinationSession: "verify-sec@eztrack" });

    // Simulate plain repo.claim() wall-clock tick: claim transition ts is 2ms after queue_items.claimed_at.
    const claimedAt = must(must(repo.getById(row.qitemId)).claimedAt);
    const claimedMs = Date.parse(claimedAt);
    const transitionPlus2ms = new Date(claimedMs + 2).toISOString();
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note = 'claimed'")
      .run(transitionPlus2ms, row.qitemId);

    const expectedDueMs = claimedMs + 3 * 60_000;
    const expectedDueAt = new Date(expectedDueMs).toISOString();
    const viewDueAt = must(repo.waitingView(row.qitemId)).nextBackstop.dueAt;
    expect(viewDueAt).toBe(expectedDueAt);
    expect(viewDueAt).not.toBe(new Date(claimedMs + 2 + 3 * 60_000).toISOString());

    // Exactly at waiting.nextBackstop.dueAt (ageMs === thresholdMs): sweep does not act yet.
    vi.setSystemTime(expectedDueMs);
    expect(repo.getById(row.qitemId)?.pickup?.state).toBe("working");
    const atDue = await sweep();
    expect(atDue.findings.filter((f) => f.qitemId === row.qitemId)).toHaveLength(0);
    expect(recoveriesFor(row.qitemId)).toHaveLength(0);

    // 1ms after waiting.nextBackstop.dueAt (still 1ms BEFORE transitionTs + 3 min): sweep first acts.
    vi.setSystemTime(expectedDueMs + 1);
    expect(repo.getById(row.qitemId)?.pickup?.state).toBe("stalled-after-claim");
    const justPastDue = await sweep();
    const created = justPastDue.findings.find((f) => f.qitemId === row.qitemId && f.kind === "stalled-after-claim");
    expect(created?.action).toBe("created");
    expect(recoveriesFor(row.qitemId)).toHaveLength(1);
  });
});
