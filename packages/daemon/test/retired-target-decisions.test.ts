// workspaces-43k2.20: the retired-target and held-retirement decisions, in the domain, driven by in-memory fakes only.
import { describe, expect, it, vi } from "vitest";
import { decideRetiredTarget } from "../src/domain/seat-messaging/retired-target-settlement.js";
import { RetiredReceiptJudge, type RetiredEvidence, type RetiredReceipt, type RetiredTargetReceiptQuery } from "../src/domain/seat-messaging/retired-target-receipts.js";
import { decideHeldRetirement, type HeldRetirementFacts } from "../src/domain/held-message-retirement.js";
import type { OutboxDeliveryState } from "../src/domain/outbox-handler.js";
import { nodeId as mintNodeId, type NodeId } from "../src/domain/node-id.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { SEEN_RETENTION_MS } from "../src/domain/seat-messaging/seen-retention.js";
import { instantOf } from "../src/domain/time-values.js";
import type { SeatFate } from "../src/domain/seat-messaging/pump-ports.js";

const removed: SeatFate = { kind: "removed", reason: "replaced by node-2" };
const gone: SeatFate = { kind: "gone", reason: "removed from rig-1", removedFromRig: "rig-1" };
const record = { id: messageId("m"), nonce: "n", recordedAt: null, recordedAtText: "2026-12-11T00:00:00.000Z" };

describe("decideRetiredTarget", () => {
  const decide = (over: Partial<Parameters<typeof decideRetiredTarget>[0]>, receipt: RetiredReceipt = { kind: "absent" }) =>
    decideRetiredTarget({ messageId: "m", unwantedReason: null, fate: removed, senderHasReturnQueue: true, receipt: () => receipt, ...over });

  it("holds a message whose target is not proven retired, without reading a receipt", () => {
    for (const fate of [{ kind: "ambiguous" }, { kind: "gone", reason: "no rig named" }] satisfies SeatFate[]) {
      const receipt = vi.fn((): RetiredReceipt => ({ kind: "absent" }));
      expect(decideRetiredTarget({ messageId: "m", unwantedReason: null, fate, senderHasReturnQueue: true, receipt })).toEqual({ kind: "hold" });
      expect(receipt).not.toHaveBeenCalled();
    }
  });

  it("cancels an unwanted message with the caller's reason and no re-wake", () => {
    expect(decide({ unwantedReason: "superseded" })).toEqual({ kind: "supersede", wake: false, rewake: false, cancelReason: "superseded", wakeReason: "replaced by node-2" });
  });

  it("supersedes a wake and re-wakes its item, recording the fate's reason", () => {
    expect(decide({ messageId: "wake-intent-q1", fate: gone })).toEqual({ kind: "supersede", wake: true, rewake: true, cancelReason: "wake target retired", wakeReason: "removed from rig-1" });
  });

  it("settles a receipt as received", () => {
    expect(decide({}, { kind: "received", family: "pi", record })).toEqual({ kind: "received", receipt: { kind: "received", family: "pi", record } });
  });

  it("gives proven absence for a sender with no return queue to the established fallback", () => {
    expect(decide({ senderHasReturnQueue: false })).toEqual({ kind: "fallback" });
  });

  it("never reports unknown evidence as non-delivery, with or without a return queue", () => {
    expect(decide({ senderHasReturnQueue: false }, { kind: "unknown", cause: "x" })).toEqual({ kind: "unverifiable", reason: "replaced by node-2", returnPath: "none" });
    expect(decide({}, { kind: "unknown", cause: "x" })).toEqual({ kind: "unverifiable", reason: "replaced by node-2", returnPath: "replacement" });
  });

  it("names a replaced target target_replaced and a gone one seat_gone", () => {
    expect(decide({})).toEqual({ kind: "undeliverable", reason: "replaced by node-2", cause: "target_replaced" });
    expect(decide({ fate: gone })).toEqual({ kind: "undeliverable", reason: "removed from rig-1", cause: "seat_gone" });
  });
});

describe("RetiredReceiptJudge", () => {
  const NOW = Date.parse("2026-12-12T00:00:00.000Z");
  const row: RetiredTargetReceiptQuery = { id: messageId("m"), seat: "s@r", nonce: "n", gateFamily: "pi", attempted: true, writeUncertain: false,
    admittedAt: instantOf(new Date(NOW - 60_000)) };
  const notFound = { kind: "not_found", unavailable: false, bodyUnconfirmed: false, piLogMissing: false } as const;
  const judge = (evidence: RetiredEvidence) => {
    const evidenceOf = vi.fn(() => evidence);
    return { judge: new RetiredReceiptJudge({ evidenceOf }, { now: () => instantOf(new Date(NOW)) }), evidenceOf };
  };

  it("refuses an attempted multi-part message and a missing nonce before reading anything", () => {
    const j = judge(notFound);
    expect(j.judge.receiptOf({ ...row, multipart: true })).toEqual({ kind: "unknown", cause: "multipart_not_verified" });
    expect(j.judge.receiptOf({ ...row, nonce: null })).toEqual({ kind: "unknown", cause: "missing_nonce" });
    expect(j.judge.receiptOf({ ...row, nonce: null, attempted: false })).toEqual({ kind: "absent" });
    expect(j.evidenceOf).not.toHaveBeenCalled();
  });

  it("returns a found receipt, whatever else is uncertain", () => {
    expect(judge({ kind: "received", family: "hook", record }).judge.receiptOf({ ...row, gateFamily: null, writeUncertain: true }))
      .toEqual({ kind: "received", family: "hook", record });
  });

  it("names each reason absence is not proven, in order", () => {
    expect(judge(notFound).judge.receiptOf({ ...row, gateFamily: null })).toEqual({ kind: "unknown", cause: "unknown_gate_family" });
    expect(judge({ ...notFound, bodyUnconfirmed: true }).judge.receiptOf(row)).toEqual({ kind: "unknown", cause: "body_unconfirmed" });
    expect(judge({ ...notFound, unavailable: true }).judge.receiptOf(row)).toEqual({ kind: "unknown", cause: "insufficient_evidence" });
    expect(judge(notFound).judge.receiptOf({ ...row, writeUncertain: true })).toEqual({ kind: "unknown", cause: "insufficient_evidence" });
    expect(judge({ ...notFound, piLogMissing: true }).judge.receiptOf(row)).toEqual({ kind: "unknown", cause: "insufficient_evidence" });
  });

  it("proves absence without an attempt even when evidence is unreadable", () => {
    expect(judge({ ...notFound, unavailable: true }).judge.receiptOf({ ...row, attempted: false })).toEqual({ kind: "absent" });
  });

  it("proves absence only from a readable admission inside the retention window", () => {
    const at = (ms: number) => instantOf(new Date(ms));
    expect(judge(notFound).judge.receiptOf(row)).toEqual({ kind: "absent" });
    expect(judge(notFound).judge.receiptOf({ ...row, gateFamily: "hook", admittedAt: at(NOW - SEEN_RETENTION_MS + 1) })).toEqual({ kind: "absent" });
    for (const admittedAt of [at(NOW - SEEN_RETENTION_MS), at(NOW + 1), null]) {
      expect(judge(notFound).judge.receiptOf({ ...row, admittedAt })).toEqual({ kind: "unknown", cause: "insufficient_evidence" });
    }
  });

  it("does not hold a missing Pi log against a hook seat", () => {
    expect(judge({ ...notFound, piLogMissing: true }).judge.receiptOf({ ...row, gateFamily: "hook" })).toEqual({ kind: "absent" });
  });
});

describe("decideHeldRetirement", () => {
  const NODE_A = mintNodeId("n1");
  const NODE_B = mintNodeId("n2");
  const facts = (over: Partial<{ unreadable: boolean; json: boolean; released: boolean; state: OutboxDeliveryState; guardNodeId: NodeId | null; missing: boolean }>) => {
    const f: { unreadable: boolean; json: boolean; released: boolean; state: OutboxDeliveryState; guardNodeId: NodeId | null; missing: boolean } = {
      unreadable: false, json: false, released: false, state: "retained", guardNodeId: NODE_A, missing: false, ...over,
    };
    const calls: string[] = [];
    const held: HeldRetirementFacts = {
      unreadableHeld: () => { calls.push("unreadableHeld"); return f.unreadable; },
      bindingIsJson: () => { calls.push("bindingIsJson"); return f.json; },
      releasedUnreadable: () => { calls.push("releasedUnreadable"); return f.released; },
      entry: () => { calls.push("entry"); return f.missing ? null : { deliveryState: f.state, guardNodeId: f.guardNodeId }; },
    };
    return { held, calls };
  };

  it("requires an actor and a reason before reading anything", () => {
    for (const [actor, reason] of [[" ", "why"], ["ops@rig", "  "]] as const) {
      const f = facts({});
      expect(decideHeldRetirement("m1", NODE_A, actor, reason, f.held)).toMatchObject({ kind: "refused", code: "retirement_reason_required" });
      expect(f.calls).toEqual([]);
    }
  });

  it("releases an unreadable held row for any node, naming which form was unreadable", () => {
    const notJson = facts({ unreadable: true });
    expect(decideHeldRetirement("m1", NODE_B, "ops@rig", "why", notJson.held)).toEqual({ kind: "release_unreadable", reason: "why [guard_binding was not readable JSON when retired]" });
    expect(notJson.calls).toEqual(["unreadableHeld", "bindingIsJson"]);
    expect(decideHeldRetirement("m1", NODE_B, "ops@rig", "why", facts({ unreadable: true, json: true }).held))
      .toEqual({ kind: "release_unreadable", reason: "why [guard_binding did not name a node when retired]" });
  });

  it("answers a second retirement the same, released or retired", () => {
    const released = facts({ released: true });
    expect(decideHeldRetirement("m1", NODE_B, "ops@rig", "why", released.held)).toEqual({ kind: "already_released" });
    expect(released.calls).toEqual(["unreadableHeld", "releasedUnreadable"]);
    expect(decideHeldRetirement("m1", NODE_A, "ops@rig", "why", facts({ state: "retired" }).held)).toEqual({ kind: "already_retired" });
  });

  it("enforces node ownership before state, refuses missing rows, and retires only held rows", () => {
    expect(decideHeldRetirement("m1", NODE_A, "ops@rig", "why", facts({}).held)).toEqual({ kind: "retire", reason: "why" });
    expect(decideHeldRetirement("m1", NODE_A, "ops@rig", "why", facts({ missing: true }).held)).toMatchObject({ kind: "refused", code: "outbox_not_found" });
    expect(decideHeldRetirement("m1", NODE_B, "ops@rig", "why", facts({ state: "delivered", guardNodeId: NODE_A }).held)).toMatchObject({ kind: "refused", code: "wrong_node" });
    for (const state of ["pending", "delivered", "failed"] satisfies OutboxDeliveryState[]) {
      expect(decideHeldRetirement("m1", NODE_A, "ops@rig", "why", facts({ state }).held)).toMatchObject({ kind: "refused", code: "delivery_not_retained" });
    }
  });
});
