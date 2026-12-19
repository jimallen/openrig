import { describe, expect, it, vi } from "vitest";
import { deliverWatchdogWake, guardReplayBody } from "../src/domain/watchdog-policy-engine.js";

describe("startup watchdog delivery policy", () => {
  it("replays only a guard-bound body", () => {
    expect(guardReplayBody({ guardBinding: {}, body: "frozen" }, "new")).toBe("frozen");
    expect(guardReplayBody({ body: "old" }, "new")).toBe("new");
    expect(guardReplayBody(null, "new")).toBe("new");
  });
  it("creates the baton before replaying the frozen guard body under a stable occurrence ID", async () => {
    const order: string[] = [];
    const createBaton = vi.fn(async () => { order.push("baton"); });
    const previous = vi.fn(() => { order.push("previous"); return { guardBinding: {}, body: "frozen body" }; });
    const generationOf = vi.fn(() => { order.push("generation"); return "generation-2"; });
    const send = vi.fn(async () => { order.push("send"); return { ok: true }; });
    const action = { type: "create-cutover-baton" as const, jobId: "job-1", occupantGeneration: "generation-2", sourceSession: "a@rig", destination: "b@rig", body: "body" };
    const result = await deliverWatchdogWake({ targetSession: "b@rig", message: "new body", continuityAction: action },
      { occurrenceId: "occ-1", jobId: "job-1", policy: "test" }, { createBaton, previous, generationOf, send });
    expect(order).toEqual(["baton", "previous", "generation", "send"]);
    expect(previous).toHaveBeenCalledWith("guard-watchdog-occ-1");
    expect(send).toHaveBeenCalledWith("b@rig", "frozen body", {
      deliveryId: "guard-watchdog-occ-1", actorSession: "watchdog@system", auditPointer: "job-1",
      freezeBody: true, occupantGeneration: "generation-2",
    });
    expect(result).toMatchObject({ status: "ok", continuityActionCompleted: true });
  });

  it("distinguishes a baton failure from a send that may have landed", async () => {
    const send = vi.fn(async () => { throw new Error("lost reply"); });
    const common = { previous: () => null, generationOf: () => null, send };
    const source = { jobId: "job-2", policy: "test" };
    const request = { targetSession: "b@rig", message: "body" };
    const pre = await deliverWatchdogWake(request, source, {
      ...common, createBaton: async () => { throw new Error("baton failed"); },
    });
    expect(pre).toMatchObject({ status: "unconfirmed", reason: "thrown_in_send" });
    const action = { type: "create-cutover-baton" as const, jobId: "job-2", occupantGeneration: "g", sourceSession: "a@rig", destination: "b@rig", body: "body" };
    const batonFailure = await deliverWatchdogWake({ ...request, continuityAction: action }, source, {
      ...common, createBaton: async () => { throw new Error("baton failed"); },
    });
    expect(batonFailure).toMatchObject({ status: "failed", reason: "thrown_before_send", continuityActionCompleted: false });
    expect(send).toHaveBeenCalledTimes(1);
  });
});
