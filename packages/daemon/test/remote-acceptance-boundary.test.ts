import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("routes remote acceptance decisions through the seat-messaging operation", () => {
  const route = readFileSync(new URL("../src/routes/messages.ts", import.meta.url), "utf8");
  expect(route).toContain("admitRemoteMessage");
  expect(route).not.toContain('if (!bound) {\n      return c.json({ error: "far_unbound:');
});
