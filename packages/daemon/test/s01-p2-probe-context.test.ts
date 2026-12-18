import { describe, expect, it } from "vitest";
import { systemClock } from "../src/adapters/system-clock.js";
import { probeSessionActivity } from "../src/domain/session-transport.js";
import type { SessionProbe, TmuxAdapter } from "../src/adapters/tmux.js";
import type { ObservationInput } from "../src/domain/capture-observer.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { stubOf } from "./helpers/tmux-stub.js";

// Leaf-only regression: no test-app, startup, DB, terminal or provider effects.
describe("P2 probe capture uses its entry context", () => {
  for (const mutation of ["target", "adapter", "all"] as const) {
    it.each([true, false])(`${mutation} changes during the session probe (observer=%s)`, async (enabled) => {
      const calls: unknown[][] = [];
      const observations: ObservationInput[] = [];
      const successor: ObservationInput[] = [];
      let release!: (value: SessionProbe) => void;
      const originalAdapter = stubOf<TmuxAdapter>({
        // The probe asks the classified probe (hc cutover N4), not hasSession.
        probeSession: (name: string) => {
          calls.push(["probeSession", name]);
          return new Promise<SessionProbe>((resolve) => { release = resolve; });
        },
        capturePaneContent: (name: string, lines?: number) => {
          calls.push(["originalCapture", name, lines]);
          return Promise.resolve(`bytes from ${name}\n❯ `);
        },
      });
      const input: Parameters<typeof probeSessionActivity>[0] = {
        sessionName: "original@rig", runtime: "codex", attachmentType: "tmux", now: new Date(0),
        tmuxAdapter: originalAdapter, host: fixedHostEnvironment(), clock: systemClock,
        captureObserver: enabled ? { record: (r) => { observations.push(r); } } : undefined,
        binding: { nodeId: mintNodeId("n-original"), occupant: "o-original", pane: "%7" },
      };
      const pending = probeSessionActivity(input);
      if (mutation !== "adapter") input.sessionName = "successor@rig";
      if (mutation !== "target") input.tmuxAdapter = stubOf<TmuxAdapter>({
        capturePaneContent: (name: string, lines?: number) => {
          calls.push(["successorCapture", name, lines]);
          return Promise.resolve("successor adapter bytes\n❯ ");
        },
      });
      if (mutation === "all") {
        input.runtime = "terminal"; input.attachmentType = "external_cli"; input.now = new Date(9999);
        input.binding = { nodeId: mintNodeId("n-new"), occupant: "o-new", pane: "%99" };
        input.captureObserver = { record: (r) => { successor.push(r); } };
      }
      release({ state: "present" });
      const value = await pending;
      expect(calls).toEqual([["probeSession", "original@rig"], ["originalCapture", "original@rig", 20]]);
      expect(value).toMatchObject({ sampledAt: new Date(0).toISOString(), reason: "idle_prompt" });
      expect(successor).toHaveLength(0);
      expect(observations).toHaveLength(enabled ? 1 : 0);
      if (enabled) expect(observations[0]).toMatchObject({
        binding: { sessionName: "original@rig", nodeId: "n-original", occupant: "o-original", pane: "%7" },
        runtime: "codex", pre: { content: "bytes from original@rig\n❯ " },
      });
    });
  }
});
