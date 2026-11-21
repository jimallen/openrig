// workspaces-h896: real-terminal rows that need the harness's stubScripts option or its load-scaled rig-up bound. Each drives the
// shipped `rig tui` through startTuiHarness (a private daemon and terminal server, a stub fixture rig staged in the harness's own
// folder):
//  f4v (ce30814f9, 6b39b2212) at 80x24 and 120x40: a seat whose launch failed, and one held short of ready, read blocked in the rig
//      table, and each seat's page shows the daemon's reason and the command that fixes it, never "needs you".
//  i2k (f6214ccf2) at 120x40: in a seat list longer than the pane (24 seats), the keyboard selection stays on a shown row and Enter
//      opens it. 80x24 is in tui-real-terminal-rows.test.ts (workspaces-9hty).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "../../daemon/test/helpers/wait-timeout.js";
import { canRunTuiHarness, FIXTURE_ROOT, RIG_UP_MS, startTuiHarness, STOP_MS, stopHarnesses, type StartTuiHarnessOptions, type TuiHarness } from "./helpers/tui-harness.js";

const HAS_PROC = existsSync("/proc/self/environ");
const SCREEN_MS = 30_000;
/** A row starts a topology (rig up, load-scaled by the harness), then waits on a few screens and stops. */
const ROW_MS = (RIG_UP_MS + 30_000 + 8 * SCREEN_MS + STOP_MS) * MAX_LOAD_SCALE;
const BLOCKED: StartTuiHarnessOptions = {
  cols: 0, rows: 0, topology: "topo-tui-blocked", stubScripts: { "dev.refused": "launch-exit", "dev.held": "launch-hold" },
};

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

/** The content pane's part of each screen line: what follows the Explorer's divider (the Explorer's own text is left of it). */
const content = (screen: string): string[] => screen.split("\n").map((line) => (line.includes("┃") ? line.slice(line.indexOf("┃") + 1) : ""));
/** The content pane as one line of words, so a reason wrapped at a narrow width reads whole. */
const prose = (screen: string): string => content(screen).join(" ").replace(/\s+/g, " ");

describe.skipIf(!canRunTuiHarness() || !HAS_PROC)("TUI rows in a real terminal that stage a launch or a long rig (workspaces-h896)", () => {
  const started: TuiHarness[] = [];
  afterEach(async () => { await stopHarnesses(started.splice(0)); }, (STOP_MS + 5_000) * MAX_LOAD_SCALE);
  const start = async (opts: StartTuiHarnessOptions): Promise<TuiHarness> => {
    const h = await startTuiHarness(opts);
    started.push(h);
    return h;
  };

  for (const [cols, rows] of [[80, 24], [120, 40]] as const) {
    it(`f4v ${cols}x${rows}: a failed and a held launch read blocked, and each seat's page names the daemon's reason and its fix`, async () => {
      const h = await start({ ...BLOCKED, cols, rows });
      // What startTuiHarness staged in its scaffold (verify-sec2, h896 review: staging is internal to it, so it is read here): the
      // fixture's spec, culture file and agent, copied whole, and each scripted seat's script in that seat's own cwd, no other.
      const copy = join(h.scaffoldRoot, "seats", "fixture");
      for (const rel of ["topo-tui-blocked.yaml", "culture.md", join("agents", "worker", "agent.yaml")]) {
        expect(readFileSync(join(copy, rel), "utf8"), `the staged ${rel}`).toBe(readFileSync(join(FIXTURE_ROOT, rel), "utf8"));
      }
      const scriptIn = (cwd: string): string => join(copy, cwd, ".openrig", "stub", "script.json");
      for (const [cwd, script] of [["refused", "launch-exit"], ["held", "launch-hold"]] as const) {
        expect(readFileSync(scriptIn(cwd), "utf8"), `${cwd}'s script`).toBe(readFileSync(join(FIXTURE_ROOT, "scripts", `${script}.json`), "utf8"));
      }
      expect(existsSync(scriptIn("fine")), "the unscripted seat has no script").toBe(false);
      expect(existsSync(join(copy, "fine")), "positive control: the unscripted seat's cwd was staged").toBe(true);
      await h.waitForScreen(/tui-(blocked|…)/, SCREEN_MS, "the rig in the Explorer");
      command(h, "rig tui-blocked");
      const table = await h.waitForScreen(/✕ refused\b/, SCREEN_MS, "the rig's seat table");
      const row = (seat: string): string => content(table).find((l) => new RegExp(`[·✕◐] ${seat}\\b`).test(l)) ?? "";
      expect(row("fine"), `control: a seat with no script comes up as usual\n${table}`).toMatch(/· fine\b.*\bidle\b/);
      for (const seat of ["refused", "held"]) {
        expect(row(seat), `${seat} reads blocked in the table\n${table}`).toMatch(new RegExp(`✕ ${seat}\\b.*\\bblocked\\b`));
        expect(row(seat), `${seat} never reads "needs you"`).not.toMatch(/needs you/);
      }

      command(h, "agent dev.refused");
      const refused = await h.waitForScreen(/agent dev\.refused/, SCREEN_MS, "the refused seat's page");
      expect(content(refused).find((l) => /agent dev\.refused/.test(l)), "its header says blocked").toMatch(/✕ blocked/);
      expect(prose(refused), "the daemon's reason").toContain("stub launch failed: the runner exited (code 1)");
      expect(prose(refused), "what the runner said").toContain("[stub-runner] ERROR no seat login");
      expect(prose(refused), "the command that fixes it").toContain("rig seat launch 'dev.refused@tui-blocked' --fresh");

      command(h, "agent dev.held");
      const held = await h.waitForScreen(/agent dev\.held/, SCREEN_MS, "the held seat's page");
      expect(content(held).find((l) => /agent dev\.held/.test(l)), "its header says blocked").toMatch(/✕ blocked/);
      expect(prose(held), "the daemon's reason").toContain("timed out waiting for the runner to report ready");
      expect(prose(held), "the command that fixes it").toContain("rig seat continue 'dev-held@tui-blocked'");
    }, ROW_MS);
  }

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
    expect(content(table).some((l) => /scroll ↑/.test(l)), `positive control: the list is longer than the pane at 120x40\n${table}`).toBe(true);
    h.keys("right");
    let screen = await settled(h, "focus on the content pane");
    // At 120 columns a seat row holds two selection stops (the row and its "term ▸" link), so Down runs until the selection
    // stops moving (the content pane no longer changes), bounded at four presses a seat; every press is checked on the way.
    let presses = 0;
    for (let unchanged = 0; unchanged < 2 && presses < seats * 4; presses++) {
      h.keys("down");
      const next = await settled(h, `Down #${presses + 1}`);
      // The content pane only: the header's "last <time>" moves on its own.
      unchanged = content(next).join("\n") === content(screen).join("\n") ? unchanged + 1 : 0;
      screen = next;
      const marked = content(screen).filter((l) => l.includes("›"));
      expect(marked.length, `Down #${presses + 1}: exactly one marker in the content pane\n${screen}`).toBe(1);
      expect(marked[0], `Down #${presses + 1}: the marker is never in the scroll line\n${screen}`).not.toMatch(/scroll ↑/);
    }
    expect(presses, "the selection came to rest before the bound").toBeLessThan(seats * 4);
    const seat = /· (w\d\d)\b/.exec(content(screen).find((l) => l.includes("›")) ?? "")?.[1];
    expect(seat, `after Down x${presses} the marker rests on the last seat\n${screen}`).toBe(`w${seats}`);
    h.keys("enter");
    const opened = await h.waitForScreen(new RegExp(`agent crew\\.${seat}\\b`), SCREEN_MS, `the seat ${seat} opened`);
    expect(opened).toMatch(new RegExp(`\\b${seat}\\b`));
  }, ROW_MS);
});
