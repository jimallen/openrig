import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { describe, expect, it } from "vitest";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import type { AgentActivity } from "../src/domain/agent-activity.js";
import type { AdapterRungInventory } from "../src/domain/activity-taxonomy.js";
import { instantOf } from "../src/domain/time-values.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { planClaudeLaunch, rotationCandidateLaunch } from "../src/domain/resume-identity.js";
import { processStart } from "./helpers/process-start-stamp.js";

// workspaces-43k2.63 (G12): the two hook-activity rules the route held, now owned by the domain and tested without HTTP.
// F426: the lifecycle-hooks rung's evidence and its per-source seq (SeatActivityService.reportHookActivity).
// F433: only the launch's first SessionStart can prove a resume rotation (rotationCandidateLaunch, planClaudeLaunch).

const SEAT = mintNodeId("node-hook-rules-1");
const SESSION = mintSessionName("dev-hook@rules");
const INVENTORY: AdapterRungInventory = {
  adapterId: "claude-code-adapter",
  runtime: "claude-code",
  rungs: [{ rung: "lifecycle-hooks", lifecycleCoverage: "full", initialTrust: "authoritative" }],
};
const admittedFacts = { currentSession: { status: "running", sessionName: SESSION }, suppliedSessionName: SESSION, latestReason: null };

function hook(state: AgentActivity["state"], atMs: number): AgentActivity {
  return { state, reason: "turn boundary", evidenceSource: "runtime_hook", sampledAt: instantOf(new Date(atMs)), evidence: null, runtime: "claude-code" };
}

function oracle(clock: { now: number }): SeatActivityService {
  const svc = new SeatActivityService({ tmux: { readPaneLastActivity: () => Promise.resolve(null) }, defaultWindowSeconds: 3, clock: { now: () => c1InstantOf((() => new Date(clock.now))()) } });
  svc.declareRungInventory({ seatNodeId: SEAT, sessionName: SESSION }, INVENTORY);
  return svc;
}

describe("F426: the oracle ingests a recorded hook activity (reportHookActivity)", () => {
  it("refuses a stopped occupant and a hook naming another session", () => {
    const clock = { now: 3_000_000 };
    const svc = oracle(clock);
    const activity = hook("running", clock.now);
    svc.reportHookActivity({ seatNodeId: SEAT, sessionName: SESSION, runtime: "claude-code", activity,
      currentSession: { status: "stopped", sessionName: SESSION }, suppliedSessionName: SESSION, latestReason: null });
    expect(svc.getSeatState(SEAT)?.activity).toBe("unknown");
    svc.reportHookActivity({ seatNodeId: SEAT, sessionName: SESSION, runtime: "claude-code", activity,
      currentSession: { status: "running", sessionName: SESSION }, suppliedSessionName: mintSessionName("other@rules"), latestReason: null });
    expect(svc.getSeatState(SEAT)?.activity).toBe("unknown");
  });

  it("refuses a positive generation mismatch and declares inventory for the first admitted hook", () => {
    const clock = { now: 3_000_000 };
    const svc = new SeatActivityService({ tmux: { readPaneLastActivity: () => Promise.resolve(null) }, defaultWindowSeconds: 3, clock: { now: () => c1InstantOf((() => new Date(clock.now))()) } });
    const activity = { ...hook("running", clock.now), generation: "old-generation" };
    const admitted = { currentSession: { status: "running", sessionName: SESSION }, suppliedSessionName: SESSION };
    svc.reportHookActivity({ seatNodeId: SEAT, sessionName: SESSION, runtime: "claude-code", activity, ...admitted,
      latestReason: "generation_mismatch" });
    expect(svc.hasRungInventory(SEAT)).toBe(false);
    svc.reportHookActivity({ seatNodeId: SEAT, sessionName: SESSION, runtime: "claude-code", activity, ...admitted,
      latestReason: null });
    expect(svc.hasRungInventory(SEAT, SESSION)).toBe(true);
    expect(svc.getSeatState(SEAT)?.activity).toBe("working");
  });

  it("each report is a new event: running, then idle, then running again all land (the oracle mints a rising seq per source)", () => {
    const clock = { now: 3_000_000 };
    const svc = oracle(clock);
    svc.reportHookActivity({ seatNodeId: SEAT, sessionName: SESSION, runtime: "claude-code", ...admittedFacts, activity: hook("running", clock.now) });
    expect(svc.getSeatState(SEAT)?.activity).toBe("working");
    expect(svc.getSeatState(SEAT)?.decidedBy).toBe("lifecycle-hooks");
    clock.now += 1_000;
    svc.reportHookActivity({ seatNodeId: SEAT, sessionName: SESSION, runtime: "claude-code", ...admittedFacts, activity: hook("idle", clock.now) });
    expect(svc.getSeatState(SEAT)?.activity).toBe("idle-at-prompt");
    clock.now += 1_000;
    svc.reportHookActivity({ seatNodeId: SEAT, sessionName: SESSION, runtime: "claude-code", ...admittedFacts, activity: hook("running", clock.now) });
    expect(svc.getSeatState(SEAT)?.activity).toBe("working");
  });

  it("an unknown activity is noise: the seat's state is unchanged", () => {
    const clock = { now: 3_000_000 };
    const svc = oracle(clock);
    svc.reportHookActivity({ seatNodeId: SEAT, sessionName: SESSION, runtime: "claude-code", ...admittedFacts, activity: hook("running", clock.now) });
    const before = svc.getSeatState(SEAT);
    clock.now += 1_000;
    svc.reportHookActivity({ seatNodeId: SEAT, sessionName: SESSION, runtime: "claude-code", ...admittedFacts, activity: hook("unknown", clock.now) });
    expect(svc.getSeatState(SEAT)).toEqual(before);
  });

  it("the seq is per oracle: a second oracle's first report is not taken as stale", () => {
    const clock = { now: 3_000_000 };
    const first = oracle(clock);
    for (let i = 0; i < 3; i++) first.reportHookActivity({ seatNodeId: SEAT, sessionName: SESSION, runtime: "claude-code", ...admittedFacts, activity: hook("running", clock.now) });
    const second = oracle(clock);
    second.reportHookActivity({ seatNodeId: SEAT, sessionName: SESSION, runtime: "claude-code", ...admittedFacts, activity: hook("idle", clock.now) });
    expect(second.getSeatState(SEAT)?.activity).toBe("idle-at-prompt");
  });
});

describe("F433: only the launch's first SessionStart can prove a resume rotation", () => {
  const first = { source: "resume", currentGeneration: true, resumeLaunch: "T1", resumeLaunchFirst: true };
  const launched = { pid: 7, startedAt: processStart("Sat Jan  1 12:00:00 2000") };

  it("a first resume SessionStart naming the armed id is a candidate; the armed id is read once", () => {
    let reads = 0;
    expect(rotationCandidateLaunch(first, () => { reads++; return "T1"; })).toBe("T1");
    expect(reads).toBe(1);
    expect(rotationCandidateLaunch({ ...first, resumeLaunch: " T1 " }, () => "T1")).toBe("T1");
  });

  it("a later SessionStart, another source, a stale generation or no marker is no candidate, and the armed id is never read", () => {
    let reads = 0;
    const armed = () => { reads++; return "T1"; };
    expect(rotationCandidateLaunch({ ...first, resumeLaunchFirst: false }, armed)).toBeNull();
    expect(rotationCandidateLaunch({ ...first, source: "startup" }, armed)).toBeNull();
    expect(rotationCandidateLaunch({ ...first, currentGeneration: false }, armed)).toBeNull();
    expect(rotationCandidateLaunch({ ...first, resumeLaunch: null }, armed)).toBeNull();
    expect(reads).toBe(0);
  });

  it("a marker naming another launch, or nothing armed, is no candidate", () => {
    expect(rotationCandidateLaunch({ ...first, resumeLaunch: "T9" }, () => "T1")).toBeNull();
    expect(rotationCandidateLaunch(first, () => null)).toBeNull();
  });

  it("planClaudeLaunch: a later SessionStart from the launched process consumes the launch but proves no rotation", () => {
    expect(planClaudeLaunch("T1", "T2", { ...first, resumeLaunchFirst: false, launchedProcess: launched }))
      .toEqual({ consumeLaunch: true, rotation: null });
    expect(planClaudeLaunch("T1", "T2", { ...first, launchedProcess: launched }))
      .toEqual({ consumeLaunch: true, rotation: { from: "T1", process: { pid: 7, startedAt: launched.startedAt } } });
  });
});
