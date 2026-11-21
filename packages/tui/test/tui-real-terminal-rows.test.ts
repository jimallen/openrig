// workspaces-9hty: the real-terminal rows that three TUI fixes deferred to workspaces-caj (the safe real-TUI harness). Each drives
// the shipped `rig tui` through startTuiHarness (a private daemon, a private terminal server, a stub fixture rig) at 80x24 and 120x40:
//  i2k (f6214ccf2): in a seat list longer than the screen, the keyboard selection stays on a shown row and Enter opens that row.
//  2d1 (4908266a7): a daemon that stops answering mid-session is named in the header, and the Explorer keeps its last tree.
//  eay (fc6509c67): a command error shows in full on the line under the command bar, even after a long breadcrumb.
// f4v (a blocked launch) needs a harness option to stage a failed launch and is its own unit (workspaces-h896).
import { existsSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "../../daemon/test/helpers/wait-timeout.js";
import { canRunTuiHarness, startTuiHarness, STOP_MS, stopHarnesses, type TuiHarness } from "./helpers/tui-harness.js";

const HAS_PROC = existsSync("/proc/self/environ");
const SIZES = [{ cols: 80, rows: 24 }, { cols: 120, rows: 40 }] as const;
/** The i2k crowd: 12 seats overflow the pane at 80x24. 120x40 needs 24, whose launch (one at a time, about 4.5 s each) would use
 *  most of the harness's fixed 120 s rig-up bound; that size comes with a load-scaled bound in workspaces-h896. */
const CROWD = { topology: "topo-tui-crowd", rig: "tui-crowd", seats: 12, cols: 80, rows: 24 } as const;
const LONG = "stub-rig-with-a-really-long-name-for-truncation-and-wrapping-checks";
/** One screen wait, and a start (the 12-seat crowd's launch is the long one: about 55 s). */
const SCREEN_MS = 30_000;
const START_MS = 120_000;
const ROW_MS = (START_MS + 6 * SCREEN_MS + STOP_MS) * MAX_LOAD_SCALE;

/** Types a command into the command bar and presses Enter (hc key names: a space is "space"). */
function command(h: TuiHarness, text: string): void {
  for (const c of text) h.keys(c === " " ? "space" : c);
  h.keys("enter");
}

/** The screen once two reads 300 ms apart agree (the TUI has drawn what the keys asked for), bounded by load. */
async function settled(h: TuiHarness, what: string): Promise<string> {
  const bound = waitBound(10_000);
  let last = h.screen();
  for (;;) {
    await new Promise((r) => setTimeout(r, 300));
    const now = h.screen();
    if (now === last) return now;
    if (bound.expired()) throw waitTimedOut(`tui rows: the screen never settled (${what})`, bound, now);
    last = now;
  }
}

/** The content pane's part of each screen line: what follows the Explorer's divider. The selection marker is › (a tab, a link or a
 *  seat row); the Explorer's own › is left of the divider. */
const content = (screen: string): string[] => screen.split("\n").map((line) => (line.includes("┃") ? line.slice(line.indexOf("┃") + 1) : ""));

describe.skipIf(!canRunTuiHarness() || !HAS_PROC)("TUI rows in a real terminal through the harness (workspaces-9hty)", () => {
  const started: TuiHarness[] = [];
  afterEach(async () => { await stopHarnesses(started.splice(0)); }, (STOP_MS + 5_000) * MAX_LOAD_SCALE);
  const start = async (cols: number, rows: number, topology: string): Promise<TuiHarness> => {
    const h = await startTuiHarness({ cols, rows, topology });
    started.push(h);
    return h;
  };

  it(`i2k ${CROWD.cols}x${CROWD.rows}: past the last seat the selection stays on a shown seat row, never in the scroll line, and Enter opens it`, async () => {
    const h = await start(CROWD.cols, CROWD.rows, CROWD.topology);
    await h.waitForScreen(new RegExp(`▦ ${CROWD.rig}`), SCREEN_MS, "the rig in the Explorer");
    command(h, `rig ${CROWD.rig}`);
    const table = await h.waitForScreen(/· w01\b/, SCREEN_MS, "the rig's seat table");
    expect(content(table).some((l) => /scroll ↑/.test(l)), `positive control: the list is longer than the pane at ${CROWD.cols}x${CROWD.rows}\n${table}`).toBe(true);
    h.keys("right");
    let screen = await settled(h, "focus on the content pane");
    for (let n = 1; n <= CROWD.seats + 6; n++) {
      h.keys("down");
      screen = await settled(h, `Down #${n}`);
      const marked = content(screen).filter((l) => l.includes("›"));
      expect(marked.length, `Down #${n}: exactly one marker in the content pane\n${screen}`).toBe(1);
      expect(marked[0], `Down #${n}: the marker is never in the scroll line\n${screen}`).not.toMatch(/scroll ↑/);
    }
    const seat = /· (w\d\d)\b/.exec(content(screen).find((l) => l.includes("›")) ?? "")?.[1];
    expect(seat, `after Down x${CROWD.seats + 6} the marker is on a seat row\n${screen}`).toBe(`w${String(CROWD.seats).padStart(2, "0")}`);
    h.keys("enter");
    const opened = await h.waitForScreen(new RegExp(`\\bcrew\\.${seat}\\b|→ ${seat}\\b|agent ${seat}\\b`), SCREEN_MS, `the seat ${seat} opened`);
    expect(opened).toMatch(new RegExp(`\\b${seat}\\b`));
  }, ROW_MS);

  for (const size of SIZES) {
    const at = `${size.cols}x${size.rows}`;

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
    }, ROW_MS);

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
    }, ROW_MS);
  }
});
