import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
// workspaces-cit5 — NOW and PARKED must not both claim one seat. OF-34 lets an arbitrated idle-at-prompt with nothing waiting on
// a person yield to a background job the pane shows (node-inventory's activityState reads "working"). The parked diagnosis read
// the oracle's raw activity, so the same seat, with an open obligation, was also PARKED, and the parked-owner consumer could
// nudge a seat that is waiting on its own job. The rows below drive both reads over the same fakes. The pane strings are the
// OF-34 fixtures (activity-background-job.test.ts).

import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import { attachTerminalActivityAndWork } from "../src/domain/node-inventory.js";
import type { NodeInventoryEntry } from "../src/domain/node-inventory-types.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { diagnoseSeatParked, type ParkedQueryDeps } from "../src/domain/parked-query.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { SeatStructuralActivityService } from "../src/domain/seat-structural-activity-service.js";
import type { NeedsInput } from "../src/domain/activity-taxonomy.js";
import { activityRoutes } from "../src/routes/activity.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { setContextValue } from "./helpers/context.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

const RULE = "─".repeat(40);
function claudePane(status: string, footer: string): string {
  return ["● Started the build in the background.", "", status, "", RULE, "❯ ", RULE, `  ${footer}`].join("\n");
}
const ONE_SHELL = claudePane("✻ Churned for 9s · done 4:22 PM · 1 shell still running", "⏵⏵ bypass permissions on · 1 shell");
const NO_JOB = claudePane("✻ Churned for 9s · done 4:22 PM", "⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents");
const QUESTION_AND_SHELL = [
  "☐ Region", "Which region should the build target?", "❯ 1. us-east-1", "  2. eu-west-1",
  "Enter to select · ↑/↓ to navigate · Esc to cancel", RULE, "❯ ", RULE, "  ? for shortcuts · 2 shells",
].join("\n");

const SEAT = mintNodeId("node-cit5");
const SESSION = mintSessionName("dev-impl@rig");
const RIG = "rig";
const CLOCK = Date.parse("2026-11-26T00:30:00.000Z");

async function world(pane: string, needsInput?: NeedsInput) {
  const seatActivity = new SeatActivityService({ tmux: { readPaneLastActivity: () => Promise.resolve(null) }, defaultWindowSeconds: 3, clock: { now: () => c1InstantOf((() => new Date(CLOCK))()) } });
  seatActivity.declareRungInventory({ seatNodeId: SEAT, sessionName: SESSION }, {
    adapterId: "claude-code-adapter", runtime: "claude-code",
    rungs: [{ rung: "lifecycle-hooks", lifecycleCoverage: "full", initialTrust: "authoritative" }],
  });
  seatActivity.reportEvidence({
    seatNodeId: SEAT, sessionName: SESSION, rung: "lifecycle-hooks", sourceId: "claude-code:hooks", seq: 1,
    observedAt: new Date(CLOCK).toISOString(), activity: "idle-at-prompt", ...(needsInput ? { needsInput } : {}),
  });
  const structural = new SeatStructuralActivityService({ capturePaneContent: () => Promise.resolve(pane) }, { now: () => c1InstantOf((() => new Date(CLOCK))()) });
  await structural.pollSeat(SESSION);
  return { seatActivity, structural };
}

/** The parked deps exactly as the route and the parked-owner consumer compose them, with one open obligation. */
function parkedDeps(w: Awaited<ReturnType<typeof world>>): ParkedQueryDeps {
  return {
    getSeatState: (id) => w.seatActivity.getSeatState(id),
    getStructuralActivity: (session) => w.structural.getStructuralActivity(session),
    listOpenObligations: (_destination, limit) => ({ rows: [{ qitemId: mintQitemId("qitem-cit5"), state: "in-progress", summary: "owed" }], limit }),
  };
}

function inventoryActivity(w: Awaited<ReturnType<typeof world>>) {
  const entry = stubOf<NodeInventoryEntry>({ rigId: mintRigId("r"), rigName: RIG, logicalId: mintLogicalId("dev.impl"), canonicalSessionName: SESSION, runtime: "claude-code", sessionStatus: "running" });
  return must(attachTerminalActivityAndWork([entry], { assignedWork: () => new Map(), seatActivity: w.seatActivity, structuralActivity: w.structural })[0]).activityState;
}

describe("workspaces-cit5: the parked diagnosis reads the same activity the inventory shows", () => {
  it("a seat idle at the prompt running a background job, with an open obligation, is working in both reads, never parked", async () => {
    const w = await world(ONE_SHELL);
    expect(inventoryActivity(w)?.activity).toBe("working");
    const d = diagnoseSeatParked(parkedDeps(w), { seatNodeId: SEAT, sessionName: SESSION });
    expect(d.parked).toBe(false);
    expect(d.activity.value).toBe("working");
    expect(d.activity.decidedBy).toBe("background-job");
    expect(d.reason).toBe("working — not parked");
  });

  it.each([
    ["no background job", NO_JOB, undefined],
    ["a background job, but the pane asks a person a question", QUESTION_AND_SHELL, undefined],
    ["a background job, but the seat needs input", ONE_SHELL, { count: 1, reason: "permission prompt" }],
  ] as const)("%s: the inventory keeps idle, and the open obligation still parks the seat", async (_name, pane, needsInput) => {
    const w = await world(pane, needsInput);
    expect(inventoryActivity(w)?.activity).toBe("idle-at-prompt");
    const d = diagnoseSeatParked(parkedDeps(w), { seatNodeId: SEAT, sessionName: SESSION });
    expect(d.parked).toBe(true);
    expect(d.activity.value).toBe("idle-at-prompt");
  });

  it("GET /api/activity/parked: the route hands the structural observation to the diagnosis", async () => {
    const w = await world(ONE_SHELL);
    const app = new Hono();
    app.use("*", async (c, next) => {
      setContextValue(c, "seatActivityService", w.seatActivity);
      setContextValue(c, "seatStructuralActivityService", w.structural);
      setContextValue(c, "queueRepo", { openObligations: () => [{ qitemId: "qitem-cit5", state: "in-progress", summary: "owed" }], getParkWakeStatus: () => null });
      setContextValue(c, "seatLookup", {
        latestSessionOfSeat: () => undefined,
        rigRefs: {
          findRigById: () => null,
          findUnarchivedRigsByName: () => [{ id: "rig-1", name: RIG }],
        },
        rigNames: () => [RIG],
        runningSeatsOfRigId: () => [{ nodeId: SEAT, sessionName: SESSION }],
      });
      await next();
    });
    app.route("/api/activity", activityRoutes);
    const res = await app.request(`/api/activity/parked?seat=${encodeURIComponent(SESSION)}&rig=${RIG}`);
    expect(res.status).toBe(200);
    const body = await res.json() as { seat: { parked: boolean; activity: { value: string } } };
    expect(body.seat.activity.value).toBe("working");
    expect(body.seat.parked).toBe(false);
  });
});
