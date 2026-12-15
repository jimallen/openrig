import { describe, expect, it } from "vitest";
import { seatWriteAllowsEvent, type SeatWriteOutcome } from "../src/domain/seat/seat-writer.js";

describe("seat write event policy", () => {
  it.each([
    [{ kind: "done" }, true, true],
    [{ kind: "noop" }, false, true],
    [{ kind: "refused", reason: "fixture" }, false, false],
    [{ kind: "no-seat" }, false, false],
  ] satisfies [SeatWriteOutcome, boolean, boolean][])("classifies %o", (outcome, change, attempt) => {
    expect(seatWriteAllowsEvent(outcome, "change")).toBe(change);
    expect(seatWriteAllowsEvent(outcome, "attempt")).toBe(attempt);
  });
});
