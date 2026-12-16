// workspaces-ja6y: the idle-seat alert's domain core, driven through in-memory fakes of its ports (no database, no clock, no queue).
//
// Two runtimes feed the one activity history: Claude Code through its hooks (Stop, Notification/idle_prompt, PreToolUse, ...) and Pi through
// its runner (agent_start posts "active", agent_end posts "Stop", a runner exit posts "Stop" with subtype pi_exited). The fixtures below
// build each activity with the store's own hookEventState, so the recorded `state` is the one the daemon would have recorded.

import { describe, expect, it } from "vitest";
import { hookEventState } from "../src/domain/agent-activity-store.js";
import {
  IDLE_SEAT_ALERT_TAG,
  idleAlertConfigured,
  idleSpellStart,
  judgeIdleSeat,
  parseIdleAlertSeats,
  seatIsWatched,
  sweepIdleSeats,
  type IdleSeat,
  type IdleSeatAlert,
  type IdleSeatFacts,
  type IdleSeatPorts,
  type LiveSeatState,
} from "../src/domain/idle-seat-alert.js";
import type { AgentActivity } from "../src/domain/agent-activity.js";
import { activityTimeOf, timeTextOf } from "../src/domain/time-values.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";

type Runtime = "claude-code" | "pi";
const T0 = Date.parse("2026-11-22T10:00:00.000Z");
const at = (minutes: number, seconds = 0): string => new Date(T0 + minutes * 60_000 + seconds * 1000).toISOString();

function hook(runtime: Runtime, rawEvent: string, rawSubtype: string | null, eventAt: string, over: Partial<AgentActivity> = {}): AgentActivity {
  return {
    state: hookEventState(rawEvent, rawSubtype, runtime),
    reason: rawSubtype ?? rawEvent,
    evidenceSource: "runtime_hook",
    sampledAt: activityTimeOf(eventAt),
    evidence: rawSubtype ?? rawEvent,
    eventAt: activityTimeOf(eventAt),
    rawEvent,
    rawSubtype,
    runtime,
    fallback: false,
    stale: false,
    generation: null,
    ...over,
  };
}
const claude = (rawEvent: string, rawSubtype: string | null, eventAt: string, over: Partial<AgentActivity> = {}) => hook("claude-code", rawEvent, rawSubtype, eventAt, over);
const pi = (rawEvent: string, rawSubtype: string | null, eventAt: string, over: Partial<AgentActivity> = {}) => hook("pi", rawEvent, rawSubtype, eventAt, over);
/** The store reads a node's newest rows first; the fixtures are written oldest first, as a person reads a history. */
const history = (...oldestFirst: AgentActivity[]): AgentActivity[] => [...oldestFirst].reverse();

describe("the fixtures record the states the daemon records", () => {
  it("claude and pi events map to idle, running and needs_input as the store maps them", () => {
    expect(claude("Stop", null, at(0)).state).toBe("idle");
    expect(claude("Notification", "idle_prompt", at(0)).state).toBe("idle");
    expect(claude("Notification", "permission_prompt", at(0)).state).toBe("needs_input");
    expect(pi("active", "agent_start", at(0)).state).toBe("running");
    expect(pi("Stop", "agent_end", at(0)).state).toBe("idle");
    expect(pi("Notification", "runtime_error", at(0)).state).toBe("needs_input");
    // a runner's exit is recorded as an idle Stop: the reason the spell logic must not take it for an idle seat
    expect(pi("Stop", "pi_exited", at(0)).state).toBe("idle");
  });
});

describe("idleSpellStart: Claude Code seats", () => {
  it("the latest Stop starts the spell at that Stop's own time", () => {
    const h = history(claude("UserPromptSubmit", null, at(0)), claude("PreToolUse", "Bash", at(1)), claude("PostToolUse", "Bash", at(2)), claude("Stop", null, at(3)));
    expect(idleSpellStart(h)).toBe(at(3));
  });

  it("an idle_prompt a minute after the Stop is the same spell: it began at the Stop", () => {
    const h = history(claude("UserPromptSubmit", null, at(0)), claude("Stop", null, at(5)), claude("Notification", "idle_prompt", at(6)));
    expect(idleSpellStart(h)).toBe(at(5));
  });

  it("new work after the Stop ends the spell", () => {
    expect(idleSpellStart(history(claude("Stop", null, at(5)), claude("UserPromptSubmit", null, at(9))))).toBeNull();
  });

  it("a prompt waiting on a person is not idle", () => {
    expect(idleSpellStart(history(claude("Stop", null, at(5)), claude("Notification", "permission_prompt", at(6))))).toBeNull();
  });

  it("an unmapped notification after the Stop does not hide the idle seat nor move the spell", () => {
    const h = history(claude("Stop", null, at(5)), claude("SessionStart", null, at(6)), claude("Notification", "auth_success", at(7)));
    expect(h.every((a) => a.state === "idle" || a.state === "unknown")).toBe(true);
    expect(idleSpellStart(h)).toBe(at(5));
  });

  it("a session that ended is not an idle seat: its SessionEnd, recorded as idle, starts no spell", () => {
    expect(claude("SessionEnd", null, at(4)).state).toBe("idle");
    expect(idleSpellStart(history(claude("Stop", null, at(3)), claude("SessionEnd", null, at(4))))).toBeNull();
    // and a relaunched session's own Stop starts a new spell, the earlier idle stretch being a different seat's life
    expect(idleSpellStart(history(claude("Stop", null, at(3)), claude("SessionEnd", null, at(4)), claude("SessionStart", null, at(9)), claude("Stop", null, at(12))))).toBe(at(12));
  });

  it("a tool event that arrives after the Stop but happened before it does not end the spell", () => {
    // PostToolUse is relayed asynchronously: its row can arrive after the Stop with an older eventAt
    const arrival = [claude("PreToolUse", "Bash", at(1)), claude("Stop", null, at(3)), claude("PostToolUse", "Bash", at(2))];
    expect(idleSpellStart([...arrival].reverse())).toBe(at(3));
  });

  it("a Stop eight hours old still starts a spell: no five-minute freshness cutoff", () => {
    expect(idleSpellStart(history(claude("Stop", null, at(-8 * 60))))).toBe(at(-8 * 60));
  });
});

describe("idleSpellStart: Pi seats", () => {
  it("agent_end starts the spell at that event's time", () => {
    const h = history(pi("active", "agent_start", at(0)), pi("PreToolUse", "bash", at(1)), pi("PostToolUse", "bash", at(2)), pi("Stop", "agent_end", at(3)));
    expect(idleSpellStart(h)).toBe(at(3));
  });

  it("a new turn (agent_start) after agent_end ends the spell", () => {
    expect(idleSpellStart(history(pi("Stop", "agent_end", at(3)), pi("active", "agent_start", at(8))))).toBeNull();
  });

  it("a compaction after agent_end is work, not idleness", () => {
    expect(idleSpellStart(history(pi("Stop", "agent_end", at(3)), pi("active", "compaction", at(4))))).toBeNull();
  });

  it("a model error the runner reports is waiting on a person, not idle", () => {
    expect(idleSpellStart(history(pi("Stop", "agent_end", at(3)), pi("Notification", "runtime_error", at(4))))).toBeNull();
  });

  it("a runner that exited is not an idle seat: the exit's idle-looking Stop starts no spell", () => {
    expect(idleSpellStart(history(pi("Stop", "agent_end", at(3)), pi("Stop", "pi_exited", at(4))))).toBeNull();
    expect(idleSpellStart(history(pi("Stop", "omp_exited", at(4))))).toBeNull();
  });

  it("a relaunched runner's own agent_end starts a new spell after the exit", () => {
    const h = history(pi("Stop", "agent_end", at(3)), pi("Stop", "pi_exited", at(4)), pi("SessionStart", null, at(10)), pi("active", "agent_start", at(11)), pi("Stop", "agent_end", at(12)));
    expect(idleSpellStart(h)).toBe(at(12));
  });

  it("an exit between two idle stretches keeps them apart: the earlier agent_end is not the spell's start", () => {
    const h = history(pi("Stop", "agent_end", at(3)), pi("Stop", "pi_exited", at(4)), pi("Stop", "agent_end", at(12)));
    expect(idleSpellStart(h)).toBe(at(12));
  });
});

describe("idleSpellStart: what is no evidence", () => {
  it("no history, or only absent rows, is not idle", () => {
    expect(idleSpellStart([])).toBeNull();
    expect(idleSpellStart([null, undefined])).toBeNull();
  });

  it("activity that is not a runtime hook (a pane heuristic, a terminal's motion) is not read", () => {
    expect(idleSpellStart(history(claude("Stop", null, at(3), { evidenceSource: "pane_heuristic" })))).toBeNull();
    expect(idleSpellStart(history(claude("Stop", null, at(3), { evidenceSource: "terminal_activity" })))).toBeNull();
  });

  it("a row with no readable time cannot start a spell", () => {
    expect(idleSpellStart(history(claude("Stop", null, at(3), { eventAt: null, sampledAt: timeTextOf("not a time") })))).toBeNull();
  });
});

describe("the configuration", () => {
  it("parses comma-separated logical-id prefixes, trimmed, empties dropped", () => {
    expect(parseIdleAlertSeats("build.impl, build.ux ,, verify.")).toEqual(["build.impl", "build.ux", "verify."]);
    expect(parseIdleAlertSeats("")).toEqual([]);
    expect(parseIdleAlertSeats(undefined)).toEqual([]);
    expect(parseIdleAlertSeats(42)).toEqual([]);
  });

  it("watches a seat whose logical id starts with a prefix: builders and reviewers alike", () => {
    expect(seatIsWatched(mintLogicalId("build.impl2"), ["build.impl", "build.ux"])).toBe(true);
    expect(seatIsWatched(mintLogicalId("verify.qa"), ["build.impl", "verify."])).toBe(true);
    expect(seatIsWatched(mintLogicalId("exec.cos"), ["build.impl", "verify."])).toBe(false);
    expect(seatIsWatched(mintLogicalId("build.impl"), [])).toBe(false);
  });

  it("is off until minutes and seats are both set", () => {
    expect(idleAlertConfigured({ minutes: 20, seatPrefixes: ["build.impl"] })).toBe(true);
    expect(idleAlertConfigured({ minutes: 0, seatPrefixes: ["build.impl"] })).toBe(false);
    expect(idleAlertConfigured({ minutes: 20, seatPrefixes: [] })).toBe(false);
    expect(idleAlertConfigured({ minutes: Number.NaN, seatPrefixes: ["build.impl"] })).toBe(false);
    expect(idleAlertConfigured({ minutes: -5, seatPrefixes: ["build.impl"] })).toBe(false);
  });
});

const seatOf = (runtime: Runtime, logicalId = runtime === "pi" ? "verify.qa" : "build.impl4", running = true): IdleSeat => ({
  sessionName: mintSessionName(`${logicalId.replace(".", "-")}@openrig`), logicalId: mintLogicalId(logicalId), runtime, running,
});

function facts(over: Partial<IdleSeatFacts> & { runtime?: Runtime } = {}): IdleSeatFacts {
  const runtime = over.runtime ?? "claude-code";
  const stop = runtime === "pi" ? pi("Stop", "agent_end", at(0)) : claude("Stop", null, at(0));
  return {
    seat: seatOf(runtime), history: history(stop), ownedWork: 0, liveState: "unknown", backgroundJobs: 0, orchestrator: "exec-cos@openrig", now: new Date(at(37, 30)), thresholdMinutes: 20, ...over,
  };
}

describe("judgeIdleSeat", () => {
  it.each([["claude-code"], ["pi"]] as const)("a %s seat idle past the threshold with no work is alerted, and the alert names the spell", (runtime) => {
    const v = judgeIdleSeat(facts({ runtime }));
    expect(v.kind).toBe("alert");
    if (v.kind !== "alert") return;
    const a = v.alert;
    expect(a.seat).toBe(seatOf(runtime).sessionName);
    expect(a.logicalId).toBe(seatOf(runtime).logicalId);
    expect(a.idleSince).toBe(at(0));
    expect(a.idleMinutes).toBe(37);
    expect(a.orchestrator).toBe("exec-cos@openrig");
    expect(a.tags).toEqual([IDLE_SEAT_ALERT_TAG, `idle-seat:${a.seat}:${at(0)}`]);
    // the CoS acts without a lookup: seat, idle since and minutes are all in the row's own words
    expect(a.summary).toContain(a.seat);
    expect(a.summary).toContain("37 min");
    expect(a.body).toContain(a.seat);
    expect(a.body).toContain(at(0));
    expect(a.body).toContain("37 min");
    expect(a.alertId).toMatch(/^qitem-idle-[0-9a-f]{16}$/);
  });

  it("alerts at exactly the threshold and not a second before it", () => {
    expect(judgeIdleSeat(facts({ now: new Date(at(20)) })).kind).toBe("alert");
    expect(judgeIdleSeat(facts({ now: new Date(at(19, 59)) }))).toEqual({ kind: "none", reason: "below_threshold" });
  });

  it("queue work addressed to the seat means it is not idle, however long its spell", () => {
    expect(judgeIdleSeat(facts({ ownedWork: 1, now: new Date(at(600)) }))).toEqual({ kind: "none", reason: "has_work" });
  });

  it("a seat that is not running and ready is not alerted", () => {
    expect(judgeIdleSeat(facts({ seat: seatOf("claude-code", "build.impl4", false) }))).toEqual({ kind: "none", reason: "not_running" });
  });

  it("a seat that is working, or waiting on a person, is not idle", () => {
    expect(judgeIdleSeat(facts({ history: history(claude("Stop", null, at(0)), claude("UserPromptSubmit", null, at(5))) }))).toEqual({ kind: "none", reason: "not_idle" });
    expect(judgeIdleSeat(facts({ history: history(claude("Stop", null, at(0)), claude("Notification", "permission_prompt", at(5))) }))).toEqual({ kind: "none", reason: "not_idle" });
  });

  // The live state is the arbitrated oracle's answer now (SeatActivityService): Claude's pid.json self-report, hooks and sampling; a Pi or OMP
  // runner's sidecar `busy` self-report, its hooks and sampling. History says when the spell began; the live state can contradict it
  // (a Stop whose following turn's events were lost, a runner restarted since), and an affirmative contradiction wins.
  it.each([["claude-code"], ["pi"]] as const)(
    "a %s seat whose history ends in a Stop but whose live state says working is not idle (pid.json self-report for Claude Code, runner sidecar for Pi)", (runtime) => {
      expect(judgeIdleSeat(facts({ runtime, liveState: "working" }))).toEqual({ kind: "none", reason: "not_idle" });
    });

  it.each([["claude-code"], ["pi"]] as const)("a %s seat whose live state says it waits on a person is not idle", (runtime) => {
    expect(judgeIdleSeat(facts({ runtime, liveState: "needs_input" }))).toEqual({ kind: "none", reason: "not_idle" });
  });

  it.each([["idle"], ["unknown"]] as const)("a live state of %s does not hide a spell the history proves", (liveState) => {
    for (const runtime of ["claude-code", "pi"] as const) expect(judgeIdleSeat(facts({ runtime, liveState })).kind).toBe("alert");
  });

  it("a live state of idle cannot date a spell the history does not show: no history, no alert", () => {
    expect(judgeIdleSeat(facts({ history: [], liveState: "idle" }))).toEqual({ kind: "none", reason: "not_idle" });
  });

  // CoS 15:22Z: four builders read idle (Stop) while each waited on its own background job. An idle hook does not mean nothing is running.
  it.each([["claude-code"], ["pi"]] as const)("a %s seat with a background job running is busy, however long its idle hook", (runtime) => {
    expect(judgeIdleSeat(facts({ runtime, backgroundJobs: 1, now: new Date(at(600)) }))).toEqual({ kind: "none", reason: "background_job" });
    expect(judgeIdleSeat(facts({ runtime, backgroundJobs: 4 }))).toEqual({ kind: "none", reason: "background_job" });
  });

  it("an alert says what was observed about background jobs, so the CoS can tell: none, or not observed", () => {
    const none = judgeIdleSeat(facts({ backgroundJobs: 0 }));
    const unseen = judgeIdleSeat(facts({ backgroundJobs: null }));
    expect(none.kind === "alert" && unseen.kind === "alert").toBe(true);
    if (none.kind !== "alert" || unseen.kind !== "alert") return;
    expect(none.alert.body).toContain("Background jobs: none running.");
    expect(unseen.alert.body).toContain("Background jobs: not observed for this seat");
    expect(unseen.alert.body).not.toContain("none running");
  });

  it("an idle seat with no orchestrator in the topology cannot be told to anyone, and says so", () => {
    expect(judgeIdleSeat(facts({ orchestrator: null }))).toEqual({ kind: "none", reason: "no_orchestrator" });
  });

  it("the alert id is the spell's: stable for one spell, new for the next", () => {
    const first = judgeIdleSeat(facts());
    const again = judgeIdleSeat(facts({ now: new Date(at(90)) }));
    const next = judgeIdleSeat(facts({ history: history(claude("Stop", null, at(0)), claude("UserPromptSubmit", null, at(40)), claude("Stop", null, at(50))), now: new Date(at(90)) }));
    expect(first.kind === "alert" && again.kind === "alert" && next.kind === "alert").toBe(true);
    if (first.kind !== "alert" || again.kind !== "alert" || next.kind !== "alert") return;
    expect(again.alert.alertId).toBe(first.alert.alertId);
    expect(next.alert.alertId).not.toBe(first.alert.alertId);
    expect(next.alert.idleSince).toBe(at(50));
  });
});

/** An in-memory world: seats with histories, queue work, orchestrators, a ledger of raised alerts, and a count of every port call. */
function world(seats: { seat: IdleSeat; history: AgentActivity[]; work?: number; orchestrator?: string | null; live?: LiveSeatState; jobs?: number | null }[]) {
  const calls = { activityHistory: [] as string[], ownedWorkCount: [] as string[], orchestratorOf: [] as string[], liveState: [] as string[], backgroundJobs: [] as string[] };
  const raisedIds: Set<string> = new Set();
  const raised: IdleSeatAlert[] = [];
  const byName = new Map(seats.map((s) => [s.seat.sessionName, s]));
  const ports: IdleSeatPorts = {
    listSeats: () => seats.map((s) => s.seat),
    activityHistory: (seat) => { calls.activityHistory.push(seat.sessionName); return must(byName.get(seat.sessionName)).history; },
    ownedWorkCount: (name) => { calls.ownedWorkCount.push(name); return must(byName.get(name)).work ?? 0; },
    liveState: (seat) => { calls.liveState.push(seat.sessionName); return must(byName.get(seat.sessionName)).live ?? "unknown"; },
    // answered asynchronously, as the process table read is: the sweep must wait for it
    backgroundJobs: async (seat) => { calls.backgroundJobs.push(seat.sessionName); await Promise.resolve(); const j = must(byName.get(seat.sessionName)).jobs; return j === undefined ? 0 : j; },
    orchestratorOf: (name) => { calls.orchestratorOf.push(name); const o = must(byName.get(name)).orchestrator; return o === undefined ? "exec-cos@openrig" : o; },
    alertRaised: (id) => raisedIds.has(id),
    raise: (alert) => { raised.push(alert); raisedIds.add(alert.alertId); return Promise.resolve(); },
  };
  return { ports, calls, raised, raisedIds, byName };
}
const CONFIG = { minutes: 20, seatPrefixes: ["build.impl", "build.ux", "verify."] } as const;
const NOW = new Date(at(60));

describe("sweepIdleSeats", () => {
  it("raises one alert for each watched idle seat, of either runtime, and reads nothing for a seat it has no use for", async () => {
    const w = world([
      { seat: seatOf("claude-code", "build.impl4"), history: history(claude("Stop", null, at(0))) },
      { seat: seatOf("pi", "verify.qa"), history: history(pi("Stop", "agent_end", at(5))) },
      { seat: seatOf("claude-code", "exec.cos"), history: history(claude("Stop", null, at(0))) },
      { seat: seatOf("claude-code", "build.impl5"), history: history(claude("Stop", null, at(0))), work: 2 },
      { seat: seatOf("pi", "verify.ops"), history: history(pi("active", "agent_start", at(30))) },
    ]);
    const result = await sweepIdleSeats(w.ports, CONFIG, NOW);
    expect(result.configured).toBe(true);
    expect(w.raised.map((a) => a.seat)).toEqual(["build-impl4@openrig", "verify-qa@openrig"]);
    expect(result.raised).toEqual(w.raised.map((a) => a.alertId));
    expect(result.skipped).toMatchObject({ unwatched: 1, has_work: 1, not_idle: 1 });
    expect(result.failed).toEqual([]);
    // an unwatched seat is never read; a seat with work needs no activity history
    expect(w.calls.ownedWorkCount).not.toContain("exec-cos@openrig");
    expect(w.calls.activityHistory).not.toContain("exec-cos@openrig");
    expect(w.calls.activityHistory).not.toContain("build-impl5@openrig");
  });

  it.each([["claude-code", "build.impl4", "build-impl4@openrig"], ["pi", "verify.qa", "verify-qa@openrig"]] as const)(
    "a %s seat the oracle says is working is not raised although its history ends in a Stop", async (runtime, logicalId, session) => {
      const stop = runtime === "pi" ? pi("Stop", "agent_end", at(0)) : claude("Stop", null, at(0));
      const w = world([{ seat: seatOf(runtime, logicalId), history: history(stop), live: "working" }]);
      const result = await sweepIdleSeats(w.ports, CONFIG, NOW);
      expect(w.raised).toEqual([]);
      expect(result.skipped).toMatchObject({ not_idle: 1 });
      expect(w.calls.liveState).toEqual([session]);
    });

  it.each([["claude-code", "build.impl4", "build-impl4@openrig"], ["pi", "verify.qa", "verify-qa@openrig"]] as const)(
    "a %s seat waiting on its own background job is not raised although its history ends in a Stop, and its history is not read", async (runtime, logicalId, session) => {
      const stop = runtime === "pi" ? pi("Stop", "agent_end", at(0)) : claude("Stop", null, at(0));
      const w = world([{ seat: seatOf(runtime, logicalId), history: history(stop), jobs: 1 }]);
      const result = await sweepIdleSeats(w.ports, CONFIG, NOW);
      expect(w.raised).toEqual([]);
      expect(result.skipped).toMatchObject({ background_job: 1 });
      expect(w.calls.backgroundJobs).toEqual([session]);
      expect(w.calls.activityHistory).toEqual([]);
    });

  it("a seat whose background jobs cannot be observed is still alerted, and the alert says so", async () => {
    const w = world([{ seat: seatOf("pi", "verify.qa"), history: history(pi("Stop", "agent_end", at(0))), jobs: null }]);
    const result = await sweepIdleSeats(w.ports, CONFIG, NOW);
    expect(result.raised).toHaveLength(1);
    expect(must(w.raised[0]).body).toContain("Background jobs: not observed for this seat");
  });

  it("reads the live state only for a seat that passed the cheap checks", async () => {
    const w = world([
      { seat: seatOf("claude-code", "exec.cos"), history: history(claude("Stop", null, at(0))) },
      { seat: seatOf("claude-code", "build.impl5"), history: history(claude("Stop", null, at(0))), work: 1 },
      { seat: seatOf("claude-code", "build.ux", false), history: history(claude("Stop", null, at(0))) },
    ]);
    await sweepIdleSeats(w.ports, CONFIG, NOW);
    expect(w.calls.liveState).toEqual([]);
    expect(w.calls.backgroundJobs).toEqual([]);
  });

  it("raises a spell once: the second sweep over the same spell raises nothing", async () => {
    const w = world([{ seat: seatOf("claude-code", "build.impl4"), history: history(claude("Stop", null, at(0))) }]);
    await sweepIdleSeats(w.ports, CONFIG, NOW);
    const again = await sweepIdleSeats(w.ports, CONFIG, new Date(at(90)));
    expect(w.raised).toHaveLength(1);
    expect(again.raised).toEqual([]);
    expect(again.skipped).toMatchObject({ already_raised: 1 });
  });

  it("a spell whose alert was settled is still not raised again: the ledger, not the open rows, decides", async () => {
    const w = world([{ seat: seatOf("claude-code", "build.impl4"), history: history(claude("Stop", null, at(0))) }]);
    await sweepIdleSeats(w.ports, CONFIG, NOW);
    expect(w.raisedIds.size).toBe(1); // the fake's ledger keeps the id whatever happened to the row
    expect((await sweepIdleSeats(w.ports, CONFIG, new Date(at(120)))).raised).toEqual([]);
  });

  it("the seat's next spell is a new alert", async () => {
    const w = world([{ seat: seatOf("claude-code", "build.impl4"), history: history(claude("Stop", null, at(0))) }]);
    await sweepIdleSeats(w.ports, CONFIG, NOW);
    must(w.byName.get(mintSessionName("build-impl4@openrig"))).history = history(claude("Stop", null, at(0)), claude("UserPromptSubmit", null, at(61)), claude("Stop", null, at(70)));
    const later = await sweepIdleSeats(w.ports, CONFIG, new Date(at(100)));
    expect(later.raised).toHaveLength(1);
    expect(w.raised).toHaveLength(2);
    expect(must(w.raised[1]).idleSince).toBe(at(70));
  });

  it("does nothing, and reads no port, until it is configured", async () => {
    const w = world([{ seat: seatOf("claude-code", "build.impl4"), history: history(claude("Stop", null, at(0))) }]);
    for (const config of [{ minutes: 0, seatPrefixes: ["build.impl"] }, { minutes: 20, seatPrefixes: [] }]) {
      const result = await sweepIdleSeats(w.ports, config, NOW);
      expect(result).toMatchObject({ configured: false, checked: 0, raised: [] });
    }
    expect(w.raised).toEqual([]);
    expect(w.calls.activityHistory).toEqual([]);
  });

  it("one seat's failing read is reported by name and does not stop the rest", async () => {
    const w = world([
      { seat: seatOf("claude-code", "build.impl4"), history: history(claude("Stop", null, at(0))) },
      { seat: seatOf("claude-code", "build.impl5"), history: history(claude("Stop", null, at(0))) },
    ]);
    const real = w.ports.activityHistory.bind(w.ports);
    const failing: IdleSeatPorts = { ...w.ports, activityHistory: (seat) => { if (seat.logicalId === "build.impl4") throw new Error("events unreadable (fixture)"); return real(seat); } };
    const result = await sweepIdleSeats(failing, CONFIG, NOW);
    expect(result.failed).toEqual([{ seat: "build-impl4@openrig", error: "events unreadable (fixture)" }]);
    expect(w.raised.map((a) => a.seat)).toEqual(["build-impl5@openrig"]);
  });

  it("an alert that could not be raised is reported and not counted raised, so the next sweep tries again", async () => {
    const w = world([{ seat: seatOf("claude-code", "build.impl4"), history: history(claude("Stop", null, at(0))) }]);
    let fail = true;
    const flaky: IdleSeatPorts = { ...w.ports, raise: async (alert) => { if (fail) throw new Error("queue unavailable (fixture)"); await w.ports.raise(alert); } };
    const first = await sweepIdleSeats(flaky, CONFIG, NOW);
    expect(first.raised).toEqual([]);
    expect(first.failed).toEqual([{ seat: "build-impl4@openrig", error: "queue unavailable (fixture)" }]);
    fail = false;
    const second = await sweepIdleSeats(flaky, CONFIG, new Date(at(61)));
    expect(second.raised).toHaveLength(1);
  });
});
