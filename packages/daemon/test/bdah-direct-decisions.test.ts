import { describe, expect, it } from "vitest";
import { derivePickup, type PickupFacts } from "../src/domain/queue/queue-pickup.js";
import { latestHookMovedOn } from "../src/domain/agent-activity-store.js";
import { classifyPromptAfterRefusal } from "../src/domain/queue-wake-ladder.js";

const now = new Date("2026-11-27T12:00:00.000Z");
const base: PickupFacts = { state: "in-progress", claimedAt: "2026-11-27T10:00:00.000Z", lastHeartbeat: null,
  postClaimMotionCount: 0, now, thresholdMinutes: 60 };
const evidence = (observedAt: string) => ({ activity: "idle-at-prompt" as const, needsInput: { count: 0, reason: null },
  needsInputEvidence: { rung: "needs-input-chrome" as const, observedAt } });

describe("BDAH no-ms: existing decisions read no-millisecond UTC Z moments", () => {
  it("recent claim remains working", () => {
    expect(derivePickup({ ...base, claimedAt: "2026-11-27T11:50:00.000Z" }).state).toBe("working");
    expect(derivePickup({ ...base, claimedAt: "2026-11-27T11:50:00Z" }).state).toBe("working");
  });
  it("heartbeat after claim supplies motion", () => {
    expect(derivePickup({ ...base, lastHeartbeat: "2026-11-27T11:50:00.000Z" }).state).toBe("working");
    expect(derivePickup({ ...base, lastHeartbeat: "2026-11-27T11:50:00Z" }).state).toBe("working");
  });
  it("recent meaningful change keeps a claim working", () => {
    expect(derivePickup({ ...base, lastMeaningfulAt: "2026-11-27T11:50:00.000Z" }).state).toBe("working");
    expect(derivePickup({ ...base, lastMeaningfulAt: "2026-11-27T11:50:00Z" }).state).toBe("working");
  });
  it("later prompt evidence without milliseconds clears a refusal", () => {
    expect(classifyPromptAfterRefusal(evidence("2026-11-27T11:30:00.000Z"), "2026-11-27T11:00:00.000Z")).toBe("clear");
    expect(classifyPromptAfterRefusal(evidence("2026-11-27T11:30:00Z"), "2026-11-27T11:00:00.000Z")).toBe("clear");
  });
  it("a no-millisecond hook observed after refusal counts as moved on", () => {
    type HookActivity = NonNullable<Parameters<typeof latestHookMovedOn>[0]>;
    const hook = (eventAt: string) => ({ state: "running", evidenceSource: "runtime_hook", stale: false, eventAt } as HookActivity);
    expect(latestHookMovedOn(hook("2026-11-27T11:30:00.000Z"), "2026-11-27T11:00:00.000Z", "claude-code")).toBe(true);
    expect(latestHookMovedOn(hook("2026-11-27T11:30:00Z"), "2026-11-27T11:00:00.000Z", "claude-code")).toBe(true);
  });
  it("a no-millisecond refusal is cleared by later prompt evidence", () => {
    expect(classifyPromptAfterRefusal(evidence("2026-11-27T11:30:00.000Z"), "2026-11-27T11:00:00.000Z")).toBe("clear");
    expect(classifyPromptAfterRefusal(evidence("2026-11-27T11:30:00.000Z"), "2026-11-27T11:00:00Z")).toBe("clear");
  });
});
