import { describe, expect, it } from "vitest";
import { resolveSeatFate, type SeatFateFacts } from "../src/domain/seat-messaging/seat-fate.js";
import { nodeId } from "../src/domain/node-id.js";
import { rigId } from "../src/domain/rig-id.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { parseInstant } from "../src/domain/time-values.js";
import type { SeatRow } from "../src/domain/seat-messaging/seat-occupant.js";

const live = (id: string): SeatRow => ({ nodeId: nodeId(id), rig: "r", archivedAt: null, occupant: null, conversation: null });
const facts = (rows: SeatRow[], overrides: Partial<SeatFateFacts> = {}): SeatFateFacts => ({
  rows: () => rows, liveRigs: () => [], rigHadSeat: () => false, nodeOfGeneration: () => null,
  nodeExists: () => true, nodeCreatedAt: () => parseInstant("2026-01-01T00:00:00.000Z"), ...overrides,
});
const seat = "dev-worker@r";
const target = (id: string) => ({ generation: null, acceptedAt: null, admitted: targetNode.node(nodeId(id)) });

describe("seat fate precedence", () => {
  it("fails closed for malformed and contradictory rows even when a target matches", () => {
    expect(resolveSeatFate(seat, undefined, facts([live("")]))).toEqual({ kind: "ambiguous" });
    expect(resolveSeatFate(seat, target(""), facts([live("n1")]))).toEqual({ kind: "ambiguous" });
    expect(resolveSeatFate(seat, target("n1"), facts([live("n1"), { ...live("n1"), archivedAt: "2026-01-01 00:00:00" }]))).toEqual({ kind: "ambiguous" });
    expect(resolveSeatFate(seat, undefined, facts([], { liveRigs: () => [{ id: rigId("a"), name: "r" }, { id: rigId("b"), name: "r" }], rigHadSeat: id => id === "a" }))).toEqual({ kind: "ambiguous" });
  });
  it("respects a recorded node in a multi-node name while an untargeted name is ambiguous", () => {
    const source = facts([live("n1"), live("n2")]);
    expect(resolveSeatFate(seat, undefined, source)).toEqual({ kind: "ambiguous" });
    expect(resolveSeatFate(seat, target("n1"), source)).toMatchObject({ kind: "live", nodeId: "n1" });
  });
  it("distinguishes a removed seat, an archived rig, and a live rig that never had it", () => {
    const rig = { id: rigId("rig"), name: "r" };
    expect(resolveSeatFate(seat, undefined, facts([], { liveRigs: () => [rig], rigHadSeat: () => true }))).toEqual({ kind: "gone", reason: `seat ${seat} was removed from rig r`, removedFromRig: "r" });
    expect(resolveSeatFate(seat, undefined, facts([{ ...live("n1"), archivedAt: "2026-01-01 00:00:00" }]))).toEqual({ kind: "gone", reason: "rig r is archived" });
    expect(resolveSeatFate(seat, undefined, facts([], { liveRigs: () => [rig] }))).toEqual({ kind: "gone", reason: `no seat ${seat} in rig r` });
  });
  it("treats a missing or invalid creation time as ambiguous for a legacy target", () => {
    expect(resolveSeatFate(seat, { generation: null, acceptedAt: parseInstant("2026-01-02T00:00:00.000Z") }, facts([live("n1")], { nodeCreatedAt: () => null }))).toEqual({ kind: "ambiguous" });
  });
});
