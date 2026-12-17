import { hasReturnQueue, type QueueRepository } from "../domain/queue-repository.js";
import type { Clock } from "../domain/time-values.js";
import type { SeatMessages, StoredMessage } from "../domain/seat-messaging/message-store.js";
import type { SeatFate } from "../domain/seat-messaging/pump-ports.js";
import type { RetiredTargetHandler } from "../domain/seat-messaging/retired-target-handler.js";
import type { RetiredTargetReceipts } from "../domain/seat-messaging/retired-target-receipts.js";
import type { ReplacementReturnItem, ReplacementReturns } from "../domain/seat-messaging/replacement-returns.js";
import { decideRetiredTarget } from "../domain/seat-messaging/retired-target-settlement.js";
import type { PersistedEvent } from "../domain/rig-event-types.js";
import { HOOK_GATE_VERSION } from "./hook-gate-version.js";
import { SEAT_GATE_VERSION } from "./seat-gate-marker.js";
import { sqliteConnectionOf, sqliteDbFor } from "./sqlite-connection-identity.js";
import { systemClock } from "./system-clock.js";

/** Composes receipt evidence, the message aggregate and Queue without sharing their storage details in the domain rule. */
export class ComposedRetiredTargetHandler implements RetiredTargetHandler {
  private readonly store: SeatMessages;
  private readonly receipts: RetiredTargetReceipts;
  private readonly returns: ReplacementReturns;
  private readonly queue: QueueRepository;
  private readonly clock: Clock;
  constructor(store: SeatMessages, receipts: RetiredTargetReceipts, returns: ReplacementReturns, queue: QueueRepository, clock: Clock = systemClock) {
    const db = sqliteDbFor(store);
    if (!db || !sqliteConnectionOf(returns).sharesConnectionWith(db) || !sqliteConnectionOf(queue).sharesConnectionWith(db)) {
      throw new Error("Retired target settlement requires one shared database connection");
    }
    this.store = store; this.receipts = receipts; this.returns = returns; this.queue = queue; this.clock = clock;
  }
  settle(message: StoredMessage, unwantedReason: string | null, fate: SeatFate): "settled" | "hold" | "fallback" {
    const action = decideRetiredTarget({ messageId: message.id, unwantedReason, fate, senderHasReturnQueue: hasReturnQueue(message.sender), receipt: () => {
      const query = this.store.retiredReceiptQuery?.(message.id);
      return query ? this.receipts.receiptOf(query) : { kind: "unknown", cause: "row_unavailable" };
    } });
    if (action.kind === "hold") return "hold";
    if (action.kind === "fallback") return "fallback";
    const at = this.clock.now();
    const pending: { item: ReplacementReturnItem; event: PersistedEvent }[] = [];
    const create = (item: ReplacementReturnItem) => {
      const event = this.queue.createReplacementReturnWithinTransaction(item);
      if (event === null) return "no_return_path" as const;
      pending.push({ item, event });
      return "created" as const;
    };
    const publish = () => { for (const { item, event } of pending) this.queue.replacementReturnCommitted(item, event); };
    let changed = false;
    switch (action.kind) {
      case "supersede": {
        const cancel = () => this.store.cancel(message.id, action.cancelReason, at);
        const wakeState: { result: ReturnType<QueueRepository["settleRetiredPumpWakeWithinTransaction"]> | null } = { result: null };
        changed = this.returns.settleWithoutReturn(message.id, () => {
          if (!action.wake) return cancel();
          wakeState.result = this.queue.settleRetiredPumpWakeWithinTransaction({ id: message.id, seat: message.seat, qitem: message.auditPointer, rewake: action.rewake, sender: message.sender, reason: action.wakeReason }, cancel);
          return wakeState.result.changed;
        }, create);
        publish();
        if (wakeState.result !== null) this.queue.retiredPumpWakeCommitted(wakeState.result);
        break;
      }
      case "received": {
        const version = action.receipt.family === "hook" ? HOOK_GATE_VERSION : SEAT_GATE_VERSION;
        changed = this.returns.settleWithoutReturn(message.id, () => this.store.recordReceived({ ...action.receipt.record, evidence: "retired_receipt" }, version), create);
        publish();
        break;
      }
      case "unverifiable":
        if (action.returnPath === "none") {
          changed = this.returns.settleWithoutReturn(message.id, () => this.store.recordUnverifiable?.(message.id, action.reason, at) === true, create);
        } else {
          this.returns.settle({ id: message.id, seat: message.seat, sender: message.sender, target: message.targetNode,
            generation: message.occupantGeneration, verdict: "unknown" }, () => {
            changed = this.store.recordUnverifiable?.(message.id, action.reason, at) === true;
            return changed;
          }, create);
        }
        publish();
        break;
      case "undeliverable":
        this.returns.settle({ id: message.id, seat: message.seat, sender: message.sender, target: message.targetNode,
          generation: message.occupantGeneration, verdict: "absent" }, () => {
          changed = this.store.recordUndeliverable(message.id, action.reason, null, at, action.cause);
          return changed;
        }, create);
        publish();
        break;
    }
    return changed ? "settled" : "hold";
  }
  cancel(id: import("../domain/seat-messaging/ports.js").MessageId, reason: string, at: import("../domain/time-values.js").Instant, actor: string | null): boolean {
    const pending: { item: ReplacementReturnItem; event: PersistedEvent }[] = [];
    const changed = this.returns.settleWithoutReturn(id, () => this.store.cancel(id, reason, at, actor),
      (item) => { const event = this.queue.createReplacementReturnWithinTransaction(item); if (event === null) return "no_return_path"; pending.push({ item, event }); return "created"; });
    for (const { item, event } of pending) this.queue.replacementReturnCommitted(item, event);
    return changed;
  }
  receive(record: import("../domain/seat-messaging/ports.js").GateRecord, gateVersion: number): boolean {
    const pending: { item: ReplacementReturnItem; event: PersistedEvent }[] = [];
    const changed = this.returns.settleWithoutReturn(record.id, () => this.store.recordReceived(record, gateVersion),
      (item) => { const event = this.queue.createReplacementReturnWithinTransaction(item); if (event === null) return "no_return_path"; pending.push({ item, event }); return "created"; });
    for (const { item, event } of pending) this.queue.replacementReturnCommitted(item, event);
    return changed;
  }
  sweep(): void {
    const pending: { item: ReplacementReturnItem; event: PersistedEvent }[] = [];
    this.returns.sweep((item) => { const event = this.queue.createReplacementReturnWithinTransaction(item); if (event === null) return "no_return_path"; pending.push({ item, event }); return "created"; });
    for (const { item, event } of pending) this.queue.replacementReturnCommitted(item, event);
  }
}
