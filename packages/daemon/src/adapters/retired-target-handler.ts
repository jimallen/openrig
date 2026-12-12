import { WAKE_INTENT_PREFIX } from "../domain/outbox-handler.js";
import { hasReturnQueue, type QueueRepository } from "../domain/queue-repository.js";
import { instantOf } from "../domain/time-values.js";
import type { SeatMessages, StoredMessage } from "../domain/seat-messaging/message-store.js";
import type { SeatFate } from "../domain/seat-messaging/pump-ports.js";
import type { RetiredTargetHandler } from "../domain/seat-messaging/retired-target-handler.js";
import type { RetiredTargetReceipts } from "../domain/seat-messaging/retired-target-receipts.js";
import type { ReplacementReturnItem, ReplacementReturns } from "../domain/seat-messaging/replacement-returns.js";
import { settleRetiredTarget } from "../domain/seat-messaging/retired-target-settlement.js";
import type { PersistedEvent } from "../domain/types.js";
import { HOOK_GATE_VERSION } from "./hook-gate-version.js";
import { SEAT_GATE_VERSION } from "./seat-gate-marker.js";
import { sqliteConnectionOf, sqliteDbFor } from "./sqlite-connection-identity.js";

/** Composes receipt evidence, the message aggregate and Queue without sharing their storage details in the domain rule. */
export class ComposedRetiredTargetHandler implements RetiredTargetHandler {
  private readonly store: SeatMessages;
  private readonly receipts: RetiredTargetReceipts;
  private readonly returns: ReplacementReturns;
  private readonly queue: QueueRepository;
  private readonly now: () => number;
  constructor(store: SeatMessages, receipts: RetiredTargetReceipts, returns: ReplacementReturns, queue: QueueRepository, now: () => number = Date.now) {
    const db = sqliteDbFor(store);
    if (!db || !sqliteConnectionOf(returns).sharesConnectionWith(db) || !sqliteConnectionOf(queue).sharesConnectionWith(db)) {
      throw new Error("Retired target settlement requires one shared database connection");
    }
    this.store = store; this.receipts = receipts; this.returns = returns; this.queue = queue; this.now = now;
  }
  settle(message: StoredMessage, unwantedReason: string | null, fate: SeatFate): "settled" | "hold" | "fallback" {
    const wake = message.id.startsWith(WAKE_INTENT_PREFIX);
    const decision = settleRetiredTarget({ wanted: unwantedReason === null, wake, fate, receipt: () => {
      const query = this.store.retiredReceiptQuery?.(message.id);
      return query ? this.receipts.receiptOf(query) : { kind: "unknown", cause: "row_unavailable" };
    } });
    const at = instantOf(new Date(this.now()));
    const pending: Array<{ item: ReplacementReturnItem; event: PersistedEvent }> = [];
    const create = (item: ReplacementReturnItem) => {
      const event = this.queue.createReplacementReturnWithinTransaction(item);
      if (event === null) return "no_return_path" as const;
      pending.push({ item, event });
      return "created" as const;
    };
    const publish = () => { for (const { item, event } of pending) this.queue.replacementReturnCommitted(item, event); };
    if (decision.kind === "hold") return "hold";
    if (decision.kind === "supersede") {
      const cancel = () => this.store.cancel(message.id, unwantedReason ?? "wake target retired", at);
      const reason = fate.kind === "removed" || fate.kind === "gone" ? fate.reason : "target retired";
      let wakeResult: ReturnType<QueueRepository["settleRetiredPumpWakeWithinTransaction"]> | null = null;
      const changed = this.returns.settleWithoutReturn(message.id, () => {
        if (!wake) return cancel();
        wakeResult = this.queue.settleRetiredPumpWakeWithinTransaction({ id: message.id, seat: message.seat, qitem: message.auditPointer, rewake: decision.rewake, sender: message.sender, reason }, cancel);
        return wakeResult.changed;
      }, create);
      publish();
      if (wakeResult !== null) this.queue.retiredPumpWakeCommitted(wakeResult);
      return changed ? "settled" : "hold";
    }
    if (decision.kind === "received") {
      const version = decision.receipt.family === "hook" ? HOOK_GATE_VERSION : SEAT_GATE_VERSION;
      const changed = this.returns.settleWithoutReturn(message.id, () => this.store.recordReceived({ ...decision.receipt.record, evidence: "retired_receipt" }, version), create);
      publish();
      return changed ? "settled" : "hold";
    }
    const reason = fate.kind === "removed" || fate.kind === "gone" ? fate.reason : "target retired";
    // Foreign and unaddressable senders retain the established return path for proven absence.
    // Unknown evidence must never be reported as non-delivery, even when there is no local return queue.
    if (!hasReturnQueue(message.sender)) {
      if (decision.verdict === "absent") return "fallback";
      const changed = this.returns.settleWithoutReturn(message.id, () => this.store.recordUnverifiable?.(message.id, reason, at) === true, create);
      publish();
      return changed ? "settled" : "hold";
    }
    let changed = false;
    this.returns.settle({ id: message.id, seat: message.seat, sender: message.sender, target: message.targetNode,
      generation: message.occupantGeneration, verdict: decision.verdict }, () => {
      changed = decision.verdict === "unknown"
        ? this.store.recordUnverifiable?.(message.id, reason, at) === true
        : this.store.recordUndeliverable(message.id, reason, null, at, fate.kind === "removed" ? "target_replaced" : "seat_gone");
      return changed;
    }, create);
    publish();
    return changed ? "settled" : "hold";
  }
  cancel(id: import("../domain/seat-messaging/ports.js").MessageId, reason: string, at: import("../domain/time-values.js").Instant, actor: string | null): boolean {
    const pending: Array<{ item: ReplacementReturnItem; event: PersistedEvent }> = [];
    const changed = this.returns.settleWithoutReturn(id, () => this.store.cancel(id, reason, at, actor),
      (item) => { const event = this.queue.createReplacementReturnWithinTransaction(item); if (event === null) return "no_return_path"; pending.push({ item, event }); return "created"; });
    for (const { item, event } of pending) this.queue.replacementReturnCommitted(item, event);
    return changed;
  }
  receive(record: import("../domain/seat-messaging/ports.js").GateRecord, gateVersion: number): boolean {
    const pending: Array<{ item: ReplacementReturnItem; event: PersistedEvent }> = [];
    const changed = this.returns.settleWithoutReturn(record.id, () => this.store.recordReceived(record, gateVersion),
      (item) => { const event = this.queue.createReplacementReturnWithinTransaction(item); if (event === null) return "no_return_path"; pending.push({ item, event }); return "created"; });
    for (const { item, event } of pending) this.queue.replacementReturnCommitted(item, event);
    return changed;
  }
  sweep(): void {
    const pending: Array<{ item: ReplacementReturnItem; event: PersistedEvent }> = [];
    this.returns.sweep((item) => { const event = this.queue.createReplacementReturnWithinTransaction(item); if (event === null) return "no_return_path"; pending.push({ item, event }); return "created"; });
    for (const { item, event } of pending) this.queue.replacementReturnCommitted(item, event);
  }
}
