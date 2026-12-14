// workspaces-9hty: real-terminal i2k row (split from tui-real-terminal-rows.test.ts so the 12-seat crowd fixture runs in parallel
// with 2d1 and eay under vitest workers). Drives the shipped `rig tui` through startTuiHarness (a private daemon, a private terminal
// server, a stub fixture rig):
//  i2k (f6214ccf2): in a seat list longer than the screen, the keyboard selection stays on a shown row and Enter opens that row.
import { afterEach, describe, expect, it } from "vitest";
import { canRunTuiHarness, startTuiHarness, stopHarnesses, type TuiHarness } from "./helpers/tui-harness.js";
import { command, content, HAS_PROC, ROWS_ROW_MS, SCREEN_MS, settled, STOP_AFTER_EACH_MS } from "./helpers/tui-real-terminal-helpers.js";

/** The i2k crowd: 12 seats overflow the pane at 80x24. 120x40 needs 24, whose launch (one at a time, about 4.5 s each) would use
 *  most of the harness's fixed 120 s rig-up bound; that size comes with a load-scaled bound in workspaces-h896. */
const CROWD = { topology: "topo-tui-crowd", rig: "tui-crowd", seats: 12, cols: 80, rows: 24 } as const;

describe.skipIf(!canRunTuiHarness() || !HAS_PROC)("TUI rows in a real terminal through the harness (workspaces-9hty, i2k 80x24)", () => {
  const started: TuiHarness[] = [];
  afterEach(async () => { await stopHarnesses(started.splice(0)); }, STOP_AFTER_EACH_MS);
  const start = async (cols: number, rows: number, topology: string): Promise<TuiHarness> => {
    const h = await startTuiHarness({ cols, rows, topology });
    started.push(h);
    return h;
  };

  it(`i2k ${String(CROWD.cols)}x${String(CROWD.rows)}: past the last seat the selection stays on a shown seat row, never in the scroll line, and Enter opens it`, async () => {
    const h = await start(CROWD.cols, CROWD.rows, CROWD.topology);
    await h.waitForScreen(new RegExp(`▦ ${CROWD.rig}`), SCREEN_MS, "the rig in the Explorer");
    command(h, `rig ${CROWD.rig}`);
    const table = await h.waitForScreen(/· w01\b/, SCREEN_MS, "the rig's seat table");
    expect(content(table).some((l) => l.includes('scroll ↑')), `positive control: the list is longer than the pane at ${String(CROWD.cols)}x${String(CROWD.rows)}\n${table}`).toBe(true);
    h.keys("right");
    let screen = await settled(h, "focus on the content pane");
    for (let n = 1; n <= CROWD.seats + 6; n++) {
      h.keys("down");
      screen = await settled(h, `Down #${String(n)}`);
      const marked = content(screen).filter((l) => l.includes("›"));
      expect(marked.length, `Down #${String(n)}: exactly one marker in the content pane\n${screen}`).toBe(1);
      expect(marked[0], `Down #${String(n)}: the marker is never in the scroll line\n${screen}`).not.toMatch(/scroll ↑/);
    }
    const last = `w${String(CROWD.seats).padStart(2, "0")}`;
    const seat = /· (w\d\d)\b/.exec(content(screen).find((l) => l.includes("›")) ?? "")?.[1];
    expect(seat, `after Down x${String(CROWD.seats + 6)} the marker is on a seat row\n${screen}`).toBe(last);
    h.keys("enter");
    const opened = await h.waitForScreen(new RegExp(`\\bcrew\\.${last}\\b|→ ${last}\\b|agent ${last}\\b`), SCREEN_MS, `the seat ${last} opened`);
    expect(opened).toMatch(new RegExp(`\\b${last}\\b`));
  }, ROWS_ROW_MS);
});
