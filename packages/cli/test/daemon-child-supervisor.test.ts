import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { observeDaemonChild } from "../src/daemon-child-supervisor.js";

function fixture() {
  const signals = new EventEmitter();
  const child = Object.assign(new EventEmitter(), { pid: 123, kill: vi.fn(() => true) });
  return { signals, child };
}

describe("daemon child supervision", () => {
  it("reports a clean daemon exit as success and removes signal handlers", async () => {
    const { child, signals } = fixture();
    const completion = observeDaemonChild(child, signals);
    child.emit("exit", 0, null);
    await expect(completion).resolves.toBe(0);
    expect(signals.listenerCount("SIGTERM")).toBe(0);
    expect(signals.listenerCount("SIGINT")).toBe(0);
  });

  it("reports a crash or signal death as failure", async () => {
    const a = fixture();
    const first = observeDaemonChild(a.child, a.signals);
    a.child.emit("exit", 7, null);
    await expect(first).resolves.toBe(7);
    const b = fixture();
    const second = observeDaemonChild(b.child, b.signals);
    b.child.emit("exit", null, "SIGKILL");
    await expect(second).resolves.toBe(1);
  });

  it("forwards a stop signal to only the child and waits for its exit", async () => {
    const { child, signals } = fixture();
    const completion = observeDaemonChild(child, signals);
    signals.emit("SIGTERM");
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    child.emit("exit", 0, null);
    await expect(completion).resolves.toBe(0);
  });

  it("does not abandon a child when forwarding a signal fails", async () => {
    const { child, signals } = fixture();
    child.kill.mockImplementation(() => { throw new Error("signal denied"); });
    const warn = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const completion = observeDaemonChild(child, signals);
      expect(() => signals.emit("SIGTERM")).not.toThrow();
      child.emit("exit", 0, null);
      await expect(completion).resolves.toBe(0);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps observing a spawned child after a child-process error", async () => {
    const { child, signals } = fixture();
    const warn = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const completion = observeDaemonChild(child, signals);
      child.emit("error", new Error("signal failed"));
      expect(signals.listenerCount("SIGTERM")).toBe(1);
      child.emit("exit", 0, null);
      await expect(completion).resolves.toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  it("does not call a child that exited before a late signal", async () => {
    const { child, signals } = fixture();
    const completion = observeDaemonChild(child, signals);
    child.emit("exit", 0, null);
    await completion;
    signals.emit("SIGTERM");
    expect(child.kill).not.toHaveBeenCalled();
  });
});
