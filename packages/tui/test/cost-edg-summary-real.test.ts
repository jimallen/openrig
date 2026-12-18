// workspaces-8fw0g (EDG RFC §6.2): the real `rig tui` Cost view (startTuiHarness, private daemon) shows the same
// factual EDG bypass/fallback/resume/selector counts that `rig usage edg` shows, read from GET /api/graphs/summary.
import { afterEach, describe, expect, it } from "vitest";
import { MAX_LOAD_SCALE } from "../../daemon/test/helpers/wait-timeout.js";
import { edgFixtureSnapshot } from "./helpers/cost-fixture.js";
import {
  canRunTuiHarness,
  PAST_STARTUP,
  startTuiHarness,
  STOP_MS,
  stopHarnesses,
  type TuiHarness,
} from "./helpers/tui-harness.js";
import { command, HAS_PROC, prose, SCREEN_MS, STOP_AFTER_EACH_MS } from "./helpers/tui-real-terminal-helpers.js";

const ROW_MS = (60_000 + 3 * SCREEN_MS + STOP_MS) * MAX_LOAD_SCALE;

describe.skipIf(!canRunTuiHarness() || !HAS_PROC)("workspaces-8fw0g: TUI Cost view shows EDG factual counts from GET /api/graphs/summary", () => {
  const started: TuiHarness[] = [];
  afterEach(async () => { await stopHarnesses(started.splice(0)); }, STOP_AFTER_EACH_MS);

  it("160x50: shows recorded EDG bypass, fallback, resume, and selector counts from the private daemon", async () => {
    const h = await startTuiHarness({ cols: 160, rows: 50 });
    started.push(h);
    await h.waitForScreen(PAST_STARTUP, SCREEN_MS, "past startup to command line");

    const post = await fetch(`${h.daemon.baseUrl}/api/graphs/record`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(edgFixtureSnapshot()),
    });
    expect(post.status, await post.text()).toBe(200);

    const summaryRes = await fetch(`${h.daemon.baseUrl}/api/graphs/summary`);
    expect(summaryRes.status).toBe(200);
    const summary = (await summaryRes.json()) as {
      graphs: number;
      executions: number;
      certificates: number;
      fallbackGraphs: number;
      guardMissFallbacks: number;
      fallbacksByCause: Record<string, number>;
      resumes: number;
      jevSelectorCalls: number;
      jevSelectorTokens: { measured: number; unmeasuredCalls: number };
    };
    expect(summary).toMatchObject({
      graphs: 1,
      executions: 2,
      certificates: 1,
      fallbackGraphs: 1,
      // workspaces-q082e: the fixture snapshot carries no fallback cause (an older reporter): unknown, never a guard miss.
      guardMissFallbacks: 0,
      fallbacksByCause: { unknown: 1 },
      resumes: 1,
      jevSelectorCalls: 1,
      jevSelectorTokens: { measured: 42, unmeasuredCalls: 0 },
    });

    command(h, "cost");
    const screen = await h.waitForScreen(/certified_bypasses=1/, SCREEN_MS, "EDG factual counts in Cost view");
    const flat = prose(screen);
    expect(flat).toContain("System · Cost beside tokens");
    expect(flat).toContain("EDG factual counts");
    expect(flat).toContain("totals: graphs=1 executions=2 certified_bypasses=1 (in_seat_turn=1, daemon_workflow_step=0, seat_wakeup=0) fallbacks=1 (unknown=1) guard_miss_fallbacks=0 resumes=1 jev_selector_calls=1 (tokens: 42 measured)");
    expect(flat).toContain("code_mode=code_mode");
    expect(flat).toContain("rig=alpha seat=dev@alpha");
    expect(flat).toContain("factual counts only — use paired evals to measure token delta");
  }, ROW_MS);

  it("140x40: reports empty EDG counts honestly when no graphs are recorded", async () => {
    const h = await startTuiHarness({ cols: 140, rows: 40 });
    started.push(h);
    await h.waitForScreen(PAST_STARTUP, SCREEN_MS, "past startup to command line");

    command(h, "cost");
    const screen = await h.waitForScreen(/no EDG graphs recorded for this filter\/window/, SCREEN_MS, "empty EDG counts notice in Cost view");
    const flat = prose(screen);
    expect(flat).toContain("System · Cost beside tokens");
    expect(flat).toContain("EDG factual counts");
  }, ROW_MS);

  it("140x40: handles HTTP 404 on GET /api/graphs/summary honestly without breaking the Seats section", async () => {
    const h = await startTuiHarness({
      cols: 140,
      rows: 40,
      daemonAnswers: {
        "GET /api/graphs/summary": { status: 404, body: JSON.stringify({ error: "not_found" }) },
      },
    });
    started.push(h);
    await h.waitForScreen(PAST_STARTUP, SCREEN_MS, "past startup to command line");

    command(h, "cost");
    const screen = await h.waitForScreen(/no \/api\/graphs\/summary: HTTP 404/, SCREEN_MS, "404 EDG counts notice in Cost view");
    const flat = prose(screen);
    expect(flat).toContain("System · Cost beside tokens");
    expect(flat).toContain("no usage samples yet: no seat has reported tokens or cost");
    expect(flat).toContain("This daemon doesn't serve EDG graph counts (no /api/graphs/summary: HTTP 404).");
    expect(flat).not.toContain("Could not refresh");
    expect(requirePresent(h.answers).served("GET /api/graphs/summary")).toBeGreaterThan(0);
  }, ROW_MS);
});

function requirePresent<T>(value: T): NonNullable<T> {
  if (value === undefined || value === null) throw new Error("Expected fixture value to be present");
  return value;
}
