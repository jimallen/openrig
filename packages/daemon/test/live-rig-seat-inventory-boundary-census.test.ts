import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("live-rig seat inventory persistence boundary", () => {
  it("keeps SQLite access outside the health domain", () => {
    const source = readFileSync(new URL("../src/domain/seat-lost-health.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/better-sqlite3|\.prepare\s*\(/);
  });
  it("retains the live inventory behavior", () => {
    const source = readFileSync(new URL("../src/domain/seat-lost-health.ts", import.meta.url), "utf8");
    expect(source).toContain("inventoryOfLiveRigs");
  });
  it("wires every startup inventory call to the local archive facts", () => {
    const startup = readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");
    expect(startup).toContain("const archivedRigFacts = new SqliteArchivedRigFacts(db)");
    const calls = [...startup.matchAll(/\binventoryOfLiveRigs(?:WithActivity|LookingAt)?\((?:"\w+", )?([^,\n]+)/g)];
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.map((call) => call[1]?.trim())).toEqual(calls.map(() => "archivedRigFacts"));
  });
  it("only the health source that reports a look asks for it", () => {
    const startup = readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");
    const looks = [...startup.matchAll(/new (\w+)\(\(\) => inventoryOfLiveRigsLookingAt\("(\w+)"/g)].map((call) => [call[1], call[2]]);
    expect(looks).toEqual([["SeatPersonaHealthSource", "personaRelease"], ["SeatConversationHealthSource", "conversationSize"]]);
    expect([...startup.matchAll(/\binventoryOfLiveRigsLookingAt\(/g)]).toHaveLength(looks.length);
    // Every seat with every look is for a request about it, never for a pass on a timer.
    expect(startup).not.toMatch(/\.ofAllRigs\(/);
  });
});
