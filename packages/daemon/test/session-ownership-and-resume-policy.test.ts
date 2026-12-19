// workspaces-43k2.78 (U2, F210 & F214): Pure-domain unit tests (zero SQLite) for
// session-ownership policy (`domain/session-ownership.ts`) and resume-identity
// exclusivity, fork-claim, and unproven-eligibility policies (`domain/resume-identity.ts`),
// plus a static adapter-purity guard confirming the policy SQL is gone from
// `adapters/sqlite-session-records.ts`.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { logicalId } from "../src/domain/logical-id.js";
import { nodeId, type NodeId } from "../src/domain/node-id.js";
import { rigId } from "../src/domain/rig-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { timeTextOf } from "../src/domain/time-values.js";
import {
  canMarkResumeUnproven,
  decideIsForkClaimingHeldToken,
  decideResumeTokenHoldersElsewhere,
  findResumeTokenHoldersElsewhere,
  isForkClaimingHeldToken,
  markSessionResumeUnproven,
  unprovenMarkSessionOf,
  type ResumeUnprovenMark,
} from "../src/domain/resume-identity.js";
import {
  decideSessionOwnerOtherThan,
  findSessionOwnerOtherThan,
} from "../src/domain/session-ownership.js";
import type {
  ResumeTokenHolderRow,
  SessionOwnershipBindingRow,
  SessionOwnershipCandidates,
  SessionOwnershipSessionRow,
  SessionResumeFacts,
} from "../src/domain/session-records.js";
import { UNAVAILABLE_SESSION_RECORDS } from "../src/domain/session-records.js";

const RIG_LIVE = rigId("RIG-LIVE");
const RIG_ARCH = rigId("RIG-ARCH");
const N_A = nodeId("N-A");
const N_B = nodeId("N-B");
const N_C = nodeId("N-C");
const N_ARCH = nodeId("N-ARCH");

function bindingRow(over: Partial<SessionOwnershipBindingRow> = {}): SessionOwnershipBindingRow {
  return {
    nodeId: N_B,
    logicalId: logicalId("dev.b"),
    rigName: "rig-live",
    rigId: RIG_LIVE,
    rigArchived: false,
    ...over,
  };
}

function sessionRow(over: Partial<SessionOwnershipSessionRow> = {}): SessionOwnershipSessionRow {
  return {
    sessionId: "S-1",
    nodeId: N_B,
    logicalId: logicalId("dev.b"),
    rigName: "rig-live",
    rigId: RIG_LIVE,
    rigArchived: false,
    status: "running",
    origin: "launched",
    createdAt: timeTextOf("2026-01-01 00:00:01"),
    ...over,
  };
}

function holderRow(over: Partial<ResumeTokenHolderRow> = {}): ResumeTokenHolderRow {
  return {
    sessionId: "S-OTHER",
    nodeId: N_B,
    sessionName: sessionName("seat-b"),
    resumeToken: "tok-1",
    hasLiveRig: true,
    ...over,
  };
}

describe("F210: decideSessionOwnerOtherThan / findSessionOwnerOtherThan (pure domain)", () => {
  it("gives binding ownership precedence over session ownership", () => {
    const candidates: SessionOwnershipCandidates = {
      bindings: [bindingRow({ nodeId: N_B, logicalId: logicalId("binding.owner") })],
      sessions: [sessionRow({ nodeId: N_C, logicalId: logicalId("session.owner") })],
    };
    expect(decideSessionOwnerOtherThan(candidates, N_A)).toEqual({
      nodeId: N_B,
      logicalId: logicalId("binding.owner"),
      rigName: "rig-live",
      rigId: RIG_LIVE,
    });
  });

  it("excludes the asking seat and every node in excludeNodeIds across bindings and sessions", () => {
    const candidates: SessionOwnershipCandidates = {
      bindings: [
        bindingRow({ nodeId: N_A }),
        bindingRow({ nodeId: N_B }),
      ],
      sessions: [
        sessionRow({ nodeId: N_B }),
        sessionRow({ nodeId: N_C, logicalId: logicalId("dev.c") }),
      ],
    };
    expect(decideSessionOwnerOtherThan(candidates, N_A, { excludeNodeIds: [N_B] })).toEqual({
      nodeId: N_C,
      logicalId: logicalId("dev.c"),
      rigName: "rig-live",
      rigId: RIG_LIVE,
    });
    expect(decideSessionOwnerOtherThan(candidates, N_A, { excludeNodeIds: [N_B, N_C] })).toBeNull();
  });

  it("filters archived rigs only when ignoreArchived is true", () => {
    const archivedBinding: SessionOwnershipCandidates = {
      bindings: [bindingRow({ nodeId: N_ARCH, rigId: RIG_ARCH, rigName: "rig-arch", rigArchived: true })],
      sessions: [],
    };
    expect(decideSessionOwnerOtherThan(archivedBinding, N_A)?.nodeId).toBe(N_ARCH);
    expect(decideSessionOwnerOtherThan(archivedBinding, N_A, { ignoreArchived: false })?.nodeId).toBe(N_ARCH);
    expect(decideSessionOwnerOtherThan(archivedBinding, N_A, { ignoreArchived: true })).toBeNull();

    const archivedSession: SessionOwnershipCandidates = {
      bindings: [],
      sessions: [sessionRow({ nodeId: N_ARCH, rigId: RIG_ARCH, rigName: "rig-arch", rigArchived: true })],
    };
    expect(decideSessionOwnerOtherThan(archivedSession, N_A)?.nodeId).toBe(N_ARCH);
    expect(decideSessionOwnerOtherThan(archivedSession, N_A, { ignoreArchived: true })).toBeNull();
  });

  it("counts live statuses (running, idle, unknown) and ignores inactive statuses without countReleased", () => {
    for (const status of ["running", "idle", "unknown"]) {
      const result = decideSessionOwnerOtherThan({ bindings: [], sessions: [sessionRow({ status })] }, N_A);
      expect(result?.nodeId, status).toBe(N_B);
    }
    for (const status of ["detached", "superseded", "exited"]) {
      const result = decideSessionOwnerOtherThan(
        { bindings: [], sessions: [sessionRow({ status, origin: "claimed" })] },
        N_A,
      );
      expect(result, status).toBeNull();
    }
  });

  it("countReleased (OF-68 F9 / workspaces-5rq6): detached claimed holds even beside a newer row; launched and exited never hold", () => {
    const detachedWithNewer: SessionOwnershipCandidates = {
      bindings: [],
      sessions: [
        sessionRow({ sessionId: "S-1", nodeId: N_B, status: "detached", origin: "claimed", createdAt: timeTextOf("2026-01-01 00:00:01") }),
        sessionRow({ sessionId: "S-2", nodeId: N_A, status: "running", origin: "launched", createdAt: timeTextOf("2026-01-01 00:00:09") }),
      ],
    };
    expect(decideSessionOwnerOtherThan(detachedWithNewer, N_A, { countReleased: true })?.nodeId).toBe(N_B);

    const detachedLaunched: SessionOwnershipCandidates = {
      bindings: [],
      sessions: [sessionRow({ status: "detached", origin: "launched" })],
    };
    expect(decideSessionOwnerOtherThan(detachedLaunched, N_A, { countReleased: true })).toBeNull();

    const exitedClaimed: SessionOwnershipCandidates = {
      bindings: [],
      sessions: [sessionRow({ status: "exited", origin: "claimed" })],
    };
    expect(decideSessionOwnerOtherThan(exitedClaimed, N_A, { countReleased: true })).toBeNull();
  });

  it("countReleased (workspaces-5rq6): superseded claimed holds until a newer row by createdAt or sessionId tiebreak exists", () => {
    const soloSuperseded: SessionOwnershipCandidates = {
      bindings: [],
      sessions: [sessionRow({ sessionId: "S-2", nodeId: N_B, status: "superseded", origin: "claimed", createdAt: timeTextOf("2026-01-01 00:00:05") })],
    };
    expect(decideSessionOwnerOtherThan(soloSuperseded, N_A, { countReleased: true })?.nodeId).toBe(N_B);

    // Newer createdAt yields the hold.
    const newerTimestamp: SessionOwnershipCandidates = {
      bindings: [],
      sessions: [
        sessionRow({ sessionId: "S-2", nodeId: N_B, status: "superseded", origin: "claimed", createdAt: timeTextOf("2026-01-01 00:00:05") }),
        sessionRow({ sessionId: "S-1", nodeId: N_A, status: "running", origin: "launched", createdAt: timeTextOf("2026-01-01 00:00:06") }),
      ],
    };
    expect(decideSessionOwnerOtherThan(newerTimestamp, N_A, { countReleased: true })).toBeNull();

    // Equal createdAt with higher sessionId yields the hold.
    const equalTimeHigherId: SessionOwnershipCandidates = {
      bindings: [],
      sessions: [
        sessionRow({ sessionId: "S-2", nodeId: N_B, status: "superseded", origin: "claimed", createdAt: timeTextOf("2026-01-01 00:00:05") }),
        sessionRow({ sessionId: "S-3", nodeId: N_A, status: "running", origin: "launched", createdAt: timeTextOf("2026-01-01 00:00:05") }),
      ],
    };
    expect(decideSessionOwnerOtherThan(equalTimeHigherId, N_A, { countReleased: true })).toBeNull();

    // Equal createdAt with lower sessionId does NOT break the hold.
    const equalTimeLowerId: SessionOwnershipCandidates = {
      bindings: [],
      sessions: [
        sessionRow({ sessionId: "S-2", nodeId: N_B, status: "superseded", origin: "claimed", createdAt: timeTextOf("2026-01-01 00:00:05") }),
        sessionRow({ sessionId: "S-1", nodeId: N_A, status: "exited", origin: "launched", createdAt: timeTextOf("2026-01-01 00:00:05") }),
      ],
    };
    expect(decideSessionOwnerOtherThan(equalTimeLowerId, N_A, { countReleased: true })?.nodeId).toBe(N_B);

    // Superseded launched never holds.
    const supersededLaunched: SessionOwnershipCandidates = {
      bindings: [],
      sessions: [sessionRow({ sessionId: "S-2", nodeId: N_B, status: "superseded", origin: "launched", createdAt: timeTextOf("2026-01-01 00:00:05") })],
    };
    expect(decideSessionOwnerOtherThan(supersededLaunched, N_A, { countReleased: true })).toBeNull();
  });

  it("findSessionOwnerOtherThan queries bindingsAndSessionsForName and applies policy", () => {
    const bindingsAndSessionsForName = vi.fn((): SessionOwnershipCandidates => ({
      bindings: [bindingRow({ nodeId: N_B })],
      sessions: [],
    }));
    const owner = findSessionOwnerOtherThan({ bindingsAndSessionsForName }, "seat-x@rig", N_A, { ignoreArchived: true });
    expect(bindingsAndSessionsForName).toHaveBeenCalledWith("seat-x@rig");
    expect(owner?.nodeId).toBe(N_B);
  });

  it("UNAVAILABLE_SESSION_RECORDS throws on bindingsAndSessionsForName", () => {
    expect(() => UNAVAILABLE_SESSION_RECORDS.bindingsAndSessionsForName("seat-x")).toThrow(/not wired/);
  });
});

describe("F214: decideResumeTokenHoldersElsewhere / findResumeTokenHoldersElsewhere (pure domain)", () => {
  it("returns sorted, deduplicated live-rig session names on OTHER nodes, excluding same node and archived rigs", () => {
    const holders: ResumeTokenHolderRow[] = [
      holderRow({ sessionId: "S-A1", nodeId: N_A, sessionName: sessionName("seat-a"), hasLiveRig: true }),
      holderRow({ sessionId: "S-A2", nodeId: N_A, sessionName: sessionName("seat-a-dup"), hasLiveRig: true }),
      holderRow({ sessionId: "S-Z1", nodeId: N_B, sessionName: sessionName("seat-z"), hasLiveRig: true }),
      holderRow({ sessionId: "S-Z2", nodeId: N_B, sessionName: sessionName("seat-z"), hasLiveRig: true }),
      holderRow({ sessionId: "S-CAP", nodeId: N_C, sessionName: sessionName("seat-A"), hasLiveRig: true }),
      holderRow({ sessionId: "S-ARCH", nodeId: N_ARCH, sessionName: sessionName("seat-arch"), hasLiveRig: false }),
    ];
    // Binary/codepoint order: "seat-A" (65) < "seat-z" (122).
    expect(decideResumeTokenHoldersElsewhere(N_A, holders)).toEqual(["seat-A", "seat-z"]);
  });

  it("returns [] when the subject session does not exist (subjectNodeId === null)", () => {
    expect(decideResumeTokenHoldersElsewhere(null, [holderRow()])).toEqual([]);
  });

  it("findResumeTokenHoldersElsewhere reads holders and subject facts from the port", () => {
    const sessionRowsHoldingResumeToken = vi.fn((): ResumeTokenHolderRow[] => [
      holderRow({ nodeId: N_B, sessionName: sessionName("seat-b"), hasLiveRig: true }),
      holderRow({ nodeId: N_ARCH, sessionName: sessionName("seat-arch"), hasLiveRig: false }),
    ]);
    const resumeFactsOf = vi.fn((): SessionResumeFacts | null => ({
      sessionId: "S-A1",
      nodeId: N_A,
      resumeType: "claude_id",
      resumeToken: "tok-1",
    }));
    expect(findResumeTokenHoldersElsewhere({ sessionRowsHoldingResumeToken, resumeFactsOf }, "S-A1", "claude_id", "tok-1"))
      .toEqual(["seat-b"]);
    expect(sessionRowsHoldingResumeToken).toHaveBeenCalledWith("claude_id", "tok-1");
    expect(resumeFactsOf).toHaveBeenCalledWith("S-A1");
  });
});

describe("F214: decideIsForkClaimingHeldToken / isForkClaimingHeldToken (pure domain)", () => {
  it("returns true for a forked seat claiming another row's exact token, INCLUDING archived rigs (archive-filter asymmetry)", () => {
    const archivedParent: ResumeTokenHolderRow[] = [
      holderRow({ sessionId: "S-PARENT", nodeId: N_ARCH, resumeToken: "parent-tok", hasLiveRig: false }),
    ];
    expect(decideIsForkClaimingHeldToken("S-FORK", "forked", archivedParent, "parent-tok")).toBe(true);

    // Another session row on the same node also counts as another row's held token.
    const predecessorOnSameNode: ResumeTokenHolderRow[] = [
      holderRow({ sessionId: "S-PREV", nodeId: N_A, resumeToken: "parent-tok", hasLiveRig: true }),
    ];
    expect(decideIsForkClaimingHeldToken("S-FORK", "forked", predecessorOnSameNode, "parent-tok")).toBe(true);
  });

  it("returns false for non-forked seats, for the forked row's own token, or when token text differs only by whitespace", () => {
    const holders: ResumeTokenHolderRow[] = [
      holderRow({ sessionId: "S-OTHER", nodeId: N_B, resumeToken: "tok-1", hasLiveRig: true }),
      holderRow({ sessionId: "S-FORK", nodeId: N_A, resumeToken: "own-tok", hasLiveRig: true }),
      holderRow({ sessionId: "S-PAD", nodeId: N_C, resumeToken: " tok-pad ", hasLiveRig: true }),
    ];
    expect(decideIsForkClaimingHeldToken("S-FORK", null, holders, "tok-1")).toBe(false);
    expect(decideIsForkClaimingHeldToken("S-FORK", "resumed", holders, "tok-1")).toBe(false);
    expect(decideIsForkClaimingHeldToken("S-FORK", "forked", holders, "own-tok")).toBe(false);
    expect(decideIsForkClaimingHeldToken("S-FORK", "forked", holders, "tok-pad")).toBe(false);
    expect(decideIsForkClaimingHeldToken("S-FORK", "forked", holders, " tok-pad ")).toBe(true);
  });

  it("isForkClaimingHeldToken reads continuityOutcome first, short-circuits non-forked seats, and propagates read faults", () => {
    const sessionRowsHoldingResumeToken = vi.fn((): ResumeTokenHolderRow[] => [
      holderRow({ sessionId: "S-OTHER", resumeToken: "tok-1", hasLiveRig: false }),
    ]);
    const nonForked = vi.fn((): string | null => "resumed");
    expect(isForkClaimingHeldToken({ continuityOutcomeOfSession: nonForked, sessionRowsHoldingResumeToken }, "S-1", "claude_id", "tok-1"))
      .toBe(false);
    expect(sessionRowsHoldingResumeToken).not.toHaveBeenCalled();

    const forked = vi.fn((): string | null => "forked");
    expect(isForkClaimingHeldToken({ continuityOutcomeOfSession: forked, sessionRowsHoldingResumeToken }, "S-1", "claude_id", "tok-1"))
      .toBe(true);
    expect(sessionRowsHoldingResumeToken).toHaveBeenCalledWith("claude_id", "tok-1");

    const broken = vi.fn((): string | null => { throw new Error("missing continuity_outcome column"); });
    expect(() => isForkClaimingHeldToken({ continuityOutcomeOfSession: broken, sessionRowsHoldingResumeToken }, "S-1", "claude_id", "tok-1"))
      .toThrow("missing continuity_outcome column");
  });
});

describe("F214: canMarkResumeUnproven / markSessionResumeUnproven (pure domain, OF-162)", () => {
  it("admits only stored non-blank claude_id tokens", () => {
    expect(canMarkResumeUnproven({ resumeType: "claude_id", resumeToken: "tok-1" })).toBe(true);
    expect(canMarkResumeUnproven({ resumeType: "claude_id", resumeToken: " tok-1 " })).toBe(true);
    expect(canMarkResumeUnproven(null)).toBe(false);
    expect(canMarkResumeUnproven({ resumeType: "codex_id", resumeToken: "tok-1" })).toBe(false);
    expect(canMarkResumeUnproven({ resumeType: "pi_id", resumeToken: "tok-1" })).toBe(false);
    expect(canMarkResumeUnproven({ resumeType: null, resumeToken: "tok-1" })).toBe(false);
    expect(canMarkResumeUnproven({ resumeType: "claude_id", resumeToken: null })).toBe(false);
    expect(canMarkResumeUnproven({ resumeType: "claude_id", resumeToken: "" })).toBe(false);
    expect(canMarkResumeUnproven({ resumeType: "claude_id", resumeToken: "   " })).toBe(false);
  });

  it("markSessionResumeUnproven mints a nominal ResumeUnprovenMark and calls setResumeUnproven only when eligible", () => {
    const received: ResumeUnprovenMark[] = [];
    const setResumeUnproven = vi.fn((mark: ResumeUnprovenMark): boolean => {
      received.push(mark);
      return true;
    });
    const eligible = (node: NodeId): SessionResumeFacts => ({
      sessionId: "S-1",
      nodeId: node,
      resumeType: "claude_id",
      resumeToken: "tok-1",
    });

    expect(markSessionResumeUnproven({ resumeFactsOf: () => eligible(N_A), setResumeUnproven }, "S-1")).toBe(true);
    expect(setResumeUnproven).toHaveBeenCalledTimes(1);
    expect(received).toHaveLength(1);
    expect(unprovenMarkSessionOf(received[0])).toBe("S-1");
    expect(unprovenMarkSessionOf("S-1")).toBeNull();
    expect(unprovenMarkSessionOf({ sessionId: "S-1" })).toBeNull();
    expect(unprovenMarkSessionOf(null)).toBeNull();

    setResumeUnproven.mockClear();
    expect(
      markSessionResumeUnproven(
        {
          resumeFactsOf: () => ({ sessionId: "S-2", nodeId: N_A, resumeType: "codex_id", resumeToken: "tok-2" }),
          setResumeUnproven,
        },
        "S-2",
      ),
    ).toBe(false);
    expect(setResumeUnproven).not.toHaveBeenCalled();

    expect(markSessionResumeUnproven({ resumeFactsOf: () => null, setResumeUnproven }, "S-MISSING")).toBe(false);
    expect(setResumeUnproven).not.toHaveBeenCalled();
  });
});

describe("F210 & F214 adapter purity: sqlite-session-records.ts carries no moved policy SQL", () => {
  it("contains none of the moved ownership, fork-claim, or claude_id unproven SQL clauses or methods", () => {
    const adapterPath = resolve(import.meta.dirname, "../src/adapters/sqlite-session-records.ts");
    const source = readFileSync(adapterPath, "utf8");
    expect(source).not.toMatch(/^\s*ownerOtherThan\s*\(/m);
    expect(source).not.toMatch(/^\s*resumeTokenHoldersElsewhere\s*\(/m);
    expect(source).not.toMatch(/^\s*isForkClaimingHeldToken\s*\(/m);
    expect(source).not.toMatch(/^\s*markResumeUnproven\s*\(/m);
    expect(source).not.toContain("continuity_outcome = 'forked'");
    expect(source).not.toMatch(/UNPROVEN_RESUME_STATUS[\s\S]{0,200}claude_id/);
    expect(source).not.toContain("countReleased");
    expect(source).not.toContain("newer.session_name");
    expect(source).not.toContain("INACTIVE_SESSION_STATUSES");
  });
});
