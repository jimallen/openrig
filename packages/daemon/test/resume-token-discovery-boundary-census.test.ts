import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("../src/domain/agent-images/resume-token-discovery.ts", import.meta.url), "utf8");

describe("resume-token discovery persistence boundary", () => {
  it("keeps database access out of the domain discovery module", () => {
    expect(source).not.toMatch(/better-sqlite3|\.prepare\s*\(/);
  });
  it("retains the discovery outcome contract", () => {
    expect(readFileSync(new URL("../src/domain/agent-images/fork-sources.ts", import.meta.url), "utf8")).toContain("DiscoveryOutcome");
  });
  it("wires the capturer's facts to the startup connection and lookup", () => {
    const startup = readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");
    expect(startup).toContain("resumeFacts: new SqliteResumeTokenFacts(db, sessionRecords.sessionNameLookup)");
  });
});
