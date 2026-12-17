// workspaces-43k2.4.8: the Pi model-error-loop state machine's transitions that moving it into the domain could change, pinned through the
// adapter (adapters/pi-model-error-loop.ts ModelErrorLoopTracker) with a clock the test sets: an error after an answer in one turn, turn
// boundaries (a second start inside an open turn, a settle with no open turn, a non-final agent_end), a clock that goes backwards, and a
// clock reading no parser can read. Each expectation is today's behaviour, measured at release-7 be3ca4c58 before the move.
import { describe, expect, it } from "vitest";
import { ModelErrorLoopTracker } from "../src/adapters/pi-model-error-loop.js";
import { RunnerCore, type RunnerIo } from "../src/adapters/pi-runner.js";
import type { PiRunnerState } from "../src/adapters/pi-runner-protocol.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { ModelErrorLoopState } from "../src/domain/model-error-loop-state.js";
import { InvalidTimeValueError, instantOf, parseInstant, storedInstantOf, type Instant } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

const T0 = Date.UTC(2026, 9, 27, 10, 0, 0); // far from wall clock
const MIN = 60_000;
const iso = (ms: number): Instant => instantOf(new Date(ms));

function tracker() {
  let clock: Instant = iso(T0);
  const t = new ModelErrorLoopTracker("pi", { now: () => clock });
  return {
    t,
    /** Set the clock to T0 + minutes. */
    at(when: number) { clock = iso(T0 + when * MIN); return this; },
    feed(...events: Record<string, unknown>[]) { return events.map((e) => t.observe(e)); },
  };
}

const start = { type: "agent_start" };
const turnStart = { type: "turn_start" };
const answer = { type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall" }] } };
const done = { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] } };
const error = (text = "terminated") => ({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: text, content: [] } });
const aborted = { type: "message_end", message: { role: "assistant", stopReason: "aborted", content: [] } };
const retryEnd = { type: "agent_end", willRetry: true };
const finalEnd = { type: "agent_end" };
const settled = { type: "agent_settled" };

describe("an error after an answer, within one turn", () => {
  it("a turn that answered, then failed and gave up, is a failed turn: two in a row raise the flag, given up", () => {
    const w = tracker();
    w.at(0).feed(start, answer, error());
    expect(w.at(1).feed(finalEnd)).toEqual([false]);
    expect(w.t.current).toBeNull();
    w.at(30).feed(start, answer, error("cut again"));
    expect(w.at(31).feed(finalEnd)).toEqual([true]);
    expect(w.t.current).toEqual({ count: 1, total: 2, since: iso(T0), lastAt: iso(T0 + 30 * MIN), lastError: "cut again", gaveUpAt: iso(T0 + 31 * MIN) });
  });

  it("a turn that failed, then answered, breaks the run of failed turns and is not a clean turn", () => {
    const w = tracker();
    // Turns 20 minutes apart, so the window rule (3 in 15 minutes) never fires and only the run of failed turns is under test.
    w.at(0).feed(start, error(), finalEnd); // failed turn 1
    w.at(20).feed(start, error(), retryEnd, start, done, finalEnd); // retry got through: breaks the run
    w.at(40).feed(start, error(), finalEnd); // failed turn 1 again, not 2
    expect(w.t.current).toBeNull();
    w.at(60).feed(start, error(), finalEnd); // failed turn 2
    expect(w.t.current).toMatchObject({ total: 2, since: iso(T0 + 40 * MIN), gaveUpAt: iso(T0 + 60 * MIN) });
  });

  it("an abort after a failure is not an answer: the turn neither counts nor breaks the run", () => {
    const w = tracker();
    // Turns 20 minutes apart, so the window rule never fires and only the run of failed turns is under test.
    w.at(0).feed(start, error(), finalEnd); // failed turn 1
    w.at(20).feed(start, error(), aborted, finalEnd); // ended on an abort: not giving up on an error, no answer
    expect(w.t.current).toBeNull();
    w.at(40).feed(start, error(), finalEnd); // failed turn 2
    expect(w.t.current).toMatchObject({ total: 3, since: iso(T0), gaveUpAt: iso(T0 + 40 * MIN) });
  });
});

describe("an outcome that is neither an error nor an answer, after an error", () => {
  it("a truncated reply (stopReason length) after a failure means the run did not end on an error: no give-up, no failed turn", () => {
    const w = tracker();
    const truncated = { type: "message_end", message: { role: "assistant", stopReason: "length", content: [] } };
    w.at(0).feed(start, error(), truncated, finalEnd);
    w.at(20).feed(start, error(), truncated, finalEnd);
    expect(w.t.current).toBeNull();
  });
});

describe("turn boundaries", () => {
  it("a second start inside an open turn does not reopen it: the earlier failure still makes the turn unclean, so the flag stays", () => {
    const w = tracker();
    w.at(0).feed(start, error(), error(), error()); // three in the window: flagged
    expect(w.t.current).toMatchObject({ count: 3, total: 3 });
    w.at(1).feed(turnStart, done);
    expect(w.at(2).feed(finalEnd)).toEqual([false]); // not given up (an answer came last), not clean (the turn had errors)
    expect(w.t.current).toMatchObject({ count: 3, total: 3 });
    expect(w.t.current?.gaveUpAt).toBeUndefined();
  });

  it("a settle with no open turn changes nothing; a settle of an open turn ends it without giving up", () => {
    const w = tracker();
    w.at(0).feed(start, error(), error(), error(), finalEnd);
    const flagged = w.t.current;
    expect(flagged?.gaveUpAt).toBe(iso(T0));
    expect(w.at(1).feed(settled)).toEqual([false]);
    expect(w.t.current).toEqual(flagged);
    expect(w.at(2).feed(start, done, settled)).toEqual([false, false, true]); // the settled turn was clean: cleared
    expect(w.t.current).toBeNull();
  });

  it("a non-final agent_end does not end the turn: the retry's answer leaves the turn unclean", () => {
    const w = tracker();
    w.at(0).feed(start, error(), error(), error());
    expect(w.at(1).feed(retryEnd, start, done, finalEnd)).toEqual([false, false, false, false]);
    expect(w.t.current).toMatchObject({ count: 3 });
  });

  it("an answered turn after the flag clears it, and the window starts again from nothing", () => {
    const w = tracker();
    w.at(0).feed(start, error(), error(), error(), finalEnd);
    w.at(1).feed(start, done, finalEnd);
    expect(w.t.current).toBeNull();
    w.at(2).feed(start, error(), error());
    expect(w.t.current).toBeNull();
  });
});

describe("a clock that goes backwards", () => {
  it("failures read earlier than one already counted stay inside the window; the flag's since is the first failure counted", () => {
    const w = tracker();
    w.at(10).feed(start, error("a"));
    w.at(0).feed(error("b"));
    expect(w.at(1).feed(error("c"))).toEqual([true]);
    expect(w.t.current).toEqual({ count: 3, total: 3, since: iso(T0 + 10 * MIN), lastAt: iso(T0 + MIN), lastError: "c" });
  });

  it("a failure read in the past leaves the window once a later reading is a full window past it", () => {
    const w = tracker();
    w.at(20).feed(start, error());
    w.at(0).feed(error()); // read 20 minutes earlier: kept (the difference is negative)
    expect(w.at(20).feed(error())).toEqual([false]); // minute 0 is now 20 minutes old: dropped; two remain
    expect(w.t.current).toBeNull();
    expect(w.at(21).feed(error())).toEqual([true]);
    expect(w.t.current).toMatchObject({ count: 3, since: iso(T0 + 20 * MIN) });
  });
});

describe("unreadable clock readings at the shared Clock and RunnerCore boundary", () => {
  function trackerWithRawAdapter() {
    let raw: string = iso(T0);
    let fallback: Instant = iso(T0);
    const t = new ModelErrorLoopTracker("pi", { now: () => storedInstantOf(raw) ?? fallback });
    return {
      t,
      at(when: number | string, fallbackMinutes?: number) {
        raw = typeof when === "number" ? iso(T0 + when * MIN) : when;
        if (fallbackMinutes !== undefined) fallback = iso(T0 + fallbackMinutes * MIN);
        return this;
      },
      feed(...events: Record<string, unknown>[]) { return events.map((e) => t.observe(e)); },
    };
  }

  function runnerWithRawClock() {
    let raw: string = iso(T0);
    const sidecars: PiRunnerState[] = [];
    const io: RunnerIo = {
      sendRpc: () => undefined,
      mirrorLine: () => undefined,
      mirrorAppend: () => undefined,
      postActivity: () => undefined,
      writeSidecar: (s) => { sidecars.push(s); },
      sessionFileExists: () => true,
      clock: { now: () => storedInstantOf(raw) ?? systemClock.now() },
    };
    const core = new RunnerCore(io, { sessionName: "devpi-a@some-rig", nodeId: "node-1", generation: "g1", launchId: "l1" }, { runtime: "pi" });
    core.start();
    core.handlePiLine(JSON.stringify({ type: "response", id: "pi-runner-get-state", data: { sessionFile: "/state/s.jsonl", sessionId: "s1" } }));
    sidecars.length = 0;
    return {
      at(when: number | string) { raw = typeof when === "number" ? iso(T0 + when * MIN) : when; return this; },
      feed(...events: Record<string, unknown>[]) { for (const e of events) core.handlePiLine(JSON.stringify(e)); },
      loop: () => sidecars.at(-1)?.modelErrorLoop,
    };
  }

  it("parseInstant refuses non-ISO clock text with InvalidTimeValueError", () => {
    expect(() => parseInstant("not-a-time")).toThrow(InvalidTimeValueError);
    expect(() => parseInstant("bad-1")).toThrow(InvalidTimeValueError);
    expect(() => parseInstant("bad-2")).toThrow(InvalidTimeValueError);
  });

  it("a failure at an unreadable reading does not corrupt the window: ModelErrorLoopTracker and RunnerCore substitute a valid fallback Instant", () => {
    const w = trackerWithRawAdapter();
    w.at(0, 0).feed(start, error());
    // Fallback is 20m past T0, so the unreadable reading drops the stale T0 entry rather than storing NaN
    w.at("not-a-time", 20).feed(error(), error());
    expect(w.t.current).toBeNull();
    w.at(21, 21).feed(error());
    expect(w.t.current).toEqual({
      count: 3,
      total: 3,
      since: iso(T0 + 20 * MIN),
      lastAt: iso(T0 + 21 * MIN),
      lastError: "terminated",
    });

    const r = runnerWithRawClock();
    r.at("not-a-time").feed(start, error(), error(), error());
    const flag = must(r.loop());
    expect(flag.count).toBe(3);
    expect(flag.total).toBe(3);
    expect(flag.since).not.toBe("not-a-time");
    expect(flag.lastAt).not.toBe("not-a-time");
    expect(() => parseInstant(flag.since)).not.toThrow();
    expect(() => parseInstant(flag.lastAt)).not.toThrow();
  });

  it("does not throw, and a flag already raised updates cleanly with a valid fallback Instant on an unreadable reading", () => {
    const w = trackerWithRawAdapter();
    w.at(0, 0).feed(start, error(), error(), error());
    expect(() => w.at("not-a-time", 20).feed(error("late"))).not.toThrow();
    expect(w.t.current).toEqual({
      count: 1,
      total: 4,
      since: iso(T0),
      lastAt: iso(T0 + 20 * MIN),
      lastError: "late",
    });

    const r = runnerWithRawClock();
    r.at(0).feed(start, error(), error(), error());
    expect(() => { r.at("not-a-time").feed(error("late")); }).not.toThrow();
    const flag = must(r.loop());
    expect(flag.total).toBe(4);
    expect(flag.lastError).toBe("late");
    expect(flag.since).toBe(iso(T0));
    expect(flag.lastAt).not.toBe("not-a-time");
    expect(() => parseInstant(flag.lastAt)).not.toThrow();
  });

  it("two failed turns at unreadable readings still raise the given-up flag with valid fallback Instants", () => {
    const w = trackerWithRawAdapter();
    w.at("bad-1", 5).feed(start, error(), finalEnd);
    w.at("bad-2", 25).feed(start, error(), finalEnd);
    expect(w.t.current).toEqual({
      count: 1,
      total: 2,
      since: iso(T0 + 5 * MIN),
      lastAt: iso(T0 + 25 * MIN),
      lastError: "terminated",
      gaveUpAt: iso(T0 + 25 * MIN),
    });

    const r = runnerWithRawClock();
    r.at("bad-1").feed(start, error(), finalEnd);
    r.at("bad-2").feed(start, error(), finalEnd);
    const flag = must(r.loop());
    expect(flag.total).toBe(2);
    expect(flag.lastError).toBe("terminated");
    expect(flag.since).not.toBe("bad-1");
    expect(flag.lastAt).not.toBe("bad-2");
    expect(flag.gaveUpAt).toBeDefined();
    expect(() => parseInstant(flag.since)).not.toThrow();
    expect(() => parseInstant(flag.lastAt)).not.toThrow();
    expect(() => parseInstant(must(flag.gaveUpAt))).not.toThrow();
  });
});

describe("the domain state machine alone, with an in-memory clock", () => {
  function state() {
    let clock = iso(T0);
    let reads = 0;
    const st = new ModelErrorLoopState({ now: () => { reads++; return clock; } });
    return { st, at(minutes: number) { clock = iso(T0 + minutes * MIN); }, reads: () => reads };
  }

  it("reads the clock only for a failure and a give-up", () => {
    const w = state();
    w.st.turnStarted();
    w.st.assistantMessageEnded("answer", "");
    w.st.runEnded();
    w.st.runSettled();
    expect(w.reads()).toBe(0);
    w.st.turnStarted();
    w.st.assistantMessageEnded("error", "cut");
    expect(w.reads()).toBe(1);
  });

  it("three failures in the window flag; a refusal outcome counts as a failure", () => {
    const w = state();
    w.st.turnStarted();
    expect(w.st.assistantMessageEnded("error", "a")).toBe(false);
    expect(w.st.assistantMessageEnded("refusal", "content_filter")).toBe(false);
    w.at(2);
    expect(w.st.assistantMessageEnded("error", "c")).toBe(true);
    expect(w.st.current).toEqual({ count: 3, total: 3, since: iso(T0), lastAt: iso(T0 + 2 * MIN), lastError: "c" });
  });

  it.each(["incomplete", "aborted", "non_terminal"] as const)("a %s outcome is no answer: it opens no clean turn", (outcome) => {
    const w = state();
    w.st.turnStarted();
    w.st.assistantMessageEnded("error", "a");
    w.st.assistantMessageEnded("error", "b");
    w.st.assistantMessageEnded("error", "c");
    w.st.runEnded();
    w.st.turnStarted();
    w.st.assistantMessageEnded(outcome, "");
    expect(w.st.runEnded()).toBe(false);
    expect(w.st.current).not.toBeNull();
  });

  it("one run that gives up on a provider 4xx raises the flag at once with the provider-rejected reason", () => {
    const w = state();
    w.st.turnStarted();
    w.st.assistantMessageEnded("error", "400 Bad Request");
    w.at(1);
    expect(w.st.runEnded()).toBe(true);
    expect(w.st.current).toEqual({ count: 1, total: 1, since: iso(T0), lastAt: iso(T0), lastError: "400 Bad Request", gaveUpAt: iso(T0 + MIN), reason: "provider-rejected" });
  });

  it("settling with no open turn is no transition", () => {
    const w = state();
    expect(w.st.runSettled()).toBe(false);
    expect(w.st.current).toBeNull();
  });

  // workspaces-39r49 L582 (D10): an empty turn ending after an earlier aborted 4xx turn has hadErrors=false and must not raise provider-rejected.
  it("an empty turn after a settled provider 4xx turn does not raise provider-rejected", () => {
    const w = state();
    w.st.turnStarted();
    expect(w.st.assistantMessageEnded("error", "400 Bad Request")).toBe(false);
    expect(w.st.runSettled()).toBe(false);
    expect(w.st.current).toBeNull();
    w.at(1);
    w.st.turnStarted();
    expect(w.st.runEnded()).toBe(false);
    expect(w.st.current).toBeNull();
  });
});
