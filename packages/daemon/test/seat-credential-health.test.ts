import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { describe, expect, it } from "vitest";
import { SeatCredentialHealthSource } from "../src/domain/seat-identity/seat-credential-health.js";

describe("seat credential readiness health", () => {
  it("warns when an enforcing route has a running seat without a credential", () => {
    const source = new SeatCredentialHealthSource(() => ["dev-impl@rig"], { now: () => c1InstantOf((() => new Date("2020-01-01T00:00:00Z"))()) });
    expect(source.coverage()).toHaveLength(1);
    const row = source.coverage()[0];
    expect(row?.status).toBe("notice");
    if (row?.status !== "notice") throw new Error("expected a notice");
    expect(row.reason).toContain("dev-impl@rig");
  });
  it("shows no notice when all running seats have credentials or enforcement is off", () => {
    expect(new SeatCredentialHealthSource(() => [], c1SystemClock).coverage()).toEqual([]);
  });
  it("reports a refused respawn even while the predecessor remains credentialed", () => {
    const source = new SeatCredentialHealthSource(() => [], { now: () => c1InstantOf((() => new Date("2020-01-01T00:00:00Z"))()) }, () => ["dev-impl@rig"]);
    expect(source.coverage()).toHaveLength(1);
    const row = source.coverage()[0];
    expect(row?.source).toBe("seat-credential-revocation");
    if (row?.status !== "notice") throw new Error("expected a notice");
    expect(row.reason).toContain("respawns were refused");
  });
});
