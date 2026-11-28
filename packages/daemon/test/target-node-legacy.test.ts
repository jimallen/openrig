// workspaces-qat8 review N4: a row written before admission targets existed (pre-135) is judged by legacyTargetFate. When its seat name has no
// single current node (none, or several live rows), the row is possibly_removed and goes back to its sender: never typed into a node it may
// not have been written for. The control row shows the same row is current when one node, created before the row was accepted, holds the name.
import { describe, expect, it } from "vitest";
import { legacyTargetFate } from "../src/domain/seat-messaging/target-node.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { parseInstant } from "../src/domain/time-values.js";

const ACCEPTED = parseInstant("2026-11-28T12:00:05.000Z");
const EARLIER = parseInstant("2026-11-28T12:00:00.000Z");

describe("workspaces-qat8 N4: a legacy row on a seat name with no single current node", () => {
  it("is possibly_removed (returned to its sender), not held", () => {
    // A creation time is given, as for a seat that had one node before, so only the missing current node decides (with a null creation
    // time another clause would answer the same and the row would not pin this one).
    expect(legacyTargetFate({ generation: null, generationNode: null, originalNode: null, originalExists: false, currentNode: null,
      acceptedAt: ACCEPTED, currentNodeCreatedAt: EARLIER })).toBe("possibly_removed");
  });

  it("control: with one current node created before the row was accepted, the same row is current", () => {
    expect(legacyTargetFate({ generation: null, generationNode: null, originalNode: null, originalExists: false, currentNode: mintNodeId("n"),
      acceptedAt: ACCEPTED, currentNodeCreatedAt: EARLIER })).toBe("current");
  });
});
