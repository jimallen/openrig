import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { watchdogJobsSchema } from "../src/db/migrations/031_watchdog_jobs.js";
import { queueTargetRepoSchema } from "../src/db/migrations/039_queue_target_repo.js";
import { queueItemSummarySchema } from "../src/db/migrations/044_queue_item_summary.js";
import { queueItemEvidenceRefSchema } from "../src/db/migrations/048_queue_item_evidence_ref.js";
import { occupantGenerationStampsSchema } from "../src/db/migrations/063_occupant_generation_stamps.js";
import { humanNotificationIntentSchema } from "../src/db/migrations/081_human_notification_intent.js";
import { humanReplyToSchema } from "../src/db/migrations/090_human_reply_to.js";
import { humanQuestionsSchema } from "../src/db/migrations/091_human_questions.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { qitemId } from "../src/domain/qitem-id.js";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
const questions = [{ id: "q", question: "Choose", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] }];
const baseline = JSON.parse(readFileSync(new URL("./fixtures/5xjn-queue-outcome-matrix.json", import.meta.url), "utf8")) as Record<string, string>;
async function outcome(action: () => unknown): Promise<unknown> {
  try { return await action(); } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { code: "code" in error ? error.code : null, message: error.message };
  }
}

describe.each([false, true])("queue schema compatibility (current=%s)", (current) => {
  it("preserves the recorded public outcomes and resolver calls", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-01-02T03:04:05.000Z"));
    let next = 0; vi.spyOn(Math, "random").mockImplementation(() => ++next / 100);
    const db = createDb();
    try {
      migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, watchdogJobsSchema,
        ...(current ? [queueTargetRepoSchema, queueItemSummarySchema, queueItemEvidenceRefSchema, occupantGenerationStampsSchema,
          humanNotificationIntentSchema, humanReplyToSchema, humanQuestionsSchema] : [])]);
      const calls: string[] = [];
      const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock,
        validateRig: () => true, resolveOccupantGeneration: (session) => { calls.push(session); return "generation"; },
      });
      const common = { sourceSession: "source@rig", destinationSession: "human-founder@external", body: "work", summary: "Choose", evidenceRef: "proof.md", nudge: false };
      const errors = {
        notification: await outcome(() => repo.create({ ...common, qitemId: qitemId("notify"), humanIntent: "decision" })),
        questions: await outcome(() => repo.create({ ...common, qitemId: qitemId("questions"), humanQuestions: questions })),
        replyMissing: await outcome(() => repo.create({ ...common, qitemId: qitemId("missing"), humanIntent: "update", replyTo: qitemId("absent") })),
        replyWithoutUpdate: await outcome(() => repo.create({ ...common, qitemId: qitemId("wrong-intent"), replyTo: qitemId("absent") })),
      };
      const first = await repo.create({ qitemId: qitemId("first"), sourceSession: "source@rig", destinationSession: "worker@rig", body: "first", targetRepo: "target", summary: "short", evidenceRef: "proof", nudge: false });
      const human = await repo.create({ ...common, qitemId: qitemId("human") });
      const answer = repo.recordHumanAnswer({ qitemId: human.qitemId, actorSession: common.destinationSession, questionId: "q", optionId: "a" });
      const direct = repo.resolveDirectHumanReply({ qitemId: human.qitemId, actorSession: common.destinationSession, decision: "yes" });
      const handoff = await repo.handoff({ qitemId: first.qitemId, fromSession: "worker@rig", toSession: "other@rig", nudge: false });
      const completed = await repo.handoffAndComplete({ qitemId: handoff.created.qitemId, fromSession: "other@rig", toSession: "third@rig", nudge: false });
      const claim = repo.claim({ qitemId: completed.created.qitemId, destinationSession: "third@rig" });
      const unclaim = repo.unclaim(claim.qitemId, "third@rig", "release");
      repo.claim({ qitemId: claim.qitemId, destinationSession: "third@rig" });
      const released = repo.releaseClaimsByGeneration("generation");
      const throwing = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock,
        validateRig: () => true, resolveOccupantGeneration: (session) => { if (session === "throw@rig") throw new Error("resolver failed"); return "generation"; },
      });
      const throwRow = await throwing.create({ qitemId: qitemId("throwing"), sourceSession: "source@rig", destinationSession: "throw@rig", body: "work", nudge: false });
      const throwingClaim = await outcome(() => throwing.claim({ qitemId: throwRow.qitemId, destinationSession: "throw@rig" }));
      const afterThrow = throwing.getById(throwRow.qitemId);
      db.prepare("UPDATE queue_items SET state = 'in-progress', closure_required_at = '2020-01-01T00:00:00.000Z', last_nudge_result = 'failed:fixture' WHERE qitem_id = ?").run(first.qitemId);
      const lists = { compact: repo.list({ compact: true }), overdue: repo.findOverdue({ compact: true, now: "2026-01-02T03:04:05.000Z" }), undelivered: repo.findUndelivered({ compact: true }), updates: repo.listDeliveredHumanUpdates({ limit: 10 }) };
      expect(JSON.stringify({ errors, first, answer, direct, handoff, completed, claim, unclaim, released, throwingClaim, afterThrow, lists, calls })).toBe(baseline[String(current)]);
    } finally { db.close(); }
  });
});

it("preserves the reply-threading refusal on a partially migrated store", async () => {
  const db = createDb();
  try {
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, humanNotificationIntentSchema]);
    const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    const result = await outcome(() => repo.create({ qitemId: qitemId("partial"), sourceSession: "source@rig", destinationSession: "human-founder@external",
      body: "work", summary: "Choose", evidenceRef: "proof.md", nudge: false, humanIntent: "update", replyTo: qitemId("absent") }));
    expect(JSON.stringify(result)).toBe(baseline["partialReply"]);
    expect(db.prepare("SELECT count(*) AS n FROM queue_items").get()).toEqual({ n: 0 });
  } finally { db.close(); }
});
