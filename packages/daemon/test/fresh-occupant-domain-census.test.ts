import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
const source = (file: string) => readFileSync(new URL(`../src/domain/${file}`, import.meta.url), "utf8");
describe("fresh occupant relation boundary", () => {
  it("keeps database reads out of the relation domain", () => {
    expect(source("fresh-occupant-relation.ts")).not.toMatch(/better-sqlite3|\.prepare\s*\(|readDeliberateStopIds/);
  });
  it("routes snapshot stop facts through the registry's guarded session port", () => {
    expect(source("snapshot-capture.ts")).toMatch(/sessionRegistry\.sessionRecords\.deliberatelyStoppedIdsOfRig\(rigId\)/);
    expect(source("rehydrate-eligibility.ts")).not.toMatch(/readDeliberateStopIds/);
  });
});
