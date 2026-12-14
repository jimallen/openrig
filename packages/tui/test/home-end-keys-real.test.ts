// workspaces-n7b, through the real `rig tui` (startTuiHarness, a private instance), at 80x24 and 120x40: verify-screen2's
// steps. The seat detail scrolls; End shows its last lines and Home its first, as the `bottom` and `top` commands do (before the
// fix both keys left the screen byte-identical).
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

/** The content pane's scroll range [first, last, total] once two reads 300 ms apart agree. */
async function range(h: TuiHarness, what: string): Promise<[number, number, number]> {
  const bound = waitBound(10_000);
  const read = (screen: string) => (/scroll ↑\/↓ · (\d+)-(\d+) of (\d+)/.exec(screen))?.slice(1, 4).join(" ") ?? "(no scroll line)";
  let last = read(h.screen());
  for (;;) {
    await new Promise((r) => setTimeout(r, 300));
    const now = read(h.screen());
    if (now === last && now !== "(no scroll line)") return now.split(" ").map(Number) as [number, number, number];
    if (bound.expired()) throw waitTimedOut(`n7b: the scroll line never settled (${what})`, bound, now);
    last = now;
  }
}

describe.skipIf(!canRunTuiHarness())("Home and End in a real terminal (workspaces-n7b)", () => {
  const started: TuiHarness[] = [];
  afterEach(async () => { await stopHarnesses(started.splice(0)); }, (STOP_MS + 5_000) * MAX_LOAD_SCALE);

  for (const { cols, rows } of SIZES) {
    it(`${String(cols)}x${String(rows)}: End shows the seat detail's last lines, Home its first`, async () => {
      const h = await startTuiHarness({ cols, rows, topology: "topo-stub-baton" });
      started.push(h);
      await h.waitForScreen(/▦ scn-baton/, SCREEN_MS, "the fixture rig in the Explorer");
      command(h, "rig scn-baton");
      await h.waitForScreen(/\[ TABLE \]/, SCREEN_MS, "the rig view");
      command(h, "agent dev.worker");
      await h.waitForScreen(/agent dev\.worker/, SCREEN_MS, "the seat detail");
      const [first, , total] = await range(h, "the detail opened");
      expect(first, "positive control: the detail opens at its top").toBe(1);
      h.keys("end");
      const [, endLast, endTotal] = await range(h, "after End");
      expect(endLast, `End reaches the last line (of ${String(total)})`).toBe(endTotal);
      h.keys("home");
      const [homeFirst] = await range(h, "after Home");
      expect(homeFirst, "Home returns to the first line").toBe(1);
    }, ROW_MS);
  }
});
