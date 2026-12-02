import { describe, expect, it } from "vitest";
import { logicalId } from "../src/domain/logical-id.js";
import type { PersonaHealthSeat } from "../src/domain/seat-persona-health.js";
import { agentsReleaseIdOf } from "../src/domain/persona-release-drift.js";

describe("persona release health", () => {
  it("names drifted and unknown seats without reporting current or same-byte moves", async () => {
    const { SeatPersonaHealthSource } = await import("../src/domain/seat-persona-health.js");
    const release = agentsReleaseIdOf("release-a");
    if (!release) throw new Error("fixture release id is invalid");
    const seats: PersonaHealthSeat[] = [
      { rigName: "rig", logicalId: logicalId("dev.changed"), personaRelease: { state: "drifted", launchedRelease: release, currentRelease: release } },
      { rigName: "rig", logicalId: logicalId("dev.missing"), personaRelease: { state: "unknown", reason: "no launch record" } },
      { rigName: "rig", logicalId: logicalId("dev.current"), personaRelease: { state: "current", launchedRelease: release, currentRelease: release } },
      { rigName: "rig", logicalId: logicalId("dev.same"), personaRelease: { state: "moved_same_bytes", launchedRelease: release, currentRelease: release } },
    ];
    const reason = new SeatPersonaHealthSource(() => seats).coverage().map(row => "reason" in row ? row.reason : "").join(" ");
    expect(reason).toContain("dev.changed"); expect(reason).toContain("dev.missing");
    expect(reason).toContain("no launch record"); expect(reason).toContain("rig seat handover");
    expect(reason).not.toContain("dev.current"); expect(reason).not.toContain("dev.same");
  });
});
