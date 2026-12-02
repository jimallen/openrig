import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
const source = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");

describe("watchdog history persistence boundary", () => {
  it("keeps SQLite and its row shape out of the domain", () => {
    const port = source("domain/watchdog-history-log.ts");
    expect(port).not.toMatch(/better-sqlite3|\bwatchdog_history\b/);
    expect(port).toMatch(/export interface WatchdogHistory\b/);
  });
  it("wires the SQLite adapter at startup and uses the port in both readers", () => {
    expect(source("startup.ts")).toMatch(/new SqliteWatchdogHistory\(db\)/);
    expect(source("domain/watchdog-policy-engine.ts")).toMatch(/historyLog:\s*WatchdogHistory\b/);
    expect(source("routes/watchdog.ts")).toMatch(/\):\s*WatchdogHistory\s*\{/);
  });
});
