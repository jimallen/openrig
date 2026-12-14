// workspaces-43k2.65 F428: the one rule that turns workspace.operator_seat_name into a seat (domain/user-settings/operator-seat.ts).
// The store hands the value back as written (measured at 72e781896: " op@kernel " from file and env), so the rule trims and treats a
// blank as no seat; a failed read is the caller's to judge, so it throws through.
import { describe, expect, it } from "vitest";
import { configuredOperatorSeat, operatorSeatOf, type SettingsReader } from "../src/domain/user-settings/ports.js";

const reading = (value: unknown): SettingsReader => ({
  resolveOne: (key) => {
    expect(key).toBe("workspace.operator_seat_name");
    return { value: value as string, source: "file", defaultValue: "" };
  },
});

describe("configuredOperatorSeat", () => {
  it("names the seat the setting names, trimmed", () => {
    expect(configuredOperatorSeat(reading("op@kernel"))).toBe("op@kernel");
    expect(configuredOperatorSeat(reading(" op@kernel "))).toBe("op@kernel");
    expect(configuredOperatorSeat(reading("\top@kernel\n"))).toBe("op@kernel");
  });

  it("an unset, blank or non-text setting names no seat", () => {
    for (const value of ["", "   ", "\t", 7, true, null, undefined]) expect(configuredOperatorSeat(reading(value)), String(value)).toBeNull();
  });

  it("operatorSeatOf applies the same rule to a value handed over directly (Mission Control's boot read, 43k2.65 r1 F1)", () => {
    expect(operatorSeatOf(" op@kernel ")).toBe("op@kernel");
    for (const value of ["", "   ", 7, null, undefined]) expect(operatorSeatOf(value), String(value)).toBeNull();
  });

  it("a settings read that fails throws through to the caller", () => {
    const failing: SettingsReader = { resolveOne: () => { throw new Error("Config file at /mem/c.json is malformed."); } };
    expect(() => configuredOperatorSeat(failing)).toThrow("malformed");
  });
});
