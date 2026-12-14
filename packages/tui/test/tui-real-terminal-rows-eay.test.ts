// workspaces-9hty: real-terminal eay rows (split from tui-real-terminal-rows.test.ts so they run in parallel with i2k and 2d1 under
// vitest workers). Each drives the shipped `rig tui` through startTuiHarness (a private daemon, a private terminal server, a stub
// fixture rig) at 80x24 and 120x40:
//  eay (fc6509c67): a command error shows in full on the line under the command bar, even after a long breadcrumb.
import { afterEach, describe, expect, it } from "vitest";
import { canRunTuiHarness, startTuiHarness, stopHarnesses, type TuiHarness } from "./helpers/tui-harness.js";
import { command, HAS_PROC, ROWS_ROW_MS, SCREEN_MS, SIZES, STOP_AFTER_EACH_MS } from "./helpers/tui-real-terminal-helpers.js";

const LONG = "stub-rig-with-a-really-long-name-for-truncation-and-wrapping-checks";

describe.skipIf(!canRunTuiHarness() || !HAS_PROC)("TUI rows in a real terminal through the harness (workspaces-9hty, eay)", () => {
  const started: TuiHarness[] = [];
  afterEach(async () => { await stopHarnesses(started.splice(0)); }, STOP_AFTER_EACH_MS);
  const start = async (cols: number, rows: number, topology: string): Promise<TuiHarness> => {
    const h = await startTuiHarness({ cols, rows, topology });
    started.push(h);
    return h;
  };

  for (const size of SIZES) {
    const at = `${String(size.cols)}x${String(size.rows)}`;

    it(`eay ${at}: after a long breadcrumb a command error stands in full under the command bar`, async () => {
      const h = await start(size.cols, size.rows, "topo-tui-long-name");
      await h.waitForScreen(/▦ stub-rig/, SCREEN_MS, "the rig in the Explorer");
      command(h, `rig ${LONG}`);
      const rig = await h.waitForScreen(/· worker\b/, SCREEN_MS, "the rig's seat table");
      expect(rig.split("\n").at(-1), "positive control: the breadcrumb fills the status line").toMatch(/stub-rig-with-a-really-long-name/);
      command(h, "agent nosuch");
      const shown = await h.waitForScreen(/no such agent/, SCREEN_MS, "the command error");
      const lines = shown.split("\n");
      expect(lines[1], `the line under the command bar holds the whole error\n${shown}`).toMatch(/^✗ no such agent "nosuch"\s*$/);
    }, ROWS_ROW_MS);
  }
});
