import { describe, expect, it } from "vitest";
import { watchdogDeliveryOutcome, watchdogThrownOutcome } from "../src/domain/watchdog-delivery-status.js";

describe("a watchdog retries only a definitely unsent reminder", () => {
  it.each([
    ["submit_failed", undefined, "unconfirmed"],
    ["submit_failed", false, "unconfirmed"],
    ["future_reason", undefined, "unconfirmed"],
    ["delivery_outcome_unknown", false, "unconfirmed"],
    ["waiting_on_person", false, "unconfirmed"],
    ["delivery_already_attempted", false, "unconfirmed"],
    ["delivery_in_flight", false, "unconfirmed"],
    ["delivery_identity_conflict", false, "unconfirmed"],
    ["future_reason", false, "unconfirmed"],
    ["send_failed", undefined, "failed"],
    ["message_not_recorded", undefined, "failed"],
    ["replace_key_unsupported", undefined, "failed"],
    ["seat_identity_ambiguous", undefined, "failed"],
    ["session_missing", false, "failed"],
    ["empty_message", false, "unconfirmed"],
    ["message_too_large", false, "unconfirmed"],
    ["target_runtime_conflict", false, "unconfirmed"],
  ] as const)("records %s with sent=%s as %s", (reason, sent, status) => {
    const result = watchdogDeliveryOutcome({ ok: false, reason, ...(sent === undefined ? {} : { sent }) }, false);
    expect(result).toMatchObject({ status, reason });
  });
  it.each([["before-send", "failed"], ["in-send", "unconfirmed"]] as const)("classifies a throw %s as %s", (stage, status) => {
    expect(watchdogThrownOutcome(stage, new Error("lost"), false)).toMatchObject({ status, error: "lost", reason: stage === "before-send" ? "thrown_before_send" : "thrown_in_send" });
  });
});
