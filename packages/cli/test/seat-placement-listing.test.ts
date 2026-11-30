// workspaces-rang: what `rig seat unplaced` prints and its exit status. UNKNOWN is never a pass (exit 2) and never counted as unplaced.
import { describe, expect, it } from "vitest";
import { formatSeatPlacement, type SeatPlacementView } from "../src/lib/seat-placement-listing.js";

const row = (name: string, state: "placed" | "unplaced" | "unknown", extra: object = {}) =>
  ({ rigName: "openrig", logicalId: name.replace("-", "."), sessionName: `${name}@openrig`, state, ...extra }) as SeatPlacementView["seats"][number];

describe("formatSeatPlacement (workspaces-rang)", () => {
  it("exits 0 and lists nothing but the count when every seat is placed; --all lists them with their space and tab", () => {
    const view = { seats: [row("build-impl", "placed", { space: "rig:openrig", tab: "build" })] };
    expect(formatSeatPlacement(view, false)).toEqual({ lines: ["1 seat(s): 1 placed, 0 unplaced, 0 unknown"], exitCode: 0 });
    expect(formatSeatPlacement(view, true).lines[0]).toBe("build-impl@openrig  PLACED  rig:openrig / build");
  });

  it("exits 1 when a seat is unplaced, saying whether the app shows it elsewhere", () => {
    const view = { seats: [
      row("build-impl7", "unplaced", { shownIn: null }),
      row("build-impl8", "unplaced", { shownIn: { space: "~", tab: "2" } }),
      row("verify-qa", "unknown", { reason: "the app: no window" }),
    ] };
    expect(formatSeatPlacement(view, false)).toEqual({ lines: [
      "build-impl7@openrig  UNPLACED  this host's app does not show it",
      "build-impl8@openrig  UNPLACED  this host's app shows it outside its rig's space, in ~ / 2",
      "verify-qa@openrig  UNKNOWN  the app: no window",
      "3 seat(s): 0 placed, 2 unplaced, 1 unknown",
    ], exitCode: 1 });
  });

  it("exits 2, not 0, when no seat is unplaced but one is unknown", () => {
    const view = { seats: [row("build-impl", "placed", { space: "rig:openrig", tab: "build" }), row("verify-qa", "unknown", { reason: "the terminal core: refused" })] };
    expect(formatSeatPlacement(view, false)).toEqual({ lines: ["verify-qa@openrig  UNKNOWN  the terminal core: refused", "2 seat(s): 1 placed, 0 unplaced, 1 unknown"], exitCode: 2 });
  });
});
