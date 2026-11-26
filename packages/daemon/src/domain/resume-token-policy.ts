// workspaces-pocg.9.7.1 U12c-4d: the RESUME-TOKEN WRITE POLICY as a pure decide over facts (the decider rule, handoffs/pocg9-rules.md).
//
// Two writes keep a session row's resume token, each with its own policy:
//  - writeResumeToken: a token derived from live state. Refused when empty, when another seat holds it (or the holders cannot be read: fail closed), and when its provenance ranks below the row's
//    (scrape < adoption < hook < operator). Written otherwise, and the write is a verification (the freshness stamp and `resumable`) EXCEPT that re-writing the SAME token over an `unproven` one certifies
//    nothing (OF-162: a late hook must not certify a conversation that was never persisted). A token that changes the value drops the rotation recorded for the old one.
//  - recordResumeAttempt: a target that was attempted, not verified. Refused when empty, when another seat holds it (or the holders cannot be read), and unless the row's slot is EMPTY and carries no
//    proof at all (no provenance, no verification, no probe status): a hook or operator write is stronger evidence and must win.
// The adapter reads the facts in one transaction, `decide…` calls nothing, and the adapter writes the plan. Nothing here reads a clock or a database.

import { RESUME_PROVENANCE_RANK, UNPROVEN_RESUME_STATUS } from "./session-registry.js";
import type { ResumeTokenRefusal } from "./session-registry.js";

/** OF-162 (workspaces-ry8a): equal-value evidence is the same id re-written, or a live read (the status-line sidecar, the pane's
 *  session file) naming the id already stored. It is not proof the conversation was persisted, so it certifies nothing over an
 *  `unproven` id; over any other stored status (a stale `not_resumable`/`inconclusive` included, FR-6) it certifies. Only the real
 *  resume probe or the resume-proof rule (confirmResumeProven) lifts the unproven mark. */
export function equalValueEvidenceCertifies(probeStatus: string | null): boolean {
  return probeStatus !== UNPROVEN_RESUME_STATUS;
}

export type ResumeWriteProvenance = "hook" | "scrape" | "operator" | "adoption";

/** What the row already holds, as stored (untrimmed); null when the session names no row. */
export interface StoredResume {
  token: string | null;
  provenance: string | null;
  lastVerified: string | null;
  probeStatus: string | null;
}

/** The row's stored state as the adapter found it: the state, null for no row, or "unreadable" when the read faulted (a fault the decision only reaches after every refusal that needs no stored state). */
export type StoredResumeFact = StoredResume | null | "unreadable";

/** The facts one writeResumeToken needs. `holdersElsewhere` is null when it could not be read, and is not consulted when the caller allows another seat's hold. */
export interface ResumeTokenWriteFacts {
  holdersElsewhere: string[] | null;
  stored: StoredResumeFact;
}

export interface ResumeTokenWriteInput {
  type: string;
  token: string;
  provenance?: ResumeWriteProvenance;
  allowHeldByOtherSeat?: boolean;
}

export type ResumeTokenWritePlan =
  | { action: "refuse"; refusal: ResumeTokenRefusal }
  /** The stored state could not be read and nothing earlier refused: the adapter reports the fault (the write is neither done nor refused by policy). */
  | { action: "unreadable" }
  | {
    action: "write";
    type: string;
    token: string;
    /** The provenance to store; null keeps the row's. */
    provenance: ResumeWriteProvenance | null;
    /** Stamp the verification (freshness marker, probe status `resumable`); false keeps the row's own (the `unproven` re-write). */
    certify: boolean;
    /** The token's value changes: the rotation recorded for the old value is dropped. */
    clearRotation: boolean;
  };

export function decideResumeTokenWrite(facts: ResumeTokenWriteFacts, input: ResumeTokenWriteInput): ResumeTokenWritePlan {
  if (typeof input.token !== "string" || input.token.trim().length === 0) return { action: "refuse", refusal: { written: false, reason: "empty_token" } };
  if (input.allowHeldByOtherSeat !== true) {
    if (facts.holdersElsewhere === null) return { action: "refuse", refusal: { written: false, reason: "holders_unreadable" } };
    if (facts.holdersElsewhere.length > 0) return { action: "refuse", refusal: { written: false, reason: "held_by_other_seat", heldBy: facts.holdersElsewhere } };
  }
  const stored = facts.stored;
  if (stored === "unreadable") return { action: "unreadable" };
  if (input.provenance && stored?.provenance) {
    const existingRank = RESUME_PROVENANCE_RANK[stored.provenance] ?? -1;
    const newRank = RESUME_PROVENANCE_RANK[input.provenance] ?? -1;
    if (newRank < existingRank) return { action: "refuse", refusal: { written: false, reason: "lower_rank" } };
  }
  if (!stored) return { action: "refuse", refusal: { written: false, reason: "no_row" } };
  const sameToken = stored.token === input.token;
  return {
    action: "write",
    type: input.type,
    token: input.token,
    provenance: input.provenance ?? null,
    certify: !sameToken || equalValueEvidenceCertifies(stored.probeStatus),
    clearRotation: !sameToken,
  };
}

/** What recordResumeAttempt targets, trimmed; null when either part is empty (nothing to read or write). */
export function resumeAttemptTarget(type: string, token: string): { type: string; token: string } | null {
  const normalizedType = type.trim();
  const normalizedToken = token.trim();
  return normalizedType && normalizedToken ? { type: normalizedType, token: normalizedToken } : null;
}

/** The facts one recordResumeAttempt needs. `heldElsewhere` is true when another seat holds the target or the holders could not be read (fail closed). */
export interface ResumeAttemptFacts {
  heldElsewhere: boolean;
  stored: StoredResumeFact;
}

export type ResumeAttemptPlan = { action: "refuse" } | { action: "unreadable" } | { action: "write"; type: string; token: string };

export function decideResumeAttempt(facts: ResumeAttemptFacts, input: { type: string; token: string }): ResumeAttemptPlan {
  const target = resumeAttemptTarget(input.type, input.token);
  if (!target) return { action: "refuse" };
  if (facts.heldElsewhere) return { action: "refuse" }; // workspaces-dnec
  const stored = facts.stored;
  if (stored === "unreadable") return { action: "unreadable" };
  if (!stored) return { action: "refuse" };
  const emptySlot = stored.token === null || stored.token.trim() === "";
  const unproven = stored.provenance === null && stored.lastVerified === null && stored.probeStatus === null;
  return emptySlot && unproven ? { action: "write", ...target } : { action: "refuse" };
}
