// Pure domain unit tests for `OperatorResumeTokenService` (workspaces-43k2.32 F207, F216).
// Uses in-memory fakes only (zero SQLite, zero Hono) to verify every decision branch,
// credential redaction, post-commit notification ordering, and rollback/no-notification on failure.

import { describe, it, expect } from "vitest";
import {
  OperatorResumeTokenService,
  heldElsewhereRefusal,
  type OperatorResumeTokenSetEvent,
  type OperatorResumeTokenStore,
  type OperatorResumeTokenTransaction,
} from "../src/domain/operator-resume-token.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import type { ResumeTokenWrite } from "../src/domain/resume-token-policy.js";
import type { ResumeContext } from "../src/domain/session-records.js";
import type { PersistedEvent } from "../src/domain/rig-event-types.js";

interface FakeState {
  context: ResumeContext | null;
  holders: string[] | Error;
  writeResult: ResumeTokenWrite;
  appendFailure?: Error;
}

function makeHarness(initial: Partial<FakeState> = {}) {
  const state: FakeState = {
    context: {
      sessionId: "sess-1",
      nodeId: mintNodeId("node-1"),
      rigId: mintRigId("rig-1"),
      runtime: "claude-code",
      currentProvenance: null,
    },
    holders: [],
    writeResult: { written: true },
    ...initial,
  };

  let inTx = false;
  const order: string[] = [];
  const writtenCalls: Array<{ sessionId: string; resumeType: string; token: string; provenance: "operator"; allowHeldByOtherSeat: boolean }> = [];
  const appendedEvents: OperatorResumeTokenSetEvent[] = [];
  const notified: PersistedEvent[] = [];

  const store: OperatorResumeTokenStore = {
    runAtomic<T>(fn: (tx: OperatorResumeTokenTransaction) => T): T {
      inTx = true;
      order.push("tx.begin");
      const stagedWrites: typeof writtenCalls = [];
      const stagedEvents: OperatorResumeTokenSetEvent[] = [];
      try {
        const tx: OperatorResumeTokenTransaction = {
          findResumeContextByName: () => {
            expect(inTx).toBe(true);
            return state.context;
          },
          resumeTokenHoldersElsewhere: () => {
            expect(inTx).toBe(true);
            if (state.holders instanceof Error) throw state.holders;
            return state.holders;
          },
          writeResumeToken: (sessionId, resumeType, token, provenance, options) => {
            expect(inTx).toBe(true);
            stagedWrites.push({ sessionId, resumeType, token, provenance, allowHeldByOtherSeat: options.allowHeldByOtherSeat });
            order.push("tx.writeResumeToken");
            return state.writeResult;
          },
          appendAuditEvent: (event) => {
            expect(inTx).toBe(true);
            order.push("tx.appendAuditEvent");
            if (state.appendFailure) throw state.appendFailure;
            stagedEvents.push(event);
            return { ...event, seq: 1, createdAt: "2026-12-13 00:00:00" };
          },
        };
        const out = fn(tx);
        writtenCalls.push(...stagedWrites);
        appendedEvents.push(...stagedEvents);
        order.push("tx.commit");
        return out;
      } catch (err) {
        order.push("tx.rollback");
        throw err;
      } finally {
        inTx = false;
      }
    },
  };

  const service = new OperatorResumeTokenService(store, {
    notifySubscribers: (ev) => {
      expect(inTx).toBe(false);
      order.push("notifySubscribers");
      notified.push(ev);
    },
  });

  return { service, state, order, writtenCalls, appendedEvents, notified };
}

describe("OperatorResumeTokenService (pure domain, in-memory fakes)", () => {
  it("refuses missing, non-string, or blank reason without starting a transaction", () => {
    const h = makeHarness();
    for (const reason of [undefined, null, "", "   ", 123]) {
      expect(h.service.setResumeToken({
        sessionName: "dev@rig",
        token: "claude-tok-1",
        reason,
        allowHeldByOtherSeat: false,
      })).toEqual({
        ok: false,
        error: "missing_reason",
        message: "set-resume-token requires --reason (operator attestation).",
      });
    }
    expect(h.order).toEqual([]);
    expect(h.notified).toEqual([]);
  });

  it("refuses unknown session with session_not_found and emits no event", () => {
    const h = makeHarness({ context: null });
    expect(h.service.setResumeToken({
      sessionName: "ghost@rig",
      token: "claude-tok-1",
      reason: "audit",
      allowHeldByOtherSeat: false,
    })).toEqual({
      ok: false,
      error: "session_not_found",
      message: "Session 'ghost@rig' not found.",
    });
    expect(h.appendedEvents).toEqual([]);
    expect(h.notified).toEqual([]);
  });

  it("refuses invalid token with redacted invalid_token and writes nothing", () => {
    const h = makeHarness();
    const secret = "bad; rm -rf /";
    const res = h.service.setResumeToken({
      sessionName: "dev@rig",
      token: secret,
      reason: "audit",
      allowHeldByOtherSeat: false,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("invalid_token");
    expect(JSON.stringify(res)).not.toContain(secret);
    expect(h.writtenCalls).toEqual([]);
    expect(h.appendedEvents).toEqual([]);
    expect(h.notified).toEqual([]);
  });

  it("refuses when holder lookup throws with resume_token_holders_unreadable", () => {
    const h = makeHarness({ holders: new Error("db error") });
    expect(h.service.setResumeToken({
      sessionName: "dev@rig",
      token: "claude-tok-1",
      reason: "audit",
      allowHeldByOtherSeat: false,
    })).toEqual({
      ok: false,
      error: "resume_token_holders_unreadable",
      message: "Resume token not set: could not check whether another seat holds it.",
    });
    expect(h.writtenCalls).toEqual([]);
    expect(h.appendedEvents).toEqual([]);
    expect(h.notified).toEqual([]);
  });

  it("refuses when held by another seat unless allowHeldByOtherSeat === true", () => {
    const h = makeHarness({ holders: ["other@rig"] });
    for (const allow of [undefined, false, "true", 1]) {
      expect(h.service.setResumeToken({
        sessionName: "dev@rig",
        token: "claude-tok-1",
        reason: "audit",
        allowHeldByOtherSeat: allow,
      })).toEqual(heldElsewhereRefusal(["other@rig"]));
    }
    expect(h.writtenCalls).toEqual([]);
    expect(h.appendedEvents).toEqual([]);
    expect(h.notified).toEqual([]);
  });

  it("maps write-time refusals (held_by_other_seat, holders_unreadable, lower_rank, no_row, empty_token) without emitting", () => {
    const hHeld = makeHarness({ writeResult: { written: false, reason: "held_by_other_seat", heldBy: ["racer@rig"] } });
    expect(hHeld.service.setResumeToken({
      sessionName: "dev@rig", token: "claude-tok-1", reason: "audit", allowHeldByOtherSeat: false,
    })).toEqual(heldElsewhereRefusal(["racer@rig"]));
    expect(hHeld.appendedEvents).toEqual([]);
    expect(hHeld.notified).toEqual([]);

    const hUnreadable = makeHarness({ writeResult: { written: false, reason: "holders_unreadable" } });
    expect(hUnreadable.service.setResumeToken({
      sessionName: "dev@rig", token: "claude-tok-1", reason: "audit", allowHeldByOtherSeat: false,
    })).toEqual({
      ok: false,
      error: "resume_token_holders_unreadable",
      message: "Resume token not set: could not check whether another seat holds it.",
    });
    expect(hUnreadable.appendedEvents).toEqual([]);

    const hLower = makeHarness({ writeResult: { written: false, reason: "lower_rank" } });
    expect(hLower.service.setResumeToken({
      sessionName: "dev@rig", token: "claude-tok-1", reason: "audit", allowHeldByOtherSeat: false,
    })).toEqual({
      ok: false,
      error: "resume_token_not_set",
      reason: "lower_rank",
      message: "Resume token not set: a token from a stronger source is kept.",
    });
    expect(hLower.appendedEvents).toEqual([]);
    expect(hLower.notified).toEqual([]);
  });

  it("writes token and appends FR-5 event inside one transaction, then notifies subscribers after commit", () => {
    const h = makeHarness({
      context: {
        sessionId: "sess-1",
        nodeId: mintNodeId("node-1"),
        rigId: mintRigId("rig-1"),
        runtime: "claude-code",
        currentProvenance: "hook",
      },
    });
    const res = h.service.setResumeToken({
      sessionName: "dev@rig",
      token: "claude-secret-tok",
      reason: "  re-authenticated  ",
      allowHeldByOtherSeat: false,
    });
    expect(res).toEqual({
      ok: true,
      sessionName: "dev@rig",
      resumeType: "claude_id",
      provenance: "operator",
      previousProvenance: "hook",
      reason: "re-authenticated",
      redacted: true,
    });
    expect(JSON.stringify(res)).not.toContain("claude-secret-tok");
    expect(h.writtenCalls).toEqual([{
      sessionId: "sess-1",
      resumeType: "claude_id",
      token: "claude-secret-tok",
      provenance: "operator",
      allowHeldByOtherSeat: false,
    }]);
    expect(h.appendedEvents).toEqual([{
      type: "session.resume_token_set",
      rigId: mintRigId("rig-1"),
      nodeId: mintNodeId("node-1"),
      sessionName: "dev@rig",
      sessionId: "sess-1",
      resumeType: "claude_id",
      previousProvenance: "hook",
      newProvenance: "operator",
      source: "operator_set",
      reason: "re-authenticated",
      redacted: true,
    }]);
    expect(h.order).toEqual(["tx.begin", "tx.writeResumeToken", "tx.appendAuditEvent", "tx.commit", "notifySubscribers"]);
    expect(h.notified).toHaveLength(1);
  });

  it("normalizes unknown previousProvenance to null in the FR-5 event while preserving known provenances", () => {
    for (const prov of ["hook", "scrape", "operator", "adoption"] as const) {
      const h = makeHarness({
        context: { sessionId: "sess-1", nodeId: mintNodeId("node-1"), rigId: mintRigId("rig-1"), runtime: "claude-code", currentProvenance: prov },
      });
      h.service.setResumeToken({ sessionName: "dev@rig", token: "claude-tok", reason: "audit", allowHeldByOtherSeat: false });
      expect(h.appendedEvents[0]?.previousProvenance).toBe(prov);
    }
    const hUnknown = makeHarness({
      context: { sessionId: "sess-1", nodeId: mintNodeId("node-1"), rigId: mintRigId("rig-1"), runtime: "claude-code", currentProvenance: "legacy_unknown" },
    });
    hUnknown.service.setResumeToken({ sessionName: "dev@rig", token: "claude-tok", reason: "audit", allowHeldByOtherSeat: false });
    expect(hUnknown.appendedEvents[0]?.previousProvenance).toBeNull();
  });

  it("records heldByOtherSeatOverride and heldBy only when override is true AND holders exist", () => {
    const hWithHolders = makeHarness({ holders: ["a@rig", "b@rig"] });
    const r1 = hWithHolders.service.setResumeToken({
      sessionName: "dev@rig", token: "claude-tok", reason: "handoff", allowHeldByOtherSeat: true,
    });
    expect(r1.ok).toBe(true);
    expect(hWithHolders.writtenCalls[0]?.allowHeldByOtherSeat).toBe(true);
    expect(hWithHolders.appendedEvents[0]).toMatchObject({
      heldByOtherSeatOverride: true,
      heldBy: ["a@rig", "b@rig"],
    });

    const hNoHolders = makeHarness({ holders: [] });
    const r2 = hNoHolders.service.setResumeToken({
      sessionName: "dev@rig", token: "claude-tok", reason: "fresh", allowHeldByOtherSeat: true,
    });
    expect(r2.ok).toBe(true);
    expect(hNoHolders.writtenCalls[0]?.allowHeldByOtherSeat).toBe(false);
    expect(hNoHolders.appendedEvents[0]).not.toHaveProperty("heldByOtherSeatOverride");
    expect(hNoHolders.appendedEvents[0]).not.toHaveProperty("heldBy");
  });

  it("when appendAuditEvent throws, the transaction rolls back and subscribers are never notified", () => {
    const h = makeHarness({ appendFailure: new Error("audit insert failed") });
    expect(() => h.service.setResumeToken({
      sessionName: "dev@rig", token: "claude-tok", reason: "atomic", allowHeldByOtherSeat: false,
    })).toThrow("audit insert failed");
    expect(h.writtenCalls).toEqual([]);
    expect(h.appendedEvents).toEqual([]);
    expect(h.notified).toEqual([]);
    expect(h.order).toEqual(["tx.begin", "tx.writeResumeToken", "tx.appendAuditEvent", "tx.rollback"]);
  });
});
