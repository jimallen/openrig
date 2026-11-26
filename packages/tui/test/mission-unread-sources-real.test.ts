// workspaces-b5qy.1: the mission overview in the REAL `rig tui` (startTuiHarness, a private instance with a staged project) names the two reads the
// daemon reports as failed on sources.queue_db: transitions_unreadable (workspaces-nqjb) and wakes_unreadable (workspaces-pdf3). Before this the screen
// showed the mission's motion with no word that a read behind it had failed. Each row starts its own harness and breaks its own database. The words
// are the daemon's fixed short reasons, never the store's own text (no table or column names).
import { afterEach, describe, expect, it } from "vitest";
import { MAX_LOAD_SCALE } from "../../daemon/test/helpers/wait-timeout.js";
import { canRunTuiHarness, PAST_STARTUP, startTuiHarness, STOP_MS, type StartTuiHarnessOptions, type TuiHarness } from "./helpers/tui-harness.js";

const SCREEN_MS = 30_000;
const ROW_MS = (120_000 + 6 * SCREEN_MS + STOP_MS) * MAX_LOAD_SCALE;

function command(h: TuiHarness, text: string): void {
  for (const c of text) h.keys(c === " " ? "space" : c);
  h.keys("enter");
}

/** Opens the staged project and its mission, and returns the mission overview's screen once the execution read has rendered. */
async function openMissionOverview(h: TuiHarness): Promise<string> {
  await h.waitForScreen(PAST_STARTUP, SCREEN_MS, "the command line, past the Startup screen");
  command(h, "projects");
  await h.waitForScreen(/harness-project/, SCREEN_MS, "the project list");
  h.keys("right");
  h.keys("enter");
  await h.waitForScreen(/Choose a mission/, SCREEN_MS, "the project's missions");
  h.keys("down");
  h.keys("enter");
  await h.waitForScreen(/┗━ ⊙ harness-slice/, SCREEN_MS, "the mission overview's slice row");
  // The slice row comes from the scopes read; the LIFECYCLE line comes from the execution read the failures ride on. Wait for it, so a row that expects
  // no failure is not satisfied by a screen the execution read has not reached yet.
  return h.waitForScreen(/LIFECYCLE/, SCREEN_MS, "the mission overview's execution lines");
}

describe.skipIf(!canRunTuiHarness())("the mission overview in the real TUI names a failed transition or wake read (workspaces-b5qy.1)", () => {
  let h: TuiHarness | null = null;
  afterEach(async () => { await h?.stop(); h = null; }, ROW_MS);

  const open = async (opts: Partial<StartTuiHarnessOptions>): Promise<string> => {
    h = await startTuiHarness({ cols: 160, rows: 60, projectFixture: "harness-project", sliceQitem: true, claimSliceQitem: true, ...opts });
    return (await openMissionOverview(h)).replace(/\s+/g, " ");
  };

  it("every read answering: the overview says nothing is unavailable", async () => {
    const screen = await open({});
    expect(screen).not.toContain("UNAVAILABLE");
  }, ROW_MS);

  it("an absent transition history is an ordinary empty: nothing is named", async () => {
    const screen = await open({ breakReads: { queue_transitions: "absent" } });
    expect(screen).not.toContain("UNAVAILABLE");
  }, ROW_MS);

  it("a broken transition history is named with the daemon's reason, never the store's text", async () => {
    const screen = await open({ breakReads: { queue_transitions: "broken" } });
    expect(screen).toContain("UNAVAILABLE transition history · the transition history could not be read");
    expect(screen).not.toContain("no such column");
    expect(screen).not.toContain("armed wakes");
  }, ROW_MS);

  // verify-screen F1: at 80 columns the warning wraps in the content pane and keeps its reason and the clause after it (it was clipped to one row).
  it("at 80 columns a broken transition history is named in full, wrapped", async () => {
    h = await startTuiHarness({ cols: 80, rows: 60, projectFixture: "harness-project", sliceQitem: true, claimSliceQitem: true, breakReads: { queue_transitions: "broken" } });
    const rows = (await openMissionOverview(h)).split("\n").map((row) => row.slice(row.lastIndexOf("┃") + 1).trim());
    const at = rows.findIndex((row) => row.startsWith("⚠ UNAVAILABLE"));
    expect(at, "the warning is on the screen").toBeGreaterThanOrEqual(0);
    const warning: string[] = [];
    for (let i = at; i < rows.length && rows[i] !== ""; i++) warning.push(rows[i]!);
    expect(warning.length, "the warning wraps onto more than one row at 80 columns").toBeGreaterThan(1);
    expect(warning.join(" ")).toContain("UNAVAILABLE transition history · the transition history could not be read · motion shown for this mission may be incomplete");
    expect(warning.join(" ")).not.toContain("…");
  }, ROW_MS);

  it("a broken armed-wake table is named with the daemon's reason, never the store's text", async () => {
    const screen = await open({ breakReads: { queue_transition_wakes: "broken" } });
    expect(screen).toContain("UNAVAILABLE armed wakes · wake table unreadable");
    expect(screen).not.toContain("no such column");
    // Measured at the base: the transition read filters its rows through queue_transition_wakes (queue-waiting.ts), so a broken wake table fails that read
    // too and the overview names the transition history as well. That coupling is the daemon's, not pinned here.
  }, ROW_MS);
});
