import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { slugify } from "../src/slug.mjs";

describe("slugify", () => {
  it("lowercases simple words", () => {
    assert.equal(slugify("Hello World"), "hello-world");
  });

  it("collapses punctuation and repeated spaces", () => {
    assert.equal(slugify("One,   Two! -- Three"), "one-two-three");
  });

  it("preserves ASCII digits", () => {
    assert.equal(slugify("Release 2026 v2"), "release-2026-v2");
  });

  it("trims leading and trailing separators", () => {
    assert.equal(slugify("  --Leading & Trailing!!  "), "leading-trailing");
  });

  it("returns empty string for separator-only input", () => {
    assert.equal(slugify("!!! ---"), "");
  });

  it("throws TypeError for non-string input", () => {
    assert.throws(() => slugify(42), TypeError);
  });
});
