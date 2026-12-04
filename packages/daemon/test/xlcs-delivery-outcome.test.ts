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
    ["send_failed", undefined, "failed"],
    ["session_missing", false, "failed"],
  ] as const)("records %s with sent=%s as %s", (reason, sent, status) => {
    const result = watchdogDeliveryOutcome({ ok: false, reason, ...(sent === undefined ? {} : { sent }) }, false);
    expect(result).toMatchObject({ status, reason });
  });
  it.each([["before-send", "failed"], ["in-send", "unconfirmed"]] as const)("classifies a throw %s as %s", (stage, status) => {
    expect(watchdogThrownOutcome(stage, new Error("lost"), false)).toMatchObject({ status, error: "lost", reason: stage === "before-send" ? "thrown_before_send" : "thrown_in_send" });
  });
});
