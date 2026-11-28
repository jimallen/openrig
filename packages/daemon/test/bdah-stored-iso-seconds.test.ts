import { describe, expect, it } from "vitest";
import { parseInstant, storedInstantMs, storedInstantOf, storedTimeOf } from "../src/domain/time-values.js";

describe("stored ISO-Z seconds", () => {
  it("reads an ISO-Z second as the same canonical instant as its millisecond spelling", () => {
    const seconds = "2026-11-27T10:00:00Z";
    const canonical = "2026-11-27T10:00:00.000Z";
    expect(storedInstantOf(seconds)).toBe(canonical);
    expect(storedInstantMs(seconds)).toBe(storedInstantMs(canonical));
    expect(storedTimeOf(seconds)).toEqual({ text: seconds, at: canonical });
    expect(() => parseInstant(seconds)).toThrow();
  });
  it.each(["1970-01-01T00:00:00Z", "2000-02-29T23:59:59Z", "2026-12-31T23:59:59Z"])("normalizes valid %s", (text) => {
    expect(storedInstantOf(text)).toBe(text.replace("Z", ".000Z"));
  });
  it.each(["2026-02-30T10:00:00Z", "2026-13-01T10:00:00Z", "2026-11-27T24:00:00Z", "2026-11-27T10:60:00Z", "2026-11-27T10:00:60Z", "2026-11-27T10:00:00", "2026-11-27T10:00:00+00:00", "2026-11-27T10:00:00.0Z", "2026-11-27T10:00:00.00Z", "2026-11-27T10:00:00.0000Z", " 2026-11-27T10:00:00Z", "2026-11-27T10:00:00Z ", "2026-11-27t10:00:00Z", "2026-11-27T10:00:00z"])("continues to reject %s", (text) => {
    expect(storedInstantOf(text)).toBeNull();
  });
});
