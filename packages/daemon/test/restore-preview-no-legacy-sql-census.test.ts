import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = () => readFileSync(new URL("../src/domain/restore-plan-preview.ts", import.meta.url), "utf8");

describe("restore preview persistence boundary", () => {
  it("keeps the legacy SQLite helper out of the preview domain", () => {
    expect(source()).not.toMatch(/better-sqlite3|collectPreviewSessionRows|\.prepare\s*\(/);
  });
  it("keeps the port-backed preview path", () => {
    expect(source()).toMatch(/records\.previewSessionsOfNodes\(/);
  });
});
