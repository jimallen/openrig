// workspaces-9asy: the slice detail in the REAL `rig tui` (startTuiHarness, a private instance with a staged project), including the
// UNAVAILABLE cases of workspaces-pocg.9.16 and workspaces-bjuy: a read behind the page that FAILED is named on the card, and an ABSENT
// table (a store without it) stays an ordinary empty. Each row starts its own harness: the break is applied to that harness's own database.
// workspaces-nqjb: the transition history follows the same rule in the mission's execution read, so the TUI reaches the slice with the table
// absent (an ordinary empty) or broken (named). Before nqjb that read answered HTTP 500 and the slice was never reached.
// workflow_step_trails (verify-sec F3): the projector reads it only for a slice bound to a workflow instance, and the default harness slice is unbound
// (`rig workflow instantiate` takes no mission or slice tag). workspaces-shud adds boundWorkflow, which seeds one constant active instance whose frontier is
// the slice's qitem; the three bound rows below cover that third table. The read failure is also pinned at projector level (slice-detail-projector-v1.test.ts)
// and the harness's statements for it in tui-harness-project-fixture.test.ts.
// Expected strings come from the code at the tip: execution-model.ts (the card words) and slice-detail-projector.ts (which reads name
// which part, and which absence is an ordinary empty).
import { afterEach, describe, expect, it } from "vitest";
import { MAX_LOAD_SCALE } from "../../daemon/test/helpers/wait-timeout.js";
import { canRunTuiHarness, PAST_STARTUP, startTuiHarness, STOP_MS, type StartTuiHarnessOptions, type TuiHarness } from "./helpers/tui-harness.js";

const SCREEN_MS = 30_000;
const ROW_MS = (120_000 + 8 * SCREEN_MS + STOP_MS) * MAX_LOAD_SCALE;

function command(h: TuiHarness, text: string): void {
  for (const c of text) h.keys(c === " " ? "space" : c);
  h.keys("enter");
}

/** Opens the staged project, its mission and its slice, and returns the slice detail's screen (the card lines, with the pane's frame). */
async function openSliceDetail(h: TuiHarness): Promise<string> {
  await h.waitForScreen(PAST_STARTUP, SCREEN_MS, "the command line, past the Startup screen");
  command(h, "projects");
  await h.waitForScreen(/harness-project/, SCREEN_MS, "the project list");
  h.keys("right");
  h.keys("enter");
  await h.waitForScreen(/Choose a mission/, SCREEN_MS, "the project's missions");
  h.keys("down");
  h.keys("enter");
  await h.waitForScreen(/┗━ ⊙ harness-slice/, SCREEN_MS, "the mission's slice row");
  h.keys("down");
  h.keys("enter");
  return h.waitForScreen(/RULING/, SCREEN_MS, "the slice detail's RULING card");
}

/** The card text of the slice detail: the pane's lines with the frame and the padding collapsed. */
const cards = (screen: string): string => screen.split("\n").map((l) => l.replace(/^[^┃]*┃/, "").replace(/[│┌┐└┘─]+/g, " ").replace(/\s+/g, " ").trim()).join("\n");

describe.skipIf(!canRunTuiHarness())("the slice detail in the real TUI names a failed read as UNAVAILABLE (workspaces-9asy)", () => {
  let h: TuiHarness | null = null;
  afterEach(async () => { await h?.stop(); h = null; }, ROW_MS);

  const open = async (opts: Partial<StartTuiHarnessOptions>): Promise<string> => {
    h = await startTuiHarness({ cols: 160, rows: 60, projectFixture: "harness-project", sliceQitem: true, ...opts });
    return cards(await openSliceDetail(h));
  };

  it("every read answering: the actor and the empty decision words, and nothing says UNAVAILABLE", async () => {
    const card = await open({});
    expect(card).toContain("actor: harness@scratch");
    expect(card).toContain("decision: none in the served slice decision history");
    expect(card).not.toContain("UNAVAILABLE");
  }, ROW_MS);

  // pocg.9.16 + bjuy: an action log that EXISTS but cannot be read the way the code reads it (no acted_at column) fails both of its reads.
  it("a broken action log: the decision card and the story's operator actions both say UNAVAILABLE, with the daemon's reason", async () => {
    const card = await open({ breakReads: { mission_control_actions: "broken" } });
    expect(card).toContain("decision: UNAVAILABLE — no such column: acted_at");
    expect(card).toContain("operator actions: UNAVAILABLE — no such column: acted_at");
    expect(card).not.toContain("none in the served slice decision history");
    expect(card).not.toContain("transitions: UNAVAILABLE");
    expect(card).toContain("actor: harness@scratch");
  }, ROW_MS);

  it("an absent transition history is an ordinary empty: the slice is reached and nothing says UNAVAILABLE (workspaces-nqjb)", async () => {
    const card = await open({ breakReads: { queue_transitions: "absent" } });
    expect(card).toContain("actor: harness@scratch");
    expect(card).not.toContain("UNAVAILABLE");
  }, ROW_MS);

  it("a broken transition history: the slice is reached and the card names transitions UNAVAILABLE, with the daemon's reason (workspaces-nqjb)", async () => {
    const card = await open({ breakReads: { queue_transitions: "broken" } });
    // workspaces-b5qy: the daemon names the failure with its fixed reason, never the store's own text (which names tables and columns)
    expect(card).toMatch(/transitions: UNAVAILABLE — the transition history could not be read/);
    expect(card).not.toContain("no such column");
    expect(card).toContain("actor: harness@scratch");
  }, ROW_MS);

  // pocg.9.16 nit N1: one rule for every read: an ABSENT table (a store that never had it) is an ordinary empty, so the page says what it says
  // for no decisions; only a table that exists and cannot be read is named.
  // workspaces-shud (verify-sec 9asy F3): boundWorkflow seeds one active workflow instance whose frontier is the slice's qitem, so the slice detail reads
  // workflow_step_trails (its phase tags). The same rule as the other reads: a table that exists and cannot be read is named; an absent table is an ordinary empty.
  it("a bound workflow with a broken trail table: the phase tags say UNAVAILABLE, with the daemon's reason", async () => {
    const card = await open({ boundWorkflow: true, breakReads: { workflow_step_trails: "broken" } });
    expect(card).toContain("phase tags: UNAVAILABLE");
    expect(card).toContain("no such column: prior_qitem_id");
    expect(card).toContain("actor: harness@scratch");
  }, ROW_MS);

  it("a bound workflow with an absent trail table is an ordinary empty: nothing says UNAVAILABLE", async () => {
    const card = await open({ boundWorkflow: true, breakReads: { workflow_step_trails: "absent" } });
    expect(card).not.toContain("UNAVAILABLE");
    expect(card).toContain("actor: harness@scratch");
  }, ROW_MS);

  it("a bound workflow with every read answering: nothing says UNAVAILABLE", async () => {
    const card = await open({ boundWorkflow: true });
    expect(card).not.toContain("UNAVAILABLE");
    expect(card).toContain("actor: harness@scratch");
  }, ROW_MS);

  it("an absent action log is an ordinary empty: the decision card says none, and nothing says UNAVAILABLE", async () => {
    const card = await open({ breakReads: { mission_control_actions: "absent" } });
    expect(card).toContain("decision: none in the served slice decision history");
    expect(card).not.toContain("UNAVAILABLE");
    expect(card).toContain("actor: harness@scratch");
  }, ROW_MS);
});
