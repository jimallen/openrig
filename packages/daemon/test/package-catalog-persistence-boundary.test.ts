import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("package catalog domain has no SQLite dependency", () => {
  const source = readFileSync(new URL("../src/domain/bundle/package-repository.ts", import.meta.url), "utf8");
  expect(source).not.toContain("better-sqlite3");
});
