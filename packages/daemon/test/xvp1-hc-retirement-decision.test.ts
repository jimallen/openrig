// workspaces-xvp1 (nzmp F005): the operator's close of an unsettled hc send is a domain decision. One row per refusal, against the
// pure function, with no database: the policy is testable without an adapter.
import { describe, expect, it } from "vitest";
import {
  decideHcRetirement, HC_SWEEPABLE_EVIDENCE, HC_UNSETTLED_EVIDENCE, isHcUnsettledEvidence, type HcRetirementCandidate,
} from "../src/domain/terminal/hc-unsettled-retirement.js";
import { HC_UNSETTLED_ESCALATE_AFTER_MS } from "../src/domain/terminal/hc-unsettled-health.js";

// Far from the wall clock, so a decision that read Date.now() instead of nowMs would see the row as long past or future.
const NOW = Date.parse("2031-03-04T05:00:00.000Z");
const OLD = NOW - HC_UNSETTLED_ESCALATE_AFTER_MS - 1;
const row = (over: Partial<HcRetirementCandidate> = {}): HcRetirementCandidate => ({
  outboxId: "o-1", destinationSession: "reviewer@rig", deliveryState: "indeterminate", deliveryPath: "hc",
  ackEvidence: "waiting_on_person", dispatchedAtMs: OLD, ...over,
});
const decide = (r: HcRetirementCandidate | undefined, seat = "reviewer@rig", actor = "operator@rig", reason = "looked", nowMs = NOW) =>
  decideHcRetirement("o-1", r, seat, actor, reason, nowMs);

describe("decideHcRetirement (workspaces-xvp1)", () => {
  it.each(HC_UNSETTLED_EVIDENCE)("an escalated indeterminate hc row labelled %s is retired", (ackEvidence) => {
    expect(decide(row({ ackEvidence }))).toEqual({ kind: "retire" });
  });

  it.each([["actor", "  ", "looked"], ["reason", "operator@rig", " "]])("a blank %s is refused first, even for a missing row", (_w, actor, reason) => {
    expect(decide(undefined, "reviewer@rig", actor, reason)).toEqual({ kind: "refused", code: "retirement_reason_required", message: "Actor and reason are required." });
  });

  it("a blank reason for another seat's row is refused for the reason, not the seat: the reason check comes first, as at base", () => {
    expect(decide(row({ destinationSession: "reviewer@rig" }), "other@rig", "operator@rig", " ")).toEqual({
      kind: "refused", code: "retirement_reason_required", message: "Actor and reason are required.",
    });
  });

  it("no row: outbox_not_found, naming the id", () => {
    expect(decide(undefined)).toEqual({ kind: "refused", code: "outbox_not_found", message: "outbox o-1 not found" });
  });

  it("another seat's row: wrong_seat, naming both seats, before any state check", () => {
    expect(decide(row({ deliveryState: "delivered" }), "other@rig")).toEqual({
      kind: "refused", code: "wrong_seat", message: "outbox o-1 is for reviewer@rig, not other@rig",
    });
  });

  it.each([
    ["delivered", "hc", "verified_after_wait"],
    ["failed", "hc", "send_gone"],
    ["indeterminate", "tmux", "waiting_on_person"],
    ["indeterminate", null, "outcome_unknown"],
    ["indeterminate", "hc", "native_unconfirmed"],
    ["indeterminate", "hc", null],
    ["retired", "hc", "superseded"],
    ["retained", "hc", "waiting_on_person"],
  ])("a %s row on path %s labelled %s is not an unsettled hc send: not_unsettled", (deliveryState, deliveryPath, ackEvidence) => {
    const verdict = decide(row({ deliveryState, deliveryPath, ackEvidence }));
    expect(verdict).toMatchObject({ kind: "refused", code: "not_unsettled" });
    expect(verdict.kind === "refused" && verdict.message).toBe(
      `outbox o-1 is ${deliveryState}${ackEvidence ? ` (${ackEvidence})` : ""}, not an unsettled send to an hc seat; nothing was changed.`);
  });

  it("a row this verb already retired answers already_retired, even before the escalation age", () => {
    expect(decide(row({ deliveryState: "retired", dispatchedAtMs: NOW }))).toEqual({ kind: "already_retired" });
  });

  it("at exactly the escalation age it is refused not_escalated; one millisecond past, it is retired", () => {
    const atBound = decide(row({ dispatchedAtMs: NOW - HC_UNSETTLED_ESCALATE_AFTER_MS }));
    expect(atBound).toEqual({ kind: "refused", code: "not_escalated", message: "outbox o-1 has not waited past 15 min; the sweep may still settle it. Nothing was changed." });
    expect(decide(row({ dispatchedAtMs: NOW - HC_UNSETTLED_ESCALATE_AFTER_MS - 1 }))).toEqual({ kind: "retire" });
  });

  it("an unreadable dispatch time is refused not_escalated, never retired", () => {
    expect(decide(row({ dispatchedAtMs: Number.NaN }))).toMatchObject({ kind: "refused", code: "not_escalated" });
  });

  it("the age is measured from nowMs, not the wall clock", () => {
    expect(decide(row({ dispatchedAtMs: NOW - 60_000 }), "reviewer@rig", "operator@rig", "looked", NOW + HC_UNSETTLED_ESCALATE_AFTER_MS)).toEqual({ kind: "retire" });
  });
});

describe("the two hc label sets live in the domain (workspaces-xvp1)", () => {
  it("unsettled: the four labels nothing has settled", () => {
    expect([...HC_UNSETTLED_EVIDENCE]).toEqual(["waiting_on_person", "outcome_unknown", "crash_reconciled", "send_gone"]);
  });

  it("sweepable: the two the sweep can still settle by reading, a strict subset of unsettled", () => {
    expect([...HC_SWEEPABLE_EVIDENCE]).toEqual(["waiting_on_person", "outcome_unknown"]);
    expect(HC_SWEEPABLE_EVIDENCE.every((e) => isHcUnsettledEvidence(e))).toBe(true);
    expect(HC_UNSETTLED_EVIDENCE.filter((e) => !(HC_SWEEPABLE_EVIDENCE as readonly string[]).includes(e))).toEqual(["crash_reconciled", "send_gone"]);
  });

  it("isHcUnsettledEvidence refuses null and any other label", () => {
    expect(isHcUnsettledEvidence(null)).toBe(false);
    expect(isHcUnsettledEvidence("verified_after_wait")).toBe(false);
  });
});
