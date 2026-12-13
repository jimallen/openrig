import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("selects rehydrate sources in the restore domain", () => {
  const route = readFileSync(new URL("../src/routes/up.ts", import.meta.url), "utf8");
  expect(route).toContain("selectRehydrateSource");
  expect(route).not.toContain("let staleSnapshot = false");
});
