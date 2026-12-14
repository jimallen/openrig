import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { clampRange, formatSummary } from "../src/calc.mjs";

describe("calc", () => {
  it("clamps numbers inside [min, max]", () => {
    assert.equal(clampRange(5, 0, 10), 5);
    assert.equal(clampRange(-3, 0, 10), 0);
    assert.equal(clampRange(42, 0, 10), 10);
  });

  it("rejects inverted bounds and non-finite inputs", () => {
    assert.throws(() => clampRange(5, 10, 0), RangeError);
    assert.throws(() => clampRange(Number.NaN, 0, 10), RangeError);
  });

  it("summarizes clamped values deterministically", () => {
    assert.deepEqual(formatSummary([-2, 3, 15], 0, 10), {
      count: 3,
      total: 13,
      values: [0, 3, 10],
    });
  });
});
