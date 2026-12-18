// workspaces-h896: real-terminal rows that need the harness's stubScripts option. Each drives the shipped `rig tui` through
// startTuiHarness (a private daemon and terminal server, a stub fixture rig staged in the harness's own folder):
//  f4v (ce30814f9, 6b39b2212) at 80x24 and 120x40: a seat whose launch failed, and one held short of ready, read blocked in the rig
//      table, and each seat's page shows the daemon's reason and the command that fixes it, never "needs you".
//  i2k (f6214ccf2) at 120x40 is split into tui-real-terminal-blocked-i2k.test.ts so it runs in parallel under vitest workers.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canRunTuiHarness, FIXTURE_ROOT, startTuiHarness, stopHarnesses, type StartTuiHarnessOptions, type TuiHarness } from "./helpers/tui-harness.js";
import { BLOCKED_ROW_MS, command, content, HAS_PROC, prose, SCREEN_MS, STOP_AFTER_EACH_MS } from "./helpers/tui-real-terminal-helpers.js";

const REFUSED_PAGE = /┃[^\n]*agent dev\.refused[^\n]*✕ blocked/;
const HELD_PAGE = /┃[^\n]*agent dev\.held[^\n]*✕ blocked/;
const REFUSED_TERMINAL_ENDED_PAGE = /┃[^\n]*agent dev\.refused[^\n]*✕ blocked[\s\S]*The seat's terminal has[\s\S]*?ended/;
const refusedSeatPage = async (h: Pick<TuiHarness, "waitForScreen">): Promise<string> => {
  return h.waitForScreen(REFUSED_TERMINAL_ENDED_PAGE, SCREEN_MS, "the refused seat's terminal-ended page");
};

it("waits for the daemon terminal-ended explanation after an initial blocked page", async () => {
  const first = "┃ agent dev.refused ✕ blocked\nAfter resolving it, run: rig seat continue";
  const ended = "┃ agent dev.refused ✕ blocked\nThe seat's terminal has ended, so it cannot be continued";
  let release!: () => void;
  const delay: Promise<void> = new Promise((resolve) => { release = resolve; });
  const screen = { waitForScreen: async (match: RegExp): Promise<string> => {
    if (match.test(first)) return first;
    await delay;
    return ended;
  } };
  const result = refusedSeatPage(screen);
  release();
  expect(await result).toContain("The seat's terminal has ended, so it cannot be continued");
});

const BLOCKED: StartTuiHarnessOptions = {
  cols: 0, rows: 0, topology: "topo-tui-blocked", stubScripts: { "dev.refused": "launch-exit", "dev.held": "launch-hold" },
};

describe.skipIf(!canRunTuiHarness() || !HAS_PROC)("TUI rows in a real terminal that stage a launch or a long rig (workspaces-h896)", () => {
  const started: TuiHarness[] = [];
  afterEach(async () => { await stopHarnesses(started.splice(0)); }, STOP_AFTER_EACH_MS);
  const start = async (opts: StartTuiHarnessOptions): Promise<TuiHarness> => {
    const h = await startTuiHarness(opts);
    started.push(h);
    return h;
  };

  it("does not mistake typed commands for seat pages", async () => {
    const h = await start({ ...BLOCKED, cols: 80, rows: 24 });
    await h.waitForScreen(/tui-(blocked|…)/, SCREEN_MS, "the rig in the Explorer");
    command(h, "rig tui-blocked");
    await h.waitForScreen(/✕ refused\b/, SCREEN_MS, "the rig's seat table");
    for (const c of "agent dev.refused") h.keys(c === " " ? "space" : c);
    const commandBar = await h.waitForScreen(/agent dev\.refused/, SCREEN_MS, "the typed command");
    expect(REFUSED_PAGE.test(commandBar), "the command bar is not a seat page").toBe(false);
    h.keys("enter");
    const screen = await h.waitForScreen(REFUSED_PAGE, SCREEN_MS, "the refused seat's page");
    expect(content(screen).find((line) => line.includes("agent dev.refused")), "the page header, not the command bar").toMatch(/✕ blocked/);
    for (const c of "agent dev.held") h.keys(c === " " ? "space" : c);
    const heldCommand = await h.waitForScreen(/agent dev\.held/, SCREEN_MS, "the typed held-seat command");
    expect(HELD_PAGE.test(heldCommand), "the command bar is not the held seat page").toBe(false);
    h.keys("enter");
    const heldScreen = await h.waitForScreen(HELD_PAGE, SCREEN_MS, "the held seat's page");
    expect(content(heldScreen).find((line) => line.includes("agent dev.held")), "the held page header").toMatch(/✕ blocked/);
  }, BLOCKED_ROW_MS);

  for (const [cols, rows] of [[80, 24], [120, 40]] as const) {
    it(`f4v ${String(cols)}x${String(rows)}: a failed and a held launch read blocked, and each seat's page names the daemon's reason and its fix`, async () => {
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
      const refused = await refusedSeatPage(h);
      expect(content(refused).find((l) => l.includes('agent dev.refused')), "its header says blocked").toMatch(/✕ blocked/);
      expect(prose(refused), "the daemon's reason").toContain("stub launch failed: the runner exited (code 1)");
      expect(prose(refused), "the bounded failure classification").toContain("[check=runner_exited]");
      expect(prose(refused), "the classified failure cause code").toContain("[cause=login_missing]");
      expect(prose(refused), "the fixed login guidance").toContain("No seat login is configured. Sign the seat in, then launch fresh.");
      expect(prose(refused), "the pane-tail storage status").toContain("pane tail not stored");
      expect(prose(refused), "the ended-terminal explanation").toContain("The seat's terminal has ended, so it cannot be continued");
      expect(prose(refused), "the command that fixes it").toContain("rig seat launch 'dev.refused@tui-blocked' --fresh");
      expect(prose(refused), "where to run the fix").toContain("fix: run the rig command named above in a shell");
      expect(prose(refused), "the displayed cause excludes raw runner text").not.toContain("[stub-runner] ERROR no seat login");

      command(h, "agent dev.held");
      const held = await h.waitForScreen(HELD_PAGE, SCREEN_MS, "the held seat's page");
      expect(content(held).find((l) => l.includes('agent dev.held')), "its header says blocked").toMatch(/✕ blocked/);
      expect(prose(held), "the daemon's reason").toContain("timed out waiting for the runner to report ready");
      expect(prose(held), "the command that fixes it").toContain("rig seat continue 'dev-held@tui-blocked'");
    }, BLOCKED_ROW_MS);
  }
});
