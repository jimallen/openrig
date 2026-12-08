import { describe, expect, it } from "vitest";
import { isDaemonRefusal } from "../src/daemon-refusal.js";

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
