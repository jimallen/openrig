import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
describe("watchdog auto-registration facts boundary", () => {
  it("keeps the driver and topology/session SQL out of the domain service", () => {
    const source = read("domain/watchdog-auto-registration.ts");
    expect(source).not.toMatch(/better-sqlite3|\.prepare\s*\(/);
    expect(source).toMatch(/WatchdogRegistrationFacts/);
  });
  it("composes the SQLite facts at startup via composeWatchdogAutoRegistration", () => {
    expect(read("startup.ts")).toMatch(/composeWatchdogAutoRegistration\(db,/);
    expect(read("adapters/sqlite-watchdog-registration-facts.ts")).toMatch(/new SqliteWatchdogRegistrationFacts\(db\)/);
  });
});
