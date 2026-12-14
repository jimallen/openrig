import { describe, expect, it } from "vitest";
import { isDaemonRefusal, isUnconfirmedAcceptance } from "../src/daemon-refusal.js";

describe("daemon response refusal", () => {
  it.each([
    { status: 200, data: { what_to_do: "Connect first." }, refused: true },
    { status: 200, data: { what_to_do: "   " }, refused: false },
    { status: 200, data: { withheld_reason: "cross-origin-redirect" }, refused: false },
    { status: 302, data: { what_to_do: "Connect first." }, refused: true },
    { status: 401, data: { withheld_reason: "cross-origin-redirect" }, refused: true },
    { status: 204, data: null, refused: false },
    { status: 299, data: {}, refused: false },
    { status: 199, data: {}, refused: false },
    { status: 300, data: {}, refused: false },
    { status: 404, data: {}, refused: false },
    { status: 503, data: {}, refused: false },
  ])("recognizes status $status with body $data (refused=$refused)", ({ status, data, refused }) => {
    expect(isDaemonRefusal({ status, data })).toBe(refused);
  });
});

// 43k2.54 r2: only a 2xx whose body says ok:false (and is not a retained answer) is an unconfirmed acceptance. A 4xx or 5xx
// with ok:false is a refusal or a failure: nothing was accepted, so it must never read as "may have landed".
describe("unconfirmed acceptance", () => {
  const unknown = { ok: false, reason: "delivery_outcome_unknown" };
  it.each([
    { status: 202, data: unknown, unconfirmed: true },
    { status: 200, data: unknown, unconfirmed: true },
    { status: 299, data: unknown, unconfirmed: true },
    { status: 199, data: unknown, unconfirmed: false },
    { status: 300, data: unknown, unconfirmed: false },
    { status: 409, data: { ok: false, reason: "mid_work", error: "Target pane appears mid-task." }, unconfirmed: false },
    { status: 404, data: unknown, unconfirmed: false },
    { status: 502, data: unknown, unconfirmed: false },
    { status: 200, data: { ok: true }, unconfirmed: false },
    { status: 202, data: {}, unconfirmed: false },
    { status: 202, data: { ok: false, outcome: "retained" }, unconfirmed: false },
  ])("status $status with body $data (unconfirmed=$unconfirmed)", ({ status, data, unconfirmed }) => {
    expect(isUnconfirmedAcceptance({ status, data })).toBe(unconfirmed);
  });
});
