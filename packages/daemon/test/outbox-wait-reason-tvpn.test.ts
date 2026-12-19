import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { migrate } from "../src/db/migrate.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { daemonOutboxIdAuthority } from "../src/domain/outbox-handler.js";
import { SqliteQueuedMessages } from "../src/adapters/sqlite-queued-messages.js";
import { farSeatName } from "../src/domain/seat-messaging/far-seat.js";
import {
  MESSAGE_PAUSE_REASONS,
  deriveMessageWaitReason,
  formatMessageWaitReason,
  parseMessagePauseReason,
} from "../src/domain/seat-messaging/message-wait-reason.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { instantOf } from "../src/domain/time-values.js";
import { createTestApp } from "./helpers/test-app.js";
import { must } from "./helpers/must.js";

/**
 * workspaces-tvpn (from workspaces-6p1w): a cross-host outbox row waiting behind an earlier head row
 * (decision 36) previously showed pending/accepted, attempts=0 and NO wait/pause reason on outbox-list
 * and seat-queued listings. Even the head row with `message_pause_reason='far_held'` dropped its pause
 * reason from OutboxEntry / GET /api/queue/outbox/list.
 */
interface OutboxListWireRow {
  outboxId: string;
  senderSession: string;
  destinationSession: string;
  deliveryState: string;
  messageState?: string | null;
  attempts?: number;
  pauseReason?: string | null;
  waitReason?: unknown;
}

interface QueuedWireResponse {
  items: {
    id: string;
    state: string;
    attempts: number;
    pauseReason: string | null;
    waitReason?: unknown;
  }[];
}

function asOutboxRows(value: unknown): OutboxListWireRow[] {
  if (!Array.isArray(value)) throw new Error("expected outbox-list array");
  return value as OutboxListWireRow[];
}

function asQueuedResponse(value: unknown): QueuedWireResponse {
  if (!value || typeof value !== "object" || !("items" in value)) throw new Error("expected queued listing");
  return value as QueuedWireResponse;
}

describe("workspaces-tvpn: sender outbox and seat queued rows surface why they wait", () => {
  let db: Database.Database;
  let outbox: OutboxHandler;
  let store: MessageStore;
  let app: ReturnType<typeof createTestApp>["app"];

  const FAR_SEAT = farSeatName("stu", "exec-cos@eztrack");
  const REMOTE_TARGET = targetNode.node(mintNodeId("node-stu-eztrack-cos"));
  const SENDER_OPS = "verify-ops@openrig";
  const SENDER_COS = "exec-cos@openrig";

  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db, ALL_MIGRATIONS);
    outbox = new OutboxHandler(db);
    store = new MessageStore(db);
    const queuedMessages = new SqliteQueuedMessages(db);
    app = createTestApp(db, {
      appDeps: {
        outboxHandler: outbox,
        seatMessages: store,
        queuedMessages,
      },
    }).app;
  });

  afterEach(() => {
    db.close();
  });

  it("outbox-list surfaces far_held on the head row and behind_head (with headId + headPauseReason) on trailing rows", async () => {
    // Reproduce 6p1w: head row accepted, attempted once, held at stu's gate (far_held); two later rows wait behind it with attempts=0.
    const headId = messageId("seat-msg-head-0044");
    const secondId = messageId("seat-msg-49831965");
    const thirdId = messageId("seat-msg-a61dfc1d");

    store.accept({ messageClass: "content", id: headId, seat: FAR_SEAT, sender: SENDER_OPS, body: "00:44 notice" }, REMOTE_TARGET);
    store.accept({ messageClass: "content", id: secondId, seat: FAR_SEAT, sender: SENDER_OPS, body: "02:36 notice" }, REMOTE_TARGET);
    store.accept({ messageClass: "content", id: thirdId, seat: FAR_SEAT, sender: SENDER_OPS, body: "09:14 notice" }, REMOTE_TARGET);

    expect(store.claimAttempts([must(store.headOf(FAR_SEAT))], Date.parse("2026-12-04T00:44:20Z"))).not.toBeNull();
    store.recordSent(headId);
    store.recordGateUnavailable(headId, Date.parse("2026-12-04T00:44:30Z"), "far_held");

    const res = await app.request(`/api/queue/outbox/list?senderSession=${encodeURIComponent(SENDER_OPS)}`, {
      headers: { "X-OpenRig-Session": SENDER_OPS },
    });
    expect(res.status).toBe(200);
    const byId = new Map(asOutboxRows(await res.json()).map((row) => [row.outboxId, row]));

    expect(byId.get(headId)).toMatchObject({
      deliveryState: "pending",
      messageState: "attempting",
      attempts: 1,
      pauseReason: "far_held",
      waitReason: { kind: "paused", reason: "far_held" },
    });
    expect(byId.get(secondId)).toMatchObject({
      deliveryState: "pending",
      messageState: "accepted",
      attempts: 0,
      waitReason: { kind: "behind_head", headId, headPauseReason: "far_held" },
    });
    expect(byId.get(secondId)).not.toHaveProperty("pauseReason");
    expect(byId.get(thirdId)).toMatchObject({
      deliveryState: "pending",
      messageState: "accepted",
      attempts: 0,
      waitReason: { kind: "behind_head", headId, headPauseReason: "far_held" },
    });

    // GET /api/seat/queued/:seat also exposes waitReason while preserving existing pauseReason on head/tail.
    const queuedRes = await app.request(`/api/seat/queued/${encodeURIComponent(FAR_SEAT)}`);
    expect(queuedRes.status).toBe(200);
    const queuedById = new Map(asQueuedResponse(await queuedRes.json()).items.map((item) => [item.id, item]));
    expect(queuedById.get(headId)).toMatchObject({
      pauseReason: "far_held",
      waitReason: { kind: "paused", reason: "far_held" },
    });
    expect(queuedById.get(secondId)).toMatchObject({
      pauseReason: null,
      waitReason: { kind: "behind_head", headId, headPauseReason: "far_held" },
    });
    expect(queuedById.get(thirdId)).toMatchObject({
      pauseReason: null,
      waitReason: { kind: "behind_head", headId, headPauseReason: "far_held" },
    });
  });

  it("names a blocking head from a different sender without leaking the other sender's body, and clears/advances when head settles", async () => {
    const cosHead = messageId("seat-msg-cos-head");
    const opsSecond = messageId("seat-msg-ops-2");
    const opsThird = messageId("seat-msg-ops-3");

    store.accept({ messageClass: "content", id: cosHead, seat: FAR_SEAT, sender: SENDER_COS, body: "SECRET_COS_BODY" }, REMOTE_TARGET);
    store.accept({ messageClass: "content", id: opsSecond, seat: FAR_SEAT, sender: SENDER_OPS, body: "ops second" }, REMOTE_TARGET);
    store.accept({ messageClass: "content", id: opsThird, seat: FAR_SEAT, sender: SENDER_OPS, body: "ops third" }, REMOTE_TARGET);

    // Before head pauses (headPauseReason is null): trailing rows still name behind_head with null headPauseReason.
    const beforePauseRes = await app.request(`/api/queue/outbox/list?senderSession=${encodeURIComponent(SENDER_OPS)}`, {
      headers: { "X-OpenRig-Session": SENDER_OPS },
    });
    const beforePauseText = await beforePauseRes.text();
    expect(beforePauseText).not.toContain("SECRET_COS_BODY");
    const beforeById = new Map(asOutboxRows(JSON.parse(beforePauseText)).map((row) => [row.outboxId, row]));
    expect(beforeById.get(opsSecond)?.waitReason).toEqual({
      kind: "behind_head",
      headId: cosHead,
      headPauseReason: null,
    });

    // Once head is held on far_held, trailing row reflects it immediately.
    store.recordGateUnavailable(cosHead, Date.parse("2026-12-04T01:00:00Z"), "far_held");
    const heldEntry = outbox.getById(opsSecond);
    expect(heldEntry?.waitReason).toEqual({
      kind: "behind_head",
      headId: cosHead,
      headPauseReason: "far_held",
    });

    // Once cosHead is received, cosHead has no waitReason/pauseReason, opsSecond is now head (no waitReason),
    // and opsThird now waits behind opsSecond.
    const nowText = "2026-12-04T09:31:47.000Z";
    expect(store.recordReceived({
      id: cosHead,
      recordedAt: instantOf(new Date(nowText)),
      recordedAtText: nowText,
      nonce: null,
      evidence: "far_received",
    }, 1)).toBe(true);

    const settledHead = outbox.getById(cosHead);
    expect(settledHead?.deliveryState).toBe("delivered");
    expect(settledHead?.pauseReason).toBeUndefined();
    expect(settledHead?.waitReason).toBeUndefined();

    const afterRes = await app.request(`/api/queue/outbox/list?senderSession=${encodeURIComponent(SENDER_OPS)}`, {
      headers: { "X-OpenRig-Session": SENDER_OPS },
    });
    const afterById = new Map(asOutboxRows(await afterRes.json()).map((row) => [row.outboxId, row]));
    expect(afterById.get(opsSecond)).not.toHaveProperty("waitReason");
    expect(afterById.get(opsSecond)).not.toHaveProperty("pauseReason");
    expect(afterById.get(opsThird)?.waitReason).toEqual({
      kind: "behind_head",
      headId: opsSecond,
      headPauseReason: null,
    });
  });

  it("omits waitReason and pauseReason on non-open rows (manual audit, retained unreleased, delivered)", async () => {
    // Earlier delivered row to the same destination must stay free of waitReason even while a newer head blocks the seat.
    const settledPrior = messageId("seat-msg-settled-prior");
    store.accept({ messageClass: "content", id: settledPrior, seat: FAR_SEAT, sender: SENDER_OPS, body: "already delivered" }, REMOTE_TARGET);
    const deliveredAt = "2026-12-04T00:30:00.000Z";
    expect(store.recordReceived({
      id: settledPrior,
      recordedAt: instantOf(new Date(deliveredAt)),
      recordedAtText: deliveredAt,
      nonce: null,
      evidence: "far_received",
    }, 1)).toBe(true);

    const openHead = messageId("seat-msg-open-head");
    const openTrailing = messageId("seat-msg-open-trailing");
    store.accept({ messageClass: "content", id: openHead, seat: FAR_SEAT, sender: SENDER_OPS, body: "open head" }, REMOTE_TARGET);
    store.accept({ messageClass: "content", id: openTrailing, seat: FAR_SEAT, sender: SENDER_OPS, body: "open trailing" }, REMOTE_TARGET);
    store.recordGateUnavailable(openHead, Date.parse("2026-12-04T01:00:00Z"), "far_held");

    // Manual audit row (message_state IS NULL) to the same destination must NOT show behind_head.
    const manual = outbox.record({ messageClass: "content",
      outboxId: "outbox-manual-1",
      senderSession: SENDER_OPS,
      destinationSession: FAR_SEAT,
      body: "manual audit",
      origin: "manual-record",
    }, REMOTE_TARGET);
    expect(manual.waitReason).toBeUndefined();

    // Retained unreleased guard row must NOT show behind_head.
    outbox.retain({ messageClass: "content",
      outboxId: "guard-held-1",
      daemonIdAuthority: daemonOutboxIdAuthority("guard-held-1"),
      senderSession: SENDER_OPS,
      destinationSession: FAR_SEAT,
      body: "held by guard",
    }, { nodeId: mintNodeId("node-1"), session: FAR_SEAT, occupant: null, pane: null });

    const res = await app.request(`/api/queue/outbox/list?senderSession=${encodeURIComponent(SENDER_OPS)}`, {
      headers: { "X-OpenRig-Session": SENDER_OPS },
    });
    const byId = new Map(asOutboxRows(await res.json()).map((row) => [row.outboxId, row]));
    expect(byId.get(settledPrior)).not.toHaveProperty("waitReason");
    expect(byId.get(settledPrior)).not.toHaveProperty("pauseReason");
    expect(byId.get("outbox-manual-1")).not.toHaveProperty("waitReason");
    expect(byId.get("outbox-manual-1")).not.toHaveProperty("pauseReason");
    expect(byId.get("guard-held-1")).not.toHaveProperty("waitReason");
    expect(byId.get("guard-held-1")).not.toHaveProperty("pauseReason");
    expect(byId.get(openHead)?.waitReason).toEqual({ kind: "paused", reason: "far_held" });
    expect(byId.get(openTrailing)?.waitReason).toEqual({
      kind: "behind_head",
      headId: openHead,
      headPauseReason: "far_held",
    });
  });

  it("pure domain value helpers preserve all 17 existing pause reasons, reject unknown strings, and format wait reasons", () => {
    expect(MESSAGE_PAUSE_REASONS).toHaveLength(18);
    for (const reason of MESSAGE_PAUSE_REASONS) {
      expect(parseMessagePauseReason(reason)).toBe(reason);
    }
    expect(parseMessagePauseReason("not_a_real_pause")).toBeNull();
    expect(parseMessagePauseReason(null)).toBeNull();
    expect(parseMessagePauseReason(undefined)).toBeNull();

    const h1 = messageId("seat-msg-1");
    const m2 = messageId("seat-msg-2");
    expect(deriveMessageWaitReason({ id: m2, isOpen: false, pauseReason: "far_held", head: { id: h1, pauseReason: "far_held" } })).toBeNull();
    expect(deriveMessageWaitReason({ id: h1, isOpen: true, pauseReason: null, head: { id: h1, pauseReason: null } })).toBeNull();
    const paused = deriveMessageWaitReason({ id: h1, isOpen: true, pauseReason: "far_held", head: { id: h1, pauseReason: "far_held" } });
    expect(paused).toEqual({ kind: "paused", reason: "far_held" });
    expect(formatMessageWaitReason(must(paused))).toBe("far_held");

    const behindPaused = deriveMessageWaitReason({ id: m2, isOpen: true, pauseReason: null, head: { id: h1, pauseReason: "far_held" } });
    expect(behindPaused).toEqual({ kind: "behind_head", headId: h1, headPauseReason: "far_held" });
    expect(formatMessageWaitReason(must(behindPaused))).toBe("behind seat-msg-1 (far_held)");

    const behindActive = deriveMessageWaitReason({ id: m2, isOpen: true, pauseReason: null, head: { id: h1, pauseReason: null } });
    expect(behindActive).toEqual({ kind: "behind_head", headId: h1, headPauseReason: null });
    expect(formatMessageWaitReason(must(behindActive))).toBe("behind seat-msg-1");
  });
});
