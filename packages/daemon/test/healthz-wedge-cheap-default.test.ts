import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { describe, it, expect } from "vitest";
import { attachAgentActivity } from "../src/domain/node-inventory.js";
import type { AgentActivity } from "../src/domain/agent-activity.js";
import { parseInstant } from "../src/domain/time-values.js";
import type { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import type { NodeInventoryEntry } from "../src/domain/node-inventory-types.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { probeSessionFromHasSession } from "./helpers/probe-from-has-session.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

/**
 * OPR.0.4.3 healthz-wedge amplification fix — proof that attachAgentActivity is
 * CHEAP by default (no per-node tmux capture) and only runs the expensive
 * probeSessionActivity fallback when captureFallback:true is requested
 * (?full/?refresh). The per-node tmux capture under the CLI `rig ps --nodes`
 * fan-out + the graph/nodes polls was the fleet-scale storm; cheap-default
 * removes it from the hot path while the SeatActivityService snapshot serves
 * running/idle and getLatestForNode serves hook activity.
 */

// A capture-counting tmux adapter — capturePaneContent is the expensive call.
function mkTmux(counter: { captures: number }): TmuxAdapter {
  return stubOf<TmuxAdapter>({
    probeSession: probeSessionFromHasSession, hasSession: () => Promise.resolve(true),
    getPaneCommand: () => Promise.resolve("claude"),
    capturePaneContent: () => {
      counter.captures++;
      return Promise.resolve("some pane output\n> awaiting input");
    },
  });
}

function entries(sessionName: string): NodeInventoryEntry[] {
  return [
    stubOf<NodeInventoryEntry>({
      canonicalSessionName: mintSessionName(sessionName),
      runtime: "claude-code",
      attachmentType: "tmux",
      logicalId: mintLogicalId("dev.impl"),
    }),
  ];
}

describe("OPR.0.4.3 healthz-wedge — attachAgentActivity cheap default", () => {
  it("cheap default (no captureFallback): a hook-less seat gets an honest unknown/no_runtime_hook placeholder and NO per-node tmux capture", async () => {
    const counter = { captures: 0 };
    const store = stubOf<AgentActivityStore>({ getLatestForNode: () => null }); // no runtime hook
    const out = await attachAgentActivity(entries("dev.impl@rig"), { host: fixedHostEnvironment(), clock: c1SystemClock,
      tmuxAdapter: mkTmux(counter),
      activityStore: store,
    });

    expect(counter.captures).toBe(0); // THE cure: no per-node tmux capture on the hot path
    expect(must(must(out[0]).agentActivity).state).toBe("unknown");
    expect(must(must(out[0]).agentActivity).reason).toBe("no_runtime_hook");
    expect(must(must(out[0]).agentActivity).evidenceSource).toBe("session_registry");
    expect(must(must(out[0]).agentActivity).fallback).toBe(true);
  });

  it("captureFallback:true: a hook-less seat runs the per-node tmux capture (opt-in freshness via ?full/?refresh)", async () => {
    const counter = { captures: 0 };
    const store = stubOf<AgentActivityStore>({ getLatestForNode: () => null });
    await attachAgentActivity(entries("dev.impl@rig"), { host: fixedHostEnvironment(), clock: c1SystemClock,
      tmuxAdapter: mkTmux(counter),
      activityStore: store,
      captureFallback: true,
    });
    expect(counter.captures).toBeGreaterThan(0); // full mode DOES capture
  });

  it("hook present: uses the store snapshot in BOTH modes, never captures tmux", async () => {
    const counter = { captures: 0 };
    const hook: AgentActivity = {
      state: "running",
      reason: "hook",
      evidenceSource: "runtime_hook",
      sampledAt: parseInstant("2026-07-03T00:00:00.000Z"),
      evidence: null,
    };
    const store = stubOf<AgentActivityStore>({ getLatestForNode: () => hook });

    const cheap = await attachAgentActivity(entries("s@rig"), { host: fixedHostEnvironment(), clock: c1SystemClock,
      tmuxAdapter: mkTmux(counter),
      activityStore: store,
    });
    const full = await attachAgentActivity(entries("s@rig"), { host: fixedHostEnvironment(), clock: c1SystemClock,
      tmuxAdapter: mkTmux(counter),
      activityStore: store,
      captureFallback: true,
    });

    expect(counter.captures).toBe(0);
    expect(must(cheap[0]).agentActivity).toEqual(hook);
    expect(must(full[0]).agentActivity).toEqual(hook);
  });
});
