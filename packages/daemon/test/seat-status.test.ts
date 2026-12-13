// workspaces-0yz3: the one rule for a seat's table status, pinned rung by rung and in order. The order is the rig table's as the TUI kept it
// (hydrate.ts toAgentRow), plus model_error above needs_input where the Feed already ranked it.
import { describe, expect, it } from "vitest";
import { deriveSeatStatus, seatAttention, type SeatStatusFields, type SeatStatusName } from "../src/domain/seat-status.js";

type Seat = SeatStatusFields;

/** A running seat whose pane is quiet and whose verdict says idle: the ordinary base every rung departs from. */
const base = (over: Partial<Seat> = {}): Seat => ({
  sessionStatus: "running",
  startupStatus: "ready",
  storedStartupStatus: "ready",
  lifecycleState: "running",
  identityVerdict: null,
  heldReason: null,
  intentionallyStopped: false,
  activityState: { activity: "idle", display: "idle", needsInput: { count: 0, reason: null }, decidedBy: null, seq: 1, lastSwap: null },
  agentActivity: undefined,
  terminalActive: false,
  modelErrorLoop: undefined,
  ...over,
});

const MISSING: Seat["identityVerdict"] = { verdict: "pane_missing", reason: "session_missing" };
const MISMATCH: Seat["identityVerdict"] = { verdict: "mismatch", reason: "process_identity_mismatch" };
const LOOP = { line: "3 failed model requests in 15 min" };
const WAITING = { activity: "needs-input", display: "needs-input", needsInput: { count: 1, reason: "approve a command" }, decidedBy: "hook", seq: 2, lastSwap: null };
const WORKING = { activity: "working", display: "working", needsInput: { count: 0, reason: null }, decidedBy: null, seq: 3, lastSwap: null };

describe("deriveSeatStatus: each rung (workspaces-0yz3)", () => {
  const rows: Array<[string, Partial<Seat>, SeatStatusName]> = [
    ["a seat stopped on purpose", { intentionallyStopped: true, sessionStatus: "exited" }, "stopped"],
    ["a held seat", { heldReason: "waiting on a fix", sessionStatus: "exited" }, "held"],
    ["a confirmed-missing detached seat", { sessionStatus: "detached", identityVerdict: MISSING, lifecycleState: "recoverable" }, "detached"],
    ["a failed launch", { startupStatus: "failed", storedStartupStatus: "failed" }, "failed"],
    ["a launch that did not complete", { startupStatus: "attention_required", storedStartupStatus: "attention_required" }, "launch_blocked"],
    ["a lifecycle that needs the person", { lifecycleState: "attention_required" }, "attention_required"],
    ["an identity mismatch", { identityVerdict: MISMATCH, startupStatus: "attention_required", storedStartupStatus: "ready" }, "attention_required"],
    ["a running seat looping on model errors", { modelErrorLoop: LOOP }, "model_error"],
    ["a seat waiting on input (served display)", { activityState: WAITING }, "needs_input"],
    ["a seat waiting on input (hook only)", { activityState: undefined, agentActivity: { state: "needs_input", reason: "q" } }, "needs_input"],
    ["a working seat", { activityState: WORKING }, "active"],
    ["an idle seat", {}, "idle"],
    ["a quiet pane with no served word", { activityState: undefined, terminalActive: false }, "idle"],
    ["an active pane with no served word", { activityState: undefined, terminalActive: true }, "active"],
    ["a seat with no evidence at all", { activityState: undefined, terminalActive: null }, "unknown"],
    ["a session that is not running", { sessionStatus: "exited" }, "not_running"],
    // workspaces-6lsc (CoS ruling 2026-11-26): a seat is live only while its session is "running", the inventory's one rule (deriveNodeLifecycleState,
    // the startup down-rank, the held reason). "idle" has no writer and "unknown" is committed only inside a launch's own transaction, so either is a
    // legacy row; "ready" is not a session value at all.
    ["an idle session (no writer: a legacy row)", { sessionStatus: "idle" }, "not_running"],
    ["an unknown session (registered, not launched)", { sessionStatus: "unknown" }, "not_running"],
    ["a seat with no session", { sessionStatus: null }, "not_running"],
    ["a word outside the session set (\"ready\")", { sessionStatus: "ready" }, "not_running"],
  ];
  for (const [name, over, want] of rows) {
    it(`${name} is ${want}`, () => { expect(deriveSeatStatus(base(over)).status).toBe(want); });
  }

  it("a model-error loop is read only while the session runs", () => {
    expect(deriveSeatStatus(base({ modelErrorLoop: LOOP, sessionStatus: "exited" })).status).toBe("not_running");
  });

  it("a caller-supplied loop overrides the entry's, and null clears it", () => {
    expect(deriveSeatStatus(base(), { modelErrorLoop: LOOP }).status).toBe("model_error");
    expect(deriveSeatStatus(base({ modelErrorLoop: LOOP }), { modelErrorLoop: null }).status).toBe("idle");
  });

  it("the reason is the daemon's words, and the loop's line is carried", () => {
    expect(deriveSeatStatus(base({ modelErrorLoop: LOOP })).reason).toBe(LOOP.line);
    expect(deriveSeatStatus(base({ activityState: WAITING })).reason).toBe("approve a command");
    expect(deriveSeatStatus(base({ heldReason: "waiting on a fix", sessionStatus: "exited" })).reason).toBe("waiting on a fix");
  });
});

describe("deriveSeatStatus: the order (workspaces-0yz3)", () => {
  // Each pair holds BOTH facts true; the higher rung must win.
  const pairs: Array<[SeatStatusName, SeatStatusName, Partial<Seat>]> = [
    ["stopped", "held", { intentionallyStopped: true, heldReason: "x", sessionStatus: "exited" }],
    ["held", "detached", { heldReason: "x", sessionStatus: "detached", identityVerdict: MISSING }],
    ["detached", "failed", { sessionStatus: "detached", identityVerdict: MISSING, startupStatus: "failed", storedStartupStatus: "failed" }],
    ["failed", "launch_blocked", { startupStatus: "failed", storedStartupStatus: "attention_required" }],
    ["launch_blocked", "attention_required", { storedStartupStatus: "attention_required", startupStatus: "attention_required", lifecycleState: "attention_required" }],
    ["attention_required", "model_error", { lifecycleState: "attention_required", modelErrorLoop: LOOP }],
    ["model_error", "needs_input", { modelErrorLoop: LOOP, activityState: WAITING }],
    ["needs_input", "active", { activityState: { ...WAITING }, terminalActive: true }],
  ];
  for (const [high, low, over] of pairs) {
    it(`${high} outranks ${low}`, () => { expect(deriveSeatStatus(base(over)).status).toBe(high); });
  }

  // verify-screen N1 (0yz3a review): the held guard and the detached rung's exclusions, each pinned by the row that fails without it.
  it("a held seat whose lifecycle says attention_required reads held (held outranks the lifecycle: an accepted change)", () => {
    expect(deriveSeatStatus(base({ heldReason: "x", sessionStatus: "exited", lifecycleState: "attention_required" })).status).toBe("held");
  });
  it("a held seat whose launch did not complete reads launch_blocked, not held (the guard's !launchBlocked)", () => {
    expect(deriveSeatStatus(base({ heldReason: "x", sessionStatus: "exited", startupStatus: "attention_required", storedStartupStatus: "attention_required" })).status).toBe("launch_blocked");
  });
  // workspaces-6lsc: the held guard compares no session word. "failed" and "stopped" are not session values (domain/session-status.ts), so the
  // exclusions it had for them never fired; a held seat is held whatever its session says, unless a rung above decides.
  it("a held seat is held whatever its session word, the words outside the session set included", () => {
    for (const sessionStatus of ["exited", "detached", "unknown", null, "failed", "stopped"]) {
      expect(deriveSeatStatus(base({ heldReason: "x", sessionStatus })).status, String(sessionStatus)).toBe("held");
    }
  });
  it("a confirmed-missing detached seat whose lifecycle says attention_required reads attention_required, not detached", () => {
    expect(deriveSeatStatus(base({ sessionStatus: "detached", identityVerdict: MISSING, lifecycleState: "attention_required" })).status).toBe("attention_required");
  });

  it("a held seat whose launch failed reads failed, not held (a failure has no supervening hold)", () => {
    expect(deriveSeatStatus(base({ heldReason: "x", startupStatus: "failed", storedStartupStatus: "failed", sessionStatus: "exited" })).status).toBe("failed");
  });

  it("an identity down-rank on a running seat is attention_required, not a blocked launch (the stored startup status decides)", () => {
    const seat = base({ identityVerdict: MISMATCH, startupStatus: "attention_required", storedStartupStatus: "ready" });
    expect(deriveSeatStatus(seat).status).toBe("attention_required");
  });
});

// workspaces-4yvf: an identity verdict down-ranks only a RUNNING seat, the rule deriveNodeLifecycleState and the entry's startupStatus already
// use (identityVerdictDownranksRunning). A verdict left on a seat whose session no longer runs (applicableVerdict keeps one while the session
// name and the pane are unchanged) is not a reason to call it: the seat reads its session, and the rig count drops it (-1 per such seat).
describe("deriveSeatStatus: the identity down-rank reads a running seat only (workspaces-4yvf)", () => {
  const PANE_PID_GONE: Seat["identityVerdict"] = { verdict: "pane_missing", reason: "pane_pid_gone" };
  const NOT_RUNNING: Array<Seat["sessionStatus"]> = ["exited", "detached", "superseded", "idle", "unknown", null];
  it("a mismatch or pane-missing verdict on a seat that is not running reads not_running, not attention_required", () => {
    for (const sessionStatus of NOT_RUNNING) for (const identityVerdict of [MISMATCH, PANE_PID_GONE]) {
      const seat = base({ sessionStatus, identityVerdict, lifecycleState: "detached" });
      expect(deriveSeatStatus(seat).status, `${String(sessionStatus)} ${identityVerdict?.verdict}`).toBe("not_running");
    }
  });
  it("the same verdicts on a running seat still read attention_required, with the verdict's words", () => {
    for (const identityVerdict of [MISMATCH, PANE_PID_GONE]) {
      const status = deriveSeatStatus(base({ identityVerdict, lifecycleState: "attention_required" }));
      expect(status).toMatchObject({ status: "attention_required", decidedBy: "the seat's identity verdict" });
    }
  });
  it("a seat that is not running with such a verdict needs no one (the rig count and the Feed drop it)", () => {
    const facts = { modelErrorLoop: null, waitsOnInput: () => false };
    expect(seatAttention(base({ sessionStatus: "exited", identityVerdict: MISMATCH, lifecycleState: "detached" }), facts)).toBeNull();
    expect(seatAttention(base({ identityVerdict: MISMATCH, lifecycleState: "attention_required" }), facts)).toMatchObject({ kind: "attention-required" });
  });
});

// workspaces-de3o: the needs_input rung reads the one rule the rig count and the Feed use (seatWaitsOnInput): the ARBITRATED answer when it has
// one, else the hook. The served activityState carries that answer as needsInputSignal: true (waiting), false (an authoritative rung observed it
// clear, which wins over a hook that still says needs_input) or null (no answer: the hook decides). An entry served without the field (an older
// enrichment) has no evidence of a clear, so only a positive count answers.
describe("deriveSeatStatus: needs_input is the arbitrated answer first, as the count reads it (workspaces-de3o)", () => {
  const IDLE = { activity: "idle", display: "idle", needsInput: { count: 0, reason: null }, decidedBy: null, seq: 1, lastSwap: null };
  const HOOK_WAITS = { state: "needs_input" as const, reason: "the hook asks" };
  it("an arbitrated clear (observed) wins over a hook that still says needs_input", () => {
    expect(deriveSeatStatus(base({ activityState: { ...IDLE, needsInputSignal: false }, agentActivity: HOOK_WAITS })).status).toBe("idle");
  });
  it("with no arbitrated answer the hook decides, and its reason and source are named", () => {
    for (const activityState of [{ ...IDLE, needsInputSignal: null }, IDLE, null, undefined]) {
      expect(deriveSeatStatus(base({ activityState, agentActivity: HOOK_WAITS }))).toMatchObject({ status: "needs_input", reason: "the hook asks", decidedBy: "the seat's runtime hook" });
    }
  });
  // workspaces-sa8q (verify-screen N1, survivor L12): in the hook branch the reason is the HOOK's alone. No producer serves a count-0 needsInput
  // with a reason (the census in activity-needs-input-producers-census.test.ts), so the two cannot differ today; this pins the choice for the day one does:
  // a count of 0 is "not waiting", and its reason is not a reason to wait.
  it("in the hook branch a count-0 needsInput's reason never replaces the hook's", () => {
    const stale = { ...IDLE, needsInput: { count: 0, reason: "stale arbitrated reason" } };
    for (const needsInputSignal of [null, undefined]) {
      expect(deriveSeatStatus(base({ activityState: { ...stale, needsInputSignal }, agentActivity: HOOK_WAITS })))
        .toMatchObject({ status: "needs_input", reason: "the hook asks", decidedBy: "the seat's runtime hook" });
    }
  });
  it("an arbitrated wait reads needs_input from the arbitrated state, whatever the hook says", () => {
    for (const agentActivity of [HOOK_WAITS, { state: "idle" as const, reason: "q" }, undefined]) {
      expect(deriveSeatStatus(base({ activityState: { ...WAITING, needsInputSignal: true }, agentActivity }))).toMatchObject({ status: "needs_input", reason: "approve a command", decidedBy: "the arbitrated seat state" });
    }
  });
  it("the whole table: needs_input exactly when the arbitrated answer is true, or it has none and the hook says needs_input", () => {
    const answers: Array<[string, Seat["activityState"], boolean | null]> = [
      ["true", { ...WAITING, needsInputSignal: true }, true], ["false", { ...IDLE, needsInputSignal: false }, false],
      ["null", { ...IDLE, needsInputSignal: null }, null], ["absent, count 0", IDLE, null], ["absent, count 1", WAITING, true],
      ["no state", null, null], ["not wired", undefined, null],
    ];
    const hooks: Array<[string, Seat["agentActivity"]]> = [["waits", HOOK_WAITS], ["idle", { state: "idle", reason: "q" }], ["running", { state: "running", reason: "q" }], ["none", undefined]];
    for (const [a, activityState, answer] of answers) for (const [h, agentActivity] of hooks) {
      const want = answer ?? agentActivity?.state === "needs_input";
      expect(deriveSeatStatus(base({ activityState, agentActivity })).status === "needs_input", `answer ${a}, hook ${h}`).toBe(want);
    }
  });
});
