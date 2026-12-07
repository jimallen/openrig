// workspaces-imsb: end-to-end real `rig tui` proof via startTuiHarness at 80 and 120 columns.
// Verifies that workflow-model.ts renders a relayed (relay:v1) workflow obligation receipt actor as
// "(relayed, unverified)" with the provenance detail line (reusing ztzw's shared helpers), while
// leaving local (transport:v1) workflow receipt actors unchanged.
import { afterEach, describe, expect, it } from "vitest";
import { MAX_LOAD_SCALE } from "../../daemon/test/helpers/wait-timeout.js";
import { canRunTuiHarness, PAST_STARTUP, startTuiHarness, STOP_MS, type TuiHarness } from "./helpers/tui-harness.js";

const SCREEN_MS = 30_000;
const ROW_MS = (120_000 + 8 * SCREEN_MS + STOP_MS) * MAX_LOAD_SCALE;

function command(h: TuiHarness, text: string): void {
  for (const c of text) h.keys(c === " " ? "space" : c);
  h.keys("enter");
}

const prose = (screen: string): string =>
  screen
    .split("\n")
    .map((line) => line.replace(/^[^┃]*┃/, "").replace(/[│┌┐└┘─]+/g, " ").replace(/\s+/g, " ").trim())
    .join(" ")
    .replace(/\s+/g, " ");

function executionPayload(opts: { actorSession: string; identityProvenance?: string }): Record<string, unknown> {
  return {
    rows: [
      {
        mission: "harness-mission",
        derived_at: "2026-12-07T01:10:00.000Z",
        lifecycle_instances: [
          {
            instance_id: "wf-imsb-1",
            workflow_name: "project-release-profile",
            workflow_version: "1.0.0",
            description: "Release lifecycle",
            status: "completed",
            operation_key: "op-imsb-1",
            compiled_input_digest: "digest-imsb-1",
            identity: { project: "harness-project", mission: "harness-mission" },
            graph_source: { mode: "project-profile", requiredSteps: ["release-boundary"] },
            steps: [{ id: "release-boundary", objective: "Close release boundary" }],
            boundary_obligations: [
              {
                stepId: "release-boundary",
                required: true,
                state: "closed",
                receiptState: "recorded",
                receipt: {
                  evidenceRef: "proof/release-boundary.md",
                  actorSession: opts.actorSession,
                  closedAt: "2026-12-07T01:00:00.000Z",
                  ...(opts.identityProvenance ? { identityProvenance: opts.identityProvenance } : {}),
                },
              },
            ],
            frontier_packets: [],
            dependencies: [],
            sources: [],
            failure_occurrences: [],
            unknowns: [],
          },
        ],
      },
    ],
  };
}

async function openWorkflowDetail(h: TuiHarness): Promise<string> {
  await h.waitForScreen(PAST_STARTUP, SCREEN_MS, "the command line, past the Startup screen");
  command(h, "projects");
  await h.waitForScreen(/harness-project/, SCREEN_MS, "the project list");
  h.keys("right");
  h.keys("enter");
  await h.waitForScreen(/Choose a mission/, SCREEN_MS, "the project's missions");
  h.keys("down");
  h.keys("enter");
  await h.waitForScreen(/Release lifecycle/, SCREEN_MS, "the mission overview with Release lifecycle workflow");
  command(h, "workflow wf-imsb-1");
  return h.waitForScreen(/proof\/release-boundary\.md/, SCREEN_MS, "the workflow detail with receipt evidence");
}

describe.skipIf(!canRunTuiHarness())("workspaces-imsb: real TUI workflow detail marks relayed receipt actor at 80 and 120 columns", () => {
  let h: TuiHarness | null = null;
  afterEach(async () => { await h?.stop(); h = null; }, ROW_MS);

  it.each([
    [80, 45],
    [120, 45],
  ])("relayed (relay:v1) workflow receipt at %dx%d renders (relayed, unverified) and provenance detail", async (cols, rows) => {
    const payload = executionPayload({
      actorSession: "peer-op@peer-rig@sparky",
      identityProvenance: "relay:v1",
    });
    h = await startTuiHarness({
      cols,
      rows,
      projectFixture: "harness-project",
      daemonAnswers: {
        "GET /api/views/execution": { status: 200, body: JSON.stringify(payload) },
      },
    });
    const screen = prose(await openWorkflowDetail(h));
    expect(screen).toContain("recorded by: peer-op@peer-rig@sparky (relayed, unverified)");
    expect(screen).toContain("provenance: relayed — asserted one hop away, not verified here");
  }, ROW_MS);

  it("local (transport:v1) workflow receipt at 120x45 renders unchanged with no relayed/unverified/provenance markers", async () => {
    const payload = executionPayload({
      actorSession: "local-op@harness",
      identityProvenance: "transport:v1",
    });
    h = await startTuiHarness({
      cols: 120,
      rows: 45,
      projectFixture: "harness-project",
      daemonAnswers: {
        "GET /api/views/execution": { status: 200, body: JSON.stringify(payload) },
      },
    });
    const screen = prose(await openWorkflowDetail(h));
    expect(screen).toContain("recorded by: local-op@harness");
    expect(screen).not.toContain("relayed");
    expect(screen).not.toContain("unverified");
    expect(screen).not.toContain("provenance:");
  }, ROW_MS);
});
