import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("keeps SQLite handles out of the RigSpecExporter domain", () => {
  const source = readFileSync(new URL("../src/domain/rigspec-exporter.ts", import.meta.url), "utf8");
  expect(source).not.toContain("better-sqlite3");
});

it("createApp asks a connection question rather than reading the exporter's handle", () => {
  const source = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
  expect(source).not.toMatch(/rigSpecExporter\s*\.\s*db\b/);
});
