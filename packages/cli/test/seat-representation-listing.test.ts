// workspaces-gy8r: what `rig seat unrepresented` prints and its exit status. UNKNOWN is never a pass (exit 2) and never counted as unrepresented.
import { describe, expect, it } from "vitest";
import { formatSeatRepresentation, type SeatRepresentationView } from "../src/lib/seat-representation-listing.js";

const row = (name: string, state: "represented" | "unrepresented" | "unknown", extra: object = {}) =>
  ({ rigName: "openrig", logicalId: name.replace("-", "."), sessionName: `${name}@openrig`, state, ...extra }) as SeatRepresentationView["seats"][number];

describe("formatSeatRepresentation (workspaces-gy8r)", () => {
  it("exits 0 and lists nothing but the count when every seat is represented; --all lists them with their tasks", () => {
    const view = { seats: [row("build-impl", "represented", { tasks: [{ source: "command", ref: "workspaces-gy8r" }] })] };
    expect(formatSeatRepresentation(view, false)).toEqual({ lines: ["1 seat(s): 1 represented, 0 unrepresented, 0 unknown"], exitCode: 0 });
    expect(formatSeatRepresentation(view, true).lines[0]).toBe("build-impl@openrig  REPRESENTED  command:workspaces-gy8r");
  });

  it("exits 1 when a seat is unrepresented, even beside an unknown one", () => {
    const out = formatSeatRepresentation({ seats: [row("build-impl", "unrepresented"), row("verify-qa", "unknown", { reasons: ["command: timed out"] })] }, false);
    expect(out.exitCode).toBe(1);
    expect(out.lines).toEqual([
      "build-impl@openrig  UNREPRESENTED  no open task names this seat",
      "verify-qa@openrig  UNKNOWN  command: timed out",
      "2 seat(s): 0 represented, 1 unrepresented, 1 unknown",
    ]);
  });

  it("exits 2, not 0, when none is unrepresented but one is unknown", () => {
    expect(formatSeatRepresentation({ seats: [row("build-impl", "represented", { tasks: [] }), row("verify-qa", "unknown", { reasons: ["x"] })] }, false).exitCode).toBe(2);
  });
});
