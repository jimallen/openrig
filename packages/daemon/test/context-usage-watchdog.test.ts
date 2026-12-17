import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
import { mkdirSync, rmSync, writeFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { instantOf } from "../src/domain/time-values.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { bindingsSessionsSchema } from "../src/db/migrations/002_bindings_sessions.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { contextUsageSchema } from "../src/db/migrations/018_context_usage.js";
import { watchdogJobsSchema } from "../src/db/migrations/031_watchdog_jobs.js";
import { watchdogHistorySchema } from "../src/db/migrations/032_watchdog_history.js";
import { occupantTenuresSchema } from "../src/db/migrations/060_occupant_tenures.js";
import { contextUsageWatchdogSchema } from "../src/db/migrations/074_context_usage_watchdog.js";
import { contextUsageWatchdogGenerationSchema } from "../src/db/migrations/075_context_usage_watchdog_generation.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { createContinuityCutoverBaton } from "../src/domain/continuity-policy-materializer.js";
import { SqliteWatchdogHistory as WatchdogHistoryLog } from "../src/adapters/sqlite-watchdog-history.js";

import { SqliteWatchdogJobs as WatchdogJobsRepository } from "../src/adapters/sqlite-watchdog-jobs.js";
import { WatchdogPolicyEngine } from "../src/domain/watchdog-policy-engine.js";
import { SqliteWatchdogEvaluationUnitOfWork } from "../src/adapters/sqlite-watchdog-unit-of-work.js";
import { WatchdogScheduler } from "../src/domain/watchdog-scheduler.js";
import { watchdogRoutes } from "../src/routes/watchdog.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { nodePolicySources } from "./helpers/watchdog-policy-sources.js";
import { must } from "./helpers/must.js";

describe("context-usage-threshold watchdog", () => {
  let db: Database.Database;
  let repo: WatchdogJobsRepository;
  let history: WatchdogHistoryLog;
  let bus: EventBus;
  let tmp: string;
  let transcript: string;
  let generation: string;
  let deliveries: { targetSession: string; message: string; continuityAction?: { body?: string; [key: string]: unknown } }[];

  beforeEach(() => {
    db = createDb();
    migrate(db, [
      coreSchema,
      bindingsSessionsSchema,
      eventsSchema,
      contextUsageSchema,
      watchdogJobsSchema,
      watchdogHistorySchema,
      occupantTenuresSchema,
      contextUsageWatchdogSchema,
      contextUsageWatchdogGenerationSchema,
    ]);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'rig')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('node-1', 'rig-1', 'target')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name) VALUES ('session-1', 'node-1', 'target@rig')").run();
    db.prepare(
      `INSERT INTO occupant_tenures
        (id, node_id, generation_ordinal, generation_uuid, kind, boot_at)
       VALUES ('tenure-1', 'node-1', 1, 'gen-1', 'initial', '2026-08-28T09:00:00.000Z')`,
    ).run();
    repo = new WatchdogJobsRepository(db, systemClock, () => generation);
    history = new WatchdogHistoryLog(db);
    bus = new EventBus(new SqliteRigEventLog(db));
    tmp = mkdtempSync(join(tmpdir(), "context-watchdog-"));  // workspaces-42t: mkdtemp, not a guessable name
    mkdirSync(tmp, { recursive: true });
    transcript = join(tmp, "session.jsonl");
    writeFileSync(transcript, "1234");
    generation = "gen-1";
    deliveries = [];
  });

  afterEach(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("does not select a transcript for an impossible stored boot date", () => {
    db.prepare("UPDATE occupant_tenures SET boot_at = ? WHERE generation_uuid = ?").run("2026-02-30 12:00:00", "gen-1");
    db.prepare("INSERT INTO context_usage (node_id, session_name, availability, transcript_path, sampled_at) VALUES (?, ?, 'known', ?, ?)")
      .run("node-1", "target@rig", transcript, "2026-03-03T12:00:00.000Z");
    const reader = new SqliteSeatReader(db, new SqliteSessionRecords(db));
    expect(reader.transcriptOfOccupant("target@rig", "gen-1")).toBeNull();
  });

  it("does not select a transcript for an impossible sample timestamp", () => {
    db.prepare("INSERT INTO context_usage (node_id, session_name, availability, transcript_path, sampled_at) VALUES (?, ?, 'known', ?, ?)")
      .run("node-1", "target@rig", transcript, "2026-09-31 12:00:00");
    const reader = new SqliteSeatReader(db, new SqliteSessionRecords(db));
    expect(reader.transcriptOfOccupant("target@rig", "gen-1")).toBeNull();
  });

  it.each([
    ["2026-08-28T09:00:00.000Z", true],
    ["2026-08-28 09:00:00", true],
    ["2026-08-28T11:00:00+02:00", false],
  ])("uses the stored-time contract for boot %s", (boot, selected) => {
    db.prepare("UPDATE occupant_tenures SET boot_at = ? WHERE generation_uuid = ?").run(boot, "gen-1");
    db.prepare("INSERT INTO context_usage (node_id, session_name, availability, transcript_path, sampled_at) VALUES (?, ?, 'known', ?, ?)")
      .run("node-1", "target@rig", transcript, "2026-08-28T09:00:01.000Z");
    const reader = new SqliteSeatReader(db, new SqliteSessionRecords(db));
    expect(reader.transcriptOfOccupant("target@rig", "gen-1")).toBe(selected ? transcript : null);
  });

  function engine() {
    return new WatchdogPolicyEngine({ clock: clockFrom(() => new Date()), seatTranscripts: new SqliteSeatReader(db, new SqliteSessionRecords(db)), policySources: nodePolicySources,
      jobsRepo: repo,
      historyLog: history,
      evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo: repo, historyLog: history, eventBus: bus }),
      deliver: (request) => {
        deliveries.push(request);
        return Promise.resolve({ status: "ok" as const });
      },
      resolveTargetGeneration: () => generation,
    });
  }

  function register(input: {
    targetSession?: string;
    watchedFilePath?: string;
    thresholdBytes?: number;
    requiresJobId?: string | null;
    specTarget?: string;
  } = {}) {
    const targetSession = input.targetSession ?? "target@rig";
    const specTarget = input.specTarget ?? targetSession;
    return repo.register({
      policy: "context-usage-threshold",
      specYaml:
        `policy: context-usage-threshold\n` +
        `target:\n  session: ${specTarget}\n` +
        `message: Context threshold crossed; prepare continuity now.\n`,
      targetSession,
      intervalSeconds: 60,
      registeredBySession: "ops@kernel",
      watchedFilePath: input.watchedFilePath ?? transcript,
      thresholdBytes: input.thresholdBytes ?? 8,
      requiresJobId: input.requiresJobId ?? null,
    });
  }

  it.each([
    ["BLOB", Buffer.from("malformed-threshold")],
    ["TEXT", "not-an-integer"],
    ["REAL", 1.5],
    ["unsafe INTEGER", 9_007_199_254_740_992n],
  ])("does not deliver when the stored threshold is %s", async (_kind, malformed) => {
    const job = register();
    db.prepare("UPDATE watchdog_jobs SET threshold_bytes = ? WHERE job_id = ?").run(malformed, job.jobId);
    const stored = repo.getByIdOrThrow(job.jobId);
    expect(stored.thresholdBytes).toEqual({ kind: "unavailable", reason: "stored threshold is not a safe integer" });
    const result = await engine().evaluate(stored);
    expect(result.outcome).toMatchObject({ action: "terminal", reason: "stored_threshold_unavailable" });
    expect(deliveries).toEqual([]);
  });

  it("does not deliver when the required stored threshold is NULL", async () => {
    const job = register();
    db.prepare("UPDATE watchdog_jobs SET threshold_bytes = NULL WHERE job_id = ?").run(job.jobId);
    const stored = repo.getByIdOrThrow(job.jobId);
    expect(stored.thresholdBytes).toEqual({ kind: "unavailable", reason: "required stored threshold is missing" });
    const result = await engine().evaluate(stored);
    expect(result.outcome).toMatchObject({ action: "terminal", reason: "stored_threshold_unavailable" });
    expect(deliveries).toEqual([]);
  });

  it("keeps an absent threshold absent for a policy that does not require one", () => {
    const job = repo.register({
      policy: "periodic-reminder",
      specYaml: "policy: periodic-reminder\n",
      targetSession: "target@rig",
      intervalSeconds: 60,
      registeredBySession: "ops@kernel",
    });
    expect(repo.getByIdOrThrow(job.jobId).thresholdBytes).toBeNull();
  });

  it("registers a generated birth-race as pending, then binds visibly with a durable receipt", async () => {
    const job = repo.register({
      policy: "context-usage-threshold",
      specYaml:
        "policy: context-usage-threshold\n" +
        "generated_by: continuity-policy-materializer\n" +
        "continuity_mode: managed-compaction\n" +
        "target:\n  session: target@rig\n" +
        "message: Deposit continuity context before managed compaction.\n",
      targetSession: "target@rig",
      intervalSeconds: 60,
      registeredBySession: "daemon@kernel",
      watchedFilePath: null,
      thresholdBytes: 8,
    });

    expect(job).toMatchObject({
      state: "active",
      watchedFilePath: null,
      watchedFileGeneration: null,
      bindingState: "pending-binding",
    });

    const pending = await engine().evaluate(job);
    expect(pending.outcome).toMatchObject({
      action: "skip",
      reason: "current_generation_transcript_pending",
    });

    db.prepare(
      `INSERT INTO context_usage
        (node_id, session_id, session_name, availability, transcript_path, sampled_at)
       VALUES ('node-1', 'native-session-1', 'target@rig', 'known', ?, '2026-08-28T09:00:01.000Z')`,
    ).run(transcript);

    repo = new WatchdogJobsRepository(db, systemClock, () => generation);
    const bound = await engine().evaluate(repo.getByIdOrThrow(job.jobId));
    expect(bound.outcome).toMatchObject({
      action: "skip",
      reason: "context_usage_below_threshold",
    });
    expect(repo.getByIdOrThrow(job.jobId)).toMatchObject({
      watchedFilePath: transcript,
      watchedFileGeneration: "gen-1",
      bindingState: "bound",
    });
    const boundEntry = history.listForJob(job.jobId).find((e) => e.skipReason === "watched_file_bound");
    expect(boundEntry).toMatchObject({
      outcome: "skipped",
      skipReason: "watched_file_bound",
      evaluationNotes: {
        occupantGeneration: "gen-1",
        watchedFilePath: transcript,
      },
    });
    expect(typeof boundEntry?.evaluationNotes?.["boundAt"]).toBe("string");
  });

  it("keeps the wrong seat silent, fires once with reason, and survives an engine restart", async () => {
    const job = register({ specTarget: "wrong-seat@rig" });

    const below = await engine().evaluate(job);
    expect(below.outcome).toMatchObject({ action: "skip", reason: "context_usage_below_threshold" });
    expect(deliveries).toEqual([]);

    writeFileSync(transcript, "1234567890");
    const fired = await engine().evaluate(repo.getByIdOrThrow(job.jobId));
    expect(fired.outcome.action).toBe("send");
    expect(deliveries).toEqual([{
      targetSession: "target@rig",
      message: "Context threshold crossed; prepare continuity now.",
    }]);
    const firedNotes = history.listForJob(job.jobId)[0]?.evaluationNotes;
    expect(firedNotes).toMatchObject({
      observedBytes: 10,
      thresholdBytes: 8,
      occupantGeneration: "gen-1",
    });
    expect(firedNotes?.["reason"]).toContain("10 transcript bytes crossed the 8-byte threshold");

    const repeat = await engine().evaluate(repo.getByIdOrThrow(job.jobId));
    expect(repeat.outcome).toMatchObject({ action: "skip", reason: "threshold_already_fired" });
    expect(deliveries).toHaveLength(1);
    expect(repo.getByIdOrThrow(job.jobId).lastFiredGeneration).toBe("gen-1");
  });

  it("threads a cutover action through the real threshold fire with the target occupant generation", async () => {
    writeFileSync(transcript, "1234567890");
    const job = repo.register({
      policy: "context-usage-threshold",
      specYaml:
        "policy: context-usage-threshold\n" +
        "generated_by: continuity-policy-materializer\n" +
        "continuity_mode: apprentice-handover\n" +
        "target:\n  session: target@rig\n" +
        "message: Cut over now.\n" +
        "context:\n" +
        "  continuity_action:\n" +
        "    type: create-cutover-baton\n" +
        "    destination: mechanic@kernel\n" +
        "    body: Owned cutover baton with one-active-walker and authority-effective-at-effect-receipt.\n",
      targetSession: "target@rig",
      intervalSeconds: 60,
      registeredBySession: "daemon@kernel",
      watchedFilePath: transcript,
      thresholdBytes: 8,
    });

    await engine().evaluate(job);

    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({
      targetSession: "target@rig",
      message: "Cut over now.",
      continuityAction: {
        type: "create-cutover-baton",
        jobId: job.jobId,
        occupantGeneration: "gen-1",
        sourceSession: "target@rig",
        destination: "mechanic@kernel",
      },
    });
    expect(deliveries[0]?.continuityAction?.body).toContain("one-active-walker");
  });

  it("retries a refused structured cutover until one durable baton exists, then stamps the generation", async () => {
    migrate(db, ALL_MIGRATIONS);
    writeFileSync(transcript, "1234567890");
    let destinationExists = false;
    const queue = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock,
      validateRig: (sessionRef) => sessionRef === "mechanic@missing-rig" && destinationExists,
    });
    const job = repo.register({
      policy: "context-usage-threshold",
      specYaml:
        "policy: context-usage-threshold\n" +
        "generated_by: continuity-policy-materializer\n" +
        "continuity_mode: apprentice-handover\n" +
        "target:\n  session: target@rig\n" +
        "message: Cut over now.\n" +
        "context:\n" +
        "  continuity_action:\n" +
        "    type: create-cutover-baton\n" +
        "    destination: mechanic@missing-rig\n" +
        "    body: Owned cutover baton with one-active-walker and authority-effective-at-effect-receipt.\n",
      targetSession: "target@rig",
      intervalSeconds: 60,
      registeredBySession: "daemon@kernel",
      watchedFilePath: transcript,
      thresholdBytes: 8,
    });
    const retryEngine = new WatchdogPolicyEngine({ clock: clockFrom(() => new Date()), seatTranscripts: new SqliteSeatReader(db, new SqliteSessionRecords(db)), policySources: nodePolicySources,
      jobsRepo: repo,
      historyLog: history,
      evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo: repo, historyLog: history, eventBus: bus }),
      deliver: async (request) => {
        let continuityActionCompleted = false;
        try {
          if (request.continuityAction) {
            await createContinuityCutoverBaton(request.continuityAction, queue);
            continuityActionCompleted = true;
          }
          return {
            status: "failed" as const,
            error: "terminal send failed after durable baton creation",
            continuityActionCompleted,
          };
        } catch (error) {
          return {
            status: "failed" as const,
            error: error instanceof Error ? error.message : String(error),
            continuityActionCompleted,
          };
        }
      },
      resolveTargetGeneration: () => generation,
    });

    const first = await retryEngine.evaluate(job);
    expect(first.delivery).toMatchObject({
      status: "failed",
      continuityActionCompleted: false,
    });
    expect(repo.getByIdOrThrow(job.jobId).lastFiredGeneration).toBeNull();
    expect((db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n).toBe(0);

    destinationExists = true;
    const second = await retryEngine.evaluate(repo.getByIdOrThrow(job.jobId));
    expect(second.delivery).toMatchObject({
      status: "failed",
      error: "terminal send failed after durable baton creation",
      continuityActionCompleted: true,
    });
    expect(repo.getByIdOrThrow(job.jobId).lastFiredGeneration).toBe("gen-1");
    expect((db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n).toBe(1);

    const third = await retryEngine.evaluate(repo.getByIdOrThrow(job.jobId));
    expect(third.outcome).toMatchObject({ action: "skip", reason: "threshold_already_fired" });
    expect((db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n).toBe(1);
  });

  it("manual continuity_action to an admitted @external human records truthful summary and watchdog evidence_ref (workspaces-h5yos.4)", async () => {
    migrate(db, ALL_MIGRATIONS);
    writeFileSync(transcript, "1234567890");
    const queue = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock,
      validateRig: (sessionRef) => sessionRef === "founder@external",
    });
    const job = repo.register({
      policy: "context-usage-threshold",
      specYaml:
        "target:\n  session: target@rig\n" +
        "message: Context threshold crossed.\n" +
        "context:\n" +
        "  continuity_action:\n" +
        "    type: create-cutover-baton\n" +
        "    destination: founder@external\n" +
        "    body: Manual continuity handoff for external operator.\n",
      targetSession: "target@rig",
      intervalSeconds: 60,
      registeredBySession: "target@rig",
      watchedFilePath: transcript,
      thresholdBytes: 8,
    });
    const createdIds: Awaited<ReturnType<typeof createContinuityCutoverBaton>>["qitemId"][] = [];
    const extEngine = new WatchdogPolicyEngine({ clock: clockFrom(() => new Date()),
      seatTranscripts: new SqliteSeatReader(db, new SqliteSessionRecords(db)),
      policySources: nodePolicySources,
      jobsRepo: repo,
      historyLog: history,
      evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo: repo, historyLog: history, eventBus: bus }),
      deliver: async (request) => {
        if (request.continuityAction) {
          const created = await createContinuityCutoverBaton(request.continuityAction, queue);
          createdIds.push(created.qitemId);
        }
        return { status: "ok" as const, continuityActionCompleted: true };
      },
      resolveTargetGeneration: () => generation,
    });

    const evalRes = await extEngine.evaluate(job);
    expect(evalRes.delivery).toMatchObject({ status: "ok", continuityActionCompleted: true });
    expect(createdIds).toHaveLength(1);
    const qitem = must(queue.getById(must(createdIds[0])));
    expect(qitem.destinationSession).toBe("founder@external");
    expect(qitem.summary).toBe("Continuity cutover for target@rig: Manual continuity handoff for external operator.");
    expect(qitem.evidenceRef).toBe(`watchdog:${job.jobId}`);
  });

  it("rebinds a new occupant to its own transcript and preserves that receipt through restart", async () => {
    writeFileSync(transcript, "1234567890");
    const successorTranscript = join(tmp, "successor.jsonl");
    writeFileSync(successorTranscript, "1");
    const job = register();
    await engine().evaluate(job);

    db.prepare("INSERT INTO sessions (id, node_id, session_name) VALUES ('session-2', 'node-1', 'target@rig')").run();
    db.prepare(
      `INSERT INTO occupant_tenures
        (id, node_id, generation_ordinal, generation_uuid, kind, boot_at)
       VALUES ('tenure-2', 'node-1', 2, 'gen-2', 'handover', '2026-08-28T10:00:00.000Z')`,
    ).run();
    db.prepare(
      `INSERT INTO context_usage
        (node_id, session_id, session_name, availability, transcript_path, sampled_at)
       VALUES ('node-1', 'successor-native-session', 'target@rig', 'known', ?, '2026-08-28T10:00:01.000Z')`,
    ).run(successorTranscript);
    generation = "gen-2";

    // Daemon restart: the durable job must resolve the CURRENT generation's
    // small transcript B, never reuse predecessor transcript A (still large).
    repo = new WatchdogJobsRepository(db, systemClock, () => generation);
    const below = await engine().evaluate(repo.getByIdOrThrow(job.jobId));
    expect(below.outcome).toMatchObject({
      action: "skip",
      reason: "context_usage_below_threshold",
    });
    expect(deliveries).toHaveLength(1);
    expect(repo.getByIdOrThrow(job.jobId)).toMatchObject({
      watchedFilePath: successorTranscript,
      watchedFileGeneration: "gen-2",
    });

    writeFileSync(successorTranscript, "1234567890");
    repo = new WatchdogJobsRepository(db, systemClock, () => generation);
    await engine().evaluate(repo.getByIdOrThrow(job.jobId));
    expect(deliveries).toHaveLength(2);
    expect(repo.getByIdOrThrow(job.jobId).lastFiredGeneration).toBe("gen-2");

    repo = new WatchdogJobsRepository(db, systemClock, () => generation);
    const repeat = await engine().evaluate(repo.getByIdOrThrow(job.jobId));
    expect(repeat.outcome).toMatchObject({ action: "skip", reason: "threshold_already_fired" });
    expect(deliveries).toHaveLength(2);
  });

  it("waits visibly for a successor transcript sample before rebinding and firing", async () => {
    writeFileSync(transcript, "1234567890");
    const successorTranscript = join(tmp, "successor.jsonl");
    writeFileSync(successorTranscript, "1234567890");
    const job = register();
    await engine().evaluate(job);

    db.prepare("INSERT INTO sessions (id, node_id, session_name) VALUES ('session-2', 'node-1', 'target@rig')").run();
    db.prepare(
      `INSERT INTO occupant_tenures
        (id, node_id, generation_ordinal, generation_uuid, kind, boot_at)
       VALUES ('tenure-2', 'node-1', 2, 'gen-2', 'handover', '2026-08-28T10:00:00.000Z')`,
    ).run();
    generation = "gen-2";

    // A restart before the successor's first sample must wait, not measure
    // the predecessor transcript or permanently terminalize the active job.
    repo = new WatchdogJobsRepository(db, systemClock, () => generation);
    const pending = await engine().evaluate(repo.getByIdOrThrow(job.jobId));
    expect(pending.outcome).toMatchObject({
      action: "skip",
      reason: "current_generation_transcript_pending",
    });
    expect(deliveries).toHaveLength(1);
    expect(repo.getByIdOrThrow(job.jobId)).toMatchObject({
      state: "active",
      watchedFilePath: transcript,
      watchedFileGeneration: "gen-1",
      lastFiredGeneration: "gen-1",
    });
    const pendingReceipts = history.listForJob(job.jobId).filter(
      (entry) => entry.skipReason === "current_generation_transcript_pending",
    );
    expect(pendingReceipts).toHaveLength(1);
    expect(pendingReceipts[0]).toMatchObject({
      outcome: "skipped",
      skipReason: "current_generation_transcript_pending",
      evaluationNotes: {
        targetSession: "target@rig",
        occupantGeneration: "gen-2",
      },
    });

    db.prepare(
      `INSERT INTO context_usage
        (node_id, session_id, session_name, availability, transcript_path, sampled_at)
       VALUES ('node-1', 'successor-native-session', 'target@rig', 'known', ?, '2026-08-28T10:00:01.000Z')`,
    ).run(successorTranscript);

    repo = new WatchdogJobsRepository(db, systemClock, () => generation);
    const fired = await engine().evaluate(repo.getByIdOrThrow(job.jobId));
    expect(fired.outcome.action).toBe("send");
    expect(deliveries).toHaveLength(2);
    expect(repo.getByIdOrThrow(job.jobId)).toMatchObject({
      watchedFilePath: successorTranscript,
      watchedFileGeneration: "gen-2",
      lastFiredGeneration: "gen-2",
    });

    repo = new WatchdogJobsRepository(db, systemClock, () => generation);
    const repeat = await engine().evaluate(repo.getByIdOrThrow(job.jobId));
    expect(repeat.outcome).toMatchObject({ action: "skip", reason: "threshold_already_fired" });
    expect(deliveries).toHaveLength(2);
  });

  it("requires an earlier job receipt for the same occupant generation", async () => {
    writeFileSync(transcript, "1234567890");
    const prepare = register();
    const cutover = register({ requiresJobId: prepare.jobId });

    const blocked = await engine().evaluate(cutover);
    expect(blocked.outcome).toMatchObject({
      action: "skip",
      reason: "required_watchdog_receipt_missing",
    });
    expect(history.listForJob(cutover.jobId)[0]).toMatchObject({
      outcome: "skipped",
      skipReason: "required_watchdog_receipt_missing",
      evaluationNotes: { requiresJobId: prepare.jobId },
    });

    await engine().evaluate(prepare);
    await engine().evaluate(repo.getByIdOrThrow(cutover.jobId));
    expect(deliveries.map((delivery) => delivery.targetSession)).toEqual(["target@rig", "target@rig"]);
  });

  it("advances only one requires rung per scheduler evaluation pass", async () => {
    writeFileSync(transcript, "1234567890");
    let clockMs = Date.parse("2026-08-28T09:50:00.000Z");
    const now = () => new Date(clockMs++);
    repo = new WatchdogJobsRepository(db, { now: () => instantOf(now()) }, () => generation);
    const prepare = register();
    const cutover = register({ requiresJobId: prepare.jobId });
    const passEngine = new WatchdogPolicyEngine({ seatTranscripts: new SqliteSeatReader(db, new SqliteSessionRecords(db)), policySources: nodePolicySources,
      jobsRepo: repo,
      historyLog: history,
      evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo: repo, historyLog: history, eventBus: bus }),
      deliver: (request) => {
        deliveries.push(request);
        return Promise.resolve({ status: "ok" as const });
      },
      resolveTargetGeneration: () => generation,
      clock: clockFrom(now),
    });
    const scheduler = new WatchdogScheduler({
      jobsRepo: repo,
      policyEngine: passEngine,
      clock: clockFrom(now),
    });

    await scheduler.runTickNow();
    expect(deliveries).toHaveLength(1);
    expect(history.listForJob(cutover.jobId)[0]).toMatchObject({
      outcome: "skipped",
      skipReason: "required_watchdog_receipt_not_yet_eligible",
    });

    clockMs += 60_000;
    await scheduler.runTickNow();
    expect(deliveries).toHaveLength(2);
    expect(repo.getByIdOrThrow(cutover.jobId).lastFiredGeneration).toBe("gen-1");
  });

  it("a missing watched file is terminal and loud in status history", async () => {
    const missing = join(tmp, "missing.jsonl");
    const job = register({ watchedFilePath: missing });
    const result = await engine().evaluate(job);
    expect(result.outcome).toMatchObject({ action: "terminal", reason: "watched_file_unresolved" });
    expect(repo.getByIdOrThrow(job.jobId)).toMatchObject({
      state: "terminal",
      terminalReason: "watched_file_unresolved",
    });
    expect(history.listForJob(job.jobId)[0]).toMatchObject({
      outcome: "terminal",
      skipReason: "watched_file_unresolved",
      evaluationNotes: { watchedFilePath: missing },
    });
  });

  it("shrinking a transcript never clears the generation receipt", async () => {
    writeFileSync(transcript, "1234567890");
    const job = register();
    await engine().evaluate(job);
    writeFileSync(transcript, "1");
    const shrunk = await engine().evaluate(repo.getByIdOrThrow(job.jobId));
    expect(shrunk.outcome).toMatchObject({ action: "skip", reason: "threshold_already_fired" });
    expect(deliveries).toHaveLength(1);
    expect(history.listForJob(job.jobId).some((entry) => entry.skipReason === "threshold_already_fired")).toBe(true);
  });
});

describe("context-usage-threshold registration", () => {
  let db: Database.Database;
  let tmp: string;

  beforeEach(() => {
    db = createDb();
    migrate(db, [
      coreSchema,
      bindingsSessionsSchema,
      eventsSchema,
      contextUsageSchema,
      watchdogJobsSchema,
      watchdogHistorySchema,
      occupantTenuresSchema,
      contextUsageWatchdogSchema,
      contextUsageWatchdogGenerationSchema,
    ]);
    tmp = mkdtempSync(join(tmpdir(), "context-watchdog-route-"));  // workspaces-42t: mkdtemp, not a guessable name
    mkdirSync(tmp, { recursive: true });
  });

  afterEach(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  function app() {
    const jobsRepo = new WatchdogJobsRepository(db, systemClock, () => "gen-1");
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const historyLog = new WatchdogHistoryLog(db);
    const app: Hono<{ Variables: { eventBus: EventBus; watchdogJobsRepo: WatchdogJobsRepository; watchdogHistoryLog: WatchdogHistoryLog } }> = new Hono();
    app.use("*", async (c, next) => {
      c.set("eventBus", eventBus);
      c.set("watchdogJobsRepo", jobsRepo);
      c.set("watchdogHistoryLog", historyLog);
      await next();
    });
    app.route("/api/watchdog", watchdogRoutes({ seatTranscripts: new SqliteSeatReader(db, new SqliteSessionRecords(db)), sessionRecords: { currentGenerationOfSessionName: () => "gen-1" } }));
    return app;
  }

  function body(overrides: Record<string, unknown> = {}) {
    return {
      policy: "context-usage-threshold",
      specYaml: "policy: context-usage-threshold\n",
      targetSession: "target@rig",
      intervalSeconds: 60,
      registeredBySession: "ops@kernel",
      thresholdBytes: 8,
      ...overrides,
    };
  }

  it("delegates context-usage default decisions to the watchdog domain", () => {
    const source = readFileSync(new URL("../src/routes/watchdog.ts", import.meta.url), "utf8");
    expect(source).toContain("prepareWatchdogRegistration");
    expect(source).not.toContain("const isContextUsageThreshold");
  });

  it("reports missing transcript before an invalid threshold with the exact body", async () => {
    const response = await app().request("/api/watchdog/register", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body({ thresholdBytes: 0 })),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "watched_file_unresolved", message: "no readable transcript file could be resolved for target@rig", targetSession: "target@rig", watchedFilePath: null });
  });

  it.each(["2026-08-28T09:00:00.000Z", "2026-08-28 09:00:00"])("derives a transcript path after boot %s", async (boot) => {
    const derived = join(tmp, "derived.jsonl");
    writeFileSync(derived, "1234");
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'rig')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('node-1', 'rig-1', 'target')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name) VALUES ('session-1', 'node-1', 'target@rig')").run();
    db.prepare(
      `INSERT INTO occupant_tenures
        (id, node_id, generation_ordinal, generation_uuid, kind, boot_at)
       VALUES ('tenure-1', 'node-1', 1, 'gen-1', 'initial', ?)`,
    ).run(boot);
    db.prepare(
      `INSERT INTO context_usage
        (node_id, session_name, availability, transcript_path, sampled_at)
       VALUES ('node-1', 'target@rig', 'known', ?, '2026-08-28T09:00:01.000Z')`,
    ).run(derived);

    const response = await app().request("/api/watchdog/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body()),
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ watchedFilePath: derived, thresholdBytes: 8 });
  });

  it("an explicit watched file wins over the derived path", async () => {
    const derived = join(tmp, "derived.jsonl");
    const explicit = join(tmp, "explicit.jsonl");
    writeFileSync(derived, "1234");
    writeFileSync(explicit, "1234");
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'rig')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('node-1', 'rig-1', 'target')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name) VALUES ('session-1', 'node-1', 'target@rig')").run();
    db.prepare(
      `INSERT INTO occupant_tenures
        (id, node_id, generation_ordinal, generation_uuid, kind, boot_at)
       VALUES ('tenure-1', 'node-1', 1, 'gen-1', 'initial', '2026-08-28T09:00:00.000Z')`,
    ).run();
    db.prepare(
      `INSERT INTO context_usage
        (node_id, session_name, availability, transcript_path, sampled_at)
       VALUES ('node-1', 'target@rig', 'known', ?, '2026-08-28T09:00:01.000Z')`,
    ).run(derived);

    const response = await app().request("/api/watchdog/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body({ watchedFilePath: explicit })),
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ watchedFilePath: explicit });
  });

  it("prefers request values over spec defaults in the registration response", async () => {
    const explicit = join(tmp, "explicit.jsonl");
    const fromSpec = join(tmp, "spec.jsonl");
    writeFileSync(explicit, "1234");
    writeFileSync(fromSpec, "1234");
    const response = await app().request("/api/watchdog/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body({ watchedFilePath: explicit, thresholdBytes: 16,
        specYaml: `policy: context-usage-threshold\ncontext:\n  watched_file: ${fromSpec}\n  threshold_bytes: 32\n` })),
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ watchedFilePath: explicit, thresholdBytes: 16 });
  });

  it("fails registration loudly when neither resolution path exists", async () => {
    const response = await app().request("/api/watchdog/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body()),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "watched_file_unresolved" });
  });
});
