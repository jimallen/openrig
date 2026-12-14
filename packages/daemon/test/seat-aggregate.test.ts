// workspaces-pocg.23: the Seat aggregate's pure rules, driven without any adapter (SEAT-INV-1..5 by name, build-arch D0 section 2).
import { describe, expect, it } from "vitest";
import { logicalId } from "../src/domain/logical-id.js";
import { rigId } from "../src/domain/rig-id.js";
import { sessionName } from "../src/domain/session-name.js";
import type { SessionStatus } from "../src/domain/session-status.js";
import {
  currentOccupant, planBinding, planFreshLaunch, planStartup, planStop, planSupersedeCurrent, seatId, seatKey, seatViolations,
  type Seat, type SeatSession,
} from "../src/domain/seat/seat.js";

const ID = seatId(rigId("R1"), logicalId("dev.impl"));
function s(n: number, status: SessionStatus, over: Partial<SeatSession> = {}): SeatSession {
  return { sessionId: `S${String(n)}`, sessionName: sessionName(`name-${String(n)}@r1`), status, startupStatus: "pending", stoppedOnPurpose: false, ...over };
}
function seat(sessions: SeatSession[], tmuxSession: string | null = null): Seat {
  return { id: ID, runtime: "codex", sessions, binding: tmuxSession === null ? null : { attachmentKind: "tmux", tmuxSession, tmuxWindow: null, tmuxPane: null, terminalAddress: null, externalSessionName: null } };
}

describe("SEAT-INV-1: the current occupant", () => {
  it("is the newest of the live rows when there are several, and the newest row of any status when none is live", () => {
    expect(currentOccupant(seat([s(1, "running"), s(2, "idle"), s(3, "exited")]))?.sessionId).toBe("S2");
    expect(currentOccupant(seat([s(1, "exited"), s(2, "superseded"), s(3, "detached")]))?.sessionId).toBe("S3");
    expect(currentOccupant(seat([]))).toBeNull();
  });
  it("a snapshot with two live rows is reported, one with exactly one is not", () => {
    expect(seatViolations(seat([s(1, "running"), s(2, "unknown")])).map((v) => v.invariant)).toEqual(["SEAT-INV-1"]);
    expect(seatViolations(seat([s(1, "superseded"), s(2, "running")]))).toEqual([]);
  });
});

describe("SEAT-INV-2: the binding names the current session, never a closed one", () => {
  it("is reported when every session of that name is closed, and not when one is live or the name is unknown", () => {
    const closed = seat([s(1, "superseded"), s(2, "running")], "name-1@r1");
    expect(seatViolations(closed).map((v) => v.invariant)).toEqual(["SEAT-INV-2"]);
    const reused = seat([s(1, "superseded", { sessionName: sessionName("same@r1") }), s(2, "running", { sessionName: sessionName("same@r1") })], "same@r1");
    expect(seatViolations(reused)).toEqual([]);
    expect(seatViolations(seat([s(1, "running")], "elsewhere@r1"))).toEqual([]);
  });
  it("is reported when the binding names a live-but-not-current or a parked session while another row is the current occupant", () => {
    const parked = seat([s(1, "detached"), s(2, "running")], "name-1@r1");
    expect(seatViolations(parked).map((v) => v.invariant)).toEqual(["SEAT-INV-2"]);
    expect(seatViolations(seat([s(1, "detached"), s(2, "running")], "name-2@r1"))).toEqual([]);
    expect(seatViolations(seat([s(1, "running"), s(2, "detached")], "name-1@r1"))).toEqual([]);
  });
  it("is reported when the binding names a LIVE session that is not the current one (two live rows: the newest is current), and not when it names the current one", () => {
    const twoLive = (bound: string) => seat([s(1, "running"), s(2, "idle")], bound);
    expect(seatViolations(twoLive("name-1@r1")).map((v) => v.invariant)).toContain("SEAT-INV-2");
    expect(seatViolations(twoLive("name-2@r1")).map((v) => v.invariant)).not.toContain("SEAT-INV-2");
    const base = seat([s(1, "running"), s(2, "idle")]);
    const bind = (name: string) => planBinding(base, { tmuxSession: name, tmuxWindow: null, tmuxPane: null }).kind;
    expect(bind("name-1@r1"), "live but not current").toBe("refused");
    expect(bind("name-2@r1")).toBe("bind");
  });
  it("planBinding refuses a binding onto a closed or a non-current name and accepts one onto the current or an unknown name", () => {
    const base = seat([s(1, "exited"), s(2, "detached"), s(3, "running")]);
    const bind = (name: string | null) => planBinding(base, { tmuxSession: name, tmuxWindow: null, tmuxPane: null }).kind;
    expect(planBinding(base, { tmuxSession: "name-1@r1", tmuxWindow: null, tmuxPane: null })).toEqual({
      kind: "refused", reason: "the binding would name name-1@r1: it names name-1@r1, whose every session is closed",
    });
    expect(bind("name-1@r1")).toBe("refused");
    expect(bind("name-2@r1"), "parked, while name-3 is the current occupant").toBe("refused");
    expect(bind("name-3@r1")).toBe("bind");
    const onlyParked = seat([s(1, "exited"), s(2, "detached")]);
    expect(planBinding(onlyParked, { tmuxSession: "name-2@r1", tmuxWindow: null, tmuxPane: null }).kind, "the parked row IS current when nothing is live").toBe("bind");
    expect(bind("fresh@r1")).toBe("bind");
    expect(bind(null)).toBe("bind");
  });
});

describe("SEAT-INV-3: a fresh launch supersedes exactly the live and the parked rows", () => {
  it("lists live (running, idle, unknown) and detached, never exited or superseded", () => {
    const rows = [s(1, "running"), s(2, "idle"), s(3, "unknown"), s(4, "detached"), s(5, "exited"), s(6, "superseded")];
    expect(planFreshLaunch(seat(rows)).supersede).toEqual(["S1", "S2", "S3", "S4"]);
    expect(planFreshLaunch(seat([])).supersede).toEqual([]);
  });
});

describe("SEAT-INV-4: stop intent", () => {
  it("a state marked stopped on purpose but not exited is reported; an exited one is sound", () => {
    expect(seatViolations(seat([s(1, "running", { stoppedOnPurpose: true })])).map((v) => v.invariant)).toEqual(["SEAT-INV-4"]);
    expect(seatViolations(seat([s(1, "exited", { stoppedOnPurpose: true })]))).toEqual([]);
  });
  it("a stop on purpose is allowed from a parked or exited row (the move that sets the mark); an observed one is a no-op on a parked row", () => {
    expect(planStop(seat([s(1, "detached")]), "on-purpose")).toMatchObject({ kind: "move", sessionId: "S1", verdict: { kind: "allowed" } });
    expect(planStop(seat([s(1, "detached")]), "observed")).toMatchObject({ verdict: { kind: "noop" } });
    expect(planStop(seat([s(1, "running")]), "observed")).toMatchObject({ verdict: { kind: "allowed" } });
    expect(planStop(seat([]), "on-purpose")).toEqual({ kind: "no-occupant" });
  });
  it("supersede is planned on the current occupant, and not on a row that is already superseded", () => {
    expect(planSupersedeCurrent(seat([s(1, "exited"), s(2, "running")]))).toMatchObject({ sessionId: "S2", verdict: { kind: "allowed" } });
    expect(planSupersedeCurrent(seat([s(1, "superseded")]))).toMatchObject({ verdict: { kind: "noop" } });
  });
});

describe("SEAT-INV-5: startup status follows its lifecycle (the aggregate defers to StartupStatus)", () => {
  it("plans the move on the current occupant's own startup status", () => {
    const r = seat([s(1, "running", { startupStatus: "ready" })]);
    expect(planStartup(r, "attention_required")).toMatchObject({ kind: "startup", sessionId: "S1", verdict: { kind: "allowed" } });
    expect(planStartup(r, "failed")).toMatchObject({ verdict: { kind: "refused" } });
    expect(planStartup(r, "ready")).toMatchObject({ verdict: { kind: "noop" } });
  });
});

describe("identity", () => {
  it("two seats of the same logical id in different rigs have different keys; the same seat has one", () => {
    expect(seatKey(seatId(rigId("R1"), logicalId("a.b")))).not.toBe(seatKey(seatId(rigId("R2"), logicalId("a.b"))));
    expect(seatKey(seatId(rigId("R1"), logicalId("a.b")))).toBe(seatKey(seatId(rigId("R1"), logicalId("a.b"))));
  });
});
