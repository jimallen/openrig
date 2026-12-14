// workspaces-9hty: real-terminal 2d1 rows through the harness (i2k 80x24 and eay are split into tui-real-terminal-rows-i2k.test.ts
// and tui-real-terminal-rows-eay.test.ts so they run in parallel under vitest workers). Each drives the shipped `rig tui` through
// startTuiHarness (a private daemon, a private terminal server, a stub fixture rig) at 80x24 and 120x40:
//  2d1 (4908266a7): a daemon that stops answering mid-session is named in the header, and the Explorer keeps its last tree.
// f4v (a blocked launch) needs a harness option to stage a failed launch and is its own unit (workspaces-h896).
import { afterEach, describe, expect, it } from "vitest";
import { canRunTuiHarness, startTuiHarness, stopHarnesses, type TuiHarness } from "./helpers/tui-harness.js";
import { command, HAS_PROC, ROWS_ROW_MS, SCREEN_MS, settled, SIZES, STOP_AFTER_EACH_MS } from "./helpers/tui-real-terminal-helpers.js";

describe.skipIf(!canRunTuiHarness() || !HAS_PROC)("TUI rows in a real terminal through the harness (workspaces-9hty)", () => {
  const started: TuiHarness[] = [];
  afterEach(async () => { await stopHarnesses(started.splice(0)); }, STOP_AFTER_EACH_MS);
  const start = async (cols: number, rows: number, topology: string): Promise<TuiHarness> => {
    const h = await startTuiHarness({ cols, rows, topology });
    started.push(h);
    return h;
  };

  for (const size of SIZES) {
    const at = `${String(size.cols)}x${String(size.rows)}`;

    it(`2d1 ${at}: a daemon that stops answering mid-session is named, and the Explorer keeps its rig`, async () => {
      const h = await start(size.cols, size.rows, "topo-stub-baton");
      await h.waitForScreen(/▦ scn-baton/, SCREEN_MS, "the rig in the Explorer");
      command(h, "rig scn-baton");
      await h.waitForScreen(/· worker\b/, SCREEN_MS, "the rig's seat table");
      await h.daemon.sigterm();
      const named = await h.waitForScreen(/Daemon not answering at /, SCREEN_MS, "the stopped daemon named in the header");
      const header = named.split("\n")[0] ?? "";
      expect(header, "the header names the daemon by its address").toContain(`Daemon not answering at ${h.daemon.baseUrl}`);
      if (size.cols >= 120) expect(header, "with room, since when and the way to recovery").toMatch(/since \d{4}-\d\d-\d\d \d\d:\d\d:\d\d.* · S recovery/);
      command(h, "refresh");
      command(h, "rig scn-baton");
      const after = await settled(h, "a refresh and an open after the daemon stopped");
      expect(after, "the Explorer keeps its last tree").toMatch(/▦ scn-baton/);
      expect(after, "the host is not renamed").not.toMatch(/⊕ local\b/);
      expect(after, "no internal wording").not.toContain("honest-empty");
      expect(after.split("\n")[0], "still named").toContain("Daemon not answering at ");
    }, ROWS_ROW_MS);
  }
});
