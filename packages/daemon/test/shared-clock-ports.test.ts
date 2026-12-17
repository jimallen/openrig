// workspaces-43k2.76 C0: the shared Clock and ProcessIdentity ports and their real adapters. The adapters must read the host, not a fixed value.
import { describe, expect, it } from "vitest";
import { nodeProcessIdentity } from "../src/adapters/node-process-identity.js";
import { systemClock } from "../src/adapters/system-clock.js";
import type { Clock as EdgClock } from "../src/domain/edg/ports.js";
import { parseInstant, type Clock, type ProcessIdentity } from "../src/domain/time-values.js";

describe("the shared clock ports", () => {
  it("the system clock reads the host wall clock as an Instant", () => {
    const before = Date.now();
    const reading = systemClock.now();
    const after = Date.now();
    const ms = Date.parse(parseInstant(reading));
    expect(ms).toBeGreaterThanOrEqual(before);
    expect(ms).toBeLessThanOrEqual(after);
  });

  it("the node process identity is this process and reads the wall clock in epoch ms", () => {
    expect(nodeProcessIdentity.pid).toBe(process.pid);
    const before = Date.now();
    const reading = nodeProcessIdentity.now();
    expect(reading).toBeGreaterThanOrEqual(before);
    expect(reading).toBeLessThanOrEqual(Date.now());
  });

  it("the EDG contract re-exports the shared Clock, so one fake serves both", () => {
    const fixed: Clock = { now: () => parseInstant("2026-12-17T00:00:00.000Z") };
    const asEdg: EdgClock = fixed;
    const back: Clock = asEdg;
    expect(back.now()).toBe("2026-12-17T00:00:00.000Z");
    const identity: ProcessIdentity = { pid: 7, now: () => 1 };
    expect(identity.pid + identity.now()).toBe(8);
  });
});
