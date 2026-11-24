// workspaces-pocg.9.7 U12c-4b: the resume-identity decision as a DOMAIN function (src/domain/resume-identity.ts), driven through in-memory fakes of its outbound ports
// (SessionRecords and LaunchStanding), no database. Each row pins one branch of the policy table in the file header; the end-to-end rows (routes, real database) stay in
// resume-identity-attribution.test.ts. Time is not an input: the decision reads no clock.
import { describe, expect, it } from "vitest";
import { UNAVAILABLE_SESSION_RECORDS, type SessionRecords } from "../src/domain/session-records.js";
import { decideResumeIdentity, recordHookResumeIdentity, type LaunchStanding } from "../src/domain/resume-identity.js";
import type { HookResumeIdentity, OccupantTenure } from "../src/domain/session-registry.js";
import type { NodeId } from "../src/domain/node-id.js";

const SEAT = "seat-1" as NodeId;
const CURRENT = "gen-current";
const TENURE: OccupantTenure = { id: "t1", nodeId: SEAT, generationOrdinal: 2, generationUuid: CURRENT, kind: "initial", nativeSessionIdAtBoot: null, bootAt: "2020-01-01 00:00:00", conversationUuid: CURRENT };

interface Calls { writes: string[]; claudeWrites: string[]; holds: Array<{ generation: string; identity: HookResumeIdentity }> }

interface Setup {
  current?: OccupantTenure | null;
  registered?: string[];
  inFlight?: string | null;
  tenureThrows?: boolean;
  otherSession?: boolean;
  forkClaims?: boolean | "throws";
  heldElsewhere?: boolean | "throws";
}

function fixture(s: Setup = {}): { records: SessionRecords; launches: LaunchStanding; calls: Calls } {
  const calls: Calls = { writes: [], claudeWrites: [], holds: [] };
  const records: SessionRecords = {
    ...UNAVAILABLE_SESSION_RECORDS,
    currentTenureOf: () => { if (s.tenureThrows) throw new Error("ledger"); return s.current === undefined ? TENURE : s.current; },
    generationRegisteredOn: (_seat, generation) => { if (s.tenureThrows) throw new Error("ledger"); return (s.registered ?? [CURRENT]).includes(generation); },
    seatHasOtherSession: () => s.otherSession ?? false,
    isForkClaimingHeldToken: () => { if (s.forkClaims === "throws") throw new Error("fork state"); return s.forkClaims ?? false; },
    isTokenHeldByAnotherRow: () => { if (s.heldElsewhere === "throws") throw new Error("sessions"); return s.heldElsewhere ?? false; },
    writeResumeToken: (session, type, token) => { calls.writes.push(`${session}:${type}:${token}`); return { written: true as const }; },
    recordHookSessionIdentity: (session, type, token) => { calls.claudeWrites.push(`${session}:${type}:${token}`); return true; },
  };
  const launches: LaunchStanding = {
    inFlight: () => s.inFlight ?? null,
    hold: (_seat, generation, identity) => { if (s.inFlight !== generation) return false; calls.holds.push({ generation, identity }); return true; },
  };
  return { records, launches, calls };
}

const report = (over: Partial<Parameters<typeof decideResumeIdentity>[2]> = {}): Parameters<typeof decideResumeIdentity>[2] =>
  ({ sessionId: "s1", nodeId: SEAT, runtime: "codex", type: "codex_id", token: "tok", generation: CURRENT, ...over });

describe("hook policy: where the generation stands", () => {
  it("current: written at hook rank for a non-Claude runtime", () => {
    const f = fixture();
    expect(decideResumeIdentity(f.records, f.launches, report())).toEqual({ refused: null, written: true });
    expect(f.calls.writes).toEqual(["s1:codex_id:tok"]);
  });
  it("current, Claude with evidence: through recordHookSessionIdentity, not the plain write", () => {
    const f = fixture();
    const claude = { source: "resume", currentGeneration: true };
    expect(decideResumeIdentity(f.records, f.launches, report({ runtime: "claude-code", type: "claude_id", claude }))).toEqual({ refused: null, written: true });
    expect(f.calls.claudeWrites).toEqual(["s1:claude_id:tok"]);
    expect(f.calls.writes).toEqual([]);
  });
  it("Claude WITHOUT evidence takes the plain write", () => {
    const f = fixture();
    decideResumeIdentity(f.records, f.launches, report({ runtime: "claude-code", type: "claude_id" }));
    expect(f.calls.claudeWrites).toEqual([]);
    expect(f.calls.writes).toEqual(["s1:claude_id:tok"]);
  });
  it("no generation named: written as today (a seat OpenRig did not launch)", () => {
    const f = fixture({ current: null });
    expect(decideResumeIdentity(f.records, f.launches, report({ generation: null }))).toEqual({ refused: null, written: true });
  });
  it("superseded (registered, not current): written nowhere", () => {
    const f = fixture({ registered: [CURRENT, "gen-old"] });
    expect(decideResumeIdentity(f.records, f.launches, report({ generation: "gen-old" }))).toEqual({ refused: null, written: false });
    expect(f.calls.writes).toEqual([]);
  });
  it("launching: the identity is HELD for that generation, written nowhere", () => {
    const f = fixture({ inFlight: "gen-new" });
    expect(decideResumeIdentity(f.records, f.launches, report({ generation: "gen-new", claude: { source: "startup", currentGeneration: false } }))).toEqual({ refused: null, written: false });
    expect(f.calls.writes).toEqual([]);
    expect(f.calls.holds).toEqual([{ generation: "gen-new", identity: { runtime: "codex", type: "codex_id", token: "tok", claude: { source: "startup", currentGeneration: false } } }]);
  });
  it("a generation both registered on the seat AND in flight is superseded, never held", () => {
    const f = fixture({ registered: [CURRENT, "gen-x"], inFlight: "gen-x" });
    expect(decideResumeIdentity(f.records, f.launches, report({ generation: "gen-x" }))).toEqual({ refused: null, written: false });
    expect(f.calls.holds).toEqual([]);
  });
  it("launching with a null token holds nothing", () => {
    const f = fixture({ inFlight: "gen-new" });
    expect(decideResumeIdentity(f.records, f.launches, report({ generation: "gen-new", token: null }))).toEqual({ refused: null, written: false });
    expect(f.calls.holds).toEqual([]);
  });
  it("foreign (not registered, not in flight, the seat has a tenure): written nowhere, held nowhere", () => {
    const f = fixture();
    expect(decideResumeIdentity(f.records, f.launches, report({ generation: "gen-forgotten" }))).toEqual({ refused: null, written: false });
    expect(f.calls.writes).toEqual([]);
    expect(f.calls.holds).toEqual([]);
  });
  it("unknown (the seat has no tenure row): written as today", () => {
    const f = fixture({ current: null, registered: [] });
    expect(decideResumeIdentity(f.records, f.launches, report({ generation: "gen-x" }))).toEqual({ refused: null, written: true });
  });
  it("a ledger read that fails, the seat has another session row: foreign, written nowhere", () => {
    const f = fixture({ tenureThrows: true, otherSession: true });
    expect(decideResumeIdentity(f.records, f.launches, report())).toEqual({ refused: null, written: false });
    expect(f.calls.writes).toEqual([]);
  });
  it("a ledger read that fails, the hook's own row is the only one: unknown, written", () => {
    const f = fixture({ tenureThrows: true, otherSession: false });
    expect(decideResumeIdentity(f.records, f.launches, report())).toEqual({ refused: null, written: true });
  });
  it("a ledger read that fails while that generation is in flight: still launching, held", () => {
    const f = fixture({ tenureThrows: true, inFlight: CURRENT });
    expect(decideResumeIdentity(f.records, f.launches, report())).toEqual({ refused: null, written: false });
    expect(f.calls.holds.length).toBe(1);
  });
});

describe("runner policy (Pi, OMP)", () => {
  const pi = (over: Partial<Parameters<typeof decideResumeIdentity>[2]> = {}) => report({ runtime: "pi", type: "pi_session_file", ...over });
  it("the current registered occupant is accepted and written", () => {
    const f = fixture();
    expect(decideResumeIdentity(f.records, f.launches, pi())).toEqual({ refused: null, written: true });
  });
  it("no generation named: generation_unverifiable", () => {
    expect(decideResumeIdentity(fixture().records, fixture().launches, pi({ generation: null }))).toEqual({ refused: "generation_unverifiable" });
  });
  it("no current tenure: generation_unresolvable", () => {
    const f = fixture({ current: null });
    expect(decideResumeIdentity(f.records, f.launches, pi())).toEqual({ refused: "generation_unresolvable" });
  });
  it("a generation the seat never registered, a launch in flight included: generation_unresolvable, and nothing is held", () => {
    const f = fixture({ inFlight: "gen-new" });
    expect(decideResumeIdentity(f.records, f.launches, pi({ generation: "gen-new" }))).toEqual({ refused: "generation_unresolvable" });
    expect(f.calls.holds).toEqual([]);
  });
  it("registered but not current: generation_mismatch", () => {
    const f = fixture({ registered: [CURRENT, "gen-old"] });
    expect(decideResumeIdentity(f.records, f.launches, pi({ generation: "gen-old" }))).toEqual({ refused: "generation_mismatch" });
  });
  it("an unreadable ledger answers generation_resolver_error, even for a post that names no generation", () => {
    const f = fixture({ tenureThrows: true });
    expect(decideResumeIdentity(f.records, f.launches, pi({ generation: null }))).toEqual({ refused: "generation_resolver_error" });
  });
  it("accepted with token null: judged, written nowhere", () => {
    const f = fixture();
    expect(decideResumeIdentity(f.records, f.launches, pi({ token: null }))).toEqual({ refused: null, written: false });
    expect(f.calls.writes).toEqual([]);
  });
});

describe("the fork-only rule, under either policy", () => {
  it("a fork claiming an id another row holds: refused, nothing written", () => {
    const f = fixture({ forkClaims: true });
    expect(decideResumeIdentity(f.records, f.launches, report())).toEqual({ refused: null, written: false });
    expect(f.calls.writes).toEqual([]);
  });
  it("the fork state unreadable, another row holds the id: refused", () => {
    const f = fixture({ forkClaims: "throws", heldElsewhere: true });
    expect(decideResumeIdentity(f.records, f.launches, report())).toEqual({ refused: null, written: false });
  });
  it("the fork state unreadable, no other row holds the id: written", () => {
    const f = fixture({ forkClaims: "throws", heldElsewhere: false });
    expect(decideResumeIdentity(f.records, f.launches, report())).toEqual({ refused: null, written: true });
  });
  it("both reads unreadable: fail closed, nothing written", () => {
    const f = fixture({ forkClaims: "throws", heldElsewhere: "throws" });
    expect(decideResumeIdentity(f.records, f.launches, report())).toEqual({ refused: null, written: false });
    expect(f.calls.writes).toEqual([]);
  });
  it("the runner policy applies it too, after its generation gate", () => {
    const f = fixture({ forkClaims: true });
    expect(decideResumeIdentity(f.records, f.launches, report({ runtime: "pi", type: "pi_session_file" }))).toEqual({ refused: null, written: false });
  });
});

describe("recordHookResumeIdentity", () => {
  it("true only when an id was written; a refusal and a non-write are false", () => {
    expect(recordHookResumeIdentity(fixture().records, fixture().launches, { runtime: "codex", type: "codex_id", token: "t", sessionId: "s1", nodeId: SEAT, generation: CURRENT })).toBe(true);
    const sup = fixture({ registered: [CURRENT, "gen-old"] });
    expect(recordHookResumeIdentity(sup.records, sup.launches, { runtime: "codex", type: "codex_id", token: "t", sessionId: "s1", nodeId: SEAT, generation: "gen-old" })).toBe(false);
  });
  it("is not a refusal-as-true: a runner refusal is false", () => {
    const f = fixture({ current: null });
    expect(recordHookResumeIdentity(f.records, f.launches, { runtime: "pi", type: "pi_session_file", token: "t", sessionId: "s1", nodeId: SEAT, generation: CURRENT })).toBe(false);
  });
});
