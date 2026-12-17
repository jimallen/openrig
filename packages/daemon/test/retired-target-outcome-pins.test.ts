import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// workspaces-43k2.20: pins for the retired-target and held-message retirement outcomes that no test observed before the
// decisions moved from the adapters into the domain (base battery at 8c64f2eb2: 14 mutants survived the 32 reaching files).
// Each case names the mutant it kills. They drive the composed handler, the receipt reader and OutboxHandler, so the same
// assertions hold before and after the move.
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { ComposedRetiredTargetHandler } from "../src/adapters/retired-target-handler.js";
import { SqliteReplacementReturns } from "../src/adapters/sqlite-replacement-returns.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { HookSeenStore } from "../src/adapters/hook-seen-store.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { piSeatPaths } from "../src/adapters/pi-runner-protocol.js";
import { seatGateLogPath } from "../src/adapters/seat-gate-store.js";
import { HOOK_GATE_VERSION } from "../src/adapters/hook-gate-version.js";
import { SEAT_GATE_VERSION } from "../src/domain/seat-gate-marker.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandlerError } from "../src/domain/outbox-handler.js";
import { nodeId } from "../src/domain/node-id.js";
import { targetNode, targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import type { RetiredReceipt, RetiredTargetReceiptQuery, RetiredTargetReceipts } from "../src/domain/seat-messaging/retired-target-receipts.js";
import { SEEN_RETENTION_MS } from "../src/domain/seat-messaging/seen-retention.js";
import { instantOf } from "../src/domain/time-values.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { fileRetiredTargetReceipts } from "./helpers/retired-target-receipts.js";
import { must } from "./helpers/must.js";

const databases: Database.Database[] = [];
const roots: string[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const NOW = Date.parse("2026-12-12T00:00:00.000Z");

function fixture(receipts: RetiredTargetReceipts) {
  const db = createDb(); databases.push(db); migrate(db, ALL_MIGRATIONS);
  const store = new MessageStore(db);
  const queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
  queue.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
  const handler = new ComposedRetiredTargetHandler(store, receipts, new SqliteReplacementReturns(db), queue, { now: () => instantOf(new Date(NOW)) });
  const accept = (id: string, sender: string, auditPointer?: string) =>
    store.accept({ id: messageId(id), seat: "old@rig", sender, body: id, messageClass: "content", ...(auditPointer === undefined ? {} : { auditPointer }) }, targetNode.node(nodeId("old-node")));
  const row = (id: string) => db.prepare("SELECT message_state, message_closed_reason, ack_evidence, message_gate_version FROM outbox_entries WHERE outbox_id = ?").get(id);
  return { db, store, queue, handler, accept, row };
}

const absent: RetiredTargetReceipts = { receiptOf: () => ({ kind: "absent" }) };

describe("retired target settlement outcomes (43k2.20 pins)", () => {
  it("H1: proven absence for a foreign sender falls back to the established return path and leaves the row open", () => {
    const f = fixture(absent);
    f.accept("foreign", "lead@other@host");
    expect(f.handler.settle(must(f.store.headOf("old@rig")), null, { kind: "removed", reason: "replaced" })).toBe("fallback");
    expect(f.row("foreign")).toMatchObject({ message_state: "accepted", message_closed_reason: null });
  });

  it("H3/H4: a replaced seat records target_replaced, a gone seat seat_gone, each with the fate's own reason", () => {
    const f = fixture(absent);
    f.accept("replaced", "lead@rig");
    expect(f.handler.settle(must(f.store.headOf("old@rig")), null, { kind: "removed", reason: "replaced by node-2" })).toBe("settled");
    expect(f.row("replaced")).toMatchObject({ message_state: "undeliverable", ack_evidence: "target_replaced", message_closed_reason: "replaced by node-2" });
    const g = fixture(absent);
    g.accept("gone", "lead@rig");
    expect(g.handler.settle(must(g.store.headOf("old@rig")), null, { kind: "gone", reason: "removed from rig-1", removedFromRig: "rig-1" })).toBe("settled");
    expect(g.row("gone")).toMatchObject({ message_state: "undeliverable", ack_evidence: "seat_gone", message_closed_reason: "removed from rig-1" });
  });

  it("H5: a superseded foreign wake records the fate's reason on its queue item", async () => {
    const f = fixture(absent);
    const item = await f.queue.create({ sourceSession: "lead@rig@foreign", destinationSession: "old@rig", body: "work", nudge: false });
    f.accept(`wake-intent-${item.qitemId}`, "lead@rig@foreign", item.qitemId);
    expect(f.handler.settle(must(f.store.headOf("old@rig")), null, { kind: "removed", reason: "replaced by node-2" })).toBe("settled");
    expect(f.queue.listTransitions(item.qitemId).map((t) => t.transitionNote).filter((n) => n?.startsWith("Wake target replaced:")))
      .toEqual([`Wake target replaced: replaced by node-2; no authenticated origin is recorded for the host-qualified sender, so no return was sent. Wake: wake-intent-${item.qitemId}`]);
  });

  it("H6: an unwanted message is cancelled with the caller's reason", () => {
    const f = fixture(absent);
    f.accept("unwanted", "lead@rig");
    expect(f.handler.settle(must(f.store.headOf("old@rig")), "superseded by a newer reminder", { kind: "removed", reason: "replaced" })).toBe("settled");
    expect(f.row("unwanted")).toMatchObject({ message_state: "undeliverable", ack_evidence: "superseded", message_closed_reason: "superseded by a newer reminder" });
  });

  it("H8: a receipt is recorded with its gate family's version", () => {
    for (const [family, version] of [["hook", HOOK_GATE_VERSION], ["pi", SEAT_GATE_VERSION]] as const) {
      const f = fixture({ receiptOf: (row) => ({ kind: "received", family, record: { id: row.id, nonce: "n", recordedAt: null, recordedAtText: "2026-12-11T00:00:00.000Z" } }) });
      f.accept(`seen-${family}`, "lead@rig");
      expect(f.handler.settle(must(f.store.headOf("old@rig")), null, { kind: "removed", reason: "replaced" })).toBe("settled");
      expect(f.row(`seen-${family}`)).toMatchObject({ message_state: "received", message_gate_version: version });
    }
  });
});

describe("retired target receipt verdicts (43k2.20 pins)", () => {
  const base: RetiredTargetReceiptQuery = { id: messageId("message-1"), seat: "dev-test@rig", nonce: "nonce", gateFamily: "pi",
    attempted: true, writeUncertain: false, admittedAt: instantOf(new Date(NOW - 60 * 60 * 1000)) };
  function readerWithClearedPiLog(): (row: RetiredTargetReceiptQuery) => RetiredReceipt {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "retired-pin-")); roots.push(root);
    const marker = { id: base.id, nonce: base.nonce };
    const file = seatGateLogPath(piSeatPaths(root, base.seat).seatRoot);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const at = base.admittedAt;
    fs.writeFileSync(file, `${JSON.stringify({ op: "seen", at, markers: [marker], via: "test" })}\n${JSON.stringify({ op: "cleared", at, markers: [marker], via: "test" })}\n`);
    const receipts = fileRetiredTargetReceipts(new HookSeenStore(root, systemClock), root, { now: () => instantOf(new Date(NOW)) });
    return (row) => receipts.receiptOf(row);
  }

  it("control: a cleared Pi log inside the retention window is proven absence", () => {
    expect(readerWithClearedPiLog()(base)).toEqual({ kind: "absent" });
  });

  it("R1: an attempted multi-part message is never proven absent", () => {
    expect(readerWithClearedPiLog()({ ...base, multipart: true })).toEqual({ kind: "unknown", cause: "multipart_not_verified" });
  });

  it("R3: an unknown gate family is unknown, even when nothing was attempted", () => {
    expect(readerWithClearedPiLog()({ ...base, gateFamily: null, attempted: false })).toEqual({ kind: "unknown", cause: "unknown_gate_family" });
  });

  it("R6: unreadable evidence for an attempted send is insufficient", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "retired-pin-")); roots.push(root);
    const file = seatGateLogPath(piSeatPaths(root, base.seat).seatRoot);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{torn");
    expect(fileRetiredTargetReceipts(new HookSeenStore(root, systemClock), root, { now: () => instantOf(new Date(NOW)) }).receiptOf(base)).toEqual({ kind: "unknown", cause: "insufficient_evidence" });
  });

  it("R7: absence is provable only inside the retention window", () => {
    const read = readerWithClearedPiLog();
    expect(read({ ...base, admittedAt: instantOf(new Date(NOW - SEEN_RETENTION_MS + 60_000)) })).toEqual({ kind: "absent" });
    expect(read({ ...base, admittedAt: instantOf(new Date(NOW - SEEN_RETENTION_MS - 60_000)) })).toEqual({ kind: "unknown", cause: "insufficient_evidence" });
  });

  it("R9/R10: an admission in the future or with no readable time is insufficient", () => {
    const read = readerWithClearedPiLog();
    expect(read({ ...base, admittedAt: instantOf(new Date(NOW + 60_000)) })).toEqual({ kind: "unknown", cause: "insufficient_evidence" });
    expect(read({ ...base, admittedAt: null })).toEqual({ kind: "unknown", cause: "insufficient_evidence" });
  });
});

describe("held message retirement outcomes (43k2.20 pins)", () => {
  function outbox() {
    const db = createDb(); databases.push(db); migrate(db, ALL_MIGRATIONS);
    const handler = new OutboxHandler(db);
    const add = (id: string, state: string) => {
      handler.record({ messageClass: "content", outboxId: id, senderSession: "a@rig", destinationSession: "b@rig", body: id },
        targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), "b@rig"));
      db.prepare("UPDATE outbox_entries SET delivery_state = ?, guard_binding = ? WHERE outbox_id = ?")
        .run(state, JSON.stringify({ nodeId: "n1", session: "b@rig", occupant: null, pane: null }), id);
    };
    return { db, handler, add };
  }

  it("O6: retiring a retired message again returns it unchanged", () => {
    const o = outbox();
    o.add("held", "retained");
    const first = o.handler.retire("held", nodeId("n1"), "ops@rig", "first");
    const again = o.handler.retire("held", nodeId("n1"), "ops@rig", "second");
    expect(again).toMatchObject({ deliveryState: "retired", retiredBy: "ops@rig", retirementReason: "first" });
    expect(again.retiredAt).toBe(first.retiredAt);
  });

  it("O7: a message that is not held cannot be retired", () => {
    const o = outbox();
    o.add("pending", "pending");
    expect(() => o.handler.retire("pending", nodeId("n1"), "ops@rig", "why")).toThrow(expect.objectContaining({ code: "delivery_not_retained" }));
    expect(() => o.handler.retire("pending", nodeId("n1"), "ops@rig", "why")).toThrow(OutboxHandlerError);
    expect(o.db.prepare("SELECT delivery_state AS s FROM outbox_entries WHERE outbox_id = 'pending'").get()).toEqual({ s: "pending" });
  });
});
