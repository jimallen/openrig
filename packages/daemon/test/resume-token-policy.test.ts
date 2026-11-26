// workspaces-pocg.9.7.1 U12c-4d: the resume-token write policies (src/domain/resume-token-policy.ts) as values in, plan out: no port, no database, no clock. The adapter rows that
// read the facts and apply the plan are in session-records-resume.test.ts (parity with the registry's copy until U12c-6).
import { describe, expect, it } from "vitest";
import {
  decideResumeAttempt, decideResumeTokenWrite, equalValueRestampPermitted, resumeAttemptTarget,
  type ResumeAttemptFacts, type ResumeTokenWriteFacts, type StoredResume,
} from "../src/domain/resume-token-policy.js";

const stored = (over: Partial<StoredResume> = {}): StoredResume => ({ type: "claude_id", token: null, provenance: null, lastVerified: null, probeStatus: null, ...over });
const facts = (over: Partial<ResumeTokenWriteFacts> = {}): ResumeTokenWriteFacts => ({ holdersElsewhere: [], stored: stored(), ...over });
const input = (over: Partial<Parameters<typeof decideResumeTokenWrite>[1]> = {}): Parameters<typeof decideResumeTokenWrite>[1] => ({ type: "claude_id", token: "T", ...over });
const WRITE = { action: "write", type: "claude_id", token: "T", provenance: null, certify: true, clearRotation: true } as const;

describe("decideResumeTokenWrite", () => {
  it("an empty or blank token is refused first, whatever else the facts say", () => {
    for (const token of ["", "   "]) {
      expect(decideResumeTokenWrite(facts({ holdersElsewhere: ["a@r"], stored: "unreadable" }), input({ token }))).toEqual({ action: "refuse", refusal: { written: false, reason: "empty_token" } });
    }
  });
  it("holders that cannot be read refuse (fail closed), before the stored state is looked at", () => {
    expect(decideResumeTokenWrite(facts({ holdersElsewhere: null, stored: "unreadable" }), input())).toEqual({ action: "refuse", refusal: { written: false, reason: "holders_unreadable" } });
  });
  it("another seat holding the token refuses and names the seats", () => {
    expect(decideResumeTokenWrite(facts({ holdersElsewhere: ["x@r", "y@r"] }), input())).toEqual({ action: "refuse", refusal: { written: false, reason: "held_by_other_seat", heldBy: ["x@r", "y@r"] } });
  });
  it("the operator override ignores another seat's hold and an unreadable holder read", () => {
    expect(decideResumeTokenWrite(facts({ holdersElsewhere: ["x@r"] }), input({ allowHeldByOtherSeat: true })).action).toBe("write");
    expect(decideResumeTokenWrite(facts({ holdersElsewhere: null }), input({ allowHeldByOtherSeat: true })).action).toBe("write");
  });
  it("a lower rank never overwrites a higher one: scrape < adoption < hook < operator", () => {
    const refused = { action: "refuse", refusal: { written: false, reason: "lower_rank" } };
    expect(decideResumeTokenWrite(facts({ stored: stored({ provenance: "hook" }) }), input({ provenance: "scrape" }))).toEqual(refused);
    expect(decideResumeTokenWrite(facts({ stored: stored({ provenance: "operator" }) }), input({ provenance: "hook" }))).toEqual(refused);
    expect(decideResumeTokenWrite(facts({ stored: stored({ provenance: "hook" }) }), input({ provenance: "adoption" }))).toEqual(refused);
  });
  it("an equal or higher rank writes, and so does a write that names no provenance over a stored one", () => {
    expect(decideResumeTokenWrite(facts({ stored: stored({ provenance: "hook" }) }), input({ provenance: "hook" })).action).toBe("write");
    expect(decideResumeTokenWrite(facts({ stored: stored({ provenance: "hook" }) }), input({ provenance: "operator" })).action).toBe("write");
    expect(decideResumeTokenWrite(facts({ stored: stored({ provenance: "operator" }) }), input())).toMatchObject({ action: "write", provenance: null });
  });
  it("a stored provenance this table does not know ranks below every write", () => {
    expect(decideResumeTokenWrite(facts({ stored: stored({ provenance: "legacy" }) }), input({ provenance: "scrape" })).action).toBe("write");
  });
  it("the provenance written is the one named, null when none", () => {
    expect(decideResumeTokenWrite(facts(), input({ provenance: "adoption" }))).toMatchObject({ provenance: "adoption" });
  });
  it("a session that names no row is no_row, after the gates above it", () => {
    expect(decideResumeTokenWrite(facts({ stored: null }), input())).toEqual({ action: "refuse", refusal: { written: false, reason: "no_row" } });
  });
  it("a stored state that cannot be read, reached only when nothing earlier refused, is its own plan", () => {
    expect(decideResumeTokenWrite(facts({ stored: "unreadable" }), input())).toEqual({ action: "unreadable" });
  });
  it("a new token certifies and drops the old rotation; the same token re-written certifies and keeps it", () => {
    expect(decideResumeTokenWrite(facts({ stored: stored({ token: "OLD" }) }), input())).toEqual(WRITE);
    expect(decideResumeTokenWrite(facts({ stored: stored({ token: "T" }) }), input())).toMatchObject({ certify: true, clearRotation: false });
  });
  it("the SAME token over an unproven one certifies nothing (OF-162); a changed token over an unproven one does", () => {
    expect(decideResumeTokenWrite(facts({ stored: stored({ token: "T", probeStatus: "unproven" }) }), input())).toMatchObject({ certify: false, clearRotation: false });
    expect(decideResumeTokenWrite(facts({ stored: stored({ token: "OLD", probeStatus: "unproven" }) }), input())).toMatchObject({ certify: true, clearRotation: true });
  });
  it("the stored token is compared as stored: a padded copy is a different token", () => {
    expect(decideResumeTokenWrite(facts({ stored: stored({ token: " T ", probeStatus: "unproven" }) }), input())).toMatchObject({ certify: true, clearRotation: true });
  });
  // workspaces-weyo (the gwp2 F001 analogue on the write path): the durable resume identity is the pair (resume type, id), so the same id text
  // under another type is a new credential. It certifies over an unproven one and drops the rotation recorded for the old credential.
  it("the same id text under another resume type is a different credential", () => {
    expect(decideResumeTokenWrite(facts({ stored: stored({ type: "codex_id", token: "T", probeStatus: "unproven" }) }), input())).toMatchObject({ type: "claude_id", certify: true, clearRotation: true });
    expect(decideResumeTokenWrite(facts({ stored: stored({ type: "codex_id", token: "T" }) }), input())).toMatchObject({ certify: true, clearRotation: true });
    expect(decideResumeTokenWrite(facts({ stored: stored({ type: null, token: "T", probeStatus: "unproven" }) }), input())).toMatchObject({ certify: true, clearRotation: true });
    expect(decideResumeTokenWrite(facts({ stored: stored({ type: "claude_id", token: "T", probeStatus: "unproven" }) }), input())).toMatchObject({ certify: false, clearRotation: false });
  });
});

describe("resumeAttemptTarget and decideResumeAttempt", () => {
  const afacts = (over: Partial<ResumeAttemptFacts> = {}): ResumeAttemptFacts => ({ heldElsewhere: false, stored: stored(), ...over });
  const ATT = { type: "claude_id", token: "T" };
  it("the target is trimmed; an empty type or token has none", () => {
    expect(resumeAttemptTarget(" claude_id ", " T ")).toEqual(ATT);
    expect(resumeAttemptTarget("", "T")).toBeNull();
    expect(resumeAttemptTarget("claude_id", "  ")).toBeNull();
  });
  it("an empty slot with no proof takes the attempt, trimmed", () => {
    expect(decideResumeAttempt(afacts(), { type: " claude_id", token: "T " })).toEqual({ action: "write", ...ATT });
  });
  it("an empty target is refused whatever the facts say", () => {
    expect(decideResumeAttempt(afacts({ stored: "unreadable" }), { type: "claude_id", token: " " })).toEqual({ action: "refuse" });
  });
  it("a token held elsewhere (or unreadable: the adapter reports that as held) is refused before the row is looked at", () => {
    expect(decideResumeAttempt(afacts({ heldElsewhere: true, stored: "unreadable" }), ATT)).toEqual({ action: "refuse" });
  });
  it("a session that names no row is refused", () => {
    expect(decideResumeAttempt(afacts({ stored: null }), ATT)).toEqual({ action: "refuse" });
  });
  it("a stored state that cannot be read, reached only when not held, is its own plan", () => {
    expect(decideResumeAttempt(afacts({ stored: "unreadable" }), ATT)).toEqual({ action: "unreadable" });
  });
  it("a slot holding a token is not overwritten, a blank stored id counts as empty (4a review N2)", () => {
    expect(decideResumeAttempt(afacts({ stored: stored({ token: "OLD" }) }), ATT)).toEqual({ action: "refuse" });
    expect(decideResumeAttempt(afacts({ stored: stored({ token: "  " }) }), ATT).action).toBe("write");
    expect(decideResumeAttempt(afacts({ stored: stored({ token: "" }) }), ATT).action).toBe("write");
  });
  it("any proof on the row stops the attempt: a provenance, a verification, or a probe status", () => {
    for (const proof of [{ provenance: "hook" }, { lastVerified: "2020-01-01" }, { probeStatus: "resumable" }]) {
      expect(decideResumeAttempt(afacts({ stored: stored(proof) }), ATT)).toEqual({ action: "refuse" });
    }
  });
});

// workspaces-gwp2 Q001: equal-value evidence re-stamps only the credential it named, and never over an unproven one. F001: the credential is
// the pair (type, id), so the type the evidence came from is compared too.
const seen = (token: string, type = "claude_id") => ({ type, token });
describe("equalValueRestampPermitted", () => {
  it("permits the stored id named by the evidence, trimmed on both sides, over any status but unproven", () => {
    for (const probeStatus of [null, "resumable", "not_resumable", "inconclusive"]) {
      expect(equalValueRestampPermitted(stored({ token: " T ", probeStatus }), seen("T"))).toBe(true);
      expect(equalValueRestampPermitted(stored({ token: "T", probeStatus }), seen(" T "))).toBe(true);
    }
  });
  it("refuses another id, an empty one, a row with no id, an unproven id and no row", () => {
    expect(equalValueRestampPermitted(stored({ token: "NEW" }), seen("T"))).toBe(false);
    expect(equalValueRestampPermitted(stored({ token: "T" }), seen("  "))).toBe(false);
    expect(equalValueRestampPermitted(stored({ token: null }), seen("T"))).toBe(false);
    expect(equalValueRestampPermitted(stored({ token: " " }), seen(" "))).toBe(false);
    expect(equalValueRestampPermitted(stored({ token: "T", probeStatus: "unproven" }), seen("T"))).toBe(false);
    expect(equalValueRestampPermitted(null, seen("T"))).toBe(false);
  });
  it("F001: refuses the same id text under another resume type, or a row with no type; permits the same type", () => {
    expect(equalValueRestampPermitted(stored({ type: "codex_id", token: "T" }), seen("T", "claude_id"))).toBe(false);
    expect(equalValueRestampPermitted(stored({ type: "claude_id", token: "T" }), seen("T", "codex_id"))).toBe(false);
    expect(equalValueRestampPermitted(stored({ type: null, token: "T" }), seen("T", "claude_id"))).toBe(false);
    expect(equalValueRestampPermitted(stored({ type: "codex_id", token: "T" }), seen("T", "codex_id"))).toBe(true);
  });
});
