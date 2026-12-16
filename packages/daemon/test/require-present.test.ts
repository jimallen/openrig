import { describe, expect, it } from "vitest";
import { requirePresent } from "./helpers/require-present.js";

describe("required fixture values", () => {
  it("fails when a fixture value is missing", () => {
    expect(() => requirePresent(undefined)).toThrow("Expected fixture value to be present");
    expect(() => requirePresent(null)).toThrow("Expected fixture value to be present");
  });

  it("preserves present falsy values", () => {
    expect(requirePresent(false)).toBe(false);
    expect(requirePresent(0)).toBe(0);
    expect(requirePresent("")).toBe("");
  });
});
