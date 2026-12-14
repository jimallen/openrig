// workspaces-pocg.9.7 U12c-4b: the resume-identity DECISION (src/domain/resume-identity.ts) as values in, plan out: no port, no fake, no database. Each row pins one branch of the policy table in the
// file header. The facts are what the adapter reads in one transaction (adapter rows: session-records-resume.test.ts); the end-to-end rows (routes, real database) stay in
// resume-identity-attribution.test.ts. Time is not an input: the decision reads no clock. A few rows at the end drive attributeResumeIdentity, which reads the snapshot and applies the plan.
import { describe, expect, it } from "vitest";
import { UNAVAILABLE_SESSION_RECORDS, type SessionRecords } from "../src/domain/session-records.js";
import {
  admitSessionIdentity, attributeResumeIdentity, decideResumeIdentity, planClaudeLaunch, recordHookResumeIdentity,
  type LaunchStanding, type ResumeIdentityFacts, type ResumeIdentityPlan, type ResumeIdentityReport, type ResumeLaunchPlan,
} from "../src/domain/resume-identity.js";
import type { HookResumeIdentity } from "../src/domain/session-registry.js";
import type { NodeId } from "../src/domain/node-id.js";
import { processStart } from "./helpers/process-start-stamp.js";

const SEAT = "seat-1" as NodeId;
const CURRENT = "gen-current";

const facts = (over: Partial<ResumeIdentityFacts> = {}): ResumeIdentityFacts => ({
  tenure: { readable: true, currentGeneration: CURRENT, generationRegistered: true },
  forkClaimsHeldToken: false, tokenHeldByAnotherRow: false, armedLaunch: null, inFlight: null, ...over,
});
const tenure = (currentGeneration: string | null, generationRegistered: boolean): ResumeIdentityFacts["tenure"] => ({ readable: true, currentGeneration, generationRegistered });
const report = (over: Partial<ResumeIdentityReport> = {}): ResumeIdentityReport =>
  ({ sessionId: "s1", nodeId: SEAT, runtime: "codex", type: "codex_id", token: "tok", generation: CURRENT, ...over });
const WRITE: ResumeIdentityPlan = { action: "write", type: "codex_id", token: "tok", launch: null };
const NOTHING: ResumeIdentityPlan = { action: "nothing" };

describe("hook policy: where the generation stands", () => {
  it("current: written at hook rank for a non-Claude runtime", () => {
    expect(decideResumeIdentity(facts(), report())).toEqual(WRITE);
  });
  it("current, Claude with evidence: the write carries the launch plan", () => {
    const claude = { source: "resume", currentGeneration: true, resumeLaunchFirst: true };
    expect(decideResumeIdentity(facts({ armedLaunch: "T1" }), report({ runtime: "claude-code", type: "claude_id", claude })))
      .toEqual({ action: "write", type: "claude_id", token: "tok", launch: { consumeLaunch: true, rotation: null } });
  });
  it("a runtime other than Claude never takes a launch plan, even when evidence rides along", () => {
    expect(decideResumeIdentity(facts({ armedLaunch: "T1" }), report({ claude: { source: "resume", currentGeneration: true, resumeLaunchFirst: true } }))).toEqual(WRITE);
  });
  it("Claude WITHOUT evidence is the plain write (no launch plan)", () => {
    expect(decideResumeIdentity(facts({ armedLaunch: "T1" }), report({ runtime: "claude-code", type: "claude_id" })))
      .toEqual({ action: "write", type: "claude_id", token: "tok", launch: null });
  });
  it("no generation named: written as today (a seat OpenRig did not launch)", () => {
    expect(decideResumeIdentity(facts({ tenure: tenure(null, false) }), report({ generation: null }))).toEqual(WRITE);
  });
  it("superseded (registered, not current): written nowhere", () => {
    expect(decideResumeIdentity(facts(), report({ generation: "gen-old" }))).toEqual(NOTHING);
  });
  it("launching: the identity is HELD for that generation, written nowhere", () => {
    const claude = { source: "startup", currentGeneration: false, resumeLaunchFirst: true };
    expect(decideResumeIdentity(facts({ tenure: tenure(CURRENT, false), inFlight: "gen-new" }), report({ generation: "gen-new", claude })))
      .toEqual({ action: "hold", generation: "gen-new", identity: { runtime: "codex", type: "codex_id", token: "tok", claude } });
  });
  it("a generation both registered on the seat AND in flight is superseded, never held", () => {
    expect(decideResumeIdentity(facts({ tenure: tenure(CURRENT, true), inFlight: "gen-x" }), report({ generation: "gen-x" }))).toEqual(NOTHING);
  });
  it("launching with a null token holds nothing", () => {
    expect(decideResumeIdentity(facts({ tenure: tenure(CURRENT, false), inFlight: "gen-new" }), report({ generation: "gen-new", token: null }))).toEqual(NOTHING);
  });
  it("foreign (not registered, not in flight, the seat has a tenure): nothing, held nowhere", () => {
    expect(decideResumeIdentity(facts({ tenure: tenure(CURRENT, false) }), report({ generation: "gen-forgotten" }))).toEqual(NOTHING);
  });
  it("unknown (the seat has no tenure row): written as today", () => {
    expect(decideResumeIdentity(facts({ tenure: tenure(null, false) }), report({ generation: "gen-x" }))).toEqual(WRITE);
  });
  it("a ledger read that fails, the seat has another session row: foreign, nothing", () => {
    expect(decideResumeIdentity(facts({ tenure: { readable: false, seatHasOtherSession: true } }), report())).toEqual(NOTHING);
  });
  it("a ledger read that fails and the other-session fact is unreadable too (null): foreign, nothing (N1)", () => {
    expect(decideResumeIdentity(facts({ tenure: { readable: false, seatHasOtherSession: null } }), report())).toEqual(NOTHING);
  });
  it("a ledger read that fails, the hook's own row is the only one: unknown, written", () => {
    expect(decideResumeIdentity(facts({ tenure: { readable: false, seatHasOtherSession: false } }), report())).toEqual(WRITE);
  });
  it("a ledger read that fails while that generation is in flight: still launching, held", () => {
    expect(decideResumeIdentity(facts({ tenure: { readable: false, seatHasOtherSession: true }, inFlight: CURRENT }), report()).action).toBe("hold");
  });
});

describe("runner policy (Pi, OMP)", () => {
  const pi = (over: Partial<ResumeIdentityReport> = {}): ResumeIdentityReport => report({ runtime: "pi", type: "pi_session_file", ...over });
  const WRITE_PI: ResumeIdentityPlan = { action: "write", type: "pi_session_file", token: "tok", launch: null };
  it("the current registered occupant is accepted and written", () => {
    expect(decideResumeIdentity(facts(), pi())).toEqual(WRITE_PI);
  });
  it("no generation named: generation_unverifiable", () => {
    expect(decideResumeIdentity(facts(), pi({ generation: null }))).toEqual({ action: "refuse", refused: "generation_unverifiable" });
  });
  it("no current tenure: generation_unresolvable", () => {
    expect(decideResumeIdentity(facts({ tenure: tenure(null, false) }), pi())).toEqual({ action: "refuse", refused: "generation_unresolvable" });
  });
  it("a generation the seat never registered, a launch in flight included: generation_unresolvable, nothing held", () => {
    expect(decideResumeIdentity(facts({ tenure: tenure(CURRENT, false), inFlight: "gen-new" }), pi({ generation: "gen-new" }))).toEqual({ action: "refuse", refused: "generation_unresolvable" });
  });
  it("registered but not current: generation_mismatch", () => {
    expect(decideResumeIdentity(facts(), pi({ generation: "gen-old" }))).toEqual({ action: "refuse", refused: "generation_mismatch" });
  });
  it("an unreadable ledger answers generation_resolver_error, even for a post that names no generation", () => {
    expect(decideResumeIdentity(facts({ tenure: { readable: false, seatHasOtherSession: true } }), pi({ generation: null }))).toEqual({ action: "refuse", refused: "generation_resolver_error" });
  });
  it("accepted with token null: judged, written nowhere", () => {
    expect(decideResumeIdentity(facts(), pi({ token: null }))).toEqual(NOTHING);
  });
});

describe("the fork-only rule, under either policy", () => {
  it("a fork claiming an id another row holds: nothing", () => {
    expect(decideResumeIdentity(facts({ forkClaimsHeldToken: true }), report())).toEqual(NOTHING);
  });
  it("the fork state unreadable, another row holds the id: nothing", () => {
    expect(decideResumeIdentity(facts({ forkClaimsHeldToken: null, tokenHeldByAnotherRow: true }), report())).toEqual(NOTHING);
  });
  it("the fork state unreadable, no other row holds the id: written", () => {
    expect(decideResumeIdentity(facts({ forkClaimsHeldToken: null, tokenHeldByAnotherRow: false }), report())).toEqual(WRITE);
  });
  it("both reads unreadable: fail closed, nothing", () => {
    expect(decideResumeIdentity(facts({ forkClaimsHeldToken: null, tokenHeldByAnotherRow: null }), report())).toEqual(NOTHING);
  });
  it("the runner policy applies it too, after its generation gate", () => {
    expect(decideResumeIdentity(facts({ forkClaimsHeldToken: true }), report({ runtime: "pi", type: "pi_session_file" }))).toEqual(NOTHING);
  });
});

describe("planClaudeLaunch: the launch a Claude write settles", () => {
  const ev = (over: Partial<Parameters<typeof planClaudeLaunch>[2]> = {}): Parameters<typeof planClaudeLaunch>[2] => ({ source: "resume", currentGeneration: true, resumeLaunch: "T1", resumeLaunchFirst: true, launchedProcess: { pid: 7, startedAt: processStart("Sat Jan  1 12:00:00 2000") }, ...over });
  const none: ResumeLaunchPlan = { consumeLaunch: false, rotation: null };
  it("nothing armed: nothing consumed, no rotation", () => {
    expect(planClaudeLaunch(null, "T2", ev())).toEqual(none);
  });
  it("armed, the current generation, the marker and the process agree, a different id: consumed, the rotation proven with the process", () => {
    expect(planClaudeLaunch("T1", "T2", ev())).toEqual({ consumeLaunch: true, rotation: { from: "T1", process: { pid: 7, startedAt: "Sat Jan  1 12:00:00 2000" } } });
  });
  it("a hook of another generation consumes nothing (o9o.72)", () => {
    expect(planClaudeLaunch("T1", "T2", ev({ currentGeneration: false }))).toEqual(none);
  });
  it("an unknown launching process leaves the launch armed (o9o.72)", () => {
    expect(planClaudeLaunch("T1", "T2", ev({ launchedProcess: null, launchedProcessUnknown: true }))).toEqual(none);
  });
  it("an unknown flag with the process present still consumes", () => {
    expect(planClaudeLaunch("T1", "T2", ev({ launchedProcessUnknown: true })).consumeLaunch).toBe(true);
  });
  it("consumed without proof: no process, a different marker, a source other than resume, or the same id", () => {
    expect(planClaudeLaunch("T1", "T2", ev({ launchedProcess: null }))).toEqual({ consumeLaunch: true, rotation: null });
    expect(planClaudeLaunch("T1", "T2", ev({ resumeLaunch: "T9" }))).toEqual({ consumeLaunch: true, rotation: null });
    expect(planClaudeLaunch("T1", "T2", ev({ source: "startup" }))).toEqual({ consumeLaunch: true, rotation: null });
    expect(planClaudeLaunch("T1", " T1 ", ev())).toEqual({ consumeLaunch: true, rotation: null });
  });
  it("the marker is compared trimmed", () => {
    expect(planClaudeLaunch("T1", "T2", ev({ resumeLaunch: " T1 " })).rotation?.from).toBe("T1");
  });
});

describe("attributeResumeIdentity: read the snapshot, decide, apply", () => {
  interface Calls { facts: unknown[]; writes: string[]; holds: { generation: string; identity: HookResumeIdentity }[] }
  function fixture(f: ResumeIdentityFacts): { records: SessionRecords; launches: LaunchStanding; calls: Calls } {
    const calls: Calls = { facts: [], writes: [], holds: [] };
    const { inFlight, ...recordFacts } = f;
    const records: SessionRecords = {
      ...UNAVAILABLE_SESSION_RECORDS,
      resumeIdentityFacts: (q) => { calls.facts.push(q); return recordFacts; },
      applyResumeIdentityWrite: (session, type, token, launch) => { calls.writes.push(`${session}:${type}:${token}:${JSON.stringify(launch)}`); return true; },
    };
    const launches: LaunchStanding = {
      inFlight: () => inFlight,
      hold: (_seat, generation, identity) => { calls.holds.push({ generation, identity }); return true; },
    };
    return { records, launches, calls };
  }
  it("asks the port ONE question about the report, then applies a write through it", () => {
    const x = fixture(facts());
    expect(attributeResumeIdentity(x.records, x.launches, report())).toEqual({ refused: null, written: true });
    expect(x.calls.facts).toEqual([{ seat: SEAT, session: "s1", generation: CURRENT, type: "codex_id", token: "tok" }]);
    expect(x.calls.writes).toEqual(["s1:codex_id:tok:null"]);
  });
  it("a hold goes to the ledger and writes nothing", () => {
    const x = fixture(facts({ tenure: tenure(CURRENT, false), inFlight: "gen-new" }));
    expect(attributeResumeIdentity(x.records, x.launches, report({ generation: "gen-new" }))).toEqual({ refused: null, written: false });
    expect(x.calls.holds.map((h) => h.generation)).toEqual(["gen-new"]);
    expect(x.calls.writes).toEqual([]);
  });
  it("a refusal and nothing both write nothing and hold nothing", () => {
    const refused = fixture(facts({ tenure: tenure(null, false) }));
    expect(attributeResumeIdentity(refused.records, refused.launches, report({ runtime: "pi", type: "pi_session_file" }))).toEqual({ refused: "generation_unresolvable" });
    const nothing = fixture(facts());
    expect(attributeResumeIdentity(nothing.records, nothing.launches, report({ generation: "gen-old" }))).toEqual({ refused: null, written: false });
    expect([...refused.calls.writes, ...nothing.calls.writes, ...refused.calls.holds, ...nothing.calls.holds]).toEqual([]);
  });
  it("the Claude launch plan is carried into the write", () => {
    const x = fixture(facts({ armedLaunch: "T1" }));
    attributeResumeIdentity(x.records, x.launches, report({ runtime: "claude-code", type: "claude_id", token: "T2", claude: { source: "resume", currentGeneration: true, resumeLaunch: "T1", resumeLaunchFirst: true, launchedProcess: { pid: 7, startedAt: processStart("Sat Jan  1 12:00:00 2000") } } }));
    expect(x.calls.writes).toEqual(['s1:claude_id:T2:{"consumeLaunch":true,"rotation":{"from":"T1","process":{"pid":7,"startedAt":"Sat Jan  1 12:00:00 2000"}}}']);
  });
});

describe("recordHookResumeIdentity", () => {
  const run = (f: ResumeIdentityFacts, input: Parameters<typeof recordHookResumeIdentity>[2]): boolean => {
    const { inFlight, ...recordFacts } = f;
    const records: SessionRecords = { ...UNAVAILABLE_SESSION_RECORDS, resumeIdentityFacts: () => recordFacts, applyResumeIdentityWrite: () => true };
    return recordHookResumeIdentity(records, { inFlight: () => inFlight, hold: () => true }, input);
  };
  it("true only when an id was written; a non-write is false", () => {
    expect(run(facts(), { runtime: "codex", type: "codex_id", token: "t", sessionId: "s1", nodeId: SEAT, generation: CURRENT })).toBe(true);
    expect(run(facts(), { runtime: "codex", type: "codex_id", token: "t", sessionId: "s1", nodeId: SEAT, generation: "gen-old" })).toBe(false);
  });
  it("is not a refusal-as-true: a runner refusal is false", () => {
    expect(run(facts({ tenure: tenure(null, false) }), { runtime: "pi", type: "pi_session_file", token: "t", sessionId: "s1", nodeId: SEAT, generation: CURRENT })).toBe(false);
  });
});

// workspaces-43k2.10 (nzmp F124): the admission of a posted session identity is the domain's; the route only maps the outcome.
describe("admitSessionIdentity: a posted identity is the seat's", () => {
  it.each(["claude-code", "codex", "pi", "terminal"])("%s seat, claim names %s: admitted as the seat's runtime", (rt) => {
    expect(admitSessionIdentity(rt, rt)).toEqual({ admitted: true, runtime: rt });
  });

  it.each(["claude-code", "codex", "pi", "terminal"])("%s seat, no claim: admitted as the seat's runtime, not a default", (rt) => {
    expect(admitSessionIdentity(null, rt)).toEqual({ admitted: true, runtime: rt });
  });

  it("seat with no stored runtime, no claim: admitted with the runtime unknown (null)", () => {
    expect(admitSessionIdentity(null, null)).toEqual({ admitted: true, runtime: null });
  });

  it.each(["omp", "pda"])("a claim naming the retired %s runtime is refused, even against a seat that runs it", (rt) => {
    expect(admitSessionIdentity(rt, rt)).toEqual({ admitted: false, refusal: "runtime_retired", retired: rt });
    expect(admitSessionIdentity(rt, "codex")).toEqual({ admitted: false, refusal: "runtime_retired", retired: rt });
  });

  it.each(["omp", "pda"])("a %s seat is refused with no claim and with any claim, naming the stored runtime", (rt) => {
    expect(admitSessionIdentity(null, rt)).toEqual({ admitted: false, refusal: "runtime_retired", retired: rt });
    expect(admitSessionIdentity("codex", rt)).toEqual({ admitted: false, refusal: "runtime_retired", retired: rt });
  });

  it("a claim naming another runtime than the seat's is refused as a mismatch, also against a seat with no stored runtime", () => {
    expect(admitSessionIdentity("codex", "claude-code")).toEqual({ admitted: false, refusal: "runtime_mismatch" });
    expect(admitSessionIdentity("Claude-Code", "claude-code")).toEqual({ admitted: false, refusal: "runtime_mismatch" });
    expect(admitSessionIdentity("codex", null)).toEqual({ admitted: false, refusal: "runtime_mismatch" });
  });
});
