import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
import { composeViewProjector } from "../src/adapters/sqlite-custom-views.js";
import { nodeCodexAuthFiles } from "../src/adapters/node-provider-files.js";
import { createDb } from "../src/db/connection.js";
import { instantOf } from "../src/domain/time-values.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
// S01 (OPR.0.5.5.1) — WAKE OR ESCALATE ON BATONS, RED-first. "A handoff whose wake fails
// must never silently park." Today one failed nudge is recorded and nothing follows (the
// measured dominant 0.5.3 failure class). After this slice a failed baton wake RETRIES on a
// bounded config-keyed schedule, then ESCALATES through named rungs (destination's
// orchestrator, then the operator surface), every step a recorded transition, none silent.
//
// NAMED INVARIANT (mini-req 7): THE ROW CARRIES THE OBLIGATION EXACTLY-ONCE; THE WAKE IS
// AT-LEAST-ONCE. The ladder retries the NUDGE, never the content — no mechanism here mints
// a duplicate obligation row (the single aggregate escalation row per destination is a NEW
// obligation to the orchestrator, deduped and refreshed).
//
// The ladder's state IS the transition log (AM-P3-F6): attempts, rungs, and suspension are
// derived from markers at every tick, so a daemon restart resumes at the exact position —
// forgotten-ladder and reset-count are both REDs below.
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { type QueueItem } from "../src/domain/queue-repository.js";
import { sqliteQueuePorts, composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { bindSqliteConnection } from "../src/adapters/sqlite-connection-identity.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";

import { SqliteWatchdogJobs as WatchdogJobsRepository } from "../src/adapters/sqlite-watchdog-jobs.js";
import { USAGE_LIMIT_BLOCKER_TAG } from "../src/domain/queue/queue-wake-repository.js";
import { openSettingsStore } from "../src/adapters/node-settings-file.js";
import { DEFAULT_SETTINGS, type SettingsReader } from "../src/domain/user-settings/ports.js";
import nodePath from "node:path";
import { ProviderServiceImpl } from "../src/domain/provider/provider-service-impl.js";
import { sqliteProviderSeatClaudeHome } from "../src/adapters/sqlite-provider-seat-homes.js";
import { CodexUsageWindows } from "../src/domain/provider/codex-usage-windows.js";
import { codexUsageReader } from "../src/domain/provider/codex-usage-reader.js";
import { ACCOUNT_ANSWER, makeFakeCodex, rateLimitsAnswer } from "./helpers/fake-codex-usage.js";
import {
  LADDER_ATTEMPT_PREFIX,
  LADDER_RUNG_PREFIX,
  LADDER_EXHAUSTED_PREFIX,
  STUCK_SWEEP_FINDING_TAG,
  runStuckSweep,
  createStuckSweepStatus,
} from "../src/domain/queue/queue-stuck-sweep.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { createNodeCodexAppServer } from "../src/adapters/node-codex-app-server.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { must } from "./helpers/must.js";

function requiredPath(): string {
  const value = process.env["PATH"];
  if (value === undefined) throw new Error("test requires PATH to run its fixture");
  return value;
}

it("refuses to build the fixture launch path when PATH is absent", () => {
  const saved = process.env["PATH"];
  try {
    delete process.env["PATH"];
    expect(requiredPath).toThrow("test requires PATH to run its fixture");
  } finally {
    if (saved === undefined) delete process.env["PATH"]; else process.env["PATH"] = saved;
  }
});

const ladderMod = () => import("../src/domain/queue-wake-ladder.js");

interface WakeCall {
  qitemId: string;
  target: string;
}

describe("S01 wake-or-escalate — retry ladder, named rungs, derived suspension", () => {
  let db: Database.Database;
  let repo: ComposedQueueRepository;
  let calls: WakeCall[];
  /** Scripted outcomes by target session; default failed. */
  let outcomes: Record<string, string>;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    calls = [];
    outcomes = {};
    delete process.env["OPENRIG_WAKE_SUSPEND"];
  });
  afterEach(() => {
    delete process.env["OPENRIG_WAKE_SUSPEND"];
    db.close();
  });

  const attemptWake = (qitemId: string, target: string): Promise<string> => {
    calls.push({ qitemId, target });
    return Promise.resolve(outcomes[target] ?? "failed:tmux session not found");
  };

  async function mkBaton(dest = "worker@r"): Promise<QueueItem> {
    const src = await repo.create({ sourceSession: "sender@r", destinationSession: "relay@r", body: "obligation" });
    const { created } = await repo.handoff({
      qitemId: src.qitemId,
      fromSession: "relay@r",
      toSession: dest,
      summary: "Resolve this obligation",
      evidenceRef: "proof.md",
      nudge: false,
    });
    return created;
  }

  function setNudgeResult(qitemId: string, result: string, minutesAgo = 0): void {
    const ts = new Date(Date.now() - minutesAgo * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET last_nudge_attempt = ?, last_nudge_result = ? WHERE qitem_id = ?").run(
      ts,
      result,
      qitemId,
    );
  }

  function ageCreated(qitemId: string, minutes: number): void {
    const past = new Date(Date.now() - minutes * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(past, qitemId);
  }

  /** Back-date every ladder marker so the next tick sees the interval elapsed. */
  function ageMarkers(qitemId: string, minutes: number): void {
    const past = new Date(Date.now() - minutes * 60_000).toISOString();
    db.prepare(
      "UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND (transition_note LIKE 'wake-attempt:%' OR transition_note LIKE 'escalation-rung:%' OR transition_note LIKE 'ladder-suspend:%')",
    ).run(past, qitemId);
  }

  function markersOf(qitemId: string, prefix: string): string[] {
    const rows = db
      .prepare("SELECT transition_note FROM queue_transitions WHERE qitem_id = ? ORDER BY ts, rowid")
      .all(qitemId) as { transition_note: string | null }[];
    return rows.map((r) => r.transition_note ?? "").filter((n) => n.startsWith(prefix));
  }

  /** Real managed-seat shape: the canonical session (dash form) and the node's
   *  logical_id (dotted form) are DEFINED INDEPENDENTLY — live topology has zero cases
   *  where they match, so any fixture deriving one from the other is fixture-blind.
   *  The durable link is the sessions-table binding, never a string transform. */
  let nodeSeq = 0;
  function bindSeat(sessionName: string, dottedLogicalId: string, rigName = "r"): string {
    const nodeId = `node-${String(++nodeSeq)}`;
    db.prepare("INSERT OR IGNORE INTO rigs (id, name) VALUES (?, ?)").run(`rig-${rigName}`, rigName);
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES (?, ?, ?)").run(
      nodeId,
      `rig-${rigName}`,
      dottedLogicalId,
    );
    db.prepare(
      "INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')",
    ).run(`sess-${nodeId}`, nodeId, sessionName);
    return nodeId;
  }

  function setHandoverAt(dest: string, secondsAgo: number): void {
    const existing = db
      .prepare("SELECT node_id FROM sessions WHERE session_name = ? ORDER BY id DESC LIMIT 1")
      .get(dest) as { node_id: string } | undefined;
    const nodeId = existing?.node_id ?? bindSeat(dest, `fixture.swap-${String(nodeSeq)}`);
    db.prepare("UPDATE nodes SET handover_at = ? WHERE id = ?").run(
      new Date(Date.now() - secondsAgo * 1000).toISOString(),
      nodeId,
    );
  }

  async function tick(overrides: Record<string, unknown> = {}) {
    const mod = await import("../src/adapters/sqlite-wake-ladder-composition.js");
    const { now, ...rest } = overrides;
    return mod.composeRunWakeLadderTick({ clock: queueClock(now instanceof Date ? now : () => new Date()),
      db,
      queueRepo: repo,
      attemptWake,
      resolveOrchestrator: () => "orch@r",
      retryIntervalSeconds: 300,
      retryCap: 3,
      unconfirmedWindowMinutes: 30,
      swapGraceSeconds: 180,
      log: () => { return; },
      ...rest,
    });
  }

  async function escalationRowsFor(dest: string): Promise<QueueItem[]> {
    const mod = await ladderMod();
    return repo
      .list({ limit: 500 })
      .filter((i) => (i.tags ?? []).includes(mod.escalationDedupTag(dest)));
  }

  const overrideItemReads = (overrides: Partial<typeof repo.itemReads>): void => {
    const wrapped = Object.assign(Object.create(repo.itemReads) as typeof repo.itemReads, overrides);
    bindSqliteConnection(wrapped, db);
    Reflect.set(repo, "itemReads", wrapped);
  };

  it("uses injected wake aggregate facts and propagates an aggregate read failure", async () => {
    const baton = await mkBaton(); repo.recordNudgeAttempt(baton.qitemId, "verified");
    const aggregate = await repo.create({ sourceSession: "sender@r", destinationSession: "orch@r", body: "aggregate", tags: ["wake-escalation", `recovery-for:${baton.qitemId}`], nudge: false });
    const read = vi.fn(() => []);
    overrideItemReads({ openWakeEscalationAggregates: read });
    expect((await tick()).outcome).not.toBe("failed");
    expect(repo.getById(aggregate.qitemId)?.state).toBe("pending");
    expect(read).toHaveBeenCalledWith("wake-escalation");
    read.mockImplementation(() => { throw new Error("aggregate read failed"); });
    expect(await tick()).toMatchObject({ outcome: "failed", error: "aggregate read failed" });
  });

  it("uses the injected open escalation count and propagates its read failure", async () => {
    const status = (await ladderMod()).createWakeLadderStatus(queueClock(() => new Date()));
    const count = vi.fn(() => 37);
    overrideItemReads({ openWakeEscalationCount: count });
    expect((await tick({ status })).outcome).not.toBe("failed");
    expect(status.snapshot().escalationsOpen).toBe(37);
    expect(count).toHaveBeenCalledWith("wake-escalation");
    count.mockImplementation(() => { throw new Error("count read failed"); });
    expect(await tick({ status })).toMatchObject({ outcome: "failed", error: "count read failed" });
  });

  it("uses the injected usage-blocker lookup and propagates its failure", async () => {
    const now = new Date(), reset = new Date(now.getTime() + 900_000).toISOString(), staleAfter = new Date(now.getTime() + 1_800_000).toISOString();
    repo.attachWatchdogJobsRepository(new WatchdogJobsRepository(db, { now: () => instantOf(now) }));
    const baton = await mkBaton("dev-a@r"); setNudgeResult(baton.qitemId, "failed:provider usage limit", 10);
    const lookup = vi.fn((): ReturnType<typeof mintQitemId> | null => { throw new Error("blocker read failed"); });
    overrideItemReads({ usageLimitBlockerId: lookup });
    const getProviderReadModel = () => Promise.resolve({ bindings: [], signals: [{ provider: "claude", seatSession: "dev-a@r", sourceClass: "provider_statusline", authority: "account_cross_device", window: "five_hour", usedPercent: 100, resetsAt: reset, asOf: now.toISOString(), staleAfter, supportsNotification: false, automationUse: "allow_switch_decision" }] });
    const result = await tick({ now, usageLimitJitterSeconds: 0, getProviderReadModel });
    expect(result).toMatchObject({ outcome: "failed", error: "blocker read failed" });
    expect(lookup).toHaveBeenCalled();
    lookup.mockReturnValue(mintQitemId(""));
    const getById = vi.spyOn(repo, "getById");
    await tick({ now, usageLimitJitterSeconds: 0, getProviderReadModel });
    expect(getById).toHaveBeenCalledWith("");
  });

  it("uses the injected dedup lookup for both refresh and ensure and propagates either failure", async () => {
    const baton = await mkBaton(); setNudgeResult(baton.qitemId, "failed:fixture", 10);
    const lookup = vi.fn((): null => null);
    overrideItemReads({ openWakeEscalationId: lookup });
    lookup.mockImplementationOnce(() => { throw new Error("refresh lookup failed"); });
    expect(await tick({ retryCap: 0 })).toMatchObject({ outcome: "failed", error: "refresh lookup failed" });
    lookup.mockReturnValueOnce(null).mockImplementationOnce(() => { throw new Error("ensure lookup failed"); });
    expect(await tick({ retryCap: 0 })).toMatchObject({ outcome: "failed", error: "ensure lookup failed" });
    lookup.mockClear();
    const result = await tick({ retryCap: 0 });
    expect(result.actions).toContainEqual({ qitemId: baton.qitemId, action: "escalate-orchestrator", target: "orch@r" });
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(lookup).toHaveBeenCalledWith("wake-escalation:worker@r");
  });

  it("treats an empty dedup ID as an existing escalation at both call sites", async () => {
    const baton = await mkBaton(); setNudgeResult(baton.qitemId, "failed:fixture", 10);
    const ts = new Date().toISOString();
    db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, tags, body) VALUES ('', ?, ?, 'sender@r', 'orch@r', 'pending', ?, 'existing')`)
      .run(ts, ts, JSON.stringify(["wake-escalation:worker@r"]));
    const lookup = vi.fn(() => mintQitemId(""));
    overrideItemReads({ openWakeEscalationId: lookup });
    const result = await tick({ retryCap: 0 });
    expect(result.actions).toContainEqual({ qitemId: baton.qitemId, action: "escalate-orchestrator", target: "orch@r" });
    expect(calls).toContainEqual({ qitemId: "", target: "orch@r" });
    expect(repo.getById(mintQitemId(""))?.tags).toContain(`recovery-for:${baton.qitemId}`);
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it("routes aggregate member tag writes through the injected writer", async () => {
    const baton = await mkBaton(); setNudgeResult(baton.qitemId, "failed:fixture", 10);
    await repo.create({ sourceSession: "sender@r", destinationSession: "orch@r", body: "existing", tags: ["wake-escalation:worker@r"], nudge: false });
    const write = vi.fn(() => { throw new Error("aggregate tag write failed"); });
    Reflect.set(repo, "itemWrites", { replaceWakeAggregateTags: write });
    expect(await tick({ retryCap: 0 })).toMatchObject({ outcome: "failed", error: "aggregate tag write failed" });
    expect(write).toHaveBeenCalled();
  });

  it("rolls back aggregate tag changes if the member transition fails", async () => {
    const baton = await mkBaton(); setNudgeResult(baton.qitemId, "failed:fixture", 10);
    const aggregate = await repo.create({ sourceSession: "sender@r", destinationSession: "orch@r", body: "existing", tags: ["wake-escalation:worker@r"], nudge: false });
    const realTransitions = sqliteQueuePorts(db).transitions;
    const original = realTransitions.append.bind(realTransitions);
    const append = vi.spyOn(SqliteQueueTransitions.prototype, "append").mockImplementation((input) => {
      if (input.transitionNote?.startsWith("wake-escalation members added:")) throw new Error("member transition failed");
      return original(input);
    });
    const before = must(repo.getById(aggregate.qitemId)).tags;
    try {
      expect(await tick({ retryCap: 0 })).toMatchObject({ outcome: "failed", error: "member transition failed" });
      expect(must(repo.getById(aggregate.qitemId)).tags).toEqual(before);
    } finally { append.mockRestore(); }
  });

  // ── G1: RETRY RECORDED, RED-FIRST ────────────────────────────────────────────

  it("RETRY RECORDED: a failed baton wake re-attempts on schedule; every attempt lands as a transition marker with its outcome", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 10);
    await tick();
    expect(calls).toEqual([{ qitemId: baton.qitemId, target: "worker@r" }]);
    let attempts = markersOf(baton.qitemId, LADDER_ATTEMPT_PREFIX);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatch(/1\/3/);
    expect(attempts[0]).toMatch(/failed/); // the attempt's outcome is on the marker
    ageMarkers(baton.qitemId, 10);
    await tick();
    ageMarkers(baton.qitemId, 10);
    await tick();
    attempts = markersOf(baton.qitemId, LADDER_ATTEMPT_PREFIX);
    expect(attempts).toHaveLength(3);
    expect(attempts[2]).toMatch(/3\/3/); // counted from transitions, not memory
  });

  it("SCHEDULE HONORED: a tick inside the retry interval makes no attempt (bounded, never a hot loop)", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 10);
    await tick();
    expect(calls).toHaveLength(1);
    await tick(); // marker is fresh — interval not elapsed
    expect(calls).toHaveLength(1);
    expect(markersOf(baton.qitemId, LADDER_ATTEMPT_PREFIX)).toHaveLength(1);
  });

  it("NEW EPISODE (workspaces-m0u9): a working seat's transition after an attempt starts the count again; the ladder's own markers do not", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 10);
    await tick();
    expect(markersOf(baton.qitemId, LADDER_ATTEMPT_PREFIX)[0]).toMatch(/1\/3/);
    db.prepare("INSERT INTO queue_transitions(qitem_id, ts, state, actor_session, transition_note) VALUES (?, ?, 'pending', 'sender@r', 'still wanted')")
      .run(baton.qitemId, new Date().toISOString());
    ageMarkers(baton.qitemId, 10);
    await tick();
    const attempts = markersOf(baton.qitemId, LADDER_ATTEMPT_PREFIX);
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toMatch(/1\/3/);
  });

  // ── G2: ESCALATION RUNGS FIRE IN ORDER ───────────────────────────────────────

  it("RUNGS IN ORDER: past the cap the orchestrator rung lands as a recorded transition with the reason, one aggregate escalation row, no duplicate baton rows", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 60);
    for (let i = 0; i < 3; i++) {
      await tick();
      ageMarkers(baton.qitemId, 10);
    }
    const before = (db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n;
    await tick(); // past cap → orchestrator rung
    const rungs = markersOf(baton.qitemId, LADDER_RUNG_PREFIX);
    expect(rungs).toHaveLength(1);
    expect(rungs[0]).toMatch(/orchestrator/);
    expect(rungs[0]).toMatch(/wake failed 3 times over \d+ min/i); // the reason, named
    const escRows = await escalationRowsFor("worker@r");
    expect(escRows).toHaveLength(1);
    expect(must(escRows[0]).destinationSession).toBe("orch@r");
    expect(must(escRows[0]).evidenceRef).toBeNull();
    expect(must(escRows[0]).body).toContain(baton.qitemId);
    const after = (db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n;
    expect(after).toBe(before + 1); // exactly the one aggregate row — the baton is never duplicated
  });

  it("VIEW SURFACES IT: `view show escalations` returns the open wake-escalation aggregate", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 60);
    for (let i = 0; i < 4; i++) {
      await tick();
      ageMarkers(baton.qitemId, 10);
    }
    const projector = composeViewProjector(db, sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, { clock: systemClock });
    const view = projector.show("escalations");
    const escRows = await escalationRowsFor("worker@r");
    expect(escRows).toHaveLength(1);
    expect(view.rows.map((r) => r["qitem_id"])).toContain(must(escRows[0]).qitemId);
  });

  // ── G3: F1 — UNCONFIRMED NEVER RETRIES, YET NEVER PARKS ──────────────────────

  it("UNCONFIRMED NEVER RE-NUDGES (negative control): a delivered-ack-pending baton inside the window gets zero wake attempts", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "delivered-ack-pending", 5);
    await tick();
    expect(calls).toHaveLength(0);
    expect(markersOf(baton.qitemId, LADDER_ATTEMPT_PREFIX)).toHaveLength(0);
  });

  it("UNCONFIRMED + NO PICKUP ESCALATES DIRECTLY: past the window with no pickup evidence, the ladder skips the retry rung — the destination is NEVER re-sent to", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "delivered-ack-pending", 45);
    ageCreated(baton.qitemId, 45);
    await tick();
    expect(markersOf(baton.qitemId, LADDER_ATTEMPT_PREFIX)).toHaveLength(0); // no retry rung
    const rungs = markersOf(baton.qitemId, LADDER_RUNG_PREFIX);
    expect(rungs).toHaveLength(1);
    expect(rungs[0]).toMatch(/orchestrator/);
    expect(rungs[0]).toMatch(/unconfirmed/i);
    // Escalation is not a re-send: every delivery attempt went to the orchestrator, none to the destination.
    expect(calls.every((c) => c.target === "orch@r")).toBe(true);
    expect(calls.some((c) => c.target === "worker@r")).toBe(false);
  });

  it("uses injected handed-off candidates and fails the tick if their read fails", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux", 10);
    const candidates = vi.fn((): typeof baton.qitemId[] => []);
    overrideItemReads({ pendingHandedOffWakeCandidates: candidates });
    expect((await tick()).actions).toEqual([]);
    expect(candidates).toHaveBeenCalled();
    candidates.mockReturnValue([baton.qitemId]);
    expect((await tick()).actions).toContainEqual({ qitemId: baton.qitemId, action: "retry", target: "worker@r" });
    candidates.mockImplementation(() => { throw new Error("handoff candidate read failed"); });
    expect(await tick()).toMatchObject({ outcome: "failed", error: "handoff candidate read failed" });
  });

  it("uses injected parked-owner candidates and fails the tick if their read fails", async () => {
    const row = await repo.create({ sourceSession: "sender@r", destinationSession: "worker@r", body: "work", nudge: false });
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    setNudgeResult(row.qitemId, "failed:tmux", 10);
    const candidates = vi.fn(() => [row.qitemId]);
    overrideItemReads({ parkedOwnerWakeFailureCandidates: candidates });
    const result = await tick();
    expect(candidates).toHaveBeenCalled();
    expect(result.actions).toContainEqual({ qitemId: row.qitemId, action: "retry", target: "worker@r" });
    candidates.mockImplementation(() => { throw new Error("candidate read failed"); });
    expect(await tick()).toMatchObject({ outcome: "failed", error: "candidate read failed" });
  });

  it("does not escalate if a selected unconfirmed baton is claimed before its row is read", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "delivered-ack-pending", 45);
    ageCreated(baton.qitemId, 45);
    const original = repo.getById.bind(repo);
    const read = vi.spyOn(repo, "getById").mockImplementation(id => {
      const row = original(id);
      return row && id === baton.qitemId ? { ...row, state: "in-progress", claimedAt: new Date().toISOString() } : row;
    });
    try {
      await tick();
      expect(calls).toHaveLength(0);
      expect(markersOf(baton.qitemId, LADDER_RUNG_PREFIX)).toHaveLength(0);
    } finally { read.mockRestore(); }
  });

  it("UNCONFIRMED + PICKUP ACTIVITY NEVER ENTERS (negative control): a claimed baton past the window is left alone", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "delivered-ack-pending", 45);
    ageCreated(baton.qitemId, 45);
    repo.claim({ qitemId: baton.qitemId, destinationSession: "worker@r" }); // pickup evidence
    await tick();
    expect(calls).toHaveLength(0);
    expect(markersOf(baton.qitemId, LADDER_RUNG_PREFIX)).toHaveLength(0);
  });

  // Native comms step 3 (review F3): a native wake awaiting its ack, and one the sweeper settled indeterminate at the
  // hard deadline, are unconfirmed like a tmux one: no re-send to the destination, escalation past the window.
  it.each(["native-ack-pending", "indeterminate:native_unconfirmed:no_boundary_by_hard_deadline", "indeterminate:native_target_replaced"])(
    "NATIVE UNCONFIRMED (%s) + NO PICKUP ESCALATES without any re-send", async (result) => {
      const baton = await mkBaton();
      setNudgeResult(baton.qitemId, result, 45);
      ageCreated(baton.qitemId, 45);
      await tick();
      expect(markersOf(baton.qitemId, LADDER_ATTEMPT_PREFIX)).toHaveLength(0);
      expect(markersOf(baton.qitemId, LADDER_RUNG_PREFIX)).toHaveLength(1);
      expect(calls.some((c) => c.target === "worker@r")).toBe(false);
    });

  it("INDETERMINATE OUTCOMES RIDE THE SAME CONFIRMATION PATH: an indeterminate: baton with no pickup escalates without any re-send", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "indeterminate:wake send timed out", 45);
    ageCreated(baton.qitemId, 45);
    await tick();
    expect(markersOf(baton.qitemId, LADDER_ATTEMPT_PREFIX)).toHaveLength(0);
    expect(markersOf(baton.qitemId, LADDER_RUNG_PREFIX)).toHaveLength(1);
    expect(calls.some((c) => c.target === "worker@r")).toBe(false);
  });

  // ── G4: F2 — SUSPENSION DERIVES FROM THE SWAP STATE ──────────────────────────

  it("SWAP SUSPENDS THE LADDER: a destination inside the post-swap grace gets ZERO wake attempts and one recorded suspend marker (the stale-wake-burst specimen)", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 60);
    setHandoverAt("worker@r", 10); // swap completed 10s ago — inside the 180s grace
    await tick();
    await tick(); // the burst shape: repeated due ticks during the swap window
    expect(calls).toHaveLength(0); // zero attempts during the grace
    expect(markersOf(baton.qitemId, LADDER_ATTEMPT_PREFIX)).toHaveLength(0);
    expect(markersOf(baton.qitemId, "ladder-suspend:")).toHaveLength(1); // recorded once, not per tick
  });

  it("RESUME IS RECORDED: after the grace passes the ladder resumes with a recorded resume marker and the retry proceeds", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 60);
    setHandoverAt("worker@r", 10);
    await tick(); // suspended
    setHandoverAt("worker@r", 600); // grace (180s) has passed
    await tick();
    expect(markersOf(baton.qitemId, "ladder-resume:")).toHaveLength(1);
    expect(calls).toEqual([{ qitemId: baton.qitemId, target: "worker@r" }]);
  });

  it("DECLARED WINDOW IS OPERATOR OVERRIDE ONLY: the OPENRIG_WAKE_SUSPEND value handed to the tick suspends a destination with no swap in sight", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 60);
    // workspaces-egy6.13: the composition root reads OPENRIG_WAKE_SUSPEND and hands the value in; the ladder reads no environment.
    const override = `worker@r:${new Date(Date.now() + 3600_000).toISOString()}`;
    await tick({ wakeSuspendOverride: override });
    expect(calls).toHaveLength(0);
    expect(markersOf(baton.qitemId, "ladder-suspend:")).toHaveLength(1);
    expect(markersOf(baton.qitemId, "ladder-suspend:")[0]).toMatch(/operator/i); // named as the override
  });

  it("egy6.13: the process environment alone is not an operator override (the ladder reads no environment)", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 60);
    process.env["OPENRIG_WAKE_SUSPEND"] = `worker@r:${new Date(Date.now() + 3600_000).toISOString()}`;
    await tick();
    expect(markersOf(baton.qitemId, "ladder-suspend:").join(" ")).not.toMatch(/operator/i);
  });

  // ── G5: F3 — STORMS AGGREGATE ────────────────────────────────────────────────

  it("STORMS AGGREGATE: one dead destination x five stuck batons yields ONE aggregated escalation naming all five, refreshed not duplicated", async () => {
    const batons: QueueItem[] = [];
    for (let i = 0; i < 5; i++) {
      const b = await mkBaton();
      setNudgeResult(b.qitemId, "failed:tmux session not found", 120);
      // Pre-lay the exhausted retry history so all five are in the escalation phase.
      for (let a = 1; a <= 3; a++) {
        sqliteQueuePorts(db).transitions.append({
          qitemId: b.qitemId,
          state: "pending",
          actorSession: "wake-ladder@system",
          transitionNote: `${LADDER_ATTEMPT_PREFIX} ${String(a)}/3 outcome=failed:tmux session not found`,
        });
      }
      ageMarkers(b.qitemId, 30);
      batons.push(b);
    }
    await tick();
    const escRows = await escalationRowsFor("worker@r");
    expect(escRows).toHaveLength(1); // five separate escalations is the RED
    for (const b of batons) expect(must(escRows[0]).body).toContain(b.qitemId);
    await tick(); // re-detection refreshes the aggregate
    expect(await escalationRowsFor("worker@r")).toHaveLength(1);
    const refreshNotes = db
      .prepare("SELECT transition_note FROM queue_transitions WHERE qitem_id = ?")
      .all(must(escRows[0]).qitemId) as { transition_note: string | null }[];
    expect(refreshNotes.some((n) => /refresh/i.test(n.transition_note ?? ""))).toBe(false);
  });

  it("carries member evidence when the wake escalation is addressed to an external human", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 120);
    const create = repo.create.bind(repo);
    vi.spyOn(repo, "create").mockImplementation((input) => {
      if (input.destinationSession.endsWith("@external") && (!input.summary?.trim() || !input.evidenceRef?.trim())) {
        return Promise.reject(new Error("human_route_fields_required"));
      }
      return create(input);
    });
    const result = await tick({ retryCap: 0, resolveOrchestrator: () => "person@external" });
    expect(result.outcome).not.toBe("failed");
    const rows = await escalationRowsFor("worker@r");
    expect(rows).toHaveLength(1);
    expect(must(rows[0]).destinationSession).toBe("person@external");
    expect(must(rows[0]).evidenceRef).toContain(baton.qitemId);
  });

  it("keeps multi-member human escalation evidence bounded and names all members in the body", async () => {
    const batons: QueueItem[] = [];
    for (let i = 0; i < 5; i++) {
      const baton = await mkBaton(); setNudgeResult(baton.qitemId, "failed:tmux session not found", 120); batons.push(baton);
    }
    const create = repo.create.bind(repo);
    vi.spyOn(repo, "create").mockImplementation((input) => {
      if (input.destinationSession.endsWith("@external") && (!input.summary?.trim() || !input.evidenceRef?.trim())) {
        return Promise.reject(new Error("human_route_fields_required"));
      }
      return create(input);
    });
    expect((await tick({ retryCap: 0, resolveOrchestrator: () => "person@external" })).outcome).not.toBe("failed");
    const rows = await escalationRowsFor("worker@r");
    expect(rows).toHaveLength(1);
    expect(must(rows[0]).evidenceRef).toMatch(/4 more member item/);
    expect(batons.some((baton) => must(rows[0]).evidenceRef?.includes(baton.qitemId))).toBe(true);
    for (const baton of batons) expect(must(rows[0]).body).toContain(baton.qitemId);
  });

  it("DESTINATION RATE-BOUND: wake attempts across all ladders to one destination stay within the per-window bound", async () => {
    for (let i = 0; i < 5; i++) {
      const b = await mkBaton();
      setNudgeResult(b.qitemId, "failed:tmux session not found", 60);
    }
    await tick();
    const toWorker = calls.filter((c) => c.target === "worker@r");
    expect(toWorker.length).toBeLessThanOrEqual(3); // the cap doubles as the per-destination window bound
    expect(toWorker.length).toBeGreaterThan(0);
  });

  // ── G6: F4 — RUNGS DELIVER AND ADVANCE ───────────────────────────────────────

  it("RUNG FAILURE ADVANCES: an orchestrator-rung wake failure advances to the operator rung — recorded, bounded, no cycle — and the operator floor is stated honestly with the S11 citation", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 120);
    for (let a = 1; a <= 3; a++) {
      sqliteQueuePorts(db).transitions.append({
        qitemId: baton.qitemId,
        state: "pending",
        actorSession: "wake-ladder@system",
        transitionNote: `${LADDER_ATTEMPT_PREFIX} ${String(a)}/3 outcome=failed:tmux session not found`,
      });
    }
    ageMarkers(baton.qitemId, 30);
    outcomes["orch@r"] = "failed:tmux session not found"; // the orchestrator rung's own wake fails
    await tick(); // orchestrator rung (fails)
    ageMarkers(baton.qitemId, 30);
    await tick(); // advances to operator rung
    const rungs = markersOf(baton.qitemId, LADDER_RUNG_PREFIX);
    expect(rungs).toHaveLength(2);
    expect(rungs[0]).toMatch(/orchestrator/);
    expect(rungs[1]).toMatch(/operator/);
    expect(rungs[1]).toMatch(/escalation view/i); // the floor, honestly stated
    // OPR.0.5.6.1 fixture update (enumerated): the S11 cited-not-built pointer
    // RETIRED — with no engine port wired (this fixture), the marker states the
    // unwired floor honestly instead of citing a future slice.
    expect(rungs[1]).toMatch(/delivery engine not wired/);
    expect(markersOf(baton.qitemId, LADDER_EXHAUSTED_PREFIX)).toHaveLength(1); // finite — the ladder ends
    const before = calls.length;
    ageMarkers(baton.qitemId, 30);
    await tick(); // no cycle: an exhausted ladder never re-fires
    expect(calls.length).toBe(before);
    expect(markersOf(baton.qitemId, LADDER_RUNG_PREFIX)).toHaveLength(2);
  });

  it("DELIVERED ESCALATION COMPLETES THE LADDER: a successful orchestrator wake ends the ladder without an operator rung", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 120);
    for (let a = 1; a <= 3; a++) {
      sqliteQueuePorts(db).transitions.append({
        qitemId: baton.qitemId,
        state: "pending",
        actorSession: "wake-ladder@system",
        transitionNote: `${LADDER_ATTEMPT_PREFIX} ${String(a)}/3 outcome=failed:tmux session not found`,
      });
    }
    ageMarkers(baton.qitemId, 30);
    outcomes["orch@r"] = "verified";
    await tick();
    expect(markersOf(baton.qitemId, LADDER_RUNG_PREFIX)).toHaveLength(1);
    expect(markersOf(baton.qitemId, LADDER_EXHAUSTED_PREFIX)).toHaveLength(1);
    expect(markersOf(baton.qitemId, LADDER_EXHAUSTED_PREFIX)[0]).toMatch(/delivered/i);
  });

  it("RUNG 1 SELF-SKIPS: when the orchestrator resolves to the destination itself, the ladder goes straight to the operator rung", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 120);
    for (let a = 1; a <= 3; a++) {
      sqliteQueuePorts(db).transitions.append({
        qitemId: baton.qitemId,
        state: "pending",
        actorSession: "wake-ladder@system",
        transitionNote: `${LADDER_ATTEMPT_PREFIX} ${String(a)}/3 outcome=failed:tmux session not found`,
      });
    }
    ageMarkers(baton.qitemId, 30);
    await tick({ resolveOrchestrator: () => "worker@r" }); // resolves to the destination itself
    const rungs = markersOf(baton.qitemId, LADDER_RUNG_PREFIX);
    expect(rungs.some((r) => r.includes('orchestrator') && /self-skip/i.test(r))).toBe(true);
    expect(rungs.some((r) => r.includes('operator'))).toBe(true);
    expect(calls.some((c) => c.target === "worker@r")).toBe(false); // never escalated INTO the dead seat
  });

  // #811 — queue.wake_human_rung: "explicit-only" keeps agent-to-agent escalations
  // out of a person's channel; the default posts exactly as before.
  async function exhaustToSelfSkip(dest = "worker@r"): Promise<QueueItem> {
    const baton = await mkBaton(dest);
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 120);
    for (let a = 1; a <= 3; a++) {
      sqliteQueuePorts(db).transitions.append({
        qitemId: baton.qitemId,
        state: "pending",
        actorSession: "wake-ladder@system",
        transitionNote: `${LADDER_ATTEMPT_PREFIX} ${String(a)}/3 outcome=failed:tmux session not found`,
      });
    }
    ageMarkers(baton.qitemId, 30);
    return baton;
  }
  function recordingEngine(posted: string[]) {
    return {
      dispatchEscalation: (row: QueueItem) => {
        posted.push(row.qitemId);
        return Promise.resolve({ decision: "post", resolved: true, dispatched: true });
      },
    };
  }

  const founderRegistry = () => ({ ok: true as const, entities: [{
    entityId: "human-founder", class: "human" as const, displayName: "Founder", address: "human-founder@external",
    connectorBindings: [], prefs: { deliveryClass: "B" as const, availability: "available" as const },
  }] });

  it("HUMAN RUNG DEFAULT: with the engine wired and no setting, the operator rung posts the escalation as before", async () => {
    const baton = await exhaustToSelfSkip();
    const posted: string[] = [];
    await tick({ resolveOrchestrator: () => null, deliveryEngine: recordingEngine(posted) });
    expect(posted).toEqual([baton.qitemId]);
    expect(markersOf(baton.qitemId, LADDER_RUNG_PREFIX).some((r) => r.includes('dispatched-to-engine'))).toBe(true);
  });

  it("HUMAN RUNG EXPLICIT-ONLY: an agent-to-agent baton ends at the escalation row and nothing is posted to a person", async () => {
    const baton = await exhaustToSelfSkip();
    const posted: string[] = [];
    await tick({ resolveOrchestrator: () => null, deliveryEngine: recordingEngine(posted), humanRung: "explicit-only", loadHumanRegistry: founderRegistry });
    expect(posted).toEqual([]);
    const rungs = markersOf(baton.qitemId, LADDER_RUNG_PREFIX);
    expect(rungs.some((r) => r.includes('operator floor=escalation view (human rung explicit-only'))).toBe(true);
    expect(markersOf(baton.qitemId, LADDER_EXHAUSTED_PREFIX)).toHaveLength(1);
    const escRows = await escalationRowsFor("worker@r");
    expect(escRows).toHaveLength(1);
    expect(must(escRows[0]).state).toBe("pending");
    ageMarkers(baton.qitemId, 30);
    await tick({ resolveOrchestrator: () => null, deliveryEngine: recordingEngine(posted), humanRung: "explicit-only", loadHumanRegistry: founderRegistry });
    expect(posted).toEqual([]); // exhausted: never posts later either
  });

  it("HUMAN RUNG EXPLICIT-ONLY: after a failed orchestrator rung, the operator rung still posts nothing", async () => {
    const baton = await exhaustToSelfSkip();
    const posted: string[] = [];
    outcomes["orch@r"] = "failed:tmux session not found";
    await tick({ deliveryEngine: recordingEngine(posted), humanRung: "explicit-only", loadHumanRegistry: founderRegistry });
    ageMarkers(baton.qitemId, 30);
    await tick({ deliveryEngine: recordingEngine(posted), humanRung: "explicit-only", loadHumanRegistry: founderRegistry });
    expect(posted).toEqual([]);
    expect(markersOf(baton.qitemId, LADDER_RUNG_PREFIX)[1]).toMatch(/human rung explicit-only/);
    expect(markersOf(baton.qitemId, LADDER_EXHAUSTED_PREFIX)).toHaveLength(1);
  });

  it("HUMAN RUNG EXPLICIT-ONLY: a handoff to a registry alias of a person still posts to that person", async () => {
    const baton = await exhaustToSelfSkip("human-founder@r");
    const posted: string[] = [];
    await tick({ resolveOrchestrator: () => null, deliveryEngine: recordingEngine(posted), humanRung: "explicit-only", loadHumanRegistry: founderRegistry });
    expect(posted).toEqual([baton.qitemId]);
    expect(markersOf(baton.qitemId, LADDER_RUNG_PREFIX).some((r) => r.includes('human rung explicit-only'))).toBe(false);
  });

  it("HUMAN RUNG EXPLICIT-ONLY: a handoff to a one-off @external address the registry does not know still posts", async () => {
    const baton = await exhaustToSelfSkip("slack:U012AB3CD@external");
    const posted: string[] = [];
    await tick({ resolveOrchestrator: () => null, deliveryEngine: recordingEngine(posted), humanRung: "explicit-only", loadHumanRegistry: founderRegistry });
    expect(posted).toEqual([baton.qitemId]);
    expect(markersOf(baton.qitemId, LADDER_RUNG_PREFIX).some((r) => r.includes('human rung explicit-only'))).toBe(false);
  });

  it("HUMAN RUNG EXPLICIT-ONLY: a person-shaped address the registry does not know is agent-to-agent", async () => {
    const baton = await exhaustToSelfSkip("human-stranger@r");
    const posted: string[] = [];
    await tick({ resolveOrchestrator: () => null, deliveryEngine: recordingEngine(posted), humanRung: "explicit-only", loadHumanRegistry: founderRegistry });
    expect(posted).toEqual([]);
    expect(markersOf(baton.qitemId, LADDER_RUNG_PREFIX).some((r) => r.includes('human rung explicit-only'))).toBe(true);
  });

  it("HUMAN RUNG EXPLICIT-ONLY: an unreadable registry is not evidence of agent-to-agent work, so the rung posts", async () => {
    const baton = await exhaustToSelfSkip();
    const posted: string[] = [];
    await tick({ resolveOrchestrator: () => null, deliveryEngine: recordingEngine(posted), humanRung: "explicit-only",
      loadHumanRegistry: () => ({ ok: false as const, error: "registry projection missing" }) });
    expect(posted).toEqual([baton.qitemId]);
  });

  it("HUMAN RUNG SETTING: defaults to always; explicit-only resolves from the env; other values are refused", async () => {
    const mod = await ladderMod();
    const missingConfig = `/tmp/openrig-811-missing-${String(process.pid)}-${String(Date.now())}.json`;
    const store = openSettingsStore(missingConfig);
    expect(store.resolveOne("queue.wake_human_rung")).toMatchObject({ value: "always", source: "default" });
    expect(mod.DEFAULT_WAKE_HUMAN_RUNG).toBe("always");
    process.env["OPENRIG_QUEUE_WAKE_HUMAN_RUNG"] = "explicit-only";
    try {
      expect(store.resolveOne("queue.wake_human_rung")).toMatchObject({ value: "explicit-only", source: "env" });
      expect(() => { store.set("queue.wake_human_rung", "never"); }).toThrow(/always.*explicit-only/);
    } finally {
      delete process.env["OPENRIG_QUEUE_WAKE_HUMAN_RUNG"];
    }
  });

  // ── G7: F5 — THE S02 SEAM HOLDS ──────────────────────────────────────────────

  it("SEAM (live ladder): a baton under a live ladder produces ZERO S02 undelivered findings", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 10);
    await tick(); // one attempt marker → live ladder
    await runStuckSweep({ clock: queueClock(() => new Date()),  hostRegistryPath: testHostRegistryPath, loopYield: nodeLoopYield, credentialFiles: NO_CREDENTIAL_FILES,
      queueRepo: repo,
      status: createStuckSweepStatus(queueClock(() => new Date())),
      resolveOrchestrator: () => null,
      unclaimedAgeMinutes: 60,
      log: () => { return; },
    });
    const findings = repo.list({ limit: 500 }).filter((i) => (i.tags ?? []).includes(STUCK_SWEEP_FINDING_TAG));
    expect(findings.filter((f) => (f.tags ?? []).some((t) => t.endsWith(`:${baton.qitemId}`)))).toHaveLength(0);
  });

  it("SEAM: the existing aggregate owns recovery after exhaustion; two sweeps do not create another obligation", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 120);
    for (let a = 1; a <= 3; a++) {
      sqliteQueuePorts(db).transitions.append({
        qitemId: baton.qitemId,
        state: "pending",
        actorSession: "wake-ladder@system",
        transitionNote: `${LADDER_ATTEMPT_PREFIX} ${String(a)}/3 outcome=failed:tmux session not found`,
      });
    }
    ageMarkers(baton.qitemId, 30);
    outcomes["orch@r"] = "failed:tmux session not found";
    await tick(); // orchestrator rung fails
    ageMarkers(baton.qitemId, 30);
    await tick(); // operator rung + exhausted
    const sweep = () =>
      runStuckSweep({ clock: queueClock(() => new Date()),  hostRegistryPath: testHostRegistryPath, loopYield: nodeLoopYield, credentialFiles: NO_CREDENTIAL_FILES,
        queueRepo: repo,
        status: createStuckSweepStatus(queueClock(() => new Date())),
        resolveOrchestrator: () => null,
        unclaimedAgeMinutes: 60,
        log: () => { return; },
      });
    await sweep();
    await sweep();
    const findings = repo
      .list({ limit: 500 })
      .filter(
        (i) =>
          (i.tags ?? []).includes(STUCK_SWEEP_FINDING_TAG) &&
          (i.tags ?? []).some((t) => t.endsWith(`:${baton.qitemId}`)),
      );
    expect(findings).toHaveLength(0);
    expect(await escalationRowsFor("worker@r")).toHaveLength(1);
  });

  // ── G8: F6 — THE LADDER SURVIVES RESTART BY DERIVATION ───────────────────────

  it("RESTART KEEPS THE COUNT: two recorded attempts survive a restart — the next attempt is 3/3, never 1/3 (reset-count RED)", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 60);
    await tick();
    ageMarkers(baton.qitemId, 10);
    await tick();
    // "Restart": the tick holds NO memory — everything derives from the transitions.
    ageMarkers(baton.qitemId, 10);
    await tick();
    const attempts = markersOf(baton.qitemId, LADDER_ATTEMPT_PREFIX);
    expect(attempts).toHaveLength(3);
    expect(attempts[2]).toMatch(/3\/3/);
  });

  it("RESTART KEEPS THE RUNG: a recorded orchestrator rung survives a restart — the ladder advances to operator, never forgets (forgotten-ladder RED)", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 120);
    for (let a = 1; a <= 3; a++) {
      sqliteQueuePorts(db).transitions.append({
        qitemId: baton.qitemId,
        state: "pending",
        actorSession: "wake-ladder@system",
        transitionNote: `${LADDER_ATTEMPT_PREFIX} ${String(a)}/3 outcome=failed:tmux session not found`,
      });
    }
    sqliteQueuePorts(db).transitions.append({
      qitemId: baton.qitemId,
      state: "pending",
      actorSession: "wake-ladder@system",
      transitionNote: `${LADDER_RUNG_PREFIX} orchestrator -> orch@r outcome=failed:tmux session not found reason=wake failed 3 times over 45 min`,
    });
    ageMarkers(baton.qitemId, 30);
    await tick(); // fresh derivation: must advance to operator, not restart retries
    expect(markersOf(baton.qitemId, LADDER_ATTEMPT_PREFIX)).toHaveLength(3); // no new attempts
    const rungs = markersOf(baton.qitemId, LADDER_RUNG_PREFIX);
    expect(rungs).toHaveLength(2);
    expect(rungs[1]).toMatch(/operator/);
  });

  // ── S16 — PROVIDER LIMITS PARK ON ONE SHARED TIMER ─────────────────────────

  it("USAGE LIMIT SUPPRESSES WRONG RUNGS: three Claude seats share one blocker timer and zero retry/escalation attempts", async () => {
    const now = new Date();
    const reset = new Date(now.getTime() + 15 * 60_000).toISOString();
    const staleAfter = new Date(now.getTime() + 30 * 60_000).toISOString();
    const jobs = new WatchdogJobsRepository(db, { now: () => instantOf(now) });
    repo.attachWatchdogJobsRepository(jobs);
    const batons = await Promise.all([
      mkBaton("dev-a@r"),
      mkBaton("dev-b@r"),
      mkBaton("dev-c@r"),
    ]);
    for (const baton of batons) setNudgeResult(baton.qitemId, "failed:provider usage limit", 10);

    const result = await tick({
      now,
      usageLimitJitterSeconds: 0,
      getProviderReadModel: () => Promise.resolve({
        bindings: [],
        signals: ["dev-a@r", "dev-b@r", "dev-c@r"].map((seatSession, index) => ({
          provider: "claude" as const,
          seatSession,
          sourceClass: "provider_statusline" as const,
          authority: "account_cross_device" as const,
          window: "five_hour",
          usedPercent: index === 0 ? 100 : 75,
          resetsAt: reset,
          asOf: now.toISOString(),
          staleAfter,
          supportsNotification: false,
          automationUse: "allow_switch_decision" as const,
        })),
      }),
    });

    expect(calls).toEqual([]);
    expect(result.actions).toHaveLength(3);
    expect(result.actions.every((action) => action.action === "park-usage-limit")).toBe(true);
    const blockers = repo.list({ limit: 500 }).filter((row) => row.tags?.includes(USAGE_LIMIT_BLOCKER_TAG));
    expect(blockers).toHaveLength(1);
    expect(batons.map((row) => repo.getById(row.qitemId)?.state)).toEqual(["blocked", "blocked", "blocked"]);
    expect(new Set(batons.map((row) => repo.getById(row.qitemId)?.blockedOn))).toEqual(new Set([must(blockers[0]).qitemId]));
    expect((db.prepare("SELECT COUNT(*) AS n FROM watchdog_jobs WHERE state = 'active'").get() as { n: number }).n).toBe(1);
    for (const baton of batons) {
      expect(repo.getParkWakeStatus(baton.qitemId)).toMatchObject({
        kind: "blocker",
        ref: must(blockers[0]).qitemId,
        live: true,
        expiresAt: reset,
      });
    }

    await tick({
      now,
      usageLimitJitterSeconds: 0,
      getProviderReadModel: () => Promise.resolve({ bindings: [], signals: [] }),
    });
    expect(repo.list({ limit: 500 }).filter((row) => row.tags?.includes(USAGE_LIMIT_BLOCKER_TAG))).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  // OF-117: the shared usage-limit blocker is found by SQL json_each over every open queue row's tags. One row whose tags
  // are not JSON (an unrelated row, anywhere in the queue) made json_each throw "malformed JSON", the park failed, and
  // the seats fell back to wrong retry rungs. It is not a match; the seats park on ONE blocker as before.
  it("OF-117: a queue row with damaged tags does not stop the usage-limit park, and the blocker is still shared", async () => {
    const now = new Date();
    const reset = new Date(now.getTime() + 15 * 60_000).toISOString();
    const staleAfter = new Date(now.getTime() + 30 * 60_000).toISOString();
    repo.attachWatchdogJobsRepository(new WatchdogJobsRepository(db, { now: () => instantOf(now) }));
    // Created (not handed off), so no ladder pass reads the row by id: only the blocker lookup meets its tags.
    const unrelated = await repo.create({ sourceSession: "sender@r", destinationSession: "unrelated@r", body: "unrelated", nudge: false });
    db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run("{not json", unrelated.qitemId);
    const batons = await Promise.all([mkBaton("dev-a@r"), mkBaton("dev-b@r")]);
    for (const baton of batons) setNudgeResult(baton.qitemId, "failed:provider usage limit", 10);
    const model = () => Promise.resolve({
      bindings: [],
      signals: ["dev-a@r", "dev-b@r"].map((seatSession) => ({
        provider: "claude" as const, seatSession, sourceClass: "provider_statusline" as const, authority: "account_cross_device" as const,
        window: "five_hour", usedPercent: 100, resetsAt: reset, asOf: now.toISOString(), staleAfter, supportsNotification: false,
        automationUse: "allow_switch_decision" as const,
      })),
    });
    const result = await tick({ now, usageLimitJitterSeconds: 0, getProviderReadModel: model });
    expect((result as { error?: string }).error).toBeUndefined();
    expect(result.actions.filter((action) => action.action === "park-usage-limit")).toHaveLength(2);
    const blockers = repo.list({ limit: 500 }).filter((row) => row.tags?.includes(USAGE_LIMIT_BLOCKER_TAG));
    expect(blockers).toHaveLength(1);
    expect(new Set(batons.map((row) => repo.getById(row.qitemId)?.blockedOn))).toEqual(new Set([must(blockers[0]).qitemId]));
  });

  // Review F2 (OF-117): the tick used to end for EVERY seat when one baton, aggregate or recovery row had damaged tags
  // ("TICK FAILED", zero wakes). A row the tick cannot read is named in the log and skipped; the good baton is still woken.
  describe("OF-117: one damaged row does not stop wake delivery for the other batons", () => {
    const NOT_JSON = "{not json";
    async function goodBatonDue(): Promise<QueueItem> {
      const good = await mkBaton("good-dest@r");
      setNudgeResult(good.qitemId, "failed:tmux session not found", 10);
      return good;
    }
    async function tickLogged() {
      const lines: string[] = [];
      const result = await tick({ log: (line: string) => lines.push(line) });
      return { lines, result: result as { outcome: string; error?: string } };
    }
    const skippedLine = (id: string) => `[wake-ladder] ${id} skipped: its saved tags is not readable JSON (repair or remove the row)`;

    it("baton loop: a damaged baton is skipped by name; the good baton is woken", async () => {
      const bad = await mkBaton("bad-dest@r");
      setNudgeResult(bad.qitemId, "failed:tmux session not found", 10);
      db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(NOT_JSON, bad.qitemId);
      const good = await goodBatonDue();
      const { lines, result } = await tickLogged();
      expect(result.error).toBeUndefined();
      expect(result.outcome).not.toBe("failed");
      expect(calls).toEqual([{ qitemId: good.qitemId, target: "good-dest@r" }]);
      expect(lines).toContain(skippedLine(bad.qitemId));
    });

    it("aggregate retirement: an escalation aggregate whose tags are not a list is skipped by name", async () => {
      const good = await goodBatonDue();
      const aggregate = await repo.create({ sourceSession: "sender@r", destinationSession: "orch@r", body: "aggregate", nudge: false, tags: ["wake-escalation"] });
      db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run('["wake-escalation", "recovery-for:x"', aggregate.qitemId);
      const { lines, result } = await tickLogged();
      expect(result.error).toBeUndefined();
      expect(calls).toEqual([{ qitemId: good.qitemId, target: "good-dest@r" }]);
      expect(lines).toContain(`[wake-ladder] ${aggregate.qitemId} skipped: its saved tags is not a readable list (repair or remove the row)`);
    });

    it("aggregate retirement: a tagged member that cannot be read keeps the aggregate open instead of ending the tick", async () => {
      const good = await goodBatonDue();
      const member = await repo.create({ sourceSession: "sender@r", destinationSession: "dead@r", body: "member", nudge: false });
      const aggregate = await repo.create({ sourceSession: "sender@r", destinationSession: "orch@r", body: "aggregate", nudge: false, tags: ["wake-escalation", `recovery-for:${member.qitemId}`] });
      db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(NOT_JSON, member.qitemId);
      const { lines, result } = await tickLogged();
      expect(result.error).toBeUndefined();
      expect(calls).toEqual([{ qitemId: good.qitemId, target: "good-dest@r" }]);
      expect(lines).toContain(skippedLine(member.qitemId));
      expect(must(repo.getById(aggregate.qitemId)).state).toBe("pending");
    });

    // Review F2b: a recovery row that exists but cannot be read is NOT an absent recovery. An open prompt-refusal recovery owns
    // the continuation ("do not retry the blocked original"); reading it as absent retried the original, and past the cap
    // wrote an exhausted marker on it. The baton waits, named, until the row is repaired.
    describe("an open prompt-refusal recovery that cannot be read holds the original: no wake, no exhausted marker", () => {
      const ALERT = "wake-prompt-refusal"; // restated, not imported
      async function baton() {
        const b = await mkBaton();
        setNudgeResult(b.qitemId, "failed:tmux session not found", 10);
        return b;
      }
      async function recoveryFor(b: QueueItem) {
        return repo.create({ sourceSession: "sender@r", destinationSession: "orch@r", body: "prompt recovery", nudge: false, tags: [ALERT, `recovery-for:${b.qitemId}`] });
      }
      const pastCap = (b: QueueItem) => {
        for (let n = 1; n <= 3; n++) sqliteQueuePorts(db).transitions.append({ qitemId: b.qitemId, state: "pending", actorSession: "wake-ladder@system", transitionNote: `${LADDER_ATTEMPT_PREFIX} ${String(n)}/3 outcome=failed:fixture` });
      };

      it("control: a readable recovery holds the original (zero wakes)", async () => {
        const b = await baton();
        await recoveryFor(b);
        const { result } = await tickLogged();
        expect(result.error).toBeUndefined();
        expect(calls).toEqual([]);
      });

      it.each([
        ["chain_of_record", "chain_of_record", NOT_JSON],
        ["human_questions", "human_questions", NOT_JSON],
        ["human_answers", "human_answers", NOT_JSON],
        ["tags of the wrong shape", "tags", JSON.stringify({ a: ALERT, b: "recovery-for:X" })],
      ])("under the retry cap, %s damaged: the original is not retried and the row is named", async (_name, column, text) => {
        const b = await baton();
        const recovery = await recoveryFor(b);
        const stored = column === "tags" ? text.replace("recovery-for:X", `recovery-for:${b.qitemId}`) : text;
        db.prepare(`UPDATE queue_items SET ${column} = ? WHERE qitem_id = ?`).run(stored, recovery.qitemId);
        const { lines, result } = await tickLogged();
        expect(result.error).toBeUndefined();
        expect(calls).toEqual([]);
        expect(markersOf(b.qitemId, LADDER_ATTEMPT_PREFIX)).toEqual([]);
        expect(lines.some((l) => l.startsWith(`[wake-ladder] ${recovery.qitemId} skipped: its saved ${column} is not readable JSON`))).toBe(true);
      });

      it("past the retry cap, chain_of_record damaged: no exhausted marker is written on the original", async () => {
        const b = await baton();
        pastCap(b);
        const recovery = await recoveryFor(b);
        db.prepare("UPDATE queue_items SET chain_of_record = ? WHERE qitem_id = ?").run(NOT_JSON, recovery.qitemId);
        await tickLogged();
        expect(markersOf(b.qitemId, LADDER_EXHAUSTED_PREFIX)).toEqual([]);
        expect(calls).toEqual([]);
      });

      it("control: past the cap with a readable NON-escalation recovery, the original IS marked exhausted (the marker is what the damaged case must not write)", async () => {
        const b = await baton();
        pastCap(b);
        await repo.create({ sourceSession: "sender@r", destinationSession: "orch@r", body: "other recovery", nudge: false, tags: ["some-other-recovery", `recovery-for:${b.qitemId}`] });
        await tickLogged();
        expect(markersOf(b.qitemId, LADDER_EXHAUSTED_PREFIX)).toHaveLength(1);
      });

      it("once the row is repaired the ladder decides again", async () => {
        const b = await baton();
        const recovery = await recoveryFor(b);
        db.prepare("UPDATE queue_items SET chain_of_record = ? WHERE qitem_id = ?").run(NOT_JSON, recovery.qitemId);
        await tickLogged();
        db.prepare("UPDATE queue_items SET chain_of_record = NULL WHERE qitem_id = ?").run(recovery.qitemId);
        await tickLogged();
        expect(calls).toEqual([]); // the readable prompt recovery holds it, as in the control
      });
    });
  });

  it("slice 01: a ladder tick over the real provider service with usage windows on starts no native read", async () => {
    const fake = makeFakeCodex();
    fake.setPlan({ mode: "ok", account: ACCOUNT_ANSWER, rateLimits: rateLimitsAnswer({ secondaryUsed: 100 }) });
    const windows = new CodexUsageWindows({
      read: codexUsageReader(createNodeCodexAppServer(), { launchPath: `${fake.binDir}${nodePath.delimiter}${requiredPath()}`, codexHome: fake.codexHome, deadlineMs: 5_000, clock: systemClock }),
      clock: systemClock,
    });
    const svc = new ProviderServiceImpl({ codexAuthFiles: nodeCodexAuthFiles, host: fixedHostEnvironment(),
      seatClaudeHome: sqliteProviderSeatClaudeHome(db), inventory: inventoryOver(db),
      listRigs: () => [],
      env: { CODEX_HOME: fake.codexHome },
      clock: systemClock,
      usageWindows: { enabled: () => true, windows },
    });
    let reads = 0;
    const getProviderReadModel = () => { reads += 1; return svc.getReadModel(); };
    await tick({ now: new Date(), usageLimitJitterSeconds: 0, getProviderReadModel });
    await tick({ now: new Date(), usageLimitJitterSeconds: 0, getProviderReadModel });
    expect(reads).toBe(2);
    expect(fake.spawns()).toBe(0);
  });

  it("A FAILED EXPIRY WAKE RESUMES the shipped ladder after the provider reset", async () => {
    const now = new Date();
    const resetDate = new Date(now.getTime() + 60_000);
    const reset = resetDate.toISOString();
    const staleAfter = new Date(now.getTime() + 5 * 60_000).toISOString();
    const jobs = new WatchdogJobsRepository(db, { now: () => instantOf(now) });
    repo.attachWatchdogJobsRepository(jobs);
    repo.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
    repo.attachTransport({
      send() {
        return Promise.resolve({ ok: false, error: "still usage-limited" });
      },
    });
    const baton = await mkBaton("dev-a@r");
    setNudgeResult(baton.qitemId, "failed:provider usage limit", 10);
    const model = {
      bindings: [],
      signals: [{
        provider: "claude" as const,
        seatSession: "dev-a@r",
        sourceClass: "provider_statusline" as const,
        authority: "account_cross_device" as const,
        window: "five_hour",
        usedPercent: 100,
        resetsAt: reset,
        asOf: now.toISOString(),
        staleAfter,
        supportsNotification: false,
        automationUse: "allow_switch_decision" as const,
      }],
    };

    await tick({
      now,
      usageLimitJitterSeconds: 0,
      getProviderReadModel: () => Promise.resolve(model),
    });
    const blockerId = repo.getById(baton.qitemId)?.blockedOn;
    const timerId = blockerId ? repo.getParkWakeStatus(mintQitemId(blockerId))?.ref : undefined;
    expect(timerId).toBeTruthy();

    repo.recordWatchdogWakeAttempt(must(timerId), "failed:synthetic timer target");
    await repo.drainPendingWakeIntents();
    expect(repo.getById(baton.qitemId)).toMatchObject({
      state: "pending",
      lastNudgeResult: "failed:still usage-limited",
    });

    const afterReset = new Date(resetDate.getTime() + 6 * 60_000);
    await tick({
      now: afterReset,
      usageLimitJitterSeconds: 0,
      getProviderReadModel: () => Promise.resolve(model),
    });
    expect(calls).toEqual([{ qitemId: baton.qitemId, target: "dev-a@r" }]);
    expect(markersOf(baton.qitemId, LADDER_ATTEMPT_PREFIX)).toHaveLength(1);
  });

  it("UNKNOWN STAYS UNKNOWN: unparseable provider evidence takes the shipped retry path unchanged", async () => {
    const baton = await mkBaton("dev-unknown@r");
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 10);
    await tick({
      getProviderReadModel: () => Promise.resolve({
        bindings: [],
        signals: [{
          provider: "claude" as const,
          seatSession: "dev-unknown@r",
          sourceClass: "unknown" as const,
          authority: "unknown" as const,
          asOf: new Date().toISOString(),
          unknownReason: "no reset fidelity",
          automationUse: "do_not_automate" as const,
        }],
      }),
    });

    expect(calls).toEqual([{ qitemId: baton.qitemId, target: "dev-unknown@r" }]);
    expect(repo.getById(baton.qitemId)?.state).toBe("pending");
  });

  // ── Production identity resolution (fix round: review-r2 NOT-CLEAR) ─────────

  it("DEFAULT ORCHESTRATOR RESOLUTION: production identity shapes resolve through the session binding — dotted logical ids, dash-form canonical sessions, no string derivation", async () => {
    // The live-fleet shape: `orch-lead@r` binds a node whose logical_id is `orch.lead`.
    const orchNode = bindSeat("orch-lead@r", "orch.lead");
    const workerNode = bindSeat("worker-b2@r", "worker.b2");
    db.prepare(
      "INSERT INTO edges (id, rig_id, source_id, target_id, kind) VALUES ('e1', 'rig-r', ?, ?, 'delegates_to')",
    ).run(orchNode, workerNode);
    const row = await mkBaton("worker-b2@r");
    setNudgeResult(row.qitemId, "failed:tmux session not found", 120);
    // Past the cap so the escalation resolves the orchestrator via the default resolver.
    for (let a = 1; a <= 3; a++) {
      sqliteQueuePorts(db).transitions.append({
        qitemId: row.qitemId,
        state: "pending",
        actorSession: "wake-ladder@system",
        transitionNote: `${LADDER_ATTEMPT_PREFIX} ${String(a)}/3 outcome=failed:tmux session not found`,
      });
    }
    ageMarkers(row.qitemId, 30);
    const recoveryOwner = vi.spyOn(repo.waitingRecoveryOwner, "resolve");
    await tick({ resolveOrchestrator: undefined }); // exercise the default
    expect(recoveryOwner).toHaveBeenCalledWith("worker-b2@r");
    const escRows = await escalationRowsFor("worker-b2@r");
    expect(escRows).toHaveLength(1);
    // The parent's CURRENT canonical session binding — never a synthesized logical_id@rig.
    expect(must(escRows[0]).destinationSession).toBe("orch-lead@r");
    const rungs = markersOf(row.qitemId, LADDER_RUNG_PREFIX);
    expect(rungs.some((r) => r.includes('orchestrator -> orch-lead@r'))).toBe(true);
  });

  it("SELF-SKIP IS VISIBLE (operator floor end-to-end): with no orchestrator, the operator rung produces an OPEN escalation row exposed by the escalations view and the health status", async () => {
    const baton = await mkBaton("worker-c3@r");
    bindSeat("worker-c3@r", "worker.c3"); // bound seat, but no delegates_to parent
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 120);
    for (let a = 1; a <= 3; a++) {
      sqliteQueuePorts(db).transitions.append({
        qitemId: baton.qitemId,
        state: "pending",
        actorSession: "wake-ladder@system",
        transitionNote: `${LADDER_ATTEMPT_PREFIX} ${String(a)}/3 outcome=failed:tmux session not found`,
      });
    }
    ageMarkers(baton.qitemId, 30);
    const mod = await ladderMod();
    const status = mod.createWakeLadderStatus(queueClock(() => new Date()));
    await tick({ resolveOrchestrator: undefined, status });
    // The rungs recorded and the ladder ended...
    expect(markersOf(baton.qitemId, LADDER_RUNG_PREFIX).some((r) => r.includes('operator'))).toBe(true);
    expect(markersOf(baton.qitemId, LADDER_EXHAUSTED_PREFIX)).toHaveLength(1);
    // ...and the escalation OBJECT exists: an open row, visible on both floor surfaces.
    const escRows = await escalationRowsFor("worker-c3@r");
    expect(escRows).toHaveLength(1);
    expect(must(escRows[0]).state).toBe("pending");
    expect(must(escRows[0]).destinationSession).not.toBe("worker-c3@r"); // never INTO the dead seat
    const view = composeViewProjector(db, sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, { clock: systemClock }).show("escalations");
    expect(view.rows.map((r) => r["qitem_id"])).toContain(must(escRows[0]).qitemId);
    expect(status.snapshot().escalationsOpen).toBeGreaterThanOrEqual(1);
  });

  // workspaces-43k2.59/.65 F428: the store hands back workspace.operator_seat_name as written (measured: " op@kernel " from file and env,
  // "   " for a blank). The operator floor must address the seat the setting names, trimmed, and treat a blank setting as unset.
  it.each([
    { label: "a padded setting", configured: " op-human@kernel ", floor: "op-human@kernel" },
    { label: "a blank setting", configured: "   ", floor: null },
  ])("F428: with $label, the operator floor escalation is addressed to $floor (null: the row's own source, as when unset)", async ({ configured, floor }) => {
    const baton = await mkBaton("worker-c4@r");
    bindSeat("worker-c4@r", "worker.c4");
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 120);
    for (let a = 1; a <= 3; a++) {
      sqliteQueuePorts(db).transitions.append({
        qitemId: baton.qitemId, state: "pending", actorSession: "wake-ladder@system",
        transitionNote: `${LADDER_ATTEMPT_PREFIX} ${String(a)}/3 outcome=failed:tmux session not found`,
      });
    }
    ageMarkers(baton.qitemId, 30);
    const settings: SettingsReader = {
      resolveOne: (key) => key === "workspace.operator_seat_name" ? { value: configured, source: "file", defaultValue: "" } : DEFAULT_SETTINGS.resolveOne(key),
    };
    await tick({ resolveOrchestrator: undefined, settings });
    const escRows = await escalationRowsFor("worker-c4@r");
    expect(escRows).toHaveLength(1);
    expect(baton.sourceSession).toBe("relay@r");  // fixture control: the unset-setting fallback is this row's source
    expect(must(escRows[0]).destinationSession).toBe(floor ?? baton.sourceSession);
  });

  // 43k2.65 (battery M4 survivor): a settings read that throws (a malformed config.json, measured to throw at 72e781896) leaves the
  // operator floor at the row's own source, as an unset setting does; it never stops the ladder.
  it("F428: with an unreadable setting, the operator floor escalation is addressed to the row's own source", async () => {
    const baton = await mkBaton("worker-c5@r");
    bindSeat("worker-c5@r", "worker.c5");
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 120);
    for (let a = 1; a <= 3; a++) {
      sqliteQueuePorts(db).transitions.append({
        qitemId: baton.qitemId, state: "pending", actorSession: "wake-ladder@system",
        transitionNote: `${LADDER_ATTEMPT_PREFIX} ${String(a)}/3 outcome=failed:tmux session not found`,
      });
    }
    ageMarkers(baton.qitemId, 30);
    const settings: SettingsReader = {
      resolveOne: (key) => {
        if (key === "workspace.operator_seat_name") throw new Error("Config file at /mem/c.json is malformed.");
        return DEFAULT_SETTINGS.resolveOne(key);
      },
    };
    await tick({ resolveOrchestrator: undefined, settings });
    const escRows = await escalationRowsFor("worker-c5@r");
    expect(escRows).toHaveLength(1);
    expect(must(escRows[0]).destinationSession).toBe(baton.sourceSession);
  });

  // ── Config surface ───────────────────────────────────────────────────────────

  it("FOUNDER DEFAULTS: retry cadence 300s, cap 3, unconfirmed window 30min, swap grace 180s — daemon store and module constants twinned", async () => {
    const mod = await ladderMod();
    expect(mod.DEFAULT_WAKE_RETRY_INTERVAL_SECONDS).toBe(300);
    expect(mod.DEFAULT_WAKE_RETRY_CAP).toBe(3);
    expect(mod.DEFAULT_WAKE_UNCONFIRMED_WINDOW_MINUTES).toBe(30);
    expect(mod.DEFAULT_WAKE_SWAP_GRACE_SECONDS).toBe(180);
    expect(mod.drawUsageLimitJitterSeconds(() => 0)).toBe(30);
    expect(mod.drawUsageLimitJitterSeconds(() => 0.999_999)).toBe(90);
    const missingConfig = `/tmp/openrig-s01-missing-${String(process.pid)}-${String(Date.now())}.json`;
    const store = openSettingsStore(missingConfig);
    expect(store.resolveOne("queue.wake_retry_interval_seconds")).toMatchObject({ value: 300, source: "default" });
    expect(store.resolveOne("queue.wake_retry_cap")).toMatchObject({ value: 3, source: "default" });
    expect(store.resolveOne("queue.wake_unconfirmed_window_minutes")).toMatchObject({ value: 30, source: "default" });
    expect(store.resolveOne("queue.wake_swap_grace_seconds")).toMatchObject({ value: 180, source: "default" });
  });

  it("S23 (workspaces-pocg.9): domain/queue-wake-ladder.ts holds zero runInTransaction identifiers and uses WakeLadderStorage.appendEscalationMembers", () => {
    const full = fileURLToPath(new URL("../src/domain/queue-wake-ladder.ts", import.meta.url));
    const sf = ts.createSourceFile(full, readFileSync(full, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const ids: Set<string> = new Set();
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) ids.add(node.text);
      ts.forEachChild(node, visit);
    };
    visit(sf);
    expect(ids.has("runInTransaction")).toBe(false);
    expect(ids.has("appendEscalationMembers")).toBe(true);
  });

  it("S23: WakeLadderStorage.appendEscalationMembers commits in-progress closureTarget parity and rolls back tags when transition append fails", async () => {
    const { createSqliteWakeLadderStorage } = await import("../src/adapters/sqlite-wake-ladder-composition.js");
    const esc = await repo.create({
      sourceSession: "daemon@kernel",
      destinationSession: "orch@rig",
      summary: "escalation",
      body: "esc",
      tags: ["wake-escalation:worker@r", "recovery:q-old"],
    });
    repo.update({ qitemId: esc.qitemId, state: "in-progress", actorSession: "orch@rig" });
    const storage = createSqliteWakeLadderStorage(db);

    // 1. In-progress escalation forwards retainedClaimBlocker inside the transaction
    sqliteQueuePorts(db).transitions.append({
      qitemId: esc.qitemId,
      state: "in-progress",
      actorSession: "orch@rig",
      closureTarget: "claim-blocker-1",
      transitionNote: "claim with gate",
    });
    const recorded: { includeRetainedClaimBlocker: boolean }[] = [];
    storage.appendEscalationMembers(
      {
        qitemId: esc.qitemId,
        nextTags: ["wake-escalation:worker@r", "recovery:q-old", "recovery:q-new"],
        state: "in-progress",
        actorSession: "daemon@kernel",
        transitionNote: "wake-escalation members added: recovery:q-new",
        includeRetainedClaimBlocker: true,
      },
      {
        itemWrites: repo.itemWrites,
        recordMarker(entry) {
          recorded.push({ includeRetainedClaimBlocker: entry.includeRetainedClaimBlocker });
          repo.recordWakeLadderMarker(
            { qitemId: entry.qitemId, state: entry.state },
            entry.actorSession,
            entry.transitionNote,
            { includeRetainedClaimBlocker: entry.includeRetainedClaimBlocker },
          );
        },
      },
    );
    expect(repo.getById(esc.qitemId)?.tags).toContain("recovery:q-new");
    expect(recorded).toEqual([{ includeRetainedClaimBlocker: true }]);
    expect(repo.transitionLog.listForQitem(esc.qitemId).at(-1)?.closureTarget).toBe("claim-blocker-1");

    // 2. Rollback: if recordMarker throws, replaceWakeAggregateTags rolls back atomically
    expect(() => { storage.appendEscalationMembers(
        {
          qitemId: esc.qitemId,
          nextTags: ["wake-escalation:worker@r", "recovery:q-old", "recovery:q-new", "recovery:q-rolled-back"],
          state: "in-progress",
          actorSession: "daemon@kernel",
          transitionNote: "should roll back",
          includeRetainedClaimBlocker: false,
        },
        {
          itemWrites: repo.itemWrites,
          recordMarker() {
            throw new Error("injected transition failure");
          },
        },
      ); },
    ).toThrow("injected transition failure");
    expect(repo.getById(esc.qitemId)?.tags).not.toContain("recovery:q-rolled-back");
  });
});
