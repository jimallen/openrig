// workspaces-wp0fx: the adapter that turns this process's signals into the run's interruption. The signals are emitted, not sent, so the test
// process is never signalled; the real ones are in graph-interrupt.test.ts.
import { describe, expect, it } from "vitest";
import { EdgProcessInterruption, exitCodeOfSignal } from "../src/adapters/edg-process-interruption.js";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const counts = (): number[] => SIGNALS.map((s) => process.listenerCount(s));

describe("the run's interruption from process signals", () => {
  it.each(SIGNALS)("%s interrupts once: the first signal stays, and a second one tells nobody again", async (signal) => {
    const interruption = new EdgProcessInterruption();
    const told: string[] = [];
    interruption.onInterrupt((s) => { told.push(s); });
    await interruption.during(() => {
      expect(interruption.interruptedBy()).toBeNull();
      process.emit(signal, signal);
      process.emit("SIGTERM", "SIGTERM");
      process.emit("SIGINT", "SIGINT");
      return Promise.resolve();
    });
    expect(interruption.interruptedBy()).toBe(signal);
    expect(told).toEqual([signal]);
  });

  it("a listener that comes after the signal is told at once, and one that left is not told", async () => {
    const interruption = new EdgProcessInterruption();
    const told: string[] = [];
    interruption.onInterrupt(() => { told.push("left"); })();
    await interruption.during(() => { process.emit("SIGINT", "SIGINT"); return Promise.resolve(); });
    interruption.onInterrupt((s) => { told.push(s); });
    expect(told).toEqual(["SIGINT"]);
  });

  it("gives the signals back when the work ends, also when it fails", async () => {
    const before = counts();
    const interruption = new EdgProcessInterruption();
    await interruption.during(() => { expect(counts()).toEqual(before.map((n) => n + 1)); return Promise.resolve(); });
    expect(counts()).toEqual(before);
    await expect(interruption.during(() => Promise.reject(new Error("work failed")))).rejects.toThrow("work failed");
    expect(counts()).toEqual(before);
  });

  it("the exit code is the shell's: 128 plus the signal's number; no code for a name it does not handle", () => {
    expect(SIGNALS.map(exitCodeOfSignal)).toEqual([130, 143, 129]);
    expect(exitCodeOfSignal("SIGNONSENSE")).toBeNull();
  });
});
