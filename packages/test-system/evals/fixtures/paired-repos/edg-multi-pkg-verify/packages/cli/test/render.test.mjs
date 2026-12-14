import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderStatus } from "../src/render.mjs";

describe("cli renderStatus", () => {
  it("renders pass and fail statuses", () => {
    const out = renderStatus([
      { name: "build", ok: true },
      { name: "test", ok: false },
    ]);
    assert.ok(out.includes("build | PASS"));
    assert.ok(out.includes("test  | FAIL"));
  });
});
