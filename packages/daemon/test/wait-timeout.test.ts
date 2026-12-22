// workspaces-o9o.174: a real-process test's wait that gives up must say how long it waited and how loaded the machine was, so a failure
// in a full gate carries its own evidence of whether load caused it (a two-suite measurement at load 35 reproduced none of the
// reported timeouts). Each shared wait helper keeps its own lead text byte for byte; only the evidence is appended.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { until as coreUntil } from "./hc-private-core.js";
import { waitUntil } from "./helpers/hc-private-core.js";
import { until as paneUntil } from "./helpers/pi-runner-pane.js";
import { waitFor } from "./helpers/wait-for.js";
import { waitBound, waitTimedOut } from "./helpers/wait-timeout.js";

// Part 3 adds the bound it named, the load scale and the reading at both ends (test/wait-bound.test.ts pins the scaling itself).
// workspaces-7zffi: when rising load stretched the window, waitTimedOut() writes "; effective bound <base> ms x <scale> = <window> ms" after the bound
// (helpers/wait-timeout.ts); the clause is optional and keeps its exact shape.
const EVIDENCE = String.raw`after (\d+) ms \(bound \d+ ms x \d+\.\d{2} = \d+ ms(?:; effective bound \d+ ms x \d+\.\d{2} = \d+ ms)?; 1-minute load \d+\.\d{2} on \d+ cores at the start, \d+\.\d{2} at the end\)`;

describe("workspaces-o9o.174: a shared test wait that times out reports the time it waited and the load", () => {
  it("test/hc-private-core until() reports the time it waited and the load", async () => {
    await expect(coreUntil(() => 0, (v) => v === 1, "the probe", 30)).rejects.toThrow(new RegExp(`^timed out waiting for the probe ${EVIDENCE}; last: 0$`));
  });

  it("helpers/hc-private-core waitUntil() reports the time it waited and the load", async () => {
    await expect(waitUntil(() => Promise.resolve(0), (v) => v === 1, "the probe", 30)).rejects.toThrow(new RegExp(`^timed out waiting for the probe ${EVIDENCE}$`));
  });

  it("helpers/pi-runner-pane until() reports the time it waited and the load", async () => {
    await expect(paneUntil(() => Promise.resolve(0), (v) => v === 1, "the probe", 30)).rejects.toThrow(new RegExp(`^timed out waiting for the probe ${EVIDENCE}; last: 0$`));
  });

  it("helpers/wait-for waitFor() reports the time it waited and the load", async () => {
    await expect(waitFor(() => false, "the probe", 30)).rejects.toThrow(new RegExp(`^timed out waiting for: the probe ${EVIDENCE}$`));
  });

  it("the time it reports is the time it waited: at least the bound, measured from the start of the wait", async () => {
    const err = await coreUntil(() => 0, (v) => v === 1, "the probe", 60).then(() => null, (e: unknown) => e);
    const waited = Number(new RegExp(EVIDENCE).exec(err instanceof Error ? err.message : "")?.[1]);
    expect(waited).toBeGreaterThanOrEqual(60);
    expect(waited).toBeLessThan(5_000);
  });
});

// workspaces-w8uy: the three shared waits that poll a VALUE hand each value they read to bound.observe(), so a changing value re-arms the stall window (the rule itself is
// pinned with injected clocks in wait-bound.test.ts; a wait of real time here would itself depend on the load). waitFor() polls a boolean, which has no progress to observe.
describe("workspaces-w8uy: the value-polling shared waits feed their bound", () => {
  it.each(["hc-private-core.ts", "helpers/hc-private-core.ts", "helpers/pi-runner-pane.ts"])("%s observes the value it read before it asks whether the bound expired", (file) => {
    const source = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
    // Code lines only: a commented-out call is not an observation (the battery's S8 mutant commented it out and survived a plain text match).
    const code = source.split("\n").filter((line) => !/^\s*\/\//.test(line)).join("\n");
    const observe = code.indexOf("bound.observe(");
    const expired = code.indexOf("bound.expired()");
    expect(observe, "observes").toBeGreaterThan(0);
    expect(observe, "before expired()").toBeLessThan(expired);
    expect(code.match(/bound\.observe\(/g)).toHaveLength(1);
  });
});

// workspaces-7zffi: when rising load stretched a wait's window, waitTimedOut() adds an "effective bound" clause to the evidence; the
// shape above must accept it (a full gate at load 41 failed the pi-runner-pane row on it) and still pin it. Built with an injected clock
// and load reading, so the answer is the same on an idle host and a loaded one.
describe("workspaces-7zffi: the shared evidence shape holds when rising load stretched the wait", () => {
  const shape = new RegExp(`^timed out waiting for the probe ${EVIDENCE}; last: 0$`);

  it("matches, end to end, the timeout of a wait whose window rising load stretched", () => {
    let t = 0;
    let load = 20;
    const bound = waitBound(100, () => ({ load1: load, cores: 20 }), () => t);
    t = 100; load = 50;
    expect(bound.expired()).toBe(false);
    t = 250;
    expect(bound.expired()).toBe(true);
    const message = waitTimedOut("timed out waiting for the probe", bound, "0", { now: () => t, read: () => ({ load1: load, cores: 20 }) }).message;
    expect(message).toContain("; effective bound 100 ms x 2.50 = 250 ms; "); // control: the clause under test is there
    expect(message).toMatch(shape);
  });

  it("accepts the 7zffi gate's own message and refuses an effective-bound clause of any other shape", () => {
    const head = "timed out waiting for the probe after 103 ms (bound 30 ms x 2.04 = 61 ms";
    const tail = "; 1-minute load 40.82 on 20 cores at the start, 41.47 at the end); last: 0";
    expect(`${head}; effective bound 30 ms x 2.07 = 62 ms${tail}`).toMatch(shape);
    expect(`${head}${tail}`).toMatch(shape); // control: no clause, as before
    for (const clause of [
      "; effective bound 30 ms x 2.1 = 62 ms",
      "; effective bound 30 ms = 62 ms",
      "; effective 30 ms x 2.07 = 62 ms",
      " effective bound 30 ms x 2.07 = 62 ms",
      "; effective bound 30 ms x 2.07 = 62 ms; effective bound 30 ms x 2.07 = 62 ms",
    ]) {
      expect(`${head}${clause}${tail}`).not.toMatch(shape);
    }
  });
});
