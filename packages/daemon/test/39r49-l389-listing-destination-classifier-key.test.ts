// 39r49 L389: a queue listing shares one destination verdict per distinct (seat, recorded target). The shared key must keep the
// destination seat apart (two seats with one recorded node id have different live topology) and must keep an `unrecorded` row apart
// from a `noLocalNode` row on the same seat (their verdicts differ: "unrecorded" vs "replaced"/"no_local_node").
import { describe, expect, it } from "vitest";
import { listingDestinationClassifier, type DestinationNodeStatus } from "../src/domain/queue/queue-destination-node.js";
import { nodeId } from "../src/domain/node-id.js";
import { targetNode, type TargetNode } from "../src/domain/seat-messaging/target-node.js";

function countingClassifier(verdict: (seat: string, target: TargetNode) => DestinationNodeStatus) {
  const calls: string[] = [];
  const classify = listingDestinationClassifier((seat, target) => {
    calls.push(`${seat}:${target.kind}`);
    return verdict(seat, target);
  });
  return { classify, calls };
}

describe("listingDestinationClassifier cache key (39r49 L389)", () => {
  it("does not share a verdict between two seats that record the same node id", () => {
    const node = targetNode.node(nodeId("01NODE"));
    const { classify, calls } = countingClassifier((seat) => (seat === "a@rig" ? "current" : "replaced"));
    expect(classify("a@rig", node)).toBe("current");
    expect(classify("b@rig", node)).toBe("replaced");
    expect(calls).toEqual(["a@rig:node", "b@rig:node"]);
  });

  it("does not share a verdict between two seats that both recorded no local node", () => {
    const { classify } = countingClassifier((seat) => (seat === "a@rig" ? "no_local_node" : "replaced"));
    expect(classify("a@rig", targetNode.noLocalNode())).toBe("no_local_node");
    expect(classify("b@rig", targetNode.noLocalNode())).toBe("replaced");
  });

  it("keeps an unrecorded row apart from a noLocalNode row on the same seat, in either order", () => {
    const verdict = (_seat: string, target: TargetNode): DestinationNodeStatus => (target.kind === "unrecorded" ? "unrecorded" : "no_local_node");
    const first = countingClassifier(verdict).classify;
    expect(first("a@rig", targetNode.noLocalNode())).toBe("no_local_node");
    expect(first("a@rig", targetNode.unrecorded("legacy"))).toBe("unrecorded");
    const second = countingClassifier(verdict).classify;
    expect(second("a@rig", targetNode.unrecorded("legacy"))).toBe("unrecorded");
    expect(second("a@rig", targetNode.noLocalNode())).toBe("no_local_node");
  });

  it("still reads the directory once for rows that share a seat and a recorded node", () => {
    const { classify, calls } = countingClassifier(() => "current");
    const node = targetNode.node(nodeId("01NODE"));
    classify("a@rig", node);
    classify("a@rig", node);
    classify("a@rig", targetNode.noLocalNode());
    classify("a@rig", targetNode.noLocalNode());
    expect(calls).toEqual(["a@rig:node", "a@rig:noLocalNode"]);
  });
});
