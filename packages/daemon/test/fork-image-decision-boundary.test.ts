import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("fork image decision boundary", () => {
  it("routes fork image decisions through the agent-images port", () => {
    const source = readFileSync(new URL("../src/routes/agent-images.ts", import.meta.url), "utf8");
    expect(source).toContain("decideForkImageTarget(");
    expect(source).toContain("decideForkImageRetention(");
    expect(source).toContain("chooseForkImageNames(");
    expect(source).not.toContain('outcome.code === "member_conflict"');
  });
});
