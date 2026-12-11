// workspaces-o9o.174: a real-process test's wait that gives up must say how long it waited and how loaded the machine was, so a failure
// in a full gate carries its own evidence of whether load caused it (a two-suite measurement at load 35 reproduced none of the
// reported timeouts). Each shared wait helper keeps its own lead text byte for byte; only the evidence is appended.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { until as coreUntil } from "./hc-private-core.js";
import { waitUntil } from "./helpers/hc-private-core.js";
import { until as paneUntil } from "./helpers/pi-runner-pane.js";
import { waitFor } from "./helpers/wait-for.js";

// Part 3 adds the bound it named, the load scale and the reading at both ends (test/wait-bound.test.ts pins the scaling itself).
const EVIDENCE = String.raw`after (\d+) ms \(bound \d+ ms x \d+\.\d{2} = \d+ ms; 1-minute load \d+\.\d{2} on \d+ cores at the start, \d+\.\d{2} at the end\)`;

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
