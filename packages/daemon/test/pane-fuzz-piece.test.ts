import { expect, it } from "vitest";
import { fuzzPiece } from "./helpers/pane-fuzz-piece.js";

it("selects fuzz tokens and rejects an out-of-range index", () => {
  expect(fuzzPiece(["a", "multi"], 0)).toBe("a");
  expect(fuzzPiece(["a", "multi"], 1)).toBe("multi");
  expect(fuzzPiece([""], 0)).toBe("");
  expect(() => fuzzPiece(["a"], 1)).toThrow("fuzz token index out of bounds");
  expect(() => fuzzPiece(["a"], -1)).toThrow("fuzz token index out of bounds");
});
