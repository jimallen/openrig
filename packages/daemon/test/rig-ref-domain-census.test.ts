import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

describe("rig reference persistence boundary", () => {
  it("keeps database access and its adapter out of the domain rule", () => {
    const domain = source("domain/rig-ref.ts");
    expect(domain).not.toMatch(/better-sqlite3|\.prepare\s*\(|dbRigLookup|rigAdviceHandleIn/);
    expect(domain).toMatch(/export function rigAdviceHandle\(/);
    expect(domain).toMatch(/export function seatRefRigs\(/);
  });
});
