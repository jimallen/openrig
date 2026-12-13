import { describe, expect, it, vi } from "vitest";
import { makeRunningSessionCounter, type RunningNameFacts } from "../src/domain/running-name-guard.js";
import type { SeatInventory } from "../src/domain/node-inventory.js";
import type { NodeInventoryEntry } from "../src/domain/node-inventory-types.js";
import type { SeatIdentityVerdict } from "../src/domain/seat/seat-identity-verdict.js";
import { nodeId } from "../src/domain/node-id.js";
import { rigId } from "../src/domain/rig-id.js";
import { stubOf } from "./helpers/tmux-stub.js";

const rig = rigId("rig");
const oldNode = nodeId("old-node");
const newestNode = nodeId("newest-node");
const missing = stubOf<SeatIdentityVerdict>({ reason: "session_missing" });
const entries = [
  stubOf<NodeInventoryEntry>({ nodeId: oldNode, identityVerdict: missing }),
  stubOf<NodeInventoryEntry>({ nodeId: newestNode, identityVerdict: missing }),
];

function facts(rows: ReturnType<RunningNameFacts["runningSessions"]>): RunningNameFacts {
  const unexpected = () => { throw new Error("unexpected running-name facts read"); };
  return { runningSessions: () => rows, countStoredRunningSessions: unexpected, sessionNames: unexpected };
}

describe("running-name counter with in-memory facts", () => {
  it("keeps an older running row and counts the newest row when its seat is leased", () => {
    const stored = facts([{ id: "old", nodeId: oldNode, newestId: "new" }, { id: "current", nodeId: newestNode, newestId: "current" }]);
    const inventory = stubOf<SeatInventory>({ ofRig: () => entries });
    expect(makeRunningSessionCounter(stored, inventory)(rig)).toBe(1);
    expect(makeRunningSessionCounter(stored, inventory, id => id === newestNode)(rig)).toBe(2);
  });

  it("does not ask inventory about a rig with no stored running rows", () => {
    const ofRig = vi.fn(() => entries);
    expect(makeRunningSessionCounter(facts([]), stubOf<SeatInventory>({ ofRig }))(rig)).toBe(0);
    expect(ofRig).not.toHaveBeenCalled();
  });
});
