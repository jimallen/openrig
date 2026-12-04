import { describe, expect, it } from "vitest";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { resolveSeatName, type SeatNameCandidate } from "../src/domain/seat-name-resolution.js";

const seat = (nodeId: string, logicalId: string, archived = false, recordedNames: string[] = [], bound: string | null = null): SeatNameCandidate => ({
  nodeId: mintNodeId(nodeId), logicalId, archived, recordedNames, bound, rigName: "r",
});

describe("recorded seat name resolution", () => {
  it("resolves recorded and all three unique derived forms", () => {
    const candidates = [seat("one", "a.b.c", false, ["claimed-name"])];
    for (const name of ["claimed-name", "a-b.c@r", "a-b-c@r", "r00-r-a_b_c"]) {
      expect(resolveSeatName(name, candidates)).toEqual({ kind: "unique", nodeId: "one" });
    }
    expect(resolveSeatName("elsewhere", candidates)).toEqual({ kind: "none" });
  });
  it("refuses an alias shared by distinct nodes", () => {
    expect(resolveSeatName("a-b-c@r", [seat("one", "a.b.c"), seat("two", "a-b.c")]))
      .toEqual({ kind: "ambiguous", nodeIds: ["one", "two"] });
  });
  it("prefers an exact record over derived matches in the same tier", () => {
    expect(resolveSeatName("a-b-c@r", [seat("one", "a.b.c", false, ["a-b-c@r"]), seat("two", "a-b.c")]))
      .toEqual({ kind: "unique", nodeId: "one" });
  });
  it("prefers a live derived match over an archived exact record", () => {
    expect(resolveSeatName("a-b-c@r", [seat("old", "a.b.c", true, ["a-b-c@r"]), seat("live", "a-b.c")]))
      .toEqual({ kind: "unique", nodeId: "live" });
  });
  it("refuses two exact records in the same tier", () => {
    expect(resolveSeatName("claimed", [seat("one", "a.b.c", false, ["claimed"]), seat("two", "a-b.c", false, ["claimed"])]))
      .toEqual({ kind: "ambiguous", nodeIds: ["one", "two"] });
  });
  it("a bound seat answers only its binding, not its derived names or old sessions", () => {
    const candidates = [seat("one", "a.b.c", false, ["old-session"], "custom@r")];
    expect(resolveSeatName("custom@r", candidates)).toEqual({ kind: "unique", nodeId: "one" });
    for (const name of ["a-b.c@r", "a-b-c@r", "r00-r-a_b_c", "old-session"]) {
      expect(resolveSeatName(name, candidates)).toEqual({ kind: "none" });
    }
  });
  it("prefers a binding to another seat's derived alias", () => {
    expect(resolveSeatName("a-b-c@r", [seat("one", "a.b.c", false, [], "a-b-c@r"), seat("two", "a-b.c")]))
      .toEqual({ kind: "unique", nodeId: "one" });
  });
});
