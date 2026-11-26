// workspaces-de3o: the fixture helper serves a node the way the daemon would, so it carries the served arbitrated needs-input answer
// (activityState.needsInputSignal) into the rule. Without it a fixture with an observed clear and a stale needs_input hook would read
// needs_input here while the daemon serves idle.
import { describe, expect, it } from "vitest";
import { served } from "./helpers/served-seat-status.js";

const hookWaits = { state: "needs_input", reason: "permission prompt" };
const idle = (extra: object) => ({ activity: "idle-at-prompt", display: "idle", needsInput: { count: 0, reason: null }, decidedBy: "lifecycle-hooks", ...extra });
const node = (activityState: object) => ({ logicalId: "dev.impl", sessionStatus: "running", activityState, agentActivity: hookWaits });
const statusOf = (n: object) => (served(n).seatStatus as { status: string }).status;

describe("served(): the arbitrated needs-input answer reaches the rule (workspaces-de3o)", () => {
  it("an observed clear outranks a stale needs_input hook, as the daemon serves it", () => {
    expect(statusOf(node(idle({ needsInputSignal: false })))).toBe("idle");
  });
  it("no answer (null, absent, or not a boolean) leaves it to the hook", () => {
    for (const extra of [{ needsInputSignal: null }, {}, { needsInputSignal: "no" }]) expect(statusOf(node(idle(extra))), JSON.stringify(extra)).toBe("needs_input");
  });
});
