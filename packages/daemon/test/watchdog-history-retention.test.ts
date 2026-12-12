import { describe, expect, it } from "vitest";
import { AUDITED_WATCHDOG_SKIP_REASONS, RetentionPolicy } from "../src/domain/retention/retention-policy.js";
import {
  classifyWatchdogHistoryEvidence,
  shouldPruneWatchdogHistoryGeneral,
  shouldPruneWatchdogQuietSkip,
} from "../src/domain/retention/watchdog-history-retention.js";

const POLICY = RetentionPolicy.create();
const GENERAL_BOUND = "2031-03-03T22:00:00.000Z";
const AUDITED_BOUND = "2031-02-24T22:00:00.000Z";
const QUIET_BOUND = "2031-03-03T22:00:00.000Z";
const AGE_3D = "2031-03-01T22:00:00.000Z";
const AGE_9D = "2031-02-23T22:00:00.000Z";
const FRESH = "2031-03-04T21:00:00.000Z";

describe("watchdog-history retention domain policy (workspaces-43k2.4.9)", () => {
  it("classifies readable ordinary rows with null notes, empty object, null newlyBlind, or empty newlyBlind array", () => {
    expect(classifyWatchdogHistoryEvidence({ skipReason: null, evaluationNotes: null }, AUDITED_WATCHDOG_SKIP_REASONS)).toBe("ordinary");
    expect(classifyWatchdogHistoryEvidence({ skipReason: "all-parked-owners-deferred", evaluationNotes: null }, AUDITED_WATCHDOG_SKIP_REASONS)).toBe("ordinary");
    expect(classifyWatchdogHistoryEvidence({ skipReason: "all-parked-owners-deferred", evaluationNotes: "{}" }, AUDITED_WATCHDOG_SKIP_REASONS)).toBe("ordinary");
    expect(classifyWatchdogHistoryEvidence({ skipReason: "all-parked-owners-deferred", evaluationNotes: JSON.stringify({ newlyBlind: null }) }, AUDITED_WATCHDOG_SKIP_REASONS)).toBe("ordinary");
    expect(classifyWatchdogHistoryEvidence({ skipReason: "all-parked-owners-deferred", evaluationNotes: JSON.stringify({ newlyBlind: [] }) }, AUDITED_WATCHDOG_SKIP_REASONS)).toBe("ordinary");
  });

  it("classifies audited skip reasons and non-empty newlyBlind arrays as audited", () => {
    for (const reason of AUDITED_WATCHDOG_SKIP_REASONS) {
      expect(classifyWatchdogHistoryEvidence({ skipReason: reason, evaluationNotes: null }, AUDITED_WATCHDOG_SKIP_REASONS)).toBe("audited");
    }
    expect(classifyWatchdogHistoryEvidence(
      { skipReason: "other_reason", evaluationNotes: JSON.stringify({ newlyBlind: [{ source: "s1", reason: "err" }] }) },
      AUDITED_WATCHDOG_SKIP_REASONS,
    )).toBe("audited");
  });

  it("fails closed as unreadable on corrupt JSON, non-object JSON, non-array newlyBlind, or unreadable skipReason", () => {
    const unreadableNotes: unknown[] = [
      "{not valid json",
      "[]",
      "\"a-string\"",
      "42",
      "null",
      JSON.stringify({ newlyBlind: "not-an-array" }),
      JSON.stringify({ newlyBlind: 1 }),
      JSON.stringify({ newlyBlind: { source: "s1" } }),
      123,
      Buffer.from("blob"),
    ];
    for (const evaluationNotes of unreadableNotes) {
      expect(classifyWatchdogHistoryEvidence({ skipReason: "all-parked-owners-deferred", evaluationNotes }, AUDITED_WATCHDOG_SKIP_REASONS)).toBe("unreadable");
      // Even when skipReason is audited, an unreadable note still classifies as unreadable (never deleted past audited cutoff).
      expect(classifyWatchdogHistoryEvidence({ skipReason: "rsi_budget_brake", evaluationNotes }, AUDITED_WATCHDOG_SKIP_REASONS)).toBe("unreadable");
    }

    const unreadableSkipReasons: unknown[] = ["", "   ", 123, true, Buffer.from("blob"), {}];
    for (const skipReason of unreadableSkipReasons) {
      expect(classifyWatchdogHistoryEvidence({ skipReason, evaluationNotes: null }, AUDITED_WATCHDOG_SKIP_REASONS)).toBe("unreadable");
    }
  });

  it("general lane prunes ordinary rows past generalBound, keeps audited rows until auditedBound, and never prunes unreadable rows or timestamps", () => {
    // Ordinary rows
    expect(shouldPruneWatchdogHistoryGeneral({
      row: { evaluatedAt: AGE_3D, skipReason: "all-parked-owners-deferred", evaluationNotes: null },
      generalBoundIso: GENERAL_BOUND,
      auditedBoundIso: AUDITED_BOUND,
      policy: POLICY,
    })).toBe(true);
    expect(shouldPruneWatchdogHistoryGeneral({
      row: { evaluatedAt: GENERAL_BOUND, skipReason: "all-parked-owners-deferred", evaluationNotes: null },
      generalBoundIso: GENERAL_BOUND,
      auditedBoundIso: AUDITED_BOUND,
      policy: POLICY,
    })).toBe(false);
    expect(shouldPruneWatchdogHistoryGeneral({
      row: { evaluatedAt: FRESH, skipReason: "all-parked-owners-deferred", evaluationNotes: null },
      generalBoundIso: GENERAL_BOUND,
      auditedBoundIso: AUDITED_BOUND,
      policy: POLICY,
    })).toBe(false);

    // Audited rows: survive at 3d, pruned at 9d, kept when auditedBoundIso is null
    const auditedRow = { evaluatedAt: AGE_3D, skipReason: "other", evaluationNotes: JSON.stringify({ newlyBlind: [{ source: "s1" }] }) };
    expect(shouldPruneWatchdogHistoryGeneral({ row: auditedRow, generalBoundIso: GENERAL_BOUND, auditedBoundIso: AUDITED_BOUND, policy: POLICY })).toBe(false);
    expect(shouldPruneWatchdogHistoryGeneral({ row: { ...auditedRow, evaluatedAt: AGE_9D }, generalBoundIso: GENERAL_BOUND, auditedBoundIso: AUDITED_BOUND, policy: POLICY })).toBe(true);
    expect(shouldPruneWatchdogHistoryGeneral({ row: { ...auditedRow, evaluatedAt: AGE_9D }, generalBoundIso: GENERAL_BOUND, auditedBoundIso: null, policy: POLICY })).toBe(false);

    // Unreadable notes, skip_reason, or evaluated_at: NEVER pruned even past auditedBound
    expect(shouldPruneWatchdogHistoryGeneral({
      row: { evaluatedAt: AGE_9D, skipReason: "all-parked-owners-deferred", evaluationNotes: "{corrupt" },
      generalBoundIso: GENERAL_BOUND,
      auditedBoundIso: AUDITED_BOUND,
      policy: POLICY,
    })).toBe(false);
    expect(shouldPruneWatchdogHistoryGeneral({
      row: { evaluatedAt: AGE_9D, skipReason: 42, evaluationNotes: null },
      generalBoundIso: GENERAL_BOUND,
      auditedBoundIso: AUDITED_BOUND,
      policy: POLICY,
    })).toBe(false);
    expect(shouldPruneWatchdogHistoryGeneral({
      row: { evaluatedAt: "", skipReason: "all-parked-owners-deferred", evaluationNotes: null },
      generalBoundIso: GENERAL_BOUND,
      auditedBoundIso: AUDITED_BOUND,
      policy: POLICY,
    })).toBe(false);
    expect(shouldPruneWatchdogHistoryGeneral({
      row: { evaluatedAt: "not-a-timestamp", skipReason: "all-parked-owners-deferred", evaluationNotes: null },
      generalBoundIso: GENERAL_BOUND,
      auditedBoundIso: AUDITED_BOUND,
      policy: POLICY,
    })).toBe(false);
  });

  it("quiet-skip lane prunes only readable ordinary rows strictly older than quietSkipBound", () => {
    expect(shouldPruneWatchdogQuietSkip({
      row: { evaluatedAt: AGE_3D, skipReason: "all-parked-owners-deferred", evaluationNotes: null },
      quietSkipBoundIso: QUIET_BOUND,
      policy: POLICY,
    })).toBe(true);
    expect(shouldPruneWatchdogQuietSkip({
      row: { evaluatedAt: QUIET_BOUND, skipReason: "all-parked-owners-deferred", evaluationNotes: null },
      quietSkipBoundIso: QUIET_BOUND,
      policy: POLICY,
    })).toBe(false);
    expect(shouldPruneWatchdogQuietSkip({
      row: { evaluatedAt: AGE_9D, skipReason: "rsi_budget_brake", evaluationNotes: null },
      quietSkipBoundIso: QUIET_BOUND,
      policy: POLICY,
    })).toBe(false);
    expect(shouldPruneWatchdogQuietSkip({
      row: { evaluatedAt: AGE_9D, skipReason: "other", evaluationNotes: JSON.stringify({ newlyBlind: [{ source: "s1" }] }) },
      quietSkipBoundIso: QUIET_BOUND,
      policy: POLICY,
    })).toBe(false);
    expect(shouldPruneWatchdogQuietSkip({
      row: { evaluatedAt: AGE_9D, skipReason: "all-parked-owners-deferred", evaluationNotes: "{corrupt" },
      quietSkipBoundIso: QUIET_BOUND,
      policy: POLICY,
    })).toBe(false);
    expect(shouldPruneWatchdogQuietSkip({
      row: { evaluatedAt: "", skipReason: "all-parked-owners-deferred", evaluationNotes: null },
      quietSkipBoundIso: QUIET_BOUND,
      policy: POLICY,
    })).toBe(false);
  });
});
