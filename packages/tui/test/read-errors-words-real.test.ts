// workspaces-nrxj, through the real `rig tui` (startTuiHarness, a private instance) at 80x24: with the daemon stopped, a view's
// status line names its failed reads words first ("health-findings: connection refused · GET /api/health…"), so the words fit
// in 80 columns, and no screen says "fetch failed". verify-screen's live re-check of yl3 found the route crowding out the words.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "../../daemon/test/helpers/wait-timeout.js";
import { canRunTuiHarness, startTuiHarness, STOP_MS, type TuiHarness } from "./helpers/tui-harness.js";

const SCREEN_MS = 30_000;
const ROW_MS = (120_000 + 6 * SCREEN_MS + STOP_MS) * MAX_LOAD_SCALE;
// the status line: "<seat> <view>  ⚠ N read(s) failed: [<source>: ]<words> · <METHOD> /<route>…"
const WORDS_FIRST = /read\(s\) failed: (?:[a-z][a-z -]*(?:\([^)]*\))?: )?(connection refused|timed out|no answer|hostname not found) · (GET|POST) \//;

function command(h: TuiHarness, text: string): void {
  for (const c of text) h.keys(c === " " ? "space" : c);
  h.keys("enter");
}

/** The status line (the screen's last line) once it reports failed reads for `view`. */
async function statusLine(h: TuiHarness, view: string): Promise<{ line: string; screen: string }> {
  const bound = waitBound(SCREEN_MS);
  for (;;) {
    const screen = h.screen();
    const line = screen.trimEnd().split("\n").at(-1) ?? "";
    if (line.includes(` ${view} `) && line.includes("read(s) failed:")) return { line, screen };
    if (bound.expired()) throw waitTimedOut(`nrxj: the ${view} status line never named a failed read`, bound, screen);
    await new Promise((r) => setTimeout(r, 500));
  }
}

describe.skipIf(!canRunTuiHarness())("read errors lead with their words at 80 columns (workspaces-nrxj)", () => {
  let h: TuiHarness;
  let stopHarness: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    h = await startTuiHarness({ cols: 80, rows: 24, topology: "topo-stub-baton" });
    stopHarness = () => h.stop();
    await h.waitForScreen(/▦ scn-baton/, SCREEN_MS, "the fixture rig in the Explorer");
    await h.daemon.sigterm();
  }, ROW_MS);
  afterAll(async () => { await stopHarness?.(); }, ROW_MS);

  for (const view of ["system", "terminals", "usage"]) {
    it(`${view}: the status line leads with the words, and nothing says "fetch failed"`, async () => {
      command(h, view);
      const { line, screen } = await statusLine(h, view);
      expect(line, screen).toMatch(WORDS_FIRST);
      expect(screen).not.toContain("fetch failed");
    }, ROW_MS);
  }
});
