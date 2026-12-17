import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { afterEach, describe, it, expect } from "vitest";
import { Hono } from "hono";
import { createFullTestDb } from "./helpers/test-app.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { activityRoutes } from "../src/routes/activity.js";
import { evidenceFromHookActivity } from "../src/domain/hook-activity-evidence.js";
import { SeatActivityService, HOOK_AUTHORITY_WINDOW_MS } from "../src/domain/seat-activity-service.js";
import type { AgentActivity } from "../src/domain/agent-activity.js";
import { instantOf } from "../src/domain/time-values.js";
import type { AdapterRungInventory } from "../src/domain/activity-taxonomy.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteSeatLookup } from "../src/adapters/sqlite-seat-lookup.js";
import { setContextValue } from "./helpers/context.js";
import { must } from "./helpers/must.js";

// OPR.0.5.5.19 A4 — ingest unification: hook events reach the ONE oracle through the
// adapter seam; AgentActivityStore is reduced to the raw-event recorder. The store's
// normalization stays the single event-name parser (no twin) — these pins consume its
// OUTPUT shape via a fake recorder and prove the route feeds SeatActivityService.
// Current-session admission uses real full-schema SQLite rows; only normalization
// output is canned here (the retirement HTTP tests exercise the real recorder).

const TOKEN = "test-token";
const SEAT = mintNodeId("node-ing-1");
const SESSION = mintSessionName("dev50-qa@v-openrig-build");

const CLAUDE_INVENTORY: AdapterRungInventory = {
  adapterId: "claude-code-adapter",
  runtime: "claude-code",
  rungs: [
    { rung: "lifecycle-hooks", lifecycleCoverage: "full", initialTrust: "authoritative" },
    { rung: "window-sampling", lifecycleCoverage: "full", initialTrust: "authoritative" },
  ],
};

function activity(state: AgentActivity["state"], atMs: number, reason = "turn boundary"): AgentActivity {
  return {
    state,
    reason,
    evidenceSource: "hook" as AgentActivity["evidenceSource"],
    sampledAt: instantOf(new Date(atMs)),
    evidence: null,
    runtime: "claude-code",
  };
}

const closeDbs: (() => void)[] = [];
afterEach(() => { for (const close of closeDbs.splice(0)) close(); });

function makeApp(clock: { now: number }) {
  const db = createFullTestDb();
  closeDbs.push(() => db.close());
  db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run("rig-ing-1", "ingest-fixture");
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, ?)")
    .run(SEAT, "rig-ing-1", "dev.qa", "claude-code");
  const registry = new SessionRegistry(new SqliteSessionRecords(db));
  const session = registry.registerSession(SEAT, SESSION);
  forceSessionStatus(registry, session.id, "running");
  const svc = new SeatActivityService({
    tmux: { readPaneLastActivity: () => Promise.resolve(null) },
    defaultWindowSeconds: 3,
    clock: { now: () => c1InstantOf((() => new Date(clock.now))()) },
  });
  svc.declareRungInventory({ seatNodeId: SEAT, sessionName: mintSessionName(SESSION) }, CLAUDE_INVENTORY);
  let cannedState: AgentActivity["state"] = "idle";
  const fakeStore = {
    db,
    recordHookEvent: () => ({
      ok: true as const,
      activity: activity(cannedState, clock.now),
      event: { nodeId: SEAT, sessionName: SESSION, runtime: "claude-code" },
    }),
  };
  const app = new Hono();
  app.use("*", async (c, next) => {
    setContextValue(c, "agentActivityStore", fakeStore);
    setContextValue(c, "activityHookToken", TOKEN);
    setContextValue(c, "seatActivityService", svc);
    setContextValue(c, "seatLookup", new SqliteSeatLookup(db));
    await next();
  });
  app.route("/api/activity", activityRoutes);
  const post = (hookEvent: string, state: AgentActivity["state"]) => {
    cannedState = state;
    return app.request("/api/activity/hooks", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ runtime: "claude-code", sessionName: SESSION, nodeId: SEAT, hookEvent }),
    });
  };
  return { svc, post };
}

describe("S19 A4 — the mapping: store-normalized state → oracle evidence (one parser, no twin)", () => {
  const base = { seatNodeId: SEAT, sessionName: SESSION, runtime: "claude-code", seq: 1 };
  const AT = 2_000_000;

  it("orders delayed hook evidence by event time, falling back to sample time", () => {
    const sampled = activity("running", AT);
    const eventAt = instantOf(new Date(AT - 10_000));
    expect(evidenceFromHookActivity({ ...base, activity: { ...sampled, eventAt } })?.observedAt).toBe(eventAt);
    expect(evidenceFromHookActivity({ ...base, activity: sampled })?.observedAt).toBe(sampled.sampledAt);
  });

  it("running → working on the lifecycle-hooks rung", () => {
    const ev = must(evidenceFromHookActivity({ ...base, activity: activity("running", AT) }));
    expect(ev.rung).toBe("lifecycle-hooks");
    expect(ev.activity).toBe("working");
    expect(ev.sourceId).toBe("claude-code:hooks");
  });

  it("idle → idle-at-prompt (a turn boundary, exactly-once semantics live at the source)", () => {
    expect(must(evidenceFromHookActivity({ ...base, activity: activity("idle", AT) })).activity).toBe("idle-at-prompt");
  });

  it("needs_input → needs-input COUNT+reason on the hooks rung, never an activity value", () => {
    const ev = must(evidenceFromHookActivity({ ...base, activity: activity("needs_input", AT, "permission prompt") }));
    expect(ev.activity).toBeUndefined();
    expect(ev.needsInput).toEqual({ count: 1, reason: "permission prompt" });
  });

  it("unknown → null: noise is never fed to the oracle as evidence", () => {
    expect(evidenceFromHookActivity({ ...base, activity: activity("unknown", AT) })).toBeNull();
  });
});

describe("S19 A4 — the route feeds the ONE oracle (trace: one arbitration point)", () => {
  it("a Stop-shaped hook drives the arbitrated state to idle through the seam", async () => {
    const clock = { now: 2_000_000 };
    const { svc, post } = makeApp(clock);
    const res = await post("UserPromptSubmit", "running");
    expect(res.status).toBe(200);
    expect(must(svc.getSeatState(SEAT)).activity).toBe("working");
    expect(must(svc.getSeatState(SEAT)).decidedBy).toBe("lifecycle-hooks");
    await post("Stop", "idle");
    expect(must(svc.getSeatState(SEAT)).activity).toBe("idle-at-prompt"); // turn boundary — instant, no debounce
  });

  it("a PermissionRequest-shaped hook surfaces needs-input beside the activity (authoritative rung)", async () => {
    const clock = { now: 2_000_000 };
    const { svc, post } = makeApp(clock);
    await post("UserPromptSubmit", "running");
    await post("Notification", "needs_input");
    const s = must(svc.getSeatState(SEAT));
    expect(s.activity).toBe("working"); // the turn is still in flight
    expect(s.needsInput.count).toBe(1);
    // A later turn boundary clears it:
    await post("Stop", "idle");
    expect(must(svc.getSeatState(SEAT)).needsInput.count).toBe(0);
  });

  it("KILLED RELAY (the supplement's risk specimen): hook silence goes rung-stale and sampling decides — never idle-forever", async () => {
    const clock = { now: 2_000_000 };
    const { svc, post } = makeApp(clock);
    await post("Stop", "idle"); // the relay's last words before dying
    expect(must(svc.getSeatState(SEAT)).activity).toBe("idle-at-prompt");
    // The seat starts a new turn; the dead relay reports nothing. Sampling sees output.
    clock.now += HOOK_AUTHORITY_WINDOW_MS + 1_000;
    svc.reportEvidence({
      seatNodeId: SEAT, sessionName: SESSION, rung: "window-sampling",
      sourceId: "tmux:window-activity", seq: 999, observedAt: new Date(clock.now).toISOString(),
      activity: "working",
    });
    const s = must(svc.getSeatState(SEAT));
    expect(s.activity).toBe("working");
    expect(s.decidedBy).toBe("window-sampling"); // rung-stale = fell through; the relay's death never freezes state
  });

  it("chrome outranks hooks-carried needs-input when both exist", async () => {
    const clock = { now: 2_000_000 };
    const { svc, post } = makeApp(clock);
    svc.declareRungInventory({ seatNodeId: SEAT, sessionName: mintSessionName(SESSION) }, {
      ...CLAUDE_INVENTORY,
      rungs: [...CLAUDE_INVENTORY.rungs, { rung: "needs-input-chrome", lifecycleCoverage: "full", initialTrust: "authoritative" }],
    });
    await post("Notification", "needs_input"); // hooks: count 1, "turn boundary" reason from fixture
    svc.reportEvidence({
      seatNodeId: SEAT, sessionName: SESSION, rung: "needs-input-chrome",
      sourceId: "tmux:chrome", seq: 500, observedAt: new Date(clock.now).toISOString(),
      needsInput: { count: 2, reason: "usage limit" },
    });
    expect(must(svc.getSeatState(SEAT)).needsInput).toEqual({ count: 2, reason: "usage limit" });
  });
});
