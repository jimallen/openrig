import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const file = "src/domain/seat/seat-inventory-facts.ts";
function rowLeak(source: string): boolean {
  return /\bBindingRow\b|binding\s*\([^)]*\)\s*:\s*[^;]*\bBindingRow\b/.test(source);
}

describe("seat inventory binding port census", () => {
  it("detects a database binding row and accepts a seat binding value", () => {
    expect(rowLeak("binding(node: NodeId): BindingRow | null;")).toBe(true);
    expect(rowLeak("binding(node: NodeId): Binding | null;")).toBe(false);
  });
  it("exports a binding value, without the persistence row or migration detail", () => {
    const source = readFileSync(file, "utf8");
    expect(rowLeak(source)).toBe(false);
    expect(source).toContain("binding(node: NodeId): Binding | null;");
    expect(source).not.toContain("migration 121");
  });
});
