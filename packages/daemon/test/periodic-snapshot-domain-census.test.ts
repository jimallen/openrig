import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");

describe("periodic snapshot persistence boundary", () => {
  it("keeps database access out of the scheduler", () => {
    const scheduler = read("domain/periodic-snapshot-scheduler.ts");
    expect(scheduler).not.toMatch(/better-sqlite3|\.prepare\s*\(/);
    expect(scheduler).toContain("rigsWithLatestRunningSessions");
  });
  it("retains the snapshot capture and retention decisions", () => {
    const scheduler = read("domain/periodic-snapshot-scheduler.ts");
    expect(scheduler).toContain("captureSkippingUnreadable");
    expect(scheduler).toContain("pruneSnapshotsByKind");
  });
});
