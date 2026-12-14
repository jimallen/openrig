// workspaces-eo3, through the real `rig tui` (startTuiHarness, a private instance), at 80x24 and 120x40: verify-screen2's steps.
// With the content pane focused, the selection marker walks the rig view's tab row; it sits at each tab's letter and never takes
// the active tab's bracket ("[ TABLE ›  RECENT" before the fix).
import { afterEach, describe, expect, it } from "vitest";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "../../daemon/test/helpers/wait-timeout.js";
import { canRunTuiHarness, startTuiHarness, STOP_MS, stopHarnesses, type TuiHarness } from "./helpers/tui-harness.js";

const SIZES = [{ cols: 80, rows: 24 }, { cols: 120, rows: 40 }] as const;
const SCREEN_MS = 30_000;
const START_MS = 120_000;
const ROW_MS = (START_MS + 5 * SCREEN_MS + STOP_MS) * MAX_LOAD_SCALE;

function command(h: TuiHarness, text: string): void {
  for (const c of text) h.keys(c === " " ? "space" : c);
  h.keys("enter");
}

/** The tab row once two reads 300 ms apart agree: what follows the Explorer's divider on the line that names every tab. */
async function tabRow(h: TuiHarness, what: string): Promise<string> {
  const bound = waitBound(10_000);
  const row = (screen: string) => screen.split("\n").find((l) => /TABLE.*RECENT.*OVERVIEW/.test(l))?.split("┃")[1] ?? "(no tab row)";
  let last = row(h.screen());
  for (;;) {
    await new Promise((r) => setTimeout(r, 300));
    const now = row(h.screen());
    if (now === last) return now;
    if (bound.expired()) throw waitTimedOut(`eo3: the tab row never settled (${what})`, bound, now);
    last = now;
  }
}

describe.skipIf(!canRunTuiHarness())("the tab row's selection marker in a real terminal (workspaces-eo3)", () => {
  const started: TuiHarness[] = [];
  afterEach(async () => { await stopHarnesses(started.splice(0)); }, (STOP_MS + 5_000) * MAX_LOAD_SCALE);

  for (const { cols, rows } of SIZES) {
    it(`${String(cols)}x${String(rows)}: Right, Down, Down walk TABLE, RECENT, OVERVIEW with every bracket intact`, async () => {
      const h = await startTuiHarness({ cols, rows, topology: "topo-stub-baton" });
      started.push(h);
      await h.waitForScreen(/▦ scn-baton/, SCREEN_MS, "the fixture rig in the Explorer");
      command(h, "rig scn-baton");
      await h.waitForScreen(/\[ TABLE \]/, SCREEN_MS, "the rig view's tab row");
      h.keys("right");
      expect(await tabRow(h, "TABLE selected")).toMatch(/^ \[›TABLE \] {2}RECENT/);
      h.keys("down");
      expect(await tabRow(h, "RECENT selected")).toMatch(/^ \[ TABLE \] ›RECENT {4}OVERVIEW/);
      h.keys("down");
      expect(await tabRow(h, "OVERVIEW selected")).toMatch(/^ \[ TABLE \] {2}RECENT {3}›OVERVIEW/);
    }, ROW_MS);
  }
});
