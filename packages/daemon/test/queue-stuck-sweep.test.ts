import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
import { startStuckSweepScheduler } from "../src/index.js";
import { queueClock } from "./helpers/queue-clock.js";
import { readFileSync } from "node:fs";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { createDb } from "../src/db/connection.js";
// S02 (OPR.0.5.5.2) — STANDING STUCK SWEEP, RED-first. "queue overdue and queue undelivered
// are verbs someone must remember to run — nobody ran them." This slice makes the sweep a
// standing daemon loop: both halves swept on a config-keyed cadence, findings routed as rows
// to the owning seats, quiet sweeps cheap (one heartbeat, no rows), failures loud.
//
// The four finding kinds:
//   overdue-claim        — claimed-never-closed (the findOverdue half, verb unchanged);
//   undelivered-wake     — sender-believed-delivered-never-woken (the findUndelivered half),
//                          MINUS rows with a live S01 ladder (the seam: S01 makes its ladder
//                          legible on transitions exactly so this filter is derivable), PLUS
//                          the laddered-then-exhausted handback (exactly one finding);
//   unclaimed-obligation — the A1 net: created-with-destination rows carrying real
//                          obligations, unclaimed past a config-keyed age (parks excluded —
//                          state=blocked is S03 territory and legitimately waits);
//   dangling-closure     — internal compatibility key for the custody class: a terminal
//                          row whose successor cannot be verified in the local store. Its
//                          user-facing finding is verification-required/indeterminate, never
//                          a declaration of absence. Selection is by DESTINATION + obligation
//                          shape across ALL states, never by tag.
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { deriveCrossHostSuccessorId, type QueueItem } from "../src/domain/queue-repository.js";
import { sqliteQueuePorts, composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { EventBus } from "../src/domain/event-bus.js";
import { openSettingsStore } from "../src/adapters/node-settings-file.js";
import { archiveAgedTerminalTransitions } from "../src/adapters/sqlite-storage-retention.js";
import type { HumanFragment } from "../src/domain/gateway/human-registry.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { storedTimeOf } from "../src/domain/time-values.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { SYSTEM_FALLBACK_ACTOR } from "../src/domain/queue/fallback-actor.js";
import { SqliteWatchdogJobs as WatchdogJobsRepository } from "../src/adapters/sqlite-watchdog-jobs.js";
import { must } from "./helpers/must.js";

const sweepMod = () => import("../src/domain/queue/queue-stuck-sweep.js");

describe("S02 standing stuck sweep — both halves, routed findings, quiet-but-observable", () => {
  let db: Database.Database;
  let bus: EventBus;
  let repo: ComposedQueueRepository;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    bus = new EventBus(new SqliteRigEventLog(db));
    repo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
  });
  afterEach(() => {
    db.close();
  });

  async function mkRow(dest = "worker@r"): Promise<QueueItem> {
    return repo.create({ sourceSession: "sender@r", destinationSession: dest, body: "work" });
  }

  /** Fixture aging of EXISTING facts via SQL — product code never sees an injected clock. */
  function ageCreated(qitemId: string, minutes: number): void {
    const past = new Date(Date.now() - minutes * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(past, qitemId);
  }
  function ageClaim(qitemId: string, minutes: number): void {
    const past = new Date(Date.now() - minutes * 60_000).toISOString();
    const beforePast = new Date(Date.now() - (minutes + 1) * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET claimed_at = ?, ts_created = ? WHERE qitem_id = ?").run(past, beforePast, qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note = 'claimed'").run(past, qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note = 'created'").run(beforePast, qitemId);
  }
  function makeOverdue(qitemId: string): void {
    const past = new Date(Date.now() - 60 * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET closure_required_at = ? WHERE qitem_id = ?").run(past, qitemId);
  }
  function failNudge(qitemId: string): void {
    setNudgeResult(qitemId, "failed:tmux session not found", new Date());
  }
  function setNudgeResult(qitemId: string, result: string, at: Date): void {
    db.prepare(
      "UPDATE queue_items SET last_nudge_attempt = ?, last_nudge_result = ? WHERE qitem_id = ?",
    ).run(at.toISOString(), result, qitemId);
  }

  async function runSweep(overrides: Record<string, unknown> = {}) {
    const mod = await sweepMod();
    const status = mod.createStuckSweepStatus(queueClock(() => new Date()));
    const result = await mod.runStuckSweep({ clock: queueClock(() => new Date()),  hostRegistryPath: testHostRegistryPath, loopYield: nodeLoopYield, credentialFiles: NO_CREDENTIAL_FILES,
      queueRepo: repo,
      status,
      resolveOrchestrator: () => null,
      unclaimedAgeMinutes: 60,
      log: () => { return; },
      // Hermetic default: no registered hosts. Tests that exercise the
      // proof-at-write trust arm inject their own registry view.
      isRegisteredHost: () => false,
      ...overrides,
    });
    return { mod, status, result };
  }

  async function findingsFor(qitemId: string): Promise<QueueItem[]> {
    const mod = await sweepMod();
    const all = repo.list({ limit: 500 });
    return all.filter(
      (i) =>
        (i.tags ?? []).includes(mod.STUCK_SWEEP_FINDING_TAG) &&
        (i.tags ?? []).some((t) => t.endsWith(`:${qitemId}`)),
    );
  }

  describe("the daemon answers while a pass runs (workspaces-bh7w0)", () => {
    async function closedElsewhere(count: number): Promise<QueueItem[]> {
      const rows: QueueItem[] = [];
      for (let i = 0; i < count; i++) {
        const row = await mkRow();
        db.prepare("UPDATE queue_items SET state = 'handed-off', handed_off_to = 'next@r', closure_reason = 'handed_off_to', closure_target = 'missing-seat@r' WHERE qitem_id = ?").run(row.qitemId);
        rows.push(row);
      }
      return rows;
    }
    /** A parked row whose wait timer gave its notice long ago, with no answer since. */
    function parkOnOldNotice(qitemId: string): void {
      const job = new WatchdogJobsRepository(db, systemClock).register({
        policy: "periodic-reminder", targetSession: "worker@r", registeredBySession: "ops@r", intervalSeconds: 600,
        specYaml: JSON.stringify({ context: { queue_wait: { notice: { at: new Date(Date.now() - 24 * 60 * 60_000).toISOString(), deliveryStatus: "failed" } } } }),
      });
      db.prepare("UPDATE queue_items SET state = 'blocked' WHERE qitem_id = ?").run(qitemId);
      db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(new Date(Date.now() - 48 * 60 * 60_000).toISOString(), qitemId);
      db.prepare("INSERT INTO queue_transition_wakes (transition_id, qitem_id, phase, wake_kind, wake_ref) SELECT MAX(transition_id), qitem_id, 'armed', 'watchdog', ? FROM queue_transitions WHERE qitem_id = ? GROUP BY qitem_id").run(job.jobId, qitemId);
    }
    /** Runs one pass and says how many rows it read between two turns of the loop, at most. */
    async function readsBetweenYields(): Promise<{ most: number; total: number; yields: number }> {
      const reads = vi.spyOn(repo, "getById");
      let since = 0;
      let most = 0;
      let yields = 0;
      const count = (): void => { most = Math.max(most, reads.mock.calls.length - since); since = reads.mock.calls.length; };
      try {
        const { result } = await runSweep({ loopYield: { yieldToLoop: () => { yields++; count(); return Promise.resolve(); } }, custodyWindowHours: 24 });
        expect(result.outcome).not.toBe("failed");
        count();
        return { most, total: reads.mock.calls.length, yields };
      } finally { reads.mockRestore(); }
    }

    // The loops each kind of row goes through: its own, the claimed one for a claimed row, and for a row with a finding the filing and the closing one.
    it.each([["claimed", 1, 0], ["unclaimed", 1, 0], ["overdue", 4, 1], ["closed elsewhere", 3, 0], ["failed wake", 3, 1], ["waiting", 3, 0]] as const)("reads %s rows a few at a time, whatever their number", async (kind, loops, sorts) => {
      if (kind === "closed elsewhere") await closedElsewhere(30);
      else for (let i = 0; i < 30; i++) {
        const row = await mkRow();
        if (kind === "waiting") parkOnOldNotice(row.qitemId);
        else if (kind === "failed wake") failNudge(row.qitemId);
        else if (kind !== "unclaimed") repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
        if (kind === "overdue") makeOverdue(row.qitemId);
      }
      const { most, total, yields } = await readsBetweenYields();
      // And a turn before each page of a scan: 14 in a pass, one for each state each scan looks through.
      // And one before the rows of a kind that has an order are sorted.
      expect(yields).toBe(loops * 30 + 14 + sorts);
      expect(total).toBeGreaterThanOrEqual(30);
      // One row costs a handful of reads (itself, and what creating a finding on it reads), never one for each other row.
      expect(most).toBeLessThan(15);
    });

    it.each([
      ["parked", (id: string) => { db.prepare("UPDATE queue_items SET state = 'blocked' WHERE qitem_id = ?").run(id); }],
      ["claimed", (id: string) => { db.prepare("UPDATE queue_items SET claimed_at = ? WHERE qitem_id = ?").run(new Date().toISOString(), id); }],
      ["given a closure target", (id: string) => { db.prepare("UPDATE queue_items SET closure_target = 'next@r' WHERE qitem_id = ?").run(id); }],
      ["woken", (id: string) => { setNudgeResult(id, "verified", new Date()); }],
      ["given to another seat", (id: string) => { db.prepare("UPDATE queue_items SET destination_session = 'other@r' WHERE qitem_id = ?").run(id); }],
      ["removed", (id: string) => { db.prepare("DELETE FROM queue_transitions WHERE qitem_id = ?").run(id); db.prepare("DELETE FROM queue_items WHERE qitem_id = ?").run(id); }],
    ])("creates no finding on a row that was %s after the pass read it, and still creates its neighbour's", async (_change, change) => {
      const [moved, neighbour] = [await mkRow("moved@r"), await mkRow("neighbour@r")];
      for (const row of [moved, neighbour]) ageCreated(row.qitemId, 120);
      const reads = vi.spyOn(repo, "getById");
      let done = false;
      const loopYield = { yieldToLoop: () => {
        // Both rows are read: what follows is the creation of the findings.
        if (!done && [moved, neighbour].every((row) => reads.mock.calls.some(([id]) => id === row.qitemId))) { done = true; change(moved.qitemId); }
        return Promise.resolve();
      } };
      const { result } = await runSweep({ loopYield });
      expect(done).toBe(true);
      expect(result.findings.map(({ qitemId, action }) => [qitemId, action])).toEqual([[neighbour.qitemId, "created"]]);
      expect(await findingsFor(moved.qitemId)).toHaveLength(0);
    });

    it("the scheduler starts no second pass while one still runs, and starts the next one after it", async () => {
      await closedElsewhere(5);
      const passes = vi.spyOn(repo.itemReads, "overdueSweepCandidates"); // a pass looks for these once, first
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const timer = startStuckSweepScheduler({ queueRepo: repo });
      try {
        vi.advanceTimersByTime(3 * 300_000);
        for (let turn = 0; turn < 300; turn++) await new Promise((resolve) => { setImmediate(resolve); });
        expect(passes).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(300_000);
        for (let turn = 0; turn < 300; turn++) await new Promise((resolve) => { setImmediate(resolve); });
        expect(passes).toHaveBeenCalledTimes(2);
      } finally {
        if (timer) clearInterval(timer);
        vi.useRealTimers();
        passes.mockRestore();
      }
    });
  });

  it("OVERDUE HALF: a claimed-never-closed row past closure_required_at yields exactly one finding row to the claimant, evidence inline", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    makeOverdue(row.qitemId);
    const { result } = await runSweep();
    expect(result.outcome).toBe("findings");
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    const f = must(findings[0]);
    expect(f.destinationSession).toBe("worker@r"); // the seat holding the stuck obligation
    expect(f.body).toContain(row.qitemId); // row id
    expect(f.body).toMatch(/overdue|claimed/i);
    expect(f.body).toMatch(/\d+\s*min/i); // age
  });

  it("OVERDUE EVENT: standing sweep emits qitem.closure_overdue on first observation, deduplicates on subsequent sweeps, and re-emits on re-claim", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    makeOverdue(row.qitemId);

    const emitted: { type: string; [k: string]: unknown }[] = [];
    bus.subscribe((e) => emitted.push(e));

    // First sweep emits qitem.closure_overdue and records transition note
    await runSweep();
    const overdueEvents1 = emitted.filter((e) => e.type === "qitem.closure_overdue");
    expect(overdueEvents1).toHaveLength(1);
    expect(overdueEvents1[0]).toMatchObject({
      type: "qitem.closure_overdue",
      qitemId: row.qitemId,
      destinationSession: "worker@r",
    });

    const transitions1 = db.prepare(
      "SELECT * FROM queue_transitions WHERE qitem_id = ? AND transition_note = 'closure-overdue'",
    ).all(row.qitemId);
    expect(transitions1).toHaveLength(1);

    // Second sweep deduplicates: no duplicate event or transition note
    await runSweep();
    const overdueEvents2 = emitted.filter((e) => e.type === "qitem.closure_overdue");
    expect(overdueEvents2).toHaveLength(1);
    const transitions2 = db.prepare(
      "SELECT * FROM queue_transitions WHERE qitem_id = ? AND transition_note = 'closure-overdue'",
    ).all(row.qitemId);
    expect(transitions2).toHaveLength(1);

    // Unclaim and re-claim: new claim episode allows a new closure_overdue when past deadline again
    repo.unclaim(row.qitemId, "worker@r", "reassign");
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    makeOverdue(row.qitemId);

    await runSweep();
    const overdueEvents3 = emitted.filter((e) => e.type === "qitem.closure_overdue");
    expect(overdueEvents3).toHaveLength(2);
    expect(overdueEvents3[1]).toMatchObject({
      type: "qitem.closure_overdue",
      qitemId: row.qitemId,
      destinationSession: "worker@r",
    });

    // If the transition is archived into queue_transitions_archive, deduplication still holds
    db.prepare(`
      INSERT INTO queue_transitions_archive (
        transition_id, qitem_id, ts, state, transition_note,
        actor_session, closure_reason, closure_target, archived_at
      )
      SELECT transition_id, qitem_id, ts, state, transition_note,
             actor_session, closure_reason, closure_target, ?
        FROM queue_transitions WHERE qitem_id = ?
    `).run(new Date().toISOString(), row.qitemId);
    db.prepare("DELETE FROM queue_transitions WHERE qitem_id = ? AND transition_note = 'closure-overdue'").run(row.qitemId);

    await runSweep();
    const overdueEvents4 = emitted.filter((e) => e.type === "qitem.closure_overdue");
    expect(overdueEvents4).toHaveLength(2);
  });

  it("uses the injected transition evidence for the finding display", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    makeOverdue(row.qitemId);
    vi.spyOn(repo.transitionLog, "sweepLastTransitionOf").mockReturnValue({ note: "injected evidence", at: storedTimeOf("raw time") });
    await runSweep();
    expect(must((await findingsFor(row.qitemId))[0]).body).toContain("last transition: injected evidence at raw time");
  });

  it("uses injected live ladder facts to suppress an undelivered wake finding", async () => {
    const row = await mkRow(); failNudge(row.qitemId);
    vi.spyOn(repo.transitionLog, "sweepLadderNotesOf").mockReturnValue(["wake-attempt: injected"]);
    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("uses injected custody-verification facts to suppress the matching finding", async () => {
    const row = await mkRow(); const missing = "qitem-20990101000000-injected";
    repo.update({ qitemId: row.qitemId, actorSession: "worker@r", state: "done", closureReason: "handed_off_to", closureTarget: missing });
    vi.spyOn(repo.transitionLog, "custodyVerificationNotesOf").mockReturnValue([`custody-verified: ${missing} confirmed`]);
    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("keeps better-sqlite3 out of queue-stuck-sweep", () => {
    const src = readFileSync(new URL("../src/domain/queue/queue-stuck-sweep.ts", import.meta.url), "utf8");
    expect(src).not.toContain("better-sqlite3");
  });

  it("reports a failed sweep when transition evidence cannot be read", async () => {
    const row = await mkRow(); failNudge(row.qitemId);
    vi.spyOn(repo.transitionLog, "sweepLadderNotesOf").mockImplementation(() => { throw new Error("evidence unavailable"); });
    const result = (await runSweep()).result;
    expect(result.outcome).toBe("failed");
    expect(result.error).toContain("evidence unavailable");
  });

  it("reports a failed sweep when custody verification evidence cannot be read", async () => {
    const row = await mkRow();
    repo.update({ qitemId: row.qitemId, actorSession: "worker@r", state: "done", closureReason: "handed_off_to", closureTarget: "qitem-20990101000000-missing" });
    vi.spyOn(repo.transitionLog, "custodyVerificationNotesOf").mockImplementation(() => { throw new Error("custody evidence unavailable"); });
    const result = (await runSweep()).result;
    expect(result.outcome).toBe("failed");
    expect(result.error).toContain("custody evidence unavailable");
  });

  it("reports a failed sweep when last-transition evidence cannot be read", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    makeOverdue(row.qitemId);
    vi.spyOn(repo.transitionLog, "sweepLastTransitionOf").mockImplementation(() => { throw new Error("last-transition evidence unavailable"); });
    const result = (await runSweep()).result;
    expect(result.outcome).toBe("failed");
    expect(result.error).toContain("last-transition evidence unavailable");
  });

  it("OVERDUE FINDING LAST TRANSITION: shows claimant's last transition, skipping daemon closure-overdue note", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      transitionNote: "investigating edge case",
    });
    makeOverdue(row.qitemId);

    await runSweep();
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(must(findings[0]).body).toContain("last transition: investigating edge case at");
    expect(must(findings[0]).body).not.toContain("last transition: closure-overdue");
  });

  // workspaces-yill: the sweep's line reads the one bookkeeping list, so a blocker wake attempt (queue@system) is skipped too.
  it("OVERDUE FINDING LAST TRANSITION: skips a blocker wake attempt (queue@system) as bookkeeping, like the other reserved actors", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    repo.update({ qitemId: row.qitemId, actorSession: "worker@r", transitionNote: "investigating edge case" });
    db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, transition_note, actor_session) VALUES (?, ?, 'in-progress', ?, 'queue@system')")
      .run(row.qitemId, new Date().toISOString(), "blocker qi-x wake attempted; delivery=delivered");
    makeOverdue(row.qitemId);

    await runSweep();
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(must(findings[0]).body).toContain("last transition: investigating edge case at");
    expect(must(findings[0]).body).not.toContain("wake attempted");
  });

  it("OVERDUE SWEEP ERROR RESILIENCE: recordClosureOverdue write failure does not crash sweep or drop findings", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    makeOverdue(row.qitemId);

    const logLines: string[] = [];
    const origRecord = repo.recordClosureOverdue.bind(repo);
    repo.recordClosureOverdue = () => {
      throw new Error("SQLITE_BUSY: database is locked");
    };

    try {
      const { result } = await runSweep({ log: (msg: string) => logLines.push(msg) });
      expect(result.outcome).toBe("findings");
      const findings = await findingsFor(row.qitemId);
      expect(findings).toHaveLength(1);
      expect(logLines.some((l) => l.includes("failed to record closure-overdue") && l.includes("SQLITE_BUSY"))).toBe(true);
    } finally {
      repo.recordClosureOverdue = origRecord;
    }
  });

  it("uses injected seat-successor evidence to suppress the custody finding", async () => {
    const row = await mkRow();
    repo.update({ qitemId: row.qitemId, actorSession: "worker@r", state: "done", closureReason: "handed_off_to", closureTarget: "next@r" });
    vi.spyOn(repo.itemReads, "hasSweepSeatSuccessor").mockReturnValue(true);
    await runSweep(); expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("uses injected unreadable successor evidence in the custody finding", async () => {
    const row = await mkRow();
    repo.update({ qitemId: row.qitemId, actorSession: "worker@r", state: "done", closureReason: "handed_off_to", closureTarget: "next@r" });
    vi.spyOn(repo.itemReads, "unreadableSweepSeatSuccessors").mockReturnValue([mintQitemId("damaged-successor")]);
    await runSweep(); expect(must((await findingsFor(row.qitemId))[0]).body).toContain("damaged-successor");
  });

  it("uses injected dedup evidence when routing a finding", async () => {
    const row = await mkRow(); ageCreated(row.qitemId, 120);
    vi.spyOn(repo.itemReads, "sweepFindingByDedupTag").mockReturnValue({ qitemId: mintQitemId("injected-finding"), state: "pending", updatedAt: storedTimeOf("raw time") });
    const { result } = await runSweep();
    expect(result.findings.some(f => f.qitemId === row.qitemId && f.findingQitemId === "injected-finding" && f.action === "refreshed")).toBe(true);
  });

  it("uses injected open finding facts for resolution", async () => {
    const row = await mkRow(); ageCreated(row.qitemId, 120); await runSweep();
    const finding = must((await findingsFor(row.qitemId))[0]);
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(new Date().toISOString(), row.qitemId);
    vi.spyOn(repo.itemReads, "openSweepFindings").mockReturnValue({ rows: [], next: null });
    await runSweep(); expect(repo.getById(finding.qitemId)?.state).toBe("pending");
  });

  it("keeps successor read errors inconclusive and finding read errors loud", async () => {
    const row = await mkRow();
    repo.update({ qitemId: row.qitemId, actorSession: "worker@r", state: "done", closureReason: "handed_off_to", closureTarget: "next@r" });
    vi.spyOn(repo.itemReads, "hasSweepSeatSuccessor").mockImplementation(() => { throw new Error("successor unreadable"); });
    vi.spyOn(repo.itemReads, "unreadableSweepSeatSuccessors").mockImplementation(() => { throw new Error("successor unreadable"); });
    expect((await runSweep()).result.outcome).toBe("findings"); expect(await findingsFor(row.qitemId)).toHaveLength(1);
    vi.spyOn(repo.itemReads, "openSweepFindings").mockImplementation(() => { throw new Error("findings unreadable"); });
    const failed = (await runSweep()).result; expect(failed.outcome).toBe("failed"); expect(failed.error).toContain("findings unreadable");
  });

  it("reports a failed sweep when dedup finding lookup cannot be read", async () => {
    const row = await mkRow(); ageCreated(row.qitemId, 120);
    vi.spyOn(repo.itemReads, "sweepFindingByDedupTag").mockImplementation(() => { throw new Error("dedup finding unreadable"); });
    const failed = (await runSweep()).result;
    expect(failed.outcome).toBe("failed");
    expect(failed.error).toContain("dedup finding unreadable");
  });

  it("uses injected claimed candidates for the stalled-claim scan", async () => {
    const row = await mkRow(); repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" }); ageClaim(row.qitemId, 60);
    expect(must(repo.getById(row.qitemId)).pickup?.state).toBe("stalled-after-claim");
    vi.spyOn(repo.itemReads, "claimedSweepCandidates").mockReturnValue({ rows: [], next: null });
    await runSweep(); expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("uses injected unclaimed candidates for the unclaimed scan", async () => {
    const row = await mkRow(); ageCreated(row.qitemId, 120);
    vi.spyOn(repo.itemReads, "unclaimedSweepCandidates").mockReturnValue({ rows: [], next: null });
    await runSweep(); expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("uses injected custody candidates to decide which closed rows to inspect", async () => {
    const row = await mkRow();
    repo.update({ qitemId: row.qitemId, actorSession: "worker@r", state: "done", closureReason: "handed_off_to", closureTarget: "qitem-missing" });
    vi.spyOn(repo.itemReads, "custodySweepCandidates").mockReturnValue({ rows: [], next: null });
    await runSweep(); expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("uses injected dangling tag texts to keep old custody rows in scope", async () => {
    const row = await mkRow(); const old = "2020-01-01T00:00:00Z";
    repo.update({ qitemId: row.qitemId, actorSession: "worker@r", state: "done", closureReason: "handed_off_to", closureTarget: "qitem-missing" });
    db.prepare("UPDATE queue_items SET ts_updated = ? WHERE qitem_id = ?").run(old, row.qitemId);
    vi.spyOn(repo.itemReads, "openDanglingSweepTagTexts").mockReturnValue({ rows: [JSON.stringify([`stuck-sweep:dangling-closure:${row.qitemId}`])], next: null });
    await runSweep(); expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("reports a failed sweep when candidate evidence cannot be read", async () => {
    vi.spyOn(repo.itemReads, "claimedSweepCandidates").mockImplementation(() => { throw new Error("candidate evidence unavailable"); });
    const result = (await runSweep()).result;
    expect(result.outcome).toBe("failed"); expect(result.error).toContain("candidate evidence unavailable");
  });

  it.each(["unclaimedSweepCandidates", "openDanglingSweepTagTexts", "custodySweepCandidates"] as const)(
    "reports a failed sweep when %s cannot be read",
    async (method) => {
      vi.spyOn(repo.itemReads, method).mockImplementation(() => { throw new Error(`${method} unavailable`); });
      const result = (await runSweep()).result;
      expect(result.outcome).toBe("failed");
      expect(result.error).toContain(`${method} unavailable`);
    },
  );

  it("S04 PICKUP SEAM: stalled-after-claim routes one finding to the claimant and later motion auto-closes it", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    ageClaim(row.qitemId, 60);
    expect(must(repo.getById(row.qitemId)).pickup?.state).toBe("stalled-after-claim");

    const first = await runSweep();
    expect(first.result.findings).toContainEqual(expect.objectContaining({
      kind: "stalled-after-claim",
      qitemId: row.qitemId,
      action: "created",
    }));
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(must(findings[0]).destinationSession).toBe("worker@r");

    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      transitionNote: "resumed work",
    });
    expect(must(repo.getById(row.qitemId)).pickup?.state).toBe("working");
    const second = await runSweep();
    expect(second.result.findings).toContainEqual(expect.objectContaining({
      kind: "stalled-after-claim",
      qitemId: row.qitemId,
      action: "closed",
    }));
    expect((await findingsFor(row.qitemId))[0]).toMatchObject({
      state: "done",
      closureReason: "no-follow-on",
    });
  });

  it("UNDELIVERED HALF: a pending row whose nudge failed yields exactly one finding routed to the destination's orchestrator", async () => {
    const row = await mkRow();
    failNudge(row.qitemId);
    const { result } = await runSweep({ resolveOrchestrator: () => "orch@r" });
    expect(result.outcome).toBe("findings");
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    // Nobody holds an undelivered obligation — it routes to the owner's orchestrator.
    expect(must(findings[0]).destinationSession).toBe("orch@r");
    expect(must(findings[0]).body).toContain(row.qitemId);
    expect(must(findings[0]).evidenceRef).toBe(`rig queue show ${row.qitemId}`);
  });

  it.each(["human@host", "human-owner@kernel"])("a finding for %s carries real source evidence, stays unroutable, dedupes, and resolves", async (destinationSession) => {
    // Disable the repository's pre-topology transport shortcut. Resolution is
    // real; the injected transport must never receive these unknown addresses.
    db.prepare("INSERT INTO rigs(id,name) VALUES ('fixture-rig','r')").run();
    db.prepare("INSERT INTO nodes(id,rig_id,logical_id,runtime,profile) VALUES ('fixture-node','fixture-rig','worker','codex','none')").run();
    const sent: string[] = [];
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock,
      validateRig: () => true,
      loadHumanRegistry: () => ({ ok: true, entities: [] }),
      transport: { send: (destination) => { sent.push(destination); return Promise.resolve({ ok: true, verified: true }); } },
    });
    const source = await mkRow();
    const row = await repo.create({
      sourceSession: "sender@r", destinationSession, body: "An actual work row awaits a decision",
      summary: "Fixture decision", evidenceRef: `rig queue show ${source.qitemId}`,
    });
    expect(row.lastNudgeResult).toMatch(/^unroutable:/);
    const first = await runSweep();
    expect(first.result.outcome).toBe("findings");
    expect(first.status.snapshot()).toMatchObject({ lastOutcome: "findings", lastError: null });
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    const finding = must(findings[0]);
    expect(finding.evidenceRef).toBe(`rig queue show ${row.qitemId}`);
    expect(repo.getById(mintQitemId(must(finding.evidenceRef).slice("rig queue show ".length)))?.body).toBe(row.body);
    expect(finding.destinationSession).toBe(destinationSession);
    expect(finding.lastNudgeResult).toMatch(/^unroutable:/);
    expect(sent).toEqual([]);

    expect((await runSweep()).result.findings).toContainEqual(expect.objectContaining({ findingQitemId: finding.qitemId, action: "refreshed" }));
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
    repo.update({ qitemId: row.qitemId, actorSession: row.sourceSession, state: "done", closureReason: "no-follow-on", transitionNote: "fixture resolved" });
    expect((await runSweep()).result.findings).toContainEqual(expect.objectContaining({ findingQitemId: finding.qitemId, action: "closed" }));
    expect(repo.getById(finding.qitemId)).toMatchObject({ state: "done", closureReason: "no-follow-on" });

    await expect(repo.create({ sourceSession: "sender@r", destinationSession, body: "Missing evidence", summary: "Decision" }))
      .rejects.toMatchObject({ code: "human_route_fields_required" });
  });

  // z7 (Jim, 2026-10-28): human@kernel is the operator's local inbox, a held destination. The live specimen was
  // an "unroutable:" nudge that the undelivered half turned into qitem-recovery rows routed back to the same inbox.
  describe("z7 local human inbox: an item waiting on the operator is not stuck", () => {
    function inboxRepo(): void {
      // A real topology (so the repository's empty-topology shortcut is off) and an empty human registry.
      db.prepare("INSERT INTO rigs(id,name) VALUES ('fixture-rig','r')").run();
      db.prepare("INSERT INTO nodes(id,rig_id,logical_id,runtime,profile) VALUES ('fixture-node','fixture-rig','worker','codex','none')").run();
      repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock,
        validateRig: () => true,
        loadHumanRegistry: () => ({ ok: true, entities: [] }),
        transport: { send: () => Promise.resolve({ ok: true, verified: true }) },
      });
    }
    const toInbox = (body: string) => repo.create({
      sourceSession: "sender@r", destinationSession: "human@kernel", body,
      summary: "Question for Jim", evidenceRef: "rig queue show qitem-x",
    });

    it("a pending row to human@kernel that is old and unclaimed yields no finding (the A1 net), while a worker row of the same age does", async () => {
      inboxRepo();
      const held = await toInbox("An RSI question");
      const worker = await mkRow();
      expect(must(repo.getById(held.qitemId)).lastNudgeResult ?? "").not.toMatch(/^unroutable:/);
      ageCreated(held.qitemId, 600);
      ageCreated(worker.qitemId, 600);
      await runSweep();
      expect(await findingsFor(held.qitemId)).toHaveLength(0);
      expect(await findingsFor(worker.qitemId)).toHaveLength(1);
    });

    it("the sweep asks the resolver, not the string: a registered human or a pane that resolves human@kernel keeps its finding", async () => {
      // A registry entry whose id is "human" makes human@kernel a registry alias (gateway-routable), not the local inbox.
      db.prepare("INSERT INTO rigs(id,name) VALUES ('fixture-rig','r')").run();
      db.prepare("INSERT INTO nodes(id,rig_id,logical_id,runtime,profile) VALUES ('fixture-node','fixture-rig','worker','codex','none')").run();
      const registered: HumanFragment = { entityId: "human", class: "human", displayName: "Registered", address: "human@external",
        connectorBindings: [{ kind: "slack", connectorRef: "slack-main", secretsRef: "vault:slack-main", role: "primary" }], prefs: { deliveryClass: "A" } };
      repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock,
        validateRig: () => true,
        loadHumanRegistry: () => ({ ok: true, entities: [registered] }),
        transport: { send: () => Promise.resolve({ ok: true, verified: true }) },
      });
      const aliased = await toInbox("Registered human named human");
      ageCreated(aliased.qitemId, 600);
      await runSweep();
      expect(await findingsFor(aliased.qitemId)).toHaveLength(1);

      // And a real pane bound to human@kernel.
      db.prepare("INSERT INTO sessions (id, node_id, session_name) VALUES ('sess-h', 'fixture-node', 'human@kernel')").run();
      db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session) VALUES ('binding-h', 'fixture-node', 'tmux', 'human@kernel')").run();
      repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock,
        validateRig: () => true,
        loadHumanRegistry: () => ({ ok: true, entities: [] }),
        transport: { send: () => Promise.resolve({ ok: true, verified: true }) },
      });
      expect(repo.classifyDestinationOf("human@kernel").class).toBe("pane-bound");
      const paned = await toInbox("Pane bound human@kernel");
      ageCreated(paned.qitemId, 600);
      await runSweep();
      expect(await findingsFor(paned.qitemId)).toHaveLength(1);
    });

    it("an older human@kernel row that still carries the pre-inbox unroutable literal yields no finding (the undelivered half), while a failed worker row does", async () => {
      inboxRepo();
      const legacy = await toInbox("Created before the inbox existed");
      setNudgeResult(legacy.qitemId, "unroutable: 'human@kernel' has no terminal transport on this daemon and names no registered human", new Date());
      const worker = await mkRow();
      failNudge(worker.qitemId);
      await runSweep();
      expect(await findingsFor(legacy.qitemId)).toHaveLength(0);
      expect(await findingsFor(worker.qitemId)).toHaveLength(1);
    });
  });

  it("DESTINATION-NOT-TAG: a completely tagless stuck row is found (the 0.5.3 lesson's exact shape)", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    makeOverdue(row.qitemId);
    db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run("[]", row.qitemId);
    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("LOCAL-MISS HONEST: an unresolved local successor is verification-required, never declared dead or paired with a history-mutation instruction", async () => {
    const unresolved = await mkRow();
    repo.claim({ qitemId: unresolved.qitemId, destinationSession: "worker@r" });
    const missing = "qitem-20990101000000-deadbeef";
    repo.update({
      qitemId: unresolved.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: missing,
      transitionNote: "handed off to a successor not visible in this local store",
    });

    await runSweep();
    const findings = await findingsFor(unresolved.qitemId);
    expect(findings).toHaveLength(1);
    expect(must(findings[0]).body).toContain(missing);
    expect(must(findings[0]).body).toMatch(/verification.required|indeterminate/i);
    expect(must(findings[0]).body).toContain("OPENRIG_URL=<registered-host> rig queue show");
    expect(must(findings[0]).body).not.toMatch(/does not exist|dangling/i);
    expect(must(findings[0]).body).not.toMatch(/Resolve the underlying row|rewrite the historical row/i);

    const successor = await repo.create({
      qitemId: mintQitemId("qitem-20990101000000-livefeed"),
      sourceSession: "worker@r",
      destinationSession: "next@r",
      body: "successor",
    });
    const resolved = await mkRow();
    repo.claim({ qitemId: resolved.qitemId, destinationSession: "worker@r" });
    repo.update({
      qitemId: resolved.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: successor.qitemId,
      transitionNote: "handed off to a locally visible successor",
    });
    await runSweep();
    expect(await findingsFor(resolved.qitemId)).toHaveLength(0);
  });

  it("COMMA SPLIT: fully local fan-out is clean; a partial local miss names only the member requiring verification", async () => {
    const a = await repo.create({ qitemId: mintQitemId("qitem-local-a"), sourceSession: "worker@r", destinationSession: "a@r", body: "a" });
    const b = await repo.create({ qitemId: mintQitemId("qitem-local-b"), sourceSession: "worker@r", destinationSession: "b@r", body: "b" });
    const complete = await mkRow();
    repo.update({
      qitemId: complete.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: `${a.qitemId},${b.qitemId}`,
    });
    const partial = await mkRow();
    const missing = "qitem-local-missing";
    repo.update({
      qitemId: partial.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: `${a.qitemId},${missing}`,
    });

    await runSweep();
    expect(await findingsFor(complete.qitemId)).toHaveLength(0);
    const findings = await findingsFor(partial.qitemId);
    expect(findings).toHaveLength(1);
    expect(must(findings[0]).body).toContain(missing);
    expect(must(findings[0]).body).not.toContain(a.qitemId);
  });

  it("HOST-QUALIFIED KEY: a foreign successor is classified without a local lookup, for closed source rows", async () => {
    const row = await mkRow();
    const foreign = "qitem-xh-0123456789abcdef@vps-b";
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: foreign,
    });
    await runSweep();
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(must(findings[0]).body).toContain(foreign);
    expect(must(findings[0]).body).toMatch(/verification.required|indeterminate/i);
  });

  it("IDEMPOTENT REFRESH: three consecutive sweeps over an unresolved finding keep ONE open finding row without manufacturing progress", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    makeOverdue(row.qitemId);
    await runSweep();
    await runSweep();
    const { result } = await runSweep();
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(result.findings.some((f) => f.action === "refreshed")).toBe(true);
    const transitions = db
      .prepare("SELECT transition_note FROM queue_transitions WHERE qitem_id = ? ORDER BY ts")
      .all(must(findings[0]).qitemId) as { transition_note: string | null }[];
    expect(transitions.some((t) => /refresh/i.test(t.transition_note ?? ""))).toBe(false);
  });

  it("REMINT PINNED: closing a finding while its evidence is unchanged suppresses the next sweep", async () => {
    const row = await mkRow();
    failNudge(row.qitemId);
    await runSweep();
    const first = must((await findingsFor(row.qitemId))[0]);
    repo.update({
      qitemId: first.qitemId,
      actorSession: first.destinationSession,
      state: "done",
      closureReason: "no-follow-on",
      transitionNote: "verified and closed",
    });

    const next = await runSweep();
    expect(next.result.findings).not.toContainEqual(expect.objectContaining({ qitemId: row.qitemId, action: "created" }));
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("NEW EVIDENCE + RECUR AFTER AUTO-CLOSE: a newer nudge row-field timestamp mints exactly one successor finding without any underlying transition", async () => {
    const row = await mkRow();
    const initial = new Date(Date.now() - 60_000);
    setNudgeResult(row.qitemId, "failed:first", initial);
    await runSweep();

    setNudgeResult(row.qitemId, "verified", new Date());
    await runSweep();
    expect(must((await findingsFor(row.qitemId))[0]).state).toBe("done");

    const futureEvidence = new Date(Date.now() + 60_000);
    setNudgeResult(row.qitemId, "failed:recurred", futureEvidence);
    const beforeTransitions = repo.transitionLog.listForQitem(row.qitemId).length;
    const recur = await runSweep();
    expect(recur.result.findings).toContainEqual(expect.objectContaining({
      kind: "undelivered-wake",
      qitemId: row.qitemId,
      action: "created",
    }));
    expect(await findingsFor(row.qitemId)).toHaveLength(2);
    expect(repo.transitionLog.listForQitem(row.qitemId)).toHaveLength(beforeTransitions);
  });

  it("OPEN FINDING WINS: an open finding is refreshed even when an older closed watermark exists for the same row and kind", async () => {
    const row = await mkRow();
    setNudgeResult(row.qitemId, "failed:first", new Date(Date.now() - 120_000));
    await runSweep();
    const closed = must((await findingsFor(row.qitemId))[0]);
    repo.update({
      qitemId: closed.qitemId,
      actorSession: closed.destinationSession,
      state: "done",
      closureReason: "no-follow-on",
    });
    setNudgeResult(row.qitemId, "failed:new", new Date(Date.now() + 60_000));
    await runSweep();
    const open = must((await findingsFor(row.qitemId)).find((f) => f.state === "pending"));

    const again = await runSweep();
    expect(again.result.findings).toContainEqual(expect.objectContaining({
      findingQitemId: open.qitemId,
      action: "refreshed",
    }));
    expect((await findingsFor(row.qitemId)).filter((f) => f.state === "pending")).toHaveLength(1);
  });

  it("EXACTLY-ONCE UNDER CONCURRENCY: two overlapping sweeps mint one finding row", async () => {
    const row = await mkRow();
    failNudge(row.qitemId);
    let arrivals = 0;
    let release!: () => void;
    const barrier: Promise<void> = new Promise((resolve) => { release = resolve; });
    const origCreate = repo.create.bind(repo);
    const createSpy = vi.spyOn(repo, "create").mockImplementation(async (...args) => {
      arrivals += 1;
      if (arrivals === 2) release();
      await barrier;
      return origCreate(...args);
    });

    try {
      await Promise.all([
        runSweep({ queueRepo: repo }),
        runSweep({ queueRepo: repo }),
      ]);
    } finally {
      createSpy.mockRestore();
    }
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("RESOLUTION CLOSES: when the underlying row resolves, the next sweep closes the finding with its reason", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    makeOverdue(row.qitemId);
    await runSweep();
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "no-follow-on",
      transitionNote: "finished the work",
    });
    await runSweep();
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(must(findings[0]).state).toBe("done");
    expect(must(findings[0]).closureReason).toBeTruthy();
  });

  it("QUIET IS CHEAP: a clean sweep creates zero rows and records one observable heartbeat", async () => {
    const before = (db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n;
    const { status, result } = await runSweep();
    expect(result.outcome).toBe("clean");
    const after = (db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n;
    expect(after).toBe(before);
    const snap = status.snapshot();
    expect(snap.lastSweepAt).toBeTruthy();
    expect(snap.lastOutcome).toBe("clean");
  });

  it("FAILURE IS LOUD: a sweep that cannot run records a named error on the status surface, never a silent skip", async () => {
    const prepare = vi.spyOn(db, "prepare").mockImplementation(() => { throw new Error("sweep database unreadable"); });
    const mod = await sweepMod();
    const status = mod.createStuckSweepStatus(queueClock(() => new Date()));
    const loud: string[] = [];
    const result = await mod.runStuckSweep({ clock: queueClock(() => new Date()),  hostRegistryPath: testHostRegistryPath, loopYield: nodeLoopYield, credentialFiles: NO_CREDENTIAL_FILES,
      queueRepo: repo,
      status,
      resolveOrchestrator: () => null,
      unclaimedAgeMinutes: 60,
      log: (line: string) => loud.push(line),
    });
    prepare.mockRestore();
    expect(result.outcome).toBe("failed");
    expect(result.error).toBeTruthy();
    const snap = status.snapshot();
    expect(snap.lastOutcome).toBe("failed");
    expect(snap.lastError).toBeTruthy();
    expect(loud.length).toBeGreaterThan(0); // the loudness is emitted, not just stored
  });

  it("delegates watchdog jobs connection checks to QueueRepository", () => {
    const other = new Database(":memory:");
    try {
      expect(() => { repo.attachWatchdogJobsRepository(sqliteQueuePorts(other).watchdogJobs); })
        .toThrow("watchdog jobs must use the same database connection as db");
    } finally { other.close(); }
  });

  it("S01 SEAM — LIVE LADDER SKIPPED: an undelivered row whose transitions carry a live ladder marker produces no finding (S01 owns it)", async () => {
    const mod = await sweepMod();
    expect(mod.LADDER_ATTEMPT_PREFIX).toBe("wake-attempt:");
    expect(mod.LADDER_EXHAUSTED_PREFIX).toBe("ladder-exhausted:");
    const row = await mkRow();
    failNudge(row.qitemId);
    repo.update({
      qitemId: row.qitemId,
      actorSession: "sender@r",
      transitionNote: `${mod.LADDER_ATTEMPT_PREFIX} 1 failed:tmux session not found`,
    });
    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("S01 SEAM — EXHAUSTED HANDBACK CAUGHT: a laddered-then-exhausted row is the sweep's net again — exactly one finding", async () => {
    const mod = await sweepMod();
    const row = await mkRow();
    failNudge(row.qitemId);
    repo.update({
      qitemId: row.qitemId,
      actorSession: "sender@r",
      transitionNote: `${mod.LADDER_ATTEMPT_PREFIX} 3 failed:tmux session not found`,
    });
    repo.update({
      qitemId: row.qitemId,
      actorSession: "sender@r",
      transitionNote: `${mod.LADDER_EXHAUSTED_PREFIX} cap reached after 3 attempts`,
    });
    await runSweep();
    await runSweep(); // handback still dedups: never double-reported
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("S01 SEAM — LATEST MARKER WINS: attempt → exhausted → attempt is live again and skipped", async () => {
    const mod = await sweepMod();
    const row = await mkRow();
    failNudge(row.qitemId);
    for (const transitionNote of [
      `${mod.LADDER_ATTEMPT_PREFIX} 1`,
      `${mod.LADDER_EXHAUSTED_PREFIX} old cycle exhausted`,
      `${mod.LADDER_ATTEMPT_PREFIX} 1 new cycle`,
    ]) {
      repo.update({ qitemId: row.qitemId, actorSession: "sender@r", transitionNote });
    }
    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("A1 NET — UNCLAIMED OBLIGATION: a created-with-destination row unclaimed past the age threshold is found; a fresh one and a parked one are not", async () => {
    const stale = await mkRow();
    ageCreated(stale.qitemId, 120);
    const fresh = await mkRow();
    const parked = await mkRow();
    repo.update({
      qitemId: parked.qitemId,
      actorSession: "sender@r",
      state: "blocked",
      blockedOn: stale.qitemId,
      transitionNote: "parked on blocker",
    });
    ageCreated(parked.qitemId, 120);
    const { result } = await runSweep({ resolveOrchestrator: () => "orch@r" });
    expect(result.outcome).toBe("findings");
    const staleFindings = await findingsFor(stale.qitemId);
    expect(staleFindings).toHaveLength(1);
    expect(must(staleFindings[0]).destinationSession).toBe("orch@r");
    expect(await findingsFor(fresh.qitemId)).toHaveLength(0);
    expect(await findingsFor(parked.qitemId)).toHaveLength(0); // parks legitimately wait (S03 territory)
  });

  it("A1 NET — GRACE RESTARTS ON RETURN TO PENDING (workspaces-m0u9): an old row that came back to pending recently is not stuck; one that came back long ago is", async () => {
    const recent = await mkRow();
    const longAgo = await mkRow();
    for (const row of [recent, longAgo]) {
      repo.update({ qitemId: row.qitemId, actorSession: "sender@r", state: "blocked", blockedOn: "external", transitionNote: "parked" });
      repo.update({ qitemId: row.qitemId, actorSession: "sender@r", state: "pending", transitionNote: "back to the queue" });
      ageCreated(row.qitemId, 180);
    }
    const past = new Date(Date.now() - 90 * 60_000).toISOString();
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(past, longAgo.qitemId);
    await runSweep({ resolveOrchestrator: () => "orch@r" });
    expect(await findingsFor(recent.qitemId)).toHaveLength(0);
    expect(await findingsFor(longAgo.qitemId)).toHaveLength(1);
  });

  it("NO CASCADE: finding rows never themselves produce findings — a re-sweep after routing mints zero new rows", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    makeOverdue(row.qitemId);
    await runSweep();
    const afterFirst = (db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n;
    // Age the finding row itself past the unclaimed threshold — still not swept (self-exclusion).
    const findings = await findingsFor(row.qitemId);
    ageCreated(must(findings[0]).qitemId, 120);
    await runSweep();
    const afterSecond = (db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n;
    expect(afterSecond).toBe(afterFirst);
  });

  it("DEFAULT ORCHESTRATOR RESOLUTION: production identity shapes resolve through the durable session binding — dotted logical ids, dash-form canonical sessions, no string derivation", async () => {
    // The live-fleet shape (review-r2 fix round): `orch-lead@r` binds a node whose
    // logical_id is `orch.lead` — the two forms are defined independently; the durable
    // link is the sessions-table binding, never a string transform.
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig1', 'r')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('n-orch', 'rig1', 'orch.lead')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('n-worker', 'rig1', 'worker.b2')").run();
    db.prepare(
      "INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s-orch', 'n-orch', 'orch-lead@r', 'running')",
    ).run();
    db.prepare(
      "INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s-worker', 'n-worker', 'worker-b2@r', 'running')",
    ).run();
    db.prepare(
      "INSERT INTO edges (id, rig_id, source_id, target_id, kind) VALUES ('e1', 'rig1', 'n-orch', 'n-worker', 'delegates_to')",
    ).run();
    const row = await mkRow("worker-b2@r");
    failNudge(row.qitemId);
    const recoveryOwner = vi.spyOn(repo.waitingRecoveryOwner, "resolve");
    await runSweep({ resolveOrchestrator: undefined }); // exercise the default
    expect(recoveryOwner).toHaveBeenCalledWith("worker-b2@r");
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    // The parent's CURRENT canonical session binding — never a synthesized logical_id@rig.
    expect(must(findings[0]).destinationSession).toBe("orch-lead@r");
  });

  // ——— S02 detector-family continuation (row c2172d32): a host-qualified target written by
  // the cross-host close is proof-at-write (routes/queue.ts creates the successor on the
  // registered host FIRST and closes second), and a manual registered-host read earns a
  // durable custody-verified disposition. Both silence the eternal verification-required
  // refresh; unregistered hosts and unverified local misses stay the honest indeterminate
  // class, and true local dangling detection plus auto-close are preserved.

  it("TRUSTED HOST-QUALIFIED: the real cross-host close's derived key on a REGISTERED host is custody evidence at write time — no finding", async () => {
    // The exact write the forwarding route performs AFTER its successor-create
    // succeeded (routes/queue.ts: forwardQueueWrite first, close second): the
    // deterministic derived successor id + the host qualifier + handed_off_to.
    const row = await mkRow();
    const derived = deriveCrossHostSuccessorId(row.qitemId, "next@r2", "mm2-parent");
    repo.closeCrossHostHandoffSource({
      qitemId: row.qitemId,
      fromSession: "worker@r",
      toSession: "next@r2",
      closureTarget: `${derived}@mm2-parent`,
      terminalState: "handed-off",
    });
    await runSweep({ isRegisteredHost: (h: string) => h === "mm2-parent" });
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("FORGED HOST-QUALIFIED IS NOT TRUSTED: a generic close writing a registered-host-shaped target without the derived key stays verification-required", async () => {
    // The generic update route accepts arbitrary closureTarget — a registered
    // host SUFFIX alone is syntax, not forward provenance. Only the id the
    // cross-host close derives from (source row, handed_off_to, host) counts.
    const row = await mkRow();
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: "qitem-xh-0123456789abcdef@mm2-parent",
    });
    await runSweep({ isRegisteredHost: (h: string) => h === "mm2-parent" });
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(must(findings[0]).body).toContain("qitem-xh-0123456789abcdef@mm2-parent");
    expect(must(findings[0]).body).toMatch(/verification.required|indeterminate/i);
  });

  it.each(["done", "handed-off"] as const)("DISPOSITION SURVIVES RETENTION: verified custody remains quiet after archiving (%s)", async (state) => {
    const row = await mkRow();
    const missing = "qitem-20990101000000-precon04";
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state,
      closureReason: "handed_off_to",
      closureTarget: missing,
    });
    repo.update({
      qitemId: row.qitemId,
      actorSession: "verifier@r",
      transitionNote: `custody-verified: ${missing} confirmed on the parent host`,
    });
    // Age every transition past the 30-day window and run the SHIPPED archiver —
    // the actual retention mechanism, not a simulation of it.
    const aged = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(aged, row.qitemId);
    const archived = archiveAgedTerminalTransitions(db, { nowIso: new Date().toISOString() }, new SqliteQueueTransitions(db));
    expect(archived.archivedRows).toBeGreaterThan(0);
    const activeLeft = db
      .prepare("SELECT COUNT(*) AS n FROM queue_transitions WHERE qitem_id = ?")
      .get(row.qitemId) as { n: number };
    expect(activeLeft.n).toBe(0); // the disposition is GONE from the active table

    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("UNREGISTERED HOST STAYS INDETERMINATE: an unknown host qualifier still earns a verification-required finding with honest wording", async () => {
    const row = await mkRow();
    const foreign = "qitem-xh-fedcba9876543210@vps-unknown";
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: foreign,
    });
    await runSweep({ isRegisteredHost: (h: string) => h === "mm2-parent" });
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(must(findings[0]).body).toContain(foreign);
    expect(must(findings[0]).body).toMatch(/verification.required|indeterminate/i);
    expect(must(findings[0]).body).not.toMatch(/does not exist|dangling/i);
  });

  it("CUSTODY-VERIFIED DISPOSITION: a durable custody-verified note on the closed row silences the bare-id local miss", async () => {
    const row = await mkRow();
    const missing = "qitem-20990101000000-precon01";
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: missing,
    });
    repo.update({
      qitemId: row.qitemId,
      actorSession: "verifier@r",
      transitionNote: `custody-verified: ${missing} confirmed on the parent host via OPENRIG_URL read`,
    });
    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("DISPOSITION CLOSES THE OPEN FINDING: verification landing after the finding minted auto-closes it on the next sweep, and the finding taught the recipe", async () => {
    const row = await mkRow();
    const missing = "qitem-20990101000000-precon02";
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: missing,
    });
    await runSweep();
    const open = must((await findingsFor(row.qitemId))[0]);
    expect(open.state).toBe("pending");
    // The finding body teaches how to record the verification durably.
    expect(open.body).toContain("custody-verified:");

    repo.update({
      qitemId: row.qitemId,
      actorSession: "verifier@r",
      transitionNote: `custody-verified: ${missing} confirmed on the parent host`,
    });
    const next = await runSweep();
    expect(next.result.findings).toContainEqual(expect.objectContaining({
      kind: "dangling-closure",
      qitemId: row.qitemId,
      action: "closed",
    }));
    expect((await findingsFor(row.qitemId))[0]).toMatchObject({
      state: "done",
      closureReason: "no-follow-on",
    });
  });

  it("MIXED COMMA MEMBER TRUST: a fan-out with one disposition-verified member and one local miss names only the unresolved member", async () => {
    // The realistic legacy shape: a comma fan-out whose verified member earned a
    // durable disposition (comma lists come from legacy/generic closes; the
    // cross-host close path writes exactly one derived target, never a list).
    const row = await mkRow();
    const missing = "qitem-local-missing2";
    const verified = "qitem-local-verified1";
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: `${missing},${verified}`,
    });
    repo.update({
      qitemId: row.qitemId,
      actorSession: "verifier@r",
      transitionNote: `custody-verified: ${verified} confirmed on the parent host`,
    });
    await runSweep();
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    // The verification-targets checklist renders each member as "- <target>"; the
    // verified member must be absent THERE. (The body's last-transition line echoes
    // the custody-verified note verbatim, so a bare not-contains on the id would
    // fail on the disposition's own honest echo.)
    expect(must(findings[0]).body).toContain(`- ${missing}`);
    expect(must(findings[0]).body).not.toContain(`- ${verified}`);
  });

  it("DISPOSITION IS EXACT: a custody-verified note naming a DIFFERENT target silences nothing", async () => {
    const row = await mkRow();
    const missing = "qitem-20990101000000-precon03";
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: missing,
    });
    repo.update({
      qitemId: row.qitemId,
      actorSession: "verifier@r",
      transitionNote: "custody-verified: qitem-20990101000000-otherrow confirmed elsewhere",
    });
    await runSweep();
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(must(findings[0]).body).toContain(missing);
  });

  it("FOUNDER DEFAULTS: cadence 300s and unclaimed age 60min on the daemon config surface, twinned in the module constants", async () => {
    const mod = await sweepMod();
    expect(mod.DEFAULT_STUCK_SWEEP_INTERVAL_SECONDS).toBe(300);
    expect(mod.DEFAULT_STUCK_SWEEP_UNCLAIMED_AGE_MINUTES).toBe(60);
    const missingConfig = `/tmp/openrig-s02-missing-${String(process.pid)}-${String(Date.now())}.json`;
    const store = openSettingsStore(missingConfig);
    expect(store.resolveOne("queue.stuck_sweep_interval_seconds")).toMatchObject({
      value: 300,
      source: "default",
    });
    expect(store.resolveOne("queue.stuck_sweep_unclaimed_age_minutes")).toMatchObject({
      value: 60,
      source: "default",
    });
  });
});

// #318: a generic close to a seat address (e.g. state=done closure_reason=handed_off_to
// closure_target=next@r) without a linked local successor must be swept as a dangling closure.
// Transactional handoffs (which atomically create linked successors) and explicit repairs
// (creating a linked successor or reopening) are respected and not flagged / auto-close the finding.
describe.each(["done", "handed-off"] as const)("#318 seat-target closure without successor (%s)", (closureState) => {
  let db: Database.Database;
  let repo: ComposedQueueRepository;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
  });
  afterEach(() => {
    db.close();
  });

  async function mkRow(dest = "worker@r"): Promise<QueueItem> {
    return repo.create({ sourceSession: "sender@r", destinationSession: dest, body: "work" });
  }

  async function runSweep(overrides: Record<string, unknown> = {}) {
    const mod = await sweepMod();
    const status = mod.createStuckSweepStatus(queueClock(() => new Date()));
    const result = await mod.runStuckSweep({ clock: queueClock(() => new Date()),  hostRegistryPath: testHostRegistryPath, loopYield: nodeLoopYield, credentialFiles: NO_CREDENTIAL_FILES,
      queueRepo: repo,
      status,
      resolveOrchestrator: () => null,
      unclaimedAgeMinutes: 60,
      log: () => { return; },
      isRegisteredHost: () => false,
      ...overrides,
    });
    return { mod, status, result };
  }

  async function findingsFor(qitemId: string): Promise<QueueItem[]> {
    const mod = await sweepMod();
    const all = repo.list({ limit: 500 });
    return all.filter(
      (i) =>
        (i.tags ?? []).includes(mod.STUCK_SWEEP_FINDING_TAG) &&
        (i.tags ?? []).some((t) => t.endsWith(`:${qitemId}`)),
    );
  }

  it("GENERIC SEAT-TARGET CLOSE WITHOUT SUCCESSOR: swept as dangling-closure with successor-verification-required", async () => {
    const row = await mkRow();
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: closureState,
      closureReason: "handed_off_to",
      closureTarget: "next@r",
    });

    const { result } = await runSweep();
    expect(result.outcome).toBe("findings");
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(must(findings[0])).toMatchObject({
      state: "pending",
      destinationSession: "worker@r",
    });
    expect(must(findings[0]).summary).toContain("successor-verification-required");
    expect(must(findings[0]).body).toContain("- next@r");
    expect(must(findings[0]).body).toContain("OPENRIG_URL=<registered-host> rig queue list --destination next@r");
    expect(must(findings[0]).body).toContain("custody-verified: <target>");
    expect(must(findings[0]).tags).toContain(`stuck-sweep:dangling-closure:${row.qitemId}`);
    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
    expect(repo.getById(row.qitemId)?.state).toBe(closureState);
    expect(repo.list({ destinationSession: "next@r" })).toHaveLength(0);
  });

  // OF-168: hasSeatTargetSuccessor reads a row whose chain_of_record is not JSON as "not a successor". The finding still opens (unknown
  // is not verified), but it must say which rows could not be read instead of reading as "there is no successor".
  describe("OF-168: a candidate successor whose chain_of_record is not JSON is named in the finding and the log", () => {
    async function closeToSeat() {
      const row = await mkRow();
      repo.update({ qitemId: row.qitemId, actorSession: "worker@r", state: closureState, closureReason: "handed_off_to", closureTarget: "next@r" });
      return row;
    }
    const sweepLogged = async () => {
      const lines: string[] = [];
      await runSweep({ log: (line: string) => lines.push(line) });
      return lines;
    };

    it("names the unreadable candidate in the finding body and in the log; the finding opens as before", async () => {
      const row = await closeToSeat();
      const candidate = await mkRow("next@r");
      db.prepare("UPDATE queue_items SET chain_of_record = ? WHERE qitem_id = ?").run(`["${row.qitemId}"`, candidate.qitemId);

      const lines = await sweepLogged();

      const findings = await findingsFor(row.qitemId);
      expect(findings).toHaveLength(1);
      expect(must(findings[0]).summary).toContain("successor-verification-required");
      expect(must(findings[0]).body).toContain(`(candidate successor row ${candidate.qitemId} could not be read: saved chain_of_record is not JSON)`);
      expect(lines.filter((line) => line.includes(row.qitemId) && line.includes("successor check inconclusive") && line.includes(candidate.qitemId))).toHaveLength(1);
    });

    it("names at most 20 unreadable candidates and counts the rest", async () => {
      const row = await closeToSeat();
      const ids: string[] = [];
      for (let i = 0; i < 22; i += 1) {
        const candidate = await mkRow("next@r");
        db.prepare("UPDATE queue_items SET chain_of_record = ? WHERE qitem_id = ?").run(`["${row.qitemId}"`, candidate.qitemId);
        ids.push(candidate.qitemId);
      }
      const sorted = [...ids].sort();

      const lines = await sweepLogged();

      const body = must((await findingsFor(row.qitemId))[0]).body;
      expect(body).toContain(`candidate successor rows ${sorted.slice(0, 20).join(", ")} and 2 more could not be read`);
      expect(body).not.toContain(must(sorted[20]));
      expect(lines.filter((line) => line.includes("successor check inconclusive"))).toHaveLength(1);
    });

    it("control: nothing unreadable, nothing named", async () => {
      const row = await closeToSeat();

      const lines = await sweepLogged();

      const findings = await findingsFor(row.qitemId);
      expect(findings).toHaveLength(1);
      expect(must(findings[0]).body).not.toContain("could not be read");
      expect(lines.filter((line) => line.includes("successor check inconclusive"))).toEqual([]);
    });

    it("an unreadable chain that does not name this row, or sits on another seat, is not named", async () => {
      const row = await closeToSeat();
      const unrelated = await mkRow("next@r");
      db.prepare("UPDATE queue_items SET chain_of_record = ? WHERE qitem_id = ?").run('["qitem-someone-else"', unrelated.qitemId);
      const elsewhere = await mkRow("other@r");
      db.prepare("UPDATE queue_items SET chain_of_record = ? WHERE qitem_id = ?").run(`["${row.qitemId}"`, elsewhere.qitemId);

      const lines = await sweepLogged();

      const findings = await findingsFor(row.qitemId);
      expect(findings).toHaveLength(1);
      expect(must(findings[0]).body).not.toContain("could not be read");
      expect(lines.filter((line) => line.includes("successor check inconclusive"))).toEqual([]);
    });

    it("a READABLE chain that names the row is a successor: no finding at all (the unreadable lookup changes nothing)", async () => {
      const row = await closeToSeat();
      const linked = await mkRow("next@r");
      db.prepare("UPDATE queue_items SET chain_of_record = ? WHERE qitem_id = ?").run(JSON.stringify([row.qitemId]), linked.qitemId);

      const lines = await sweepLogged();

      expect(await findingsFor(row.qitemId)).toHaveLength(0);
      expect(lines.filter((line) => line.includes("successor check inconclusive"))).toEqual([]);
    });
  });

  it("TRANSACTIONAL HANDOFF: repo.handoff to a seat target creates linked successor in same txn — zero findings", async () => {
    const row = await mkRow();
    await repo.handoff({
      qitemId: row.qitemId,
      fromSession: "worker@r",
      toSession: "next@r",
      nudge: false,
    });

    const { result } = await runSweep();
    expect(result.outcome).toBe("clean");
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("TRANSACTIONAL HANDOFF-AND-COMPLETE: repo.handoffAndComplete to a seat target creates linked successor in same txn — zero findings", async () => {
    const row = await mkRow();
    await repo.handoffAndComplete({
      qitemId: row.qitemId,
      fromSession: "worker@r",
      toSession: "next@r",
      nudge: false,
    });

    const { result } = await runSweep();
    expect(result.outcome).toBe("clean");
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("EXPLICIT SUCCESSOR WITH LINEAGE: successor created with chainOfRecord before generic close is not flagged", async () => {
    const row = await mkRow();
    await repo.create({
      sourceSession: "worker@r",
      destinationSession: "next@r",
      body: "follow-on",
      chainOfRecord: [row.qitemId],
      nudge: false,
    });
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: closureState,
      closureReason: "handed_off_to",
      closureTarget: "next@r",
    });

    const { result } = await runSweep();
    expect(result.outcome).toBe("clean");
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("UNRELATED ITEM FOR SAME SEAT DOES NOT SUPPRESS: row for next@r without lineage to source leaves it flagged", async () => {
    const row = await mkRow();
    await repo.create({
      sourceSession: "other@r",
      destinationSession: "next@r",
      body: "unrelated obligation",
      nudge: false,
    });
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: closureState,
      closureReason: "handed_off_to",
      closureTarget: "next@r",
    });

    await runSweep();
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(must(findings[0]).body).toContain("- next@r");
  });

  it("REMOTE CUSTODY NOTE SILENCES SEAT TARGET: custody-verified note on source row prevents finding", async () => {
    const row = await mkRow();
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: closureState,
      closureReason: "handed_off_to",
      closureTarget: "next@r",
    });
    repo.update({
      qitemId: row.qitemId,
      actorSession: "verifier@r",
      transitionNote: "custody-verified: next@r confirmed on parent host via OPENRIG_URL read",
    });

    const { result } = await runSweep();
    expect(result.outcome).toBe("clean");
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("DISPOSITION AUTO-CLOSES OPEN FINDING: remote verification note appended after finding mints auto-resolves on next sweep", async () => {
    const row = await mkRow();
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: closureState,
      closureReason: "handed_off_to",
      closureTarget: "next@r",
    });
    await runSweep();
    const open = must((await findingsFor(row.qitemId))[0]);
    expect(open.state).toBe("pending");

    repo.update({
      qitemId: row.qitemId,
      actorSession: "verifier@r",
      transitionNote: "custody-verified: next@r confirmed on remote host",
    });
    const next = await runSweep();
    expect(next.result.findings).toContainEqual(expect.objectContaining({
      kind: "dangling-closure",
      qitemId: row.qitemId,
      action: "closed",
    }));
    expect((await findingsFor(row.qitemId))[0]).toMatchObject({
      state: "done",
      closureReason: "no-follow-on",
    });
  });

  it("LOCAL REPAIR BY CREATING SUCCESSOR: creating linked successor auto-resolves open finding on next sweep", async () => {
    const row = await mkRow();
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: closureState,
      closureReason: "handed_off_to",
      closureTarget: "next@r",
    });
    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);

    await repo.create({
      sourceSession: "worker@r",
      destinationSession: "next@r",
      chainOfRecord: [row.qitemId],
      body: "repaired successor",
      nudge: false,
    });
    const next = await runSweep();
    expect(next.result.findings).toContainEqual(expect.objectContaining({
      kind: "dangling-closure",
      qitemId: row.qitemId,
      action: "closed",
    }));
    expect(must((await findingsFor(row.qitemId))[0]).state).toBe("done");
  });

  it("LOCAL REPAIR BY REOPEN: reopening source row auto-resolves open finding on next sweep", async () => {
    const row = await mkRow();
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: closureState,
      closureReason: "handed_off_to",
      closureTarget: "next@r",
    });
    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);

    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: "in-progress",
      reopen: true,
      transitionNote: "reopened to repair missing successor",
    });
    const next = await runSweep();
    expect(next.result.findings).toContainEqual(expect.objectContaining({
      kind: "dangling-closure",
      qitemId: row.qitemId,
      action: "closed",
    }));
    expect(must((await findingsFor(row.qitemId))[0]).state).toBe("done");
  });

  it("MIXED COMMA FAN-OUT WITH SEAT TARGET: reports only unresolved seat member when one member has successor", async () => {
    const row = await mkRow();
    await repo.create({
      sourceSession: "worker@r",
      destinationSession: "local-valid@r",
      chainOfRecord: [row.qitemId],
      body: "local valid",
      nudge: false,
    });
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: closureState,
      closureReason: "handed_off_to",
      closureTarget: "local-valid@r,missing-seat@r",
    });

    await runSweep();
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(must(findings[0]).body).toContain("- missing-seat@r");
    expect(must(findings[0]).body).not.toContain("- local-valid@r");
  });

  it("SKIP RECORDED HANDOFF: an internal handoff owner keeps the successor-history fast path", async () => {
    const row = await mkRow();
    db.prepare(
      "UPDATE queue_items SET state = 'handed-off', handed_off_to = 'next@r', closure_reason = 'handed_off_to', closure_target = 'next@r' WHERE qitem_id = ?"
    ).run(row.qitemId);

    const { result } = await runSweep();
    expect(result.outcome).toBe("clean");
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("bounds custody candidates with the existing time and row-id indexes", async () => {
    const row = await mkRow();
    db.prepare("UPDATE queue_items SET state = 'done', closure_reason = 'handed_off_to', closure_target = 'qitem-missing' WHERE qitem_id = ?").run(row.qitemId);
    const prepare = vi.spyOn(db, "prepare");
    try {
      await runSweep();
      const sql = prepare.mock.calls.find(([query]) => query.includes("ORDER BY ts_updated, rowid"))?.[0];
      expect(sql).toBeDefined();
      if (sql === undefined) throw new Error("custody candidate query missing");
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(new Date().toISOString(), -1, 200) as { detail: string }[];
      expect(plan.some(row => row.detail.includes("idx_queue_items_ts_updated (ts_updated>?)"))).toBe(true);
      const one = prepare.mock.calls.find(([query]) => query.includes("AS selected FROM queue_items WHERE qitem_id = ?"))?.[0];
      if (one === undefined) throw new Error("one-row candidate query missing");
      const onePlan = db.prepare(`EXPLAIN QUERY PLAN ${one}`).all("qitem-x") as { detail: string }[];
      expect(onePlan.some(row => row.detail.includes("(qitem_id=?)"))).toBe(true);
      expect(plan.some(row => row.detail.startsWith("SCAN queue_items"))).toBe(false);
    } finally { prepare.mockRestore(); }
  });

  it("UPGRADE / RECENT WINDOW: closure outside the custody window gives no finding; closure inside window is flagged", async () => {
    const oldRow = await mkRow();
    repo.update({
      qitemId: oldRow.qitemId,
      actorSession: "worker@r",
      state: closureState,
      closureReason: "handed_off_to",
      closureTarget: "next@r",
    });
    // Age oldRow to 48 hours ago (outside 24h window)
    const oldTime = new Date(Date.now() - 48 * 3_600_000).toISOString();
    db.prepare("UPDATE queue_items SET ts_updated = ? WHERE qitem_id = ?").run(oldTime, oldRow.qitemId);

    const recentRow = await mkRow();
    repo.update({
      qitemId: recentRow.qitemId,
      actorSession: "worker@r",
      state: closureState,
      closureReason: "handed_off_to",
      closureTarget: "next@r",
    });
    // Age recentRow to 2 hours ago (inside 24h window)
    const recentTime = new Date(Date.now() - 2 * 3_600_000).toISOString();
    db.prepare("UPDATE queue_items SET ts_updated = ? WHERE qitem_id = ?").run(recentTime, recentRow.qitemId);

    const { result } = await runSweep();
    expect(result.outcome).toBe("findings");
    expect(await findingsFor(oldRow.qitemId)).toHaveLength(0);
    expect(await findingsFor(recentRow.qitemId)).toHaveLength(1);
  });

  it("UPGRADE / RECENT WINDOW: custodyWindowHours in deps overrides the 24h window", async () => {
    const row = await mkRow();
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: closureState,
      closureReason: "handed_off_to",
      closureTarget: "next@r",
    });
    const pastTime = new Date(Date.now() - 36 * 3_600_000).toISOString();
    db.prepare("UPDATE queue_items SET ts_updated = ? WHERE qitem_id = ?").run(pastTime, row.qitemId);

    // Outside 24h window -> clean
    const sweepDefault = await runSweep();
    expect(sweepDefault.result.outcome).toBe("clean");
    expect(await findingsFor(row.qitemId)).toHaveLength(0);

    // Inside overridden 48h window -> flagged
    const sweepCustom = await runSweep({ custodyWindowHours: 48 });
    expect(sweepCustom.result.outcome).toBe("findings");
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("UPGRADE / RECENT WINDOW: open finding remains active and monitored after window elapses until resolved", async () => {
    const row = await mkRow();
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: closureState,
      closureReason: "handed_off_to",
      closureTarget: "next@r",
    });
    // First sweep within window creates finding
    await runSweep();
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(must(findings[0]).state).toBe("pending");

    // Age row past window (e.g. 30 hours ago)
    const pastTime = new Date(Date.now() - 30 * 3_600_000).toISOString();
    db.prepare("UPDATE queue_items SET ts_updated = ? WHERE qitem_id = ?").run(pastTime, row.qitemId);

    // Finding is NOT closed simply because time passed; it is refreshed
    const secondSweep = await runSweep();
    expect(secondSweep.result.findings).toContainEqual(expect.objectContaining({
      kind: "dangling-closure",
      qitemId: row.qitemId,
      action: "refreshed",
    }));
    expect(must((await findingsFor(row.qitemId))[0]).state).toBe("pending");

    // Once resolved, it closes
    repo.update({
      qitemId: row.qitemId,
      actorSession: "verifier@r",
      transitionNote: "custody-verified: next@r confirmed",
    });
    const thirdSweep = await runSweep();
    expect(thirdSweep.result.findings).toContainEqual(expect.objectContaining({
      kind: "dangling-closure",
      qitemId: row.qitemId,
      action: "closed",
    }));
    expect(must((await findingsFor(row.qitemId))[0]).state).toBe("done");
  });

  it("RECIPE COMMAND: verificationCommand generates --destination for seat targets", async () => {
    const { mod } = await runSweep();
    expect(mod.verificationCommand("next@r")).toBe("OPENRIG_URL=<registered-host> rig queue list --destination next@r");
    expect(mod.verificationCommand("qitem-123")).toBe("OPENRIG_URL=<registered-host> rig queue show qitem-123");
    expect(mod.verificationCommand("(unspecified)")).toBe("OPENRIG_URL=<registered-host> rig queue list");
  });
});

// #514: an ask already POSTED to a registered human in its current delivery episode is waiting on
// that human, not stuck. The unclaimed net must not raise a finding for it (which would post the
// human a second time), and the waiting view must not promise that sweep.
describe("#514 unclaimed sweep and a pending ask posted to a registered human", () => {
  const OWNER: HumanFragment = { entityId: "human-owner", class: "human", displayName: "Owner", address: "human-owner@external",
    connectorBindings: [{ kind: "slack", connectorRef: "U0OWNER", secretsRef: "vault:slack", role: "primary" }], prefs: { deliveryClass: "A" } };
  const human = (entityId: string): HumanFragment => ({ entityId, class: "human", displayName: entityId, address: `${entityId}@external`,
    connectorBindings: [], prefs: { deliveryClass: "A" } });
  const ALPHA = human("human-alpha");
  const BETA = human("human-beta");
  // A registered human whose id has no human- prefix: its canonical alias (owner@kernel) cannot carry an intent.
  const PLAIN = human("owner");
  let db: Database.Database;
  let repo: ComposedQueueRepository;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock,
      validateRig: () => true,
      loadHumanRegistry: () => ({ ok: true as const, entities: [OWNER, ALPHA, BETA, PLAIN] }),
      transport: { send: () => Promise.resolve({ ok: true, verified: true }) },
    });
  });
  afterEach(() => { db.close(); });

  async function ask(destinationSession = "human-owner@external"): Promise<QueueItem> {
    return repo.create({ sourceSession: "asker@r", destinationSession, body: "Pick option A or B", summary: "A or B?",
      evidenceRef: "rig queue show qitem-fixture", humanIntent: "decision" });
  }
  const currentKey = (id: string) => {
    const notification = repo.transitionLog.latestOwnerNotificationForQitem(mintQitemId(id));
    if (notification === null) throw new Error("missing owner notification");
    return `${id}:${String(notification.transitionId)}`;
  };
  it("refuses to build a receipt key without an owner notification", () => {
    expect(() => currentKey("missing")).toThrow("missing owner notification");
  });
  const receipt = (id: string, kind: "posted" | "transport-failed", key = currentKey(id)) => repo.update({
    qitemId: mintQitemId(id), actorSession: "daemon@kernel",
    transitionNote: `slack-owner-notification-${kind} notification_key=${key} level=ALERT ${kind === "posted" ? "message_ts=1.2" : "detail=http-500"}`,
  });
  /** Fixture aging of existing facts: the row and every transition move back by `minutes`. */
  function age(id: string, minutes = 61): void {
    const past = new Date(Date.now() - minutes * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(past, id);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(past, id);
  }
  async function sweep() {
    const mod = await sweepMod();
    return mod.runStuckSweep({ clock: queueClock(() => new Date()),  hostRegistryPath: testHostRegistryPath, loopYield: nodeLoopYield, credentialFiles: NO_CREDENTIAL_FILES, queueRepo: repo, status: mod.createStuckSweepStatus(queueClock(() => new Date())), resolveOrchestrator: () => null,
      unclaimedAgeMinutes: 60, log: () => { return; }, isRegisteredHost: () => false });
  }
  async function findingsFor(qitemId: string): Promise<QueueItem[]> {
    const mod = await sweepMod();
    return repo.list({ limit: 500 }).filter((i) => (i.tags ?? []).includes(mod.STUCK_SWEEP_FINDING_TAG)
      && (i.tags ?? []).some((t) => t.endsWith(`:${qitemId}`)));
  }

  it("uses injected fallback and receipt facts for the current human episode", async () => {
    const row = await ask(); const id = row.qitemId;
    const fallback = vi.spyOn(repo.transitionLog, "hasFallbackRoutedAfter").mockReturnValue(false);
    const notes = vi.spyOn(repo.transitionLog, "ownerNotificationNotesOf").mockReturnValue([`slack-owner-notification-posted notification_key=${currentKey(id)}`]);
    expect(repo.humanNotificationPostedThisEpisode(id)).toBe(true);
    expect(notes).toHaveBeenCalledWith(id); expect(fallback).toHaveBeenCalled();
    fallback.mockReturnValue(true); expect(repo.humanNotificationPostedThisEpisode(id)).toBe(false);
    fallback.mockImplementation(() => { throw new Error("fallback read failed"); });
    expect(() => repo.humanNotificationPostedThisEpisode(id)).toThrow("fallback read failed");
    fallback.mockReturnValue(false); notes.mockImplementation(() => { throw new Error("receipt read failed"); });
    expect(() => repo.humanNotificationPostedThisEpisode(id)).toThrow("receipt read failed");
  });

  // human-owner@kernel is the registry alias form (canonical member name = entity id).
  it.each(["human-owner@external", "human-owner@kernel"])("a %s ask with a POSTED receipt for its current episode gets no finding and stays the human's open decision", async (destination) => {
    const row = await ask(destination);
    receipt(row.qitemId, "posted");
    age(row.qitemId);
    await sweep();
    expect(await findingsFor(row.qitemId)).toEqual([]);
    expect(repo.getById(row.qitemId)).toMatchObject({ state: "pending", sourceSession: "asker@r", destinationSession: destination });
    expect(repo.listAttention({ destinationSession: destination }).map((i) => i.qitemId)).toContain(row.qitemId);
  });

  it.each(["human-owner@external", "human-owner@kernel"])("the waiting view of a POSTED %s ask does not promise the unclaimed sweep", async (destination) => {
    const row = await ask(destination);
    receipt(row.qitemId, "posted");
    age(row.qitemId);
    const backstop = must(repo.waitingView(row.qitemId)).nextBackstop;
    expect(backstop.mechanism).not.toContain("queue-stuck-sweep:unclaimed");
    expect(backstop).toMatchObject({ owner: destination, dueAt: null, intervalSeconds: null });
  });

  it("an agent's unclaimed row still gets its finding, and its waiting view still names the sweep", async () => {
    const row = await repo.create({ sourceSession: "asker@r", destinationSession: "worker@r", body: "work" });
    age(row.qitemId);
    expect(must(repo.waitingView(row.qitemId)).nextBackstop.mechanism).toBe("queue-stuck-sweep:unclaimed");
    await sweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it.each(["never-posted", "transport-failed"] as const)("a %s human ask keeps its existing finding", async (outcome) => {
    const row = await ask();
    if (outcome === "transport-failed") receipt(row.qitemId, "transport-failed");
    age(row.qitemId);
    expect(repo.deliveryOutcomeFor(row.qitemId)?.outcome).toBe(outcome);
    expect(must(repo.waitingView(row.qitemId)).nextBackstop.mechanism).toBe("queue-stuck-sweep:unclaimed");
    await sweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("a posted-looking note on an ask with no current human episode (unregistered @external) does not suppress the finding", async () => {
    const row = await ask("stranger@external");
    expect(repo.transitionLog.latestOwnerNotificationForQitem(row.qitemId)).toBeFalsy();
    receipt(row.qitemId, "posted", `${row.qitemId}:0`);
    age(row.qitemId);
    // deliveryOutcomeFor keeps its legacy row-scoped fallback; that is not a current human episode.
    expect(repo.deliveryOutcomeFor(row.qitemId)?.outcome).toBe("posted");
    expect(repo.humanNotificationPostedThisEpisode(row.qitemId)).toBe(false);
    await sweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("a POSTED receipt for an earlier episode cannot suppress a newer, unposted one (the predicate and view pin it; the finding may be either half's)", async () => {
    const row = await ask();
    receipt(row.qitemId, "posted");
    const firstKey = currentKey(row.qitemId);
    repo.update({ qitemId: row.qitemId, actorSession: "asker@r", state: "blocked", blockedOn: "human-owner@external",
      transitionNote: "parked on the owner" });
    repo.update({ qitemId: row.qitemId, actorSession: "asker@r", state: "pending", transitionNote: "back to pending" });
    expect(currentKey(row.qitemId)).not.toBe(firstKey);
    age(row.qitemId);
    expect(repo.deliveryOutcomeFor(row.qitemId)?.outcome).toBe("never-posted");
    // The finding below may come from the undelivered half; the episode scoping itself is pinned here.
    expect(repo.humanNotificationPostedThisEpisode(row.qitemId)).toBe(false);
    expect(must(repo.waitingView(row.qitemId)).nextBackstop.mechanism).toBe("queue-stuck-sweep:unclaimed");
    await sweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("an open finding for an ask that is later POSTED closes through the normal path; the ask stays open", async () => {
    const row = await ask();
    age(row.qitemId);
    await sweep();
    const [finding] = await findingsFor(row.qitemId);
    expect(finding).toBeDefined();
    receipt(row.qitemId, "posted");
    const second = await sweep();
    expect(second.findings).toContainEqual(expect.objectContaining({ findingQitemId: must(finding).qitemId, action: "closed" }));
    expect(repo.getById(must(finding).qitemId)).toMatchObject({ state: "done", closureReason: "no-follow-on" });
    expect(repo.getById(row.qitemId)).toMatchObject({ state: "pending", destinationSession: "human-owner@external" });
  });

  const unclaimedFinding = async (qitemId: string) => (await findingsFor(qitemId))
    .filter((f) => (f.tags ?? []).includes(`stuck-sweep:unclaimed-obligation:${qitemId}`));

  it("a registered alias without an intent (owner@kernel) is suppressed like its @external address", async () => {
    const row = await repo.create({ sourceSession: "asker@r", destinationSession: "owner@kernel", body: "Pick option A or B",
      summary: "A or B?", evidenceRef: "rig queue show qitem-fixture" });
    receipt(row.qitemId, "posted");
    age(row.qitemId);
    expect(repo.humanNotificationPostedThisEpisode(row.qitemId)).toBe(true);
    await sweep();
    expect(await findingsFor(row.qitemId)).toEqual([]);
  });

  // F1 (review-r2): the latest delivery episode describes a resolution notice, not an unanswered ask to the destination.
  it("an agent's row claimed, parked on a human, resolved with a POSTED notice, then unclaimed keeps its unclaimed finding", async () => {
    const row = await repo.create({ sourceSession: "asker@r", destinationSession: "worker@r", body: "work" });
    const id = row.qitemId;
    repo.claim({ qitemId: id, destinationSession: "worker@r" });
    repo.update({ qitemId: id, actorSession: "worker@r", state: "blocked", blockedOn: "human-owner@external", summary: "Choose", evidenceRef: "proof.md",
      transitionNote: "needs a human decision" });
    repo.update({ qitemId: id, actorSession: "human-owner@external", state: "in-progress",
      ownerNotificationKind: "human-decision-resolved", transitionNote: "decision supplied" });
    receipt(id, "posted");
    repo.unclaim(id, "worker@r", "handing back for pickup");
    age(id);
    expect(repo.getById(id)).toMatchObject({ state: "pending", destinationSession: "worker@r", claimedAt: null });
    expect(repo.humanNotificationPostedThisEpisode(id)).toBe(false);
    expect(must(repo.waitingView(id)).nextBackstop.mechanism).toBe("queue-stuck-sweep:unclaimed");
    await sweep();
    expect(await unclaimedFinding(id)).toHaveLength(1);
  });

  // F2 (review-r2): routeToFallback changes the recipient without opening a new notification episode.
  it("a POSTED receipt to alpha does not suppress the obligation after routeToFallback to beta", async () => {
    const row = await ask("human-alpha@external");
    const id = row.qitemId;
    receipt(id, "posted");
    repo.routeToFallback(id, "human-beta@external", "recipient change", SYSTEM_FALLBACK_ACTOR);
    age(id);
    // The ledger's existing recipient association is unchanged; only the suppression is bound to the recipient.
    expect(repo.deliveryOutcomeFor(id)?.outcome).toBe("posted");
    expect(repo.humanNotificationPostedThisEpisode(id)).toBe(false);
    expect(must(repo.waitingView(id)).nextBackstop.mechanism).toBe("queue-stuck-sweep:unclaimed");
    await sweep();
    const findings = await unclaimedFinding(id);
    expect(findings).toHaveLength(1);
    expect(must(findings[0]).destinationSession).toBe("human-beta@external");
  });

  it("an ask returned to pending after a POSTED park notice keeps its finding: the park's recipient is not retained", async () => {
    const row = await ask();
    const id = row.qitemId;
    receipt(id, "posted");
    repo.update({ qitemId: id, actorSession: "asker@r", state: "blocked", blockedOn: "human-owner@external",
      transitionNote: "parked on the owner" });
    receipt(id, "posted");
    repo.update({ qitemId: id, actorSession: "asker@r", state: "pending", transitionNote: "back to pending" });
    age(id);
    expect(repo.deliveryOutcomeFor(id)?.outcome).toBe("posted");
    expect(repo.humanNotificationPostedThisEpisode(id)).toBe(false);
    expect(must(repo.waitingView(id)).nextBackstop.mechanism).toBe("queue-stuck-sweep:unclaimed");
    await sweep();
    expect(await unclaimedFinding(id)).toHaveLength(1);
  });
});
