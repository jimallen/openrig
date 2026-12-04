import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("wake resolution delegates its session query", () => {
  const source = readFileSync(new URL("../src/domain/wake-resolve-service.ts", import.meta.url), "utf8");
  expect(source).not.toMatch(/\bFROM\s+sessions\b/i);
  expect(source).not.toMatch(/\bJOIN\s+nodes\b/i);
});
