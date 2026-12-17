import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { createDb } from "../src/db/connection.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  ContinuityPolicyMaterializer,
  armContinuityPolicy,
  createContinuityCutoverBaton,
  materializeContinuityPolicy,
  recordManagedWidthReceipt,
} from "../src/domain/continuity-policy-materializer.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteWatchdogHistory as WatchdogHistoryLog } from "../src/adapters/sqlite-watchdog-history.js";

import { SqliteWatchdogJobs as WatchdogJobsRepository } from "../src/adapters/sqlite-watchdog-jobs.js";
import { parseWatchdogSpec } from "../src/domain/watchdog-policy-engine.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { must } from "./helpers/must.js";

const CLAUDE_SEAT = {
  compactionStrategy: "apprentice-handover" as const,
  runtime: "claude-code",
  targetSession: "advice-lead@rig",
  watchedFilePath: "/tmp/advice-lead.jsonl",
  mechanic: "operator-agent@kernel",
};

describe("continuity policy materializer (S20 P4)", () => {
  it("materializes the apprentice strategy as exactly two calibrated watchdog registrations", () => {
    const plan = materializeContinuityPolicy(CLAUDE_SEAT);

    expect(plan.jobs).toHaveLength(2);
    expect(plan.jobs.every((job) => job.policy === "context-usage-threshold")).toBe(true);
    expect(plan.jobs.map((job) => job.key)).toEqual(["prepare", "cutover"]);
    expect(plan.jobs[1]?.requiresKey).toBe("prepare");
    expect(must(plan.jobs[0]).thresholdBytes).toBeLessThan(must(must(plan.jobs[1]).thresholdBytes));
    expect(must(plan.jobs[0]).thresholdBytes).toBeGreaterThan(0);
    expect(plan.docText).toMatch(/113K–153K tokens\/MB/);
    expect(plan.docText).toMatch(/margin is the protection/i);
  });

  it("turns the symbolic requires rung into the first durable job id", () => {
    const register = vi
      .fn()
      .mockReturnValueOnce({ jobId: "prepare-job" })
      .mockReturnValueOnce({ jobId: "cutover-job" });

    const armed = armContinuityPolicy(CLAUDE_SEAT, { register });

    expect(armed.map((job) => job.jobId)).toEqual(["prepare-job", "cutover-job"]);
    expect(register).toHaveBeenCalledTimes(2);
    expect(must(register.mock.calls[0])[0]).toMatchObject({
      policy: "context-usage-threshold",
      requiresJobId: null,
    });
    expect(must(register.mock.calls[1])[0]).toMatchObject({
      policy: "context-usage-threshold",
      requiresJobId: "prepare-job",
    });
  });

  it("reuses one complete nonterminal materialized pair instead of duplicating it on relaunch", () => {
    const register = vi.fn();
    const plan = materializeContinuityPolicy(CLAUDE_SEAT);
    const existing = [
      {
        jobId: "prepare-job",
        state: "active" as const,
        terminalReason: null,
        specYaml: must(plan.jobs[0]).specYaml,
        requiresJobId: null,
        watchedFilePath: must(plan.jobs[0]).watchedFilePath ?? null,
        thresholdBytes: must(plan.jobs[0]).thresholdBytes ?? null,
        intervalSeconds: must(plan.jobs[0]).intervalSeconds,
        activeWakeIntervalSeconds: must(plan.jobs[0]).activeWakeIntervalSeconds ?? null,
        scanIntervalSeconds: must(plan.jobs[0]).scanIntervalSeconds ?? null,
        registeredBySession: must(plan.jobs[0]).registeredBySession,
      },
      {
        jobId: "cutover-job",
        state: "stopped" as const,
        terminalReason: "operator_stopped",
        specYaml: must(plan.jobs[1]).specYaml,
        requiresJobId: "prepare-job",
        watchedFilePath: must(plan.jobs[1]).watchedFilePath ?? null,
        thresholdBytes: must(plan.jobs[1]).thresholdBytes ?? null,
        intervalSeconds: must(plan.jobs[1]).intervalSeconds,
        activeWakeIntervalSeconds: must(plan.jobs[1]).activeWakeIntervalSeconds ?? null,
        scanIntervalSeconds: must(plan.jobs[1]).scanIntervalSeconds ?? null,
        registeredBySession: must(plan.jobs[1]).registeredBySession,
      },
    ];

    expect(armContinuityPolicy(CLAUDE_SEAT, {
      register,
      listExactTuple: () => existing,
    }).map((job) => job.jobId)).toEqual(["prepare-job", "cutover-job"]);
    expect(register).not.toHaveBeenCalled();
  });

  it("reconciles durable generated jobs to the current policy without reactivating an exact stopped shape", () => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      let jobs = new WatchdogJobsRepository(db, systemClock);
      const original = armContinuityPolicy(CLAUDE_SEAT, jobs);
      expect(original).toHaveLength(2);

      jobs = new WatchdogJobsRepository(db, systemClock);
      const changedInput = {
        ...CLAUDE_SEAT,
        mechanic: "new-mechanic@kernel",
        tokensPerMegabyte: 113_000,
      };
      const changed = armContinuityPolicy(changedInput, jobs);
      const changedRows = changed.map((job) => jobs.getByIdOrThrow(job.jobId));
      expect(changedRows).toHaveLength(2);
      expect(changedRows.map((job) => job.specYaml).join("\n")).toContain("new-mechanic@kernel");
      expect(changedRows.map((job) => job.thresholdBytes)).toEqual([5_309_734, 7_964_601]);
      expect(jobs.listActive()).toHaveLength(2);
      expect(jobs.listActive().map((job) => job.specYaml).join("\n")).not.toContain("operator-agent@kernel");
      expect(original.map((job) => jobs.getByIdOrThrow(job.jobId))).toEqual([
        expect.objectContaining({ state: "terminal", terminalReason: "continuity_policy_reconciled" }),
        expect.objectContaining({ state: "terminal", terminalReason: "continuity_policy_reconciled" }),
      ]);

      const stoppedCutover = must(changedRows.find((job) => job.requiresJobId !== null));
      jobs.stop(stoppedCutover.jobId, "operator_stopped");
      jobs = new WatchdogJobsRepository(db, systemClock);
      expect(armContinuityPolicy(changedInput, jobs).map((job) => job.jobId)).toEqual(
        changed.map((job) => job.jobId),
      );
      expect(jobs.getByIdOrThrow(stoppedCutover.jobId)).toMatchObject({
        state: "stopped",
        terminalReason: "operator_stopped",
      });

      jobs = new WatchdogJobsRepository(db, systemClock);
      const managed = armContinuityPolicy({
        ...CLAUDE_SEAT,
        compactionStrategy: "managed-compaction",
        mechanic: undefined,
      }, jobs);
      expect(managed).toHaveLength(1);
      expect(jobs.listActive()).toHaveLength(1);
      expect(must(jobs.listActive()[0]).specYaml).toContain("continuity_mode: managed-compaction");

      jobs = new WatchdogJobsRepository(db, systemClock);
      expect(armContinuityPolicy({
        ...CLAUDE_SEAT,
        compactionStrategy: "default-compaction",
      }, jobs)).toEqual([]);
      expect(jobs.listActive()).toEqual([]);

      for (const zeroJobInput of [
        { ...CLAUDE_SEAT, compactionStrategy: "handover" as const },
        { ...CLAUDE_SEAT, runtime: "codex" },
      ]) {
        jobs = new WatchdogJobsRepository(db, systemClock);
        expect(armContinuityPolicy({
          ...CLAUDE_SEAT,
          compactionStrategy: "managed-compaction",
          mechanic: undefined,
        }, jobs)).toHaveLength(1);
        jobs = new WatchdogJobsRepository(db, systemClock);
        expect(armContinuityPolicy(zeroJobInput, jobs)).toEqual([]);
        expect(jobs.listActive()).toEqual([]);
      }
    } finally {
      db.close();
    }
  });

  it("reconciles zero-job transitions through the product materializer across restart", () => {
    const db = createDb();
    const { watchedFilePath, ...claudeSeat } = CLAUDE_SEAT;
    try {
      migrate(db, ALL_MIGRATIONS);
      for (const next of [
        { compactionStrategy: "default-compaction" as const, runtime: "claude-code" },
        { compactionStrategy: "handover" as const, runtime: "claude-code" },
        { compactionStrategy: "managed-compaction" as const, runtime: "codex" },
      ]) {
        let jobs = new WatchdogJobsRepository(db, systemClock);
        const original = new ContinuityPolicyMaterializer(jobs, () => watchedFilePath).arm({
          ...claudeSeat,
          sessionId: "original-session",
        });
        expect(original).toHaveLength(2);

        jobs = new WatchdogJobsRepository(db, systemClock);
        const resolveWatchedFilePath = vi.fn(() => watchedFilePath);
        expect(new ContinuityPolicyMaterializer(jobs, resolveWatchedFilePath).arm({
          ...claudeSeat,
          ...next,
          sessionId: "replacement-session",
        })).toEqual([]);
        expect(resolveWatchedFilePath).not.toHaveBeenCalled();
        expect(jobs.listActive()).toEqual([]);
        expect(original.map((job) => jobs.getByIdOrThrow(job.jobId))).toEqual([
          expect.objectContaining({ state: "terminal", terminalReason: "continuity_policy_reconciled" }),
          expect.objectContaining({ state: "terminal", terminalReason: "continuity_policy_reconciled" }),
        ]);
      }
    } finally {
      db.close();
    }
  });

  it("serializes both fire notices through the watchdog engine's actual spec parser", () => {
    const parsed = materializeContinuityPolicy(CLAUDE_SEAT).jobs.map(
      (job) => parseWatchdogSpec(job.specYaml),
    );
    const messages = parsed.map((spec) => spec.message);

    expect(messages[0]).toContain("continuity/apprentice-prepare.md");
    expect(messages[1]).toContain("continuity/apprentice-cutover.md");
    expect(messages.every((message) => message !== "|")).toBe(true);
    expect(parsed[1]?.context).toMatchObject({
      continuity_action: {
        type: "create-cutover-baton",
        destination: "operator-agent@kernel",
        body: expect.stringContaining("authority-effective-at-effect-receipt") as string,
      },
    });
  });

  it("arms managed compaction as exactly one real prep-nudge registration", () => {
    const plan = materializeContinuityPolicy({
      ...CLAUDE_SEAT,
      compactionStrategy: "managed-compaction",
      mechanic: undefined,
    });

    expect(plan.jobs).toHaveLength(1);
    expect(plan.jobs[0]).toMatchObject({
      key: "prepare",
      requiresKey: null,
      policy: "context-usage-threshold",
    });
    const parsed = parseWatchdogSpec(must(plan.jobs[0]).specYaml);
    expect(parsed.message).toMatch(/deposit-before-compaction|recap-write/i);
    expect(parsed.context).not.toHaveProperty("continuity_action");
    expect(plan.docText).toMatch(/113K–153K tokens\/MB/);
    expect(plan.docText).toMatch(/retun/i);
  });

  it("registers generated jobs as pending when the first transcript sample has not arrived", () => {
    const apprentice = materializeContinuityPolicy({
      ...CLAUDE_SEAT,
      watchedFilePath: null,
    });
    const managed = materializeContinuityPolicy({
      ...CLAUDE_SEAT,
      compactionStrategy: "managed-compaction",
      mechanic: undefined,
      watchedFilePath: null,
    });

    expect(apprentice.jobs).toHaveLength(2);
    expect(managed.jobs).toHaveLength(1);
    expect([...apprentice.jobs, ...managed.jobs].every((job) => job.watchedFilePath === null)).toBe(true);
  });

  it("creates one generation-keyed QueueRepository baton across a delivery retry", async () => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
      const action = {
        type: "create-cutover-baton" as const,
        jobId: "cutover-job",
        occupantGeneration: "target-generation-7",
        sourceSession: "target@rig",
        destination: "mechanic@kernel",
        body: "Owned cutover baton; one-active-walker; authority-effective-at-effect-receipt.",
      };

      const first = await createContinuityCutoverBaton(action, queue);
      const retry = await createContinuityCutoverBaton(action, queue);

      expect(retry.qitemId).toBe(first.qitemId);
      expect(queue.getById(first.qitemId)).toMatchObject({
        sourceSession: "target@rig",
        destinationSession: "mechanic@kernel",
        body: expect.stringContaining("authority-effective-at-effect-receipt") as string,
      });
      expect((db.prepare("SELECT COUNT(*) AS n FROM queue_items WHERE qitem_id = ?")
        .get(first.qitemId) as { n: number }).n).toBe(1);
    } finally {
      db.close();
    }
  });

  it.each(["human@kernel", "founder@external", "slack:U012AB3CD@external"])(
    "supplies truthful summary and watchdog job evidence_ref for %s cutover batons (workspaces-h5yos.4)",
    async (destination) => {
      const db = createDb();
      try {
        migrate(db, ALL_MIGRATIONS);
        const queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock,
          validateRig: () => true,
        });
        const action = {
          type: "create-cutover-baton" as const,
          jobId: "01M9WATCHDOGJOB00000000001",
          occupantGeneration: "target-generation-9",
          sourceSession: "target@rig",
          destination,
          body: "Cutover baton line 1\nline 2 details",
        };

        const first = await createContinuityCutoverBaton(action, queue);
        const retry = await createContinuityCutoverBaton(action, queue);
        expect(retry.qitemId).toBe(first.qitemId);

        const row = must(queue.getById(first.qitemId));
        expect(row.destinationSession).toBe(destination);
        expect(row.summary).toBe("Continuity cutover for target@rig: Cutover baton line 1 line 2 details");
        expect(row.evidenceRef).toBe("watchdog:01M9WATCHDOGJOB00000000001");
      } finally {
        db.close();
      }
    },
  );

  it("bounds long continuity baton summaries and falls back truthfully on whitespace-only bodies (workspaces-h5yos.4)", async () => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock,
        validateRig: () => true,
      });
      const longBaton = await createContinuityCutoverBaton({
        type: "create-cutover-baton",
        jobId: "01M9WATCHDOGJOB00000000002",
        occupantGeneration: "gen-long",
        sourceSession: "target@rig",
        destination: "founder@external",
        body: `Cutover ${"y".repeat(200)}`,
      }, queue);
      const longRow = must(queue.getById(longBaton.qitemId));
      expect(longRow.summary).toMatch(/^Continuity cutover for target@rig: Cutover y+…$/);
      expect(must(longRow.summary).length).toBeLessThanOrEqual(140);
      expect(longRow.evidenceRef).toBe("watchdog:01M9WATCHDOGJOB00000000002");

      const blankBaton = await createContinuityCutoverBaton({
        type: "create-cutover-baton",
        jobId: "01M9WATCHDOGJOB00000000003",
        occupantGeneration: "gen-blank",
        sourceSession: "target@rig",
        destination: "founder@external",
        body: "   \n\t  ",
      }, queue);
      const blankRow = must(queue.getById(blankBaton.qitemId));
      expect(blankRow.summary).toBe("Continuity cutover for target@rig (watchdog 01M9WATCHDOGJOB00000000003)");
      expect(blankRow.evidenceRef).toBe("watchdog:01M9WATCHDOGJOB00000000003");
    } finally {
      db.close();
    }
  });

  it("writes a saturation-honest managed width receipt on its S06 job and target generation", () => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const jobs = new WatchdogJobsRepository(db, systemClock, () => "target-generation-7");
      const history = new WatchdogHistoryLog(db);
      const job = jobs.register({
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
        watchedFilePath: "/tmp/target.jsonl",
        thresholdBytes: 8,
      });

      const result = recordManagedWidthReceipt({
        sessionName: "target@rig",
        occupantGeneration: "target-generation-7",
        postRestoreUsedPercentage: 93,
        saturationBoundPercentage: 80,
        evaluatedAt: "2026-08-30T02:00:00.000Z",
      }, jobs, history, systemClock);

      expect(result).toMatchObject({
        jobId: job.jobId,
        receipt: {
          postRestoreUsableWidthPercentage: 7,
          widthRecovered: false,
          reason: "restore_replayed_past_saturation_bound",
        },
      });
      expect(history.listForJob(job.jobId)).toEqual([
        expect.objectContaining({
          outcome: "skipped",
          skipReason: "post_restore_width_receipt",
          evaluationNotes: expect.objectContaining({
            occupantGeneration: "target-generation-7",
            widthRecovered: false,
            reason: "restore_replayed_past_saturation_bound",
          }) as Record<string, unknown>,
        }),
      ]);
    } finally {
      db.close();
    }
  });

  it("leaves non-managed compaction alone when no S06 receipt key exists", () => {
    const record = vi.fn();
    expect(recordManagedWidthReceipt({
      sessionName: "default-seat@rig",
      occupantGeneration: "generation-1",
      postRestoreUsedPercentage: 20,
      saturationBoundPercentage: 80,
    }, {
      register: vi.fn(),
      listExactTuple: () => [],
    }, { record }, systemClock)).toBeNull();
    expect(record).not.toHaveBeenCalled();
  });

  it("refuses apprentice arming without a declared mechanic and teaches the exact repair", () => {
    expect(() => materializeContinuityPolicy({
      ...CLAUDE_SEAT,
      mechanic: undefined,
    })).toThrow(/mechanic.*spec-default.*profile.*member.*continuity\/apprentice-cutover\.md/i);
  });

  it("positive-matches Claude only and leaves native/default modes unarmed", () => {
    expect(materializeContinuityPolicy({ ...CLAUDE_SEAT, runtime: "codex" }).jobs).toEqual([]);
    expect(materializeContinuityPolicy({ ...CLAUDE_SEAT, compactionStrategy: "default-compaction" }).jobs).toEqual([]);
    expect(materializeContinuityPolicy({ ...CLAUDE_SEAT, compactionStrategy: "handover" }).jobs).toEqual([]);
    expect(materializeContinuityPolicy({ ...CLAUDE_SEAT, compactionStrategy: "managed-compaction" }).jobs).toHaveLength(1);
  });

  it("adds registration glue only, never a second timer, scheduler, or engine", () => {
    const source = readFileSync(
      resolve(import.meta.dirname, "../src/domain/continuity-policy-materializer.ts"),
      "utf8",
    );
    expect(source).not.toMatch(/setInterval|setTimeout|new\s+\w*Scheduler|cron/i);
    expect(source).toMatch(/jobsRepository\.register|registrar\.register/);
  });
});
