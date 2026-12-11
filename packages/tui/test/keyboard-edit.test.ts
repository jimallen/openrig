import { describe, expect, it } from "vitest";
import { removeLastGrapheme } from "../src/keyboard-edit.js";

describe("removeLastGrapheme", () => {
  it.each([
    ["", ""], ["abc", "ab"], ["a😀", "a"], ["ae\u0301", "a"],
    ["a🇬🇧", "a"], ["a👩‍👩‍👧‍👦", "a"],
  ])("removes one visible character from %j", (input, expected) => {
    expect(removeLastGrapheme(input)).toBe(expected);
  });
});
