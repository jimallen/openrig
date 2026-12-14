// workspaces-h896: real-terminal row that needs the harness's load-scaled rig-up bound (split from tui-real-terminal-blocked.test.ts
// so the 24-seat crowd fixture runs in parallel with f4v under vitest workers). Drives the shipped `rig tui` through startTuiHarness
// (a private daemon and terminal server, a stub fixture rig staged in the harness's own folder):
//  i2k (f6214ccf2) at 120x40: in a seat list longer than the pane (24 seats), the keyboard selection stays on a shown row and Enter
//      opens it. 80x24 is in tui-real-terminal-rows-i2k.test.ts (workspaces-9hty).
import { afterEach, describe, expect, it } from "vitest";
import { canRunTuiHarness, startTuiHarness, stopHarnesses, type StartTuiHarnessOptions, type TuiHarness } from "./helpers/tui-harness.js";
import { BLOCKED_ROW_MS, command, content, HAS_PROC, SCREEN_MS, settled, STOP_AFTER_EACH_MS } from "./helpers/tui-real-terminal-helpers.js";

describe.skipIf(!canRunTuiHarness() || !HAS_PROC)("TUI rows in a real terminal that stage a long rig (workspaces-h896, i2k 120x40)", () => {
  const started: TuiHarness[] = [];
  afterEach(async () => { await stopHarnesses(started.splice(0)); }, STOP_AFTER_EACH_MS);
  const start = async (opts: StartTuiHarnessOptions): Promise<TuiHarness> => {
    const h = await startTuiHarness(opts);
    started.push(h);
    return h;
  };

  it("i2k 120x40: past the last seat the selection stays on a shown seat row, never in the scroll line, and Enter opens it", async ({ annotate }) => {
    const seats = 24;
    const h = await start({ cols: 120, rows: 40, topology: "topo-tui-crowd-wide" });
    // Which way the 24-seat start was judged (verify-sec2): from rig up's answer, or from the daemon after the CLI stopped waiting.
    await annotate(`rig up judged by: ${h.rigUpJudgedBy}`, "rig-up");
    console.info(`i2k 120x40: rig up judged by: ${h.rigUpJudgedBy}`);
    expect(["cli", "daemon-poll"], "a topology start is judged one of the two ways").toContain(h.rigUpJudgedBy);
    await h.waitForScreen(/▦ tui-crowd-wide/, SCREEN_MS, "the rig in the Explorer");
    command(h, "rig tui-crowd-wide");
    const table = await h.waitForScreen(/· w01\b/, SCREEN_MS, "the rig's seat table");
    expect(content(table).some((l) => l.includes('scroll ↑')), `positive control: the list is longer than the pane at 120x40\n${table}`).toBe(true);
    h.keys("right");
    let screen = await settled(h, "focus on the content pane");
    // At 120 columns a seat row holds two selection stops (the row and its "term ▸" link), so Down runs until the selection
    // stops moving (the content pane no longer changes), bounded at four presses a seat; every press is checked on the way.
    let presses = 0;
    for (let unchanged = 0; unchanged < 2 && presses < seats * 4; presses++) {
      h.keys("down");
      const next = await settled(h, `Down #${String(presses + 1)}`);
      // The content pane only: the header's "last <time>" moves on its own.
      unchanged = content(next).join("\n") === content(screen).join("\n") ? unchanged + 1 : 0;
      screen = next;
      const marked = content(screen).filter((l) => l.includes("›"));
      expect(marked.length, `Down #${String(presses + 1)}: exactly one marker in the content pane\n${screen}`).toBe(1);
      expect(marked[0], `Down #${String(presses + 1)}: the marker is never in the scroll line\n${screen}`).not.toMatch(/scroll ↑/);
    }
    expect(presses, "the selection came to rest before the bound").toBeLessThan(seats * 4);
    const last = `w${String(seats)}`;
    const seat = /· (w\d\d)\b/.exec(content(screen).find((l) => l.includes("›")) ?? "")?.[1];
    expect(seat, `after Down x${String(presses)} the marker rests on the last seat\n${screen}`).toBe(last);
    h.keys("enter");
    const opened = await h.waitForScreen(new RegExp(`agent crew\\.${last}\\b`), SCREEN_MS, `the seat ${last} opened`);
    expect(opened).toMatch(new RegExp(`\\b${last}\\b`));
  }, BLOCKED_ROW_MS);
});
