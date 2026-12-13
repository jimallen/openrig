// workspaces-pocg.9.22: the StartupOperations invariant, one operation per key per daemon instance, driven through the aggregate alone.
import { describe, expect, it } from "vitest";
import { StartupOperations } from "../src/domain/startup-operations.js";

/** An operation that runs until the test settles it. */
function pending<T>() {
  let settle!: (value: T) => void;
  let fail!: (error: Error) => void;
  const promise: Promise<T> = new Promise((resolve, reject) => { settle = resolve; fail = reject; });
  return { action: () => promise, settle, fail };
}

describe("StartupOperations: one operation per key per daemon instance", () => {
  it("refuses a second operation of a running key in the same instance, and runs other keys", async () => {
    const ops = new StartupOperations();
    const first = pending<string>();
    const held = ops.exclusive("seat-1", first.action);
    let secondRan = false;
    expect(await ops.exclusive("seat-1", () => { secondRan = true; return Promise.resolve("second"); })).toEqual({ ran: false });
    expect(secondRan).toBe(false);
    expect(await ops.exclusive("kernel", () => Promise.resolve("other key"))).toEqual({ ran: true, value: "other key" });
    first.settle("first");
    expect(await held).toEqual({ ran: true, value: "first" });
  });

  it("two instances do not share a running key", async () => {
    const one = new StartupOperations();
    const two = new StartupOperations();
    const first = pending<string>();
    const held = one.exclusive("seat-1", first.action);
    expect(await two.exclusive("seat-1", () => Promise.resolve("the other instance"))).toEqual({ ran: true, value: "the other instance" });
    expect(await one.exclusive("seat-1", () => Promise.resolve("same instance"))).toEqual({ ran: false });
    first.settle("first");
    await held;
  });

  it("releases the key when the operation settles, whether it succeeded or threw", async () => {
    const ops = new StartupOperations();
    expect(await ops.exclusive("terminal", () => Promise.resolve(1))).toEqual({ ran: true, value: 1 });
    expect(await ops.exclusive("terminal", () => Promise.resolve(2))).toEqual({ ran: true, value: 2 });
    const failing = pending<number>();
    const held = ops.exclusive("terminal", failing.action);
    failing.fail(new Error("launch failed"));
    await expect(held).rejects.toThrow("launch failed");
    expect(await ops.exclusive("terminal", () => Promise.resolve(3))).toEqual({ ran: true, value: 3 });
  });
});
