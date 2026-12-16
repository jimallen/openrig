import { describe, expect, it } from "vitest";
import { openMissionOverview } from "./helpers/unread-warning.js";

describe("unread-source warning wait", () => {
  it.each([
    ["transition", "UNAVAILABLE transition history · the transition history could not be read"],
    ["wake", "UNAVAILABLE armed wakes · wake table unreadable"],
    ["wrapped-transition", "UNAVAILABLE transition history\n┃ motion shown for this mission may be incomplete"],
  ] as const)("waits past a lifecycle-only frame for %s", async (kind, warning) => {
    const partial = "LIFECYCLE unknown · separate from outcomes";
    const complete = `${partial}\n${warning}`;
    const seen: string[] = [];
    const keys: string[] = [];
    const screen = await openMissionOverview({
      keys: (...pressed) => { keys.push(...pressed); },
      waitForScreen: (match, _baseMs, what) => {
        if (what !== "the unread source warning") return Promise.resolve(partial);
        for (const candidate of [partial, complete]) {
          seen.push(candidate);
          if (match.test(candidate)) return Promise.resolve(candidate);
        }
        return Promise.reject(new Error("expected warning was never matched"));
      },
    }, 30_000, kind);
    expect(keys).toEqual(["p", "r", "o", "j", "e", "c", "t", "s", "enter", "right", "enter", "down", "enter"]);
    expect(seen).toEqual([partial, complete]);
    expect(screen).toBe(complete);
  });

  it("returns the lifecycle screen without waiting for a warning when no failure is expected", async () => {
    const waits: string[] = [];
    const screen = await openMissionOverview({
      keys: () => { /* noop */ },
      waitForScreen: (_match, _baseMs, what) => { waits.push(what); return Promise.resolve("LIFECYCLE unknown"); },
    }, 30_000);
    expect(screen).toBe("LIFECYCLE unknown");
    expect(waits).not.toContain("the unread source warning");
  });
});
