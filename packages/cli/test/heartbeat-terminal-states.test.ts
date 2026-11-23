// workspaces-xmly: the heartbeat classifier asked `queueState === "done" || queueState === "handed-off"` (a re-typed copy of the queue's terminal set). It asks the owner now,
// reached through the published surface (@openrig/daemon/queue-states). The owner gains a member the classifier never spells ("canceled", standing in for a future state) and
// the classifier follows it.
import { describe, expect, it, vi } from "vitest";
import { classifyQueueEntry } from "../src/commands/heartbeat.js";

vi.mock("@openrig/daemon/queue-states", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openrig/daemon/queue-states")>();
  return {
    ...actual,
    TERMINAL_QUEUE_STATES: [...actual.TERMINAL_QUEUE_STATES, "canceled"],
    isTerminalState: (state: string) => actual.isTerminalState(state) || state === "canceled",
  };
});

const OPTS = { now: new Date("2026-11-23T10:00:00.000Z"), firstProofSeconds: 300, heartbeatSeconds: 900 };
const entry = (queueState: string) => ({
  id: "q1", rig: "rig", owner: "dev@rig", session: "dev@rig", title: "t", queueState, queueFile: "q.md", meta: {}, body: "",
});

describe("the heartbeat classifier follows the queue's terminal-state set (workspaces-xmly)", () => {
  it.each(["done", "handed-off", "canceled"])("a %s entry is reported done, with its own queue state kept", (state) => {
    expect(classifyQueueEntry(entry(state), OPTS)).toMatchObject({ executionState: "done", queueState: state, blockedOn: null });
  });

  it.each([["blocked", "blocked"], ["parked", "parked"], ["deferred", "parked"]])("the other states keep their classes: %s is %s", (state, executionState) => {
    expect(classifyQueueEntry(entry(state), OPTS)).toMatchObject({ executionState });
  });

  it("a state nothing classifies (pending) is not an item", () => {
    expect(classifyQueueEntry(entry("pending"), OPTS)).toBeNull();
  });
});
