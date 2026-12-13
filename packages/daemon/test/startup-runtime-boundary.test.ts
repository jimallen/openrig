import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("uses the seat port's runtime decision for startup preview", () => {
  const route = readFileSync(new URL("../src/routes/startup.ts", import.meta.url), "utf8");
  const port = readFileSync(new URL("../src/domain/seat/ports.ts", import.meta.url), "utf8");
  expect(port).toContain("runtimeAvailable");
  expect(route).toContain("runtimeAvailable(node.runtime, auth)");
  expect(route).not.toContain('node.runtime === "codex" ? auth.codex');
});
