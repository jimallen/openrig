import { describe, it, expect, vi, beforeEach } from "vitest";

// The daemon-standup OPT-IN seam at runScenarioFile: when the caller supplies no
// `daemon` spawner, the host-mode default (`defaultHostDaemon` = spawnScenarioDaemon
// with `{ rigBin }`) runs unchanged; when CI wrappers, integration checks, or unit
// tests supply an override, that override is used instead.
//
// Isolated in its own file so the scenario-daemon module-mock (below) cannot contaminate
// the other scenario-* suites.

const { spawnScenarioDaemon } = vi.hoisted(() => ({ spawnScenarioDaemon: vi.fn() }));
vi.mock("./helpers/scenario-daemon.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./helpers/scenario-daemon.js")>();
  return { ...actual, spawnScenarioDaemon };
});

import {
  defaultHostDaemon,
  resolveScenarioDaemonSpawner,
  type ScenarioDaemonSpawner,
  type RunScenarioFileOptions,
} from "./helpers/scenario-pipeline.js";
import type { HermeticScaffold } from "./helpers/hermetic-env.js";
import type { ScenarioDaemon } from "./helpers/scenario-daemon.js";
import { stubOf } from "./helpers/tmux-stub.js";

const FAKE_DAEMON = stubOf<ScenarioDaemon>({ port: 1 });
const scaffold = stubOf<HermeticScaffold>({ root: "/scratch", env: {} });

beforeEach(() => {
  spawnScenarioDaemon.mockReset();
  spawnScenarioDaemon.mockResolvedValue(FAKE_DAEMON);
});

describe("defaultHostDaemon — the unchanged host-mode standup", () => {
  it("forwards to spawnScenarioDaemon with exactly { rigBin } (byte-identical to line 195)", async () => {
    const opts: RunScenarioFileOptions = { rigBin: "/path/to/rig" };
    const daemon = await defaultHostDaemon(scaffold, opts);
    expect(spawnScenarioDaemon).toHaveBeenCalledTimes(1);
    expect(spawnScenarioDaemon).toHaveBeenCalledWith(scaffold, { rigBin: "/path/to/rig" });
    expect(daemon).toBe(FAKE_DAEMON);
  });
});

describe("resolveScenarioDaemonSpawner — the additive opt-in selection", () => {
  it("returns the host-mode default when no `daemon` override is supplied (fence)", () => {
    expect(resolveScenarioDaemonSpawner({ rigBin: "x" })).toBe(defaultHostDaemon);
  });

  it("returns the caller's override when one is supplied (opt-in spawner)", () => {
    const override: ScenarioDaemonSpawner = () => Promise.resolve(FAKE_DAEMON);
    expect(resolveScenarioDaemonSpawner({ rigBin: "x", daemon: override })).toBe(override);
  });

  it("does not invoke the host-mode spawner merely by resolving an override", () => {
    const override: ScenarioDaemonSpawner = () => Promise.resolve(FAKE_DAEMON);
    resolveScenarioDaemonSpawner({ rigBin: "x", daemon: override });
    expect(spawnScenarioDaemon).not.toHaveBeenCalled();
  });
});
