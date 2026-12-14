import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatTable } from "../src/format.mjs";

describe("core formatTable", () => {
  it("pads columns to widest cell", () => {
    const out = formatTable(["Name", "Count"], [
      ["alpha", 2],
      ["beta-long", 15],
    ]);
    assert.equal(
      out,
      [
        "Name      | Count",
        "----------+------",
        "alpha     | 2    ",
        "beta-long | 15   ",
      ].join("\n"),
    );
  });
});
