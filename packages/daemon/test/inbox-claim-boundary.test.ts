import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const readSource = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("inbox claim boundary", () => {
  it("exposes named inbox operations instead of a transaction callback", () => {
    const port = readSource("../src/domain/inbox-entries.ts");
    expect(port).not.toContain("claim<T>");
    expect(port).toContain("absorb(");
    expect(port).toContain("deny(");
  });
  it("appends inbox events through the adapter event log seam", () => {
    const adapter = readSource("../src/adapters/sqlite-inbox-entries.ts");
    expect(adapter).not.toContain(".persistWithinTransaction(");
    expect(adapter).toContain("appendEventInTransaction(");
  });
});
