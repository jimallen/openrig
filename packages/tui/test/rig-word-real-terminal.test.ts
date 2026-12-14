// workspaces-q6h1 (yqr2's live row), through the real `rig tui` (startTuiHarness, a private instance), at 80x24 and 120x40: a rig
// whose every seat's launch is blocked is attention_required in the daemon. The TOPOLOGY home loads no rig's seats, so its Explorer
// reads the neutral "(attention)", never "(needs you)"; the host view loads them, so the Explorer and the GRAPH read "blocked" and
// each seat shows the ✕ blocked mark. Every seat is scripted (two that exit, one held short of ready), so no seat launches.
import { afterEach, assert, describe, expect, it } from "vitest";
import { MAX_LOAD_SCALE } from "../../daemon/test/helpers/wait-timeout.js";
import { canRunTuiHarness, RIG_UP_MS, startTuiHarness, STOP_MS, stopHarnesses, type TuiHarness } from "./helpers/tui-harness.js";

const SCREEN_MS = 30_000;
const ROW_MS = (RIG_UP_MS + 30_000 + 4 * SCREEN_MS + STOP_MS) * MAX_LOAD_SCALE;
const SEATS = ["fine", "held", "refused"] as const;

function command(h: TuiHarness, text: string): void {
  for (const c of text) h.keys(c === " " ? "space" : c);
  h.keys("enter");
}

/** The Explorer's part of each screen line (left of the divider) and the content pane's (right of it). */
const explorer = (screen: string): string[] => screen.split("\n").map((l) => (l.includes("┃") ? l.slice(0, l.indexOf("┃")) : ""));
const content = (screen: string): string[] => screen.split("\n").map((l) => (l.includes("┃") ? l.slice(l.indexOf("┃") + 1) : ""));
/** The rig row's state word in the Explorer, as drawn: "attention", or clipped ("a…") where the column is too narrow for it. */
const rigWord = (screen: string): string | undefined => explorer(screen).map((l) => /▦ \S+ \(([^)]*)\)?/.exec(l)?.[1]?.trim()).find(Boolean);

describe.skipIf(!canRunTuiHarness())("a rig whose every seat's launch is blocked, in a real terminal (workspaces-q6h1)", () => {
  const started: TuiHarness[] = [];
  afterEach(async () => { await stopHarnesses(started.splice(0)); }, (STOP_MS + 5_000) * MAX_LOAD_SCALE);

  for (const [cols, rows] of [[80, 24], [120, 40]] as const) {
    it(`${String(cols)}x${String(rows)}: the TOPOLOGY home reads "attention", the host view "blocked", and every seat ✕ blocked`, async () => {
      const h = await startTuiHarness({
        cols, rows, topology: "topo-tui-blocked",
        stubScripts: { "dev.refused": "launch-exit", "dev.held": "launch-hold", "dev.fine": "launch-exit" },
      });
      started.push(h);
      const home = await h.waitForScreen(/▦ tu\S* \(/, SCREEN_MS, "the rig with its word in the Explorer");
      const homeWord = rigWord(home);
      // At 80 columns the Explorer keeps the rig's name and clips its word to "a…" (the r1r fit rule); at 120 the word is whole.
      expect(homeWord, `the home's word for the rig\n${home}`).toBe(cols === 80 ? "a…" : "attention");
      expect(explorer(home).join("\n"), "the home never claims a person is needed, or what the seats say").not.toMatch(/\((needs you|blocked|failed)\)/);

      const host = /⊕ (host-[0-9a-f]+)/.exec(home)?.[1];
      expect(host, "the private host's name in the Explorer").toBeDefined();
      assert(host !== undefined, "the private host's name in the Explorer");
      command(h, `host ${host}`);
      const table = await h.waitForScreen(/✕ refused\b/, SCREEN_MS, "the host view's seat table");
      expect(rigWord(table), `the host view loads the rig's seats, so the Explorer reads what they say\n${table}`).toBe("blocked");
      for (const seat of SEATS) {
        expect(content(table).find((l) => new RegExp(`[·✕◐⚑] ${seat}\\b`).test(l)), `${seat} carries the blocked mark\n${table}`)
          .toMatch(new RegExp(`✕ ${seat}\\b.*\\bblocked\\b`));
      }
      expect(table, "nothing on the host view says a person is needed").not.toMatch(/needs you/);

      command(h, "tab graph");
      const graph = await h.waitForScreen(/\[ GRAPH \]/, SCREEN_MS, "the host GRAPH");
      expect(content(graph).join("\n"), `the GRAPH names the rig's state the same way\n${graph}`).toMatch(/rig tui-blocked · blocked\b/);
    }, ROW_MS);
  }
});
