import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { STARTUP_CEILING_MS } from "../../cli/src/daemon-startup-budgets.js";
import { prepareHermeticEnv, type HermeticScaffold } from "./helpers/hermetic-env.js";
import { scenarioDaemonStartTimeoutMs, spawnScenarioDaemon } from "./helpers/scenario-daemon.js";

// workspaces-5u0se: on a starved host the helper killed `rig daemon start` at runRig's 30 s default, while the CLI itself waits up
// to its own startup ceiling; the kill read as "failed to start (exit 1)" with no output.
describe("the scenario daemon start is bounded by the CLI's own startup ceiling", () => {
  let scaffold: HermeticScaffold | undefined;
  afterEach(() => { scaffold?.cleanup(); scaffold = undefined; });

  it("defaults to the CLI's startup ceiling and keeps a caller's explicit bound", () => {
    expect(scenarioDaemonStartTimeoutMs(undefined)).toBe(STARTUP_CEILING_MS);
    expect(scenarioDaemonStartTimeoutMs(1_000)).toBe(1_000);
  });

  it("does not kill a start that outlasts runRig's 30 s default when no bound is given", async () => {
    scaffold = prepareHermeticEnv({ baseEnv: { HOME: process.env["HOME"], PATH: process.env["PATH"] } });
    scaffold.env["HC_SOCKET"] = join(scaffold.root, "unused-hc.sock");
    const rigBin = join(scaffold.root, "slow-rig.cjs");
    // A start that takes 31 s and then succeeds without leaving a daemon: the helper must wait for it, then refuse it as unidentifiable.
    writeFileSync(rigBin, "setTimeout(() => { process.exit(0); }, 31_000);");
    const failure = await spawnScenarioDaemon(scaffold, { rigBin }).then(() => null, (error: unknown) => error as Error);
    expect(failure?.message).toMatch(/cannot be identified/);
    expect(failure?.message).not.toMatch(/timedOut true/);
  }, 90_000);
});
