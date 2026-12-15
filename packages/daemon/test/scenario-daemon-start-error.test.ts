import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { prepareHermeticEnv, type HermeticScaffold } from "./helpers/hermetic-env.js";
import { spawnScenarioDaemon } from "./helpers/scenario-daemon.js";

describe("scenario daemon startup failure evidence", () => {
  let scaffold: HermeticScaffold | undefined;
  afterEach(() => { scaffold?.cleanup(); scaffold = undefined; });

  it.each([
    ["a failed command", "process.exit(23);", 10_000, "exit 23, timedOut false"],
    ["a timed out command", "setTimeout(() => {}, 30_000);", 1_000, "exit 1, timedOut true"],
  ])("reports whether %s timed out", async (_label, script, timeoutMs, expected) => {
    scaffold = prepareHermeticEnv({ baseEnv: { HOME: process.env["HOME"], PATH: process.env["PATH"] } });
    scaffold.env["HC_SOCKET"] = join(scaffold.root, "unused-hc.sock");
    const rigBin = join(scaffold.root, "fake-rig.cjs");
    writeFileSync(rigBin, script);
    await expect(spawnScenarioDaemon(scaffold, { rigBin, timeoutMs })).rejects.toThrow(expected);
  });
});
