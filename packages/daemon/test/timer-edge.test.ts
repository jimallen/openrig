// workspaces-8w5l: runTimerTask is the edge between a timer and the promise its callback starts: a rejection, or a throw before the promise exists,
// is logged under its label and goes no further (Node 22 ends the process on an unhandled rejection; the daemon installs no handler).
import { describe, expect, it } from "vitest";
import { runTimerTask } from "../src/domain/timer-edge.js";

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("runTimerTask", () => {
  it("a rejected task is logged with its label and message, and nothing is left unhandled", async () => {
    const unhandled: unknown[] = [];
    const on = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", on);
    try {
      const lines: string[] = [];
      runTimerTask("seat-activity", () => Promise.reject(new Error("db closed")), (l) => lines.push(l));
      await settle();
      await settle();
      expect(lines).toEqual(["[seat-activity] timer task failed: db closed"]);
      expect(unhandled).toEqual([]);
    } finally { process.off("unhandledRejection", on); }
  });
  it("a task that throws before it returns a promise is logged too", () => {
    const lines: string[] = [];
    runTimerTask("x", () => { throw new Error("sync"); }, (l) => lines.push(l));
    expect(lines).toEqual(["[x] timer task failed: sync"]);
  });
  it("a non-Error rejection is logged as text", async () => {
    const lines: string[] = [];
    const plain: unknown = "plain";
    runTimerTask("x", () => Promise.resolve().then(() => { throw plain; }), (l) => lines.push(l));
    await settle();
    expect(lines).toEqual(["[x] timer task failed: plain"]);
  });
  it("a task that succeeds logs nothing", async () => {
    const lines: string[] = [];
    runTimerTask("x", () => Promise.resolve(1), (l) => lines.push(l));
    await settle();
    expect(lines).toEqual([]);
  });
  it("a logger that throws cannot undo the guard", async () => {
    const unhandled: unknown[] = [];
    const on = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", on);
    try {
      runTimerTask("x", () => Promise.reject(new Error("e")), () => { throw new Error("log broke"); });
      runTimerTask("y", () => { throw new Error("s"); }, () => { throw new Error("log broke"); });
      await settle();
      await settle();
      expect(unhandled).toEqual([]);
    } finally { process.off("unhandledRejection", on); }
  });
});
