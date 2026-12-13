import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("runs Slack lifecycle ordering through the gateway domain operation", () => {
  const route = readFileSync(new URL("../src/routes/gateway.ts", import.meta.url), "utf8");
  expect(route).toContain("createSlackLifecycleOperation");
  expect(route).not.toContain("let adminTail");
});
