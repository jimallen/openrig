// workspaces-oi4t.21.4, in the real TUI: the startup seat detail for a seat the daemon serves with no runtime reads
// "unknown". It used to read "null". The rig list and that rig's startup read are served answers; all else is the private daemon.
import { afterEach, describe, expect, it } from "vitest";
import { canRunTuiHarness, startTuiHarness, type TuiHarness } from "./helpers/tui-harness.js";
import { waitBound } from "../../daemon/test/helpers/wait-timeout.js";

const SCREEN_MS = 20_000;
const ROW_MS = waitBound(120_000).ms;
const started: TuiHarness[] = [];
afterEach(async () => {
  for (const harness of started.splice(0)) await harness.stop();
}, ROW_MS);

const json = (body: unknown) => ({ status: 200, body: JSON.stringify(body), contentType: "application/json" });
const seat = {
  nodeId: "n1", logicalId: "dev.legacy", runtime: null, model: null, revision: "r1", hasHistory: false, intendedAction: "fresh",
  freshRequired: false, tokenState: "missing", observed: { state: "stopped", detail: "No terminal", sessionName: "dev-legacy@crew" },
};

describe.skipIf(!canRunTuiHarness())("a seat with no runtime, on the real startup screen", () => {
  for (const [cols, rows] of [[80, 24], [140, 42]] as const) {
    it(`${String(cols)}x${String(rows)}: the seat detail reads 'unknown', not 'null'`, async () => {
      const h = await startTuiHarness({
        cols, rows,
        daemonAnswers: {
          "GET /api/rigs/summary": json([{ id: "r1", name: "crew" }]),
          "GET /api/startup/r1": json({ rigId: "r1", rigName: "crew", seats: [seat] }),
        },
      });
      started.push(h);
      await h.waitForScreen(/crew/, SCREEN_MS, "the served rig");
      h.keys("shift+s");
      await h.waitForScreen(/Choose seats in selected rig/, SCREEN_MS, "the startup rig list");
      h.keys("enter");
      const screen = await h.waitForScreen(/dev\.legacy · .* · model configured default/, SCREEN_MS, "the seat detail");
      expect(screen).toContain("dev.legacy · unknown · model configured default");
      expect(screen).not.toContain("null");
    }, ROW_MS);
  }
});
