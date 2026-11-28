import { describe, expect, it } from "vitest";
import { SeatCredentialHealthSource } from "../src/domain/seat-identity/seat-credential-health.js";

describe("seat credential readiness health", () => {
  it("warns when an enforcing route has a running seat without a credential", () => {
    const source = new SeatCredentialHealthSource(() => ["dev-impl@rig"], () => new Date("2020-01-01T00:00:00Z"));
    expect(source.coverage()).toEqual([expect.objectContaining({ status: "notice", reason: expect.stringContaining("dev-impl@rig") })]);
  });
  it("shows no notice when all running seats have credentials or enforcement is off", () => {
    expect(new SeatCredentialHealthSource(() => []).coverage()).toEqual([]);
  });
  it("reports a refused respawn even while the predecessor remains credentialed", () => {
    const source = new SeatCredentialHealthSource(() => [], () => new Date("2020-01-01T00:00:00Z"), () => ["dev-impl@rig"]);
    expect(source.coverage()).toEqual([expect.objectContaining({ source: "seat-credential-revocation", reason: expect.stringContaining("respawns were refused") })]);
  });
});
