import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { compareStoredInstants } from "../src/domain/time-values.js";

it("exposes the existing stored-time mint as a daemon subpath", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, unknown> };
  expect(pkg.exports["./stored-time"]).toEqual({ types: "./dist/domain/time-values.d.ts", import: "./dist/domain/time-values.js" });
});

it("places unreadable times after readable instants in either direction", () => {
  for (const direction of ["asc", "desc"] as const) {
    expect(compareStoredInstants("invalid", "2026-11-24 12:00:00", direction)).toBeGreaterThan(0);
    expect(compareStoredInstants("2026-11-24T12:00:00.000Z", null, direction)).toBeLessThan(0);
    expect(compareStoredInstants(null, "invalid", direction)).toBe(0);
  }
});
