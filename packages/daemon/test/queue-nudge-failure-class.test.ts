import { systemClock } from "../src/adapters/system-clock.js";
import { daemonOutboxIdAuthority } from "../src/domain/outbox-handler.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// workspaces-tb12y (43k2 F507): a failed wake's class is decided once, when the failure is written, from the transport's typed
// reason, and the attention route shows that stored class. Before, the route read words out of the error text, so a session
// named "timeout-…" read transient, a reworded error moved classes, and refusals whose text lacked the words read unknown.
// These drive the real create path (performWakeSend) through a stub transport and read the class through GET /undelivered.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { queueRoutes } from "../src/routes/queue.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { setContextValue } from "./helpers/context.js";
import type { QitemId } from "../src/domain/qitem-id.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";

interface SendFailure { ok: false; sent: false; reason: string; error: string }

describe("workspaces-tb12y: the stored nudge failure class", () => {
  let db: Database.Database;
  let bus: EventBus;
  let next: SendFailure;
  let repo: ComposedQueueRepository;
  let app: Hono;

  beforeEach(() => {
    db = createFullTestDb();
    bus = new EventBus(new SqliteRigEventLog(db));
    repo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, transport: { send: () => Promise.resolve(next) } });
    app = new Hono();
    app.use("*", async (c, n) => {
      setContextValue(c, "eventBus", bus);
      setContextValue(c, "queueRepo", repo);
      await n();
    });
    app.route("/api/queue", queueRoutes());
  });
  afterEach(() => db.close());

  async function classAfterFailedCreate(failure: SendFailure): Promise<{ id: QitemId; cls: string | null | undefined }> {
    next = failure;
    const item = await repo.create({ sourceSession: "alice@rig", destinationSession: "bob@rig", body: "wake" });
    expect(repo.getById(item.qitemId)?.lastNudgeResult, "the send was recorded as a failure").toBe(`failed:${failure.error}`);
    const res = await app.request("/api/queue/undelivered");
    expect(res.status).toBe(200);
    const rows = (await res.json()) as { qitemId: string; deliveryFailureClass?: string | null }[];
    const row = rows.find((r) => r.qitemId === item.qitemId);
    expect(row, "the failed wake is listed").toBeDefined();
    return { id: item.qitemId, cls: row?.deliveryFailureClass };
  }

  it.each([
    ["session_missing without the words 'not found'", { reason: "session_missing", error: "Session 'bob@rig' is not running." }, "permanent-topology"],
    ["wait_for_idle_timeout, whose text never says 'timed out'", { reason: "wait_for_idle_timeout", error: "Target was still busy (working) when the 5000ms wait ended. No text was sent." }, "transient"],
    ["target_needs_input from a runner holding input", { reason: "target_needs_input", error: "Refused: 'bob@rig' has a runner holding its input. No text was sent." }, "transient"],
    ["target_needs_input at an interactive prompt", { reason: "target_needs_input", error: "Refused: 'bob@rig' is at an interactive prompt (target_needs_input). No text was sent." }, "transient"],
    ["a session named for a timeout, with an untyped failure", { reason: "send_failed", error: "Session 'timeout-bob@rig' could not take the paste." }, "unknown"],
    ["the words 'not found' under an untyped failure", { reason: "send_failed", error: "pane %3 not found while pasting" }, "unknown"],
  ] as const)("%s classes as %s", async (_name, failure, expected) => {
    expect((await classAfterFailedCreate({ ok: false, sent: false, ...failure })).cls).toBe(expected);
  });

  it("a later non-failure result clears the stored class with the result it described", async () => {
    const { id } = await classAfterFailedCreate({ ok: false, sent: false, reason: "session_missing", error: "gone" });
    repo.recordNudgeAttempt(id, "verified");
    expect(db.prepare("SELECT last_nudge_result, last_nudge_failure_class FROM queue_items").get())
      .toEqual({ last_nudge_result: "verified", last_nudge_failure_class: null });
  });

  it("keeps the stored failure class in the compact undelivered view", async () => {
    const { id } = await classAfterFailedCreate({ ok: false, sent: false, reason: "session_missing", error: "gone" });
    const res = await app.request("/api/queue/undelivered?compact=1");
    expect(res.status).toBe(200);
    const rows = (await res.json()) as { qitemId: string; deliveryFailureClass?: string | null }[];
    expect(rows.find((row) => row.qitemId === id)?.deliveryFailureClass).toBe("permanent-topology");
  });

  it("reports an unrecognized stored failure class as unknown", async () => {
    const { id } = await classAfterFailedCreate({ ok: false, sent: false, reason: "session_missing", error: "gone" });
    db.prepare("UPDATE queue_items SET last_nudge_failure_class = ? WHERE qitem_id = ?").run("bogus_corrupt", id);
    const res = await app.request("/api/queue/undelivered");
    expect(res.status).toBe(200);
    const rows = (await res.json()) as { qitemId: string; deliveryFailureClass?: string | null }[];
    expect(rows.find((row) => row.qitemId === id)?.deliveryFailureClass).toBe("unknown");
  });

  it("stores the typed failure class when draining an outbox-staged wake", async () => {
    const stagedDb = createDb();
    try {
      migrate(stagedDb, ALL_MIGRATIONS);
      const stagedRepo = composeQueueRepository(stagedDb, new EventBus(new SqliteRigEventLog(stagedDb)), { clock: systemClock, monotonicClock: nodeMonotonicClock,
        transport: { send: () => Promise.resolve({ ok: false, sent: false, reason: "session_missing", error: "gone" }) },
      });
      const outbox = new OutboxHandler(stagedDb);
      const directory = testOutboxPorts(stagedDb).seatDirectory;
      stagedRepo.attachOutbox(outbox, directory);
      const item = await stagedRepo.create({ nudge: false, sourceSession: "alice@rig", destinationSession: "bob@rig", body: "wake" });
      const wakeId = `wake-intent-${item.qitemId}`;
      outbox.record({ messageClass: "nudge", outboxId: wakeId, daemonIdAuthority: daemonOutboxIdAuthority(wakeId), senderSession: "alice@rig", destinationSession: "bob@rig", body: "wake", auditPointer: item.qitemId }, targetNodeAtAdmission(directory, "bob@rig"));
      await stagedRepo.drainPendingWakeIntents();
      expect(stagedDb.prepare("SELECT last_nudge_failure_class FROM queue_items WHERE qitem_id = ?").get(item.qitemId))
        .toEqual({ last_nudge_failure_class: "permanent-topology" });
    } finally { stagedDb.close(); }
  });
});
