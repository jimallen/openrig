// Native comms step 3 (review F3 and the R3 sender notice): what happens after a native row settles, and after the
// deadline sweeper's tmux fallback returns. The queue records the outcome on the row's qitem in the wake ladder's own
// vocabulary (so an unconfirmed outcome is retried and escalated like a tmux one); an agent sender is told in its pane
// when its message ended unconfirmed or undelivered. Kept apart from startup so it is tested without a daemon.
import { setOff, shellWord } from "./active-occupant.js";
import { isUnconfirmedHcSend, type OutboxEntry, type OutboxOutcomeLabel } from "./outbox-handler.js";
import type { NativeFallback, NativeSettlement } from "./claude-native-inbox.js";
import type { NudgeFailureEvidence } from "./nudge-failure-class.js";
import { inertStartupText } from "./packet-text.js";
import { qitemId as mintQitemId, type QitemId } from "./qitem-id.js";
import type { SeatDirectory } from "./seat-messaging/ports.js";
import { storedInstantOf } from "./time-values.js";

/** Notices after native settlement go only to managed agent senders. */
export function isNativeInboxAgentSender(sender: string, isNativeSender: (sender: string) => boolean): boolean {
  return !sender.endsWith("@system") && sender !== "daemon@kernel" && isNativeSender(sender);
}

export interface NativeSettlementDeps {
  /** QueueRepository.recordNudgeAttempt: a plain update, a no-op for an id that names no qitem (a watchdog job id). */
  recordNudgeAttempt: (qitemId: QitemId, result: string, failure?: NudgeFailureEvidence) => void;
  /** Record that a native write may have landed on the original, replaced target. */
  recordNativeTargetReplaced: (qitemId: QitemId) => void;
  /** Sends a notice to a seat through tmux (never native, so a notice cannot start another native row). */
  sendNotice: (to: string, text: string) => Promise<unknown>;
  /** Whether a sender is a managed agent seat (the daemon's own identities are told through the queue instead). */
  isAgentSeat: (sender: string) => boolean;
}

/** System-authored text typed into the sender's pane, so it is stripped like every system sender's (OF-169). */
export function nativeNoticeText(row: Pick<OutboxEntry, "outboxId" | "destinationSession"> & { nativeWrittenAtText?: string | null | undefined }, what: string, targetReplaced = false): string {
  // ncomms-3b: the message may still arrive (a late native take is the delivery), so a resend is invited only after a check.
  return inertStartupText(`OpenRig delivery notice: your message to ${row.destinationSession} (outbox ${row.outboxId}, written ${row.nativeWrittenAtText ?? "earlier"}) ${what} `
    + `${targetReplaced ? "A later native take is blocked as a duplicate; the original seat may already have taken it." : "It may still arrive."} Before resending, check the seat (${setOff(`rig capture ${shellWord(row.destinationSession)}`)}), so it is not sent twice.`);
}

/** The inbox's onSettled: called once per settlement. */
export function createNativeSettlementHandler(deps: NativeSettlementDeps): (row: OutboxEntry, outcome: NativeSettlement) => void {
  return (row, outcome) => {
    if (row.auditPointer) {
      if (outcome.kind === "delivered") deps.recordNudgeAttempt(mintQitemId(row.auditPointer), "verified");
      else if (outcome.kind === "unconfirmed" && outcome.evidence === "target_replaced") deps.recordNativeTargetReplaced(mintQitemId(row.auditPointer));
      else if (outcome.kind === "unconfirmed") deps.recordNudgeAttempt(mintQitemId(row.auditPointer), `indeterminate:native_unconfirmed:${outcome.detail ?? "unconfirmed"}`);
      // failing_over: the fallback's own outcome is recorded when it returns (nativeFallbackOutcome)
    }
    if (outcome.kind === "unconfirmed" && deps.isAgentSeat(row.senderSession)) {
      void deps.sendNotice(row.senderSession, nativeNoticeText(row,
        `is UNCONFIRMED (${outcome.detail ?? "no confirmation"}): the seat did not confirm taking it, and it was not re-sent automatically, to avoid a duplicate.`, outcome.evidence === "target_replaced"));
    }
  };
}

/** The tmux fallback's result as the outbox settles it and as the queue records it (review N1: a fallback the typing
 *  guard holds lives on as its own held row; the original settles `failed`, naming it). */
export function nativeFallbackOutcome(res: { ok: boolean; verified?: boolean; outcome?: string; reason?: string; error?: string; outboxIds?: string[] }, label: OutboxOutcomeLabel): {
  state: "delivered" | "failed" | "indeterminate"; label: OutboxOutcomeLabel; nudgeResult: string; undelivered: boolean; unconfirmed: boolean;
  /** The typed evidence a `failed:` result is classed by (workspaces-tb12y): the transport's reason, never its error text. */
  failure: NudgeFailureEvidence;
} {
  const held = res.outcome === "retained";
  const why = res.reason ?? res.error ?? "fallback failed";
  // ncomms-3b (G1's twin): a fallback the transport reports as not confirmed may have landed, as in the wake drain (MF6):
  // indeterminate, never failed, so a late native copy is blocked as a duplicate and the sender is told it is unconfirmed,
  // not undelivered. 43k2.54: the transport's typed reason decides, never a word in its error text.
  const timedOut = !held && isUnconfirmedHcSend(res);
  const state = held || (!res.ok && !timedOut) ? "failed" : timedOut ? "indeterminate" : res.verified ? "delivered" : "indeterminate";
  return {
    state,
    // A fallback to an hc seat that may still land keeps its own label: the pending record in it is what a sweep settles by.
    label: timedOut ? (label.path === "hc" ? label : { path: "tmux", evidence: "send_timeout", detail: `fallback after native_unconfirmed; ${why}` })
      : { ...label, detail: held ? `fallback held by the typing guard as ${res.outboxIds?.[0] ?? "a new row"}` : `fallback after native_unconfirmed${res.reason ? `; ${res.reason}` : ""}` },
    nudgeResult: held ? "retained:typing_guard" : timedOut ? `indeterminate:${why}` : !res.ok ? `failed:${why}` : res.verified ? "verified" : "delivered-ack-pending",
    undelivered: !res.ok && !held && !timedOut,
    unconfirmed: timedOut,
    failure: { transportReason: res.reason ?? null },
  };
}

/** After the fallback: record its outcome on the qitem and tell an agent sender when it was not delivered. */
export async function recordNativeFallback(deps: NativeSettlementDeps, row: OutboxEntry, res: { ok: boolean; reason?: string; error?: string }, outcome: ReturnType<typeof nativeFallbackOutcome>): Promise<void> {
  if (row.auditPointer) deps.recordNudgeAttempt(mintQitemId(row.auditPointer), outcome.nudgeResult, outcome.failure);
  if (outcome.undelivered && deps.isAgentSeat(row.senderSession)) {
    await deps.sendNotice(row.senderSession, nativeNoticeText(row,
      `was not confirmed delivered: the seat had not taken it natively and the tmux fallback failed (${res.reason ?? res.error ?? "unknown"}).`));
  } else if (outcome.unconfirmed && deps.isAgentSeat(row.senderSession)) {
    await deps.sendNotice(row.senderSession, nativeNoticeText(row,
      `is UNCONFIRMED: the tmux fallback timed out (${res.reason ?? res.error ?? "unknown"}), so it may or may not have landed; it was not re-sent.`));
  }
}

/** What the deadline sweeper's tmux resend needs from the daemon. */
export interface NativeFailoverIo {
  seatDirectory: SeatDirectory;
  reportHandlerError: (outboxId: string, error: unknown) => void;
  send: (fallback: NativeFallback) => Promise<{ ok: boolean; verified?: boolean; outcome?: string; reason?: string; error?: string; outboxIds?: string[] }>;
  labelFor: (res: { ok: boolean; verified?: boolean; outcome?: string; reason?: string }) => OutboxOutcomeLabel;
  settleFallback: (outboxId: string, state: "sending" | "delivered" | "failed" | "indeterminate" | "retained", label: OutboxOutcomeLabel) => boolean;
  getById: (outboxId: string) => OutboxEntry | null | undefined;
}

/** OF-180 N7: each fallback is sent ONCE (a wake group is one text), and every row it stands for settles on that one
 *  result and is reported to its own qitem and sender. */
export async function failOverToTmux(deps: NativeSettlementDeps, io: NativeFailoverIo, fallbacks: NativeFallback[]): Promise<void> {
  for (const f of fallbacks) {
    const safe: OutboxEntry[] = [];
    let expectedNodeId: import("./node-id.js").NodeId | undefined;
    const retry = (id: string) => io.settleFallback(id, "sending", { path: "native", evidence: "native_written", detail: null });
    for (const id of f.outboxIds) {
      const entry = io.getById(id);
      if (!entry) continue;
      let fate: ReturnType<SeatDirectory["fate"]>;
      try {
        fate = io.seatDirectory.fate(entry.destinationSession, { generation: entry.occupantGeneration ?? null,
          acceptedAt: storedInstantOf(entry.tsDispatched), admitted: entry.targetNode, previousOccupant: entry.previousOccupant,
          guardNodeId: entry.guardBinding?.nodeId ?? null });
      } catch {
        if (entry.targetNode.kind === "node") retry(id);
        continue;
      }
      if (fate.kind === "removed" || (fate.kind === "gone" && fate.removedFromRig !== undefined)) {
        const evidence = fate.kind === "removed" ? "target_replaced" : "seat_gone";
        if (io.settleFallback(id, "indeterminate", { path: "native", evidence, detail: fate.reason })) {
          try { createNativeSettlementHandler(deps)(entry, { kind: "unconfirmed", evidence, detail: fate.reason }); }
          catch (error) { io.reportHandlerError(id, error); }
        }
      } else if (fate.kind === "ambiguous" || (entry.targetNode.kind === "node" && (fate.kind !== "live" || fate.nodeId !== entry.targetNode.nodeId))) {
        if (entry.targetNode.kind === "node") retry(id);
      } else {
        if (fate.kind === "live" && fate.nodeId !== undefined) {
          if (expectedNodeId !== undefined && expectedNodeId !== fate.nodeId) {
            for (const member of f.outboxIds) retry(member);
            safe.length = 0;
            expectedNodeId = undefined;
            break;
          }
          expectedNodeId = fate.nodeId;
        }
        safe.push(entry);
      }
    }
    const [first] = safe;
    if (first === undefined) continue;
    const res = await io.send({ ...f, outboxId: first.outboxId, outboxIds: safe.map((entry) => entry.outboxId), body: safe.map((entry) => entry.body).join("\n"), auditPointer: first.auditPointer, ...(expectedNodeId ? { expectedNodeId } : {}) });
    if (!res.ok && (res.reason === "guard_target_unknown" || res.reason === "guard_unavailable")) {
      for (const entry of safe) retry(entry.outboxId);
      continue;
    }
    if (!res.ok && (res.reason === "guard_target_changed" || res.reason === "target_replaced")) {
      for (const entry of safe) {
        if (io.settleFallback(entry.outboxId, "indeterminate", { path: "native", evidence: "target_replaced", detail: res.reason })) {
          try { createNativeSettlementHandler(deps)(entry, { kind: "unconfirmed", evidence: "target_replaced", detail: res.reason }); }
          catch (error) { io.reportHandlerError(entry.outboxId, error); }
        }
      }
      continue;
    }
    const outcome = nativeFallbackOutcome(res, io.labelFor(res));
    for (const { outboxId: id } of safe) {
      io.settleFallback(id, outcome.state, outcome.label);
      const entry = io.getById(id);
      if (entry) await recordNativeFallback(deps, entry, res, outcome);
    }
  }
}
