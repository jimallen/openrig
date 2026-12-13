import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("selects rehydrate sources in the restore domain", () => {
  for (const routePath of ["up.ts", "rigs.ts"]) {
    const route = readFileSync(new URL(`../src/routes/${routePath}`, import.meta.url), "utf8");
    expect(route).toContain("selectRehydrateSource");
    expect(route).not.toContain("let staleSnapshot = false");
  }
});
