// workspaces-pocg.9.7.1 U12c-4d: the RESUME-TOKEN WRITE POLICY as a pure decide over facts (the decider rule, handoffs/pocg9-rules.md).
//
// Two writes keep a session row's resume token, each with its own policy:
//  - writeResumeToken: a token derived from live state. Refused when empty, when another seat holds it (or the holders cannot be read: fail closed), and when its provenance ranks below the row's
//    (scrape < adoption < hook < operator). Written otherwise, and the write is a verification (the freshness stamp and `resumable`) EXCEPT that re-writing the SAME credential (resume type and id) over an `unproven` one certifies
//    nothing (OF-162: a late hook must not certify a conversation that was never persisted). A write that changes the credential (its id or its type) drops the rotation recorded for the old one.
//  - recordResumeAttempt: a target that was attempted, not verified. Refused when empty, when another seat holds it (or the holders cannot be read), and unless the row's slot is EMPTY and carries no
//    proof at all (no provenance, no verification, no probe status): a hook or operator write is stronger evidence and must win.
// The adapter reads the facts in one transaction, `decide…` calls nothing, and the adapter writes the plan. Nothing here reads a clock or a database.

/** OF-162: the probe status of a resume id the runtime has not yet proved it persisted. Claude writes a transcript only
 *  after the first message, so the id its SessionStart hook reports names no conversation until a prompt is submitted. */
export const UNPROVEN_RESUME_STATUS = "unproven";

/** Resume-token provenance precedence (OPR.0.4.0.22; adoption rung added by
 *  OPR.0.4.3.20 FR-3). Higher rank wins; a lower-rank write never overwrites a
 *  higher-rank persisted token.
 *  operator/attested (deliberate set) > hook (runtime self-report) >
 *  adoption (captured at the reconcile/adopt/bind boundary) > scrape (pane).
 *  adoption sits BELOW hook deliberately: a live runtime hook self-report is
 *  fresher than an adoption-time snapshot, so hook must be able to refresh an
 *  adoption token (FR-3 §2.4 — do not freeze the token at adoption time and
 *  reintroduce the staleness the survive slice exists to kill). */
export const RESUME_PROVENANCE_RANK: Record<string, number> = {
  scrape: 0,
  adoption: 1,
  hook: 2,
  operator: 3,
};

/** workspaces-dnec: the outcome of a resume-token write. A refusal by the holder rule names the seats that hold the token. */
export type ResumeTokenWrite =
  | { written: true }
  | { written: false; reason: "empty_token" | "lower_rank" | "no_row" | "holders_unreadable" }
  | { written: false; reason: "held_by_other_seat"; heldBy: string[] };
export type ResumeTokenRefusal = Extract<ResumeTokenWrite, { written: false }>;

/** OF-162 (workspaces-ry8a): equal-value evidence is the same id re-written, or a live read (the status-line sidecar, the pane's
 *  session file) naming the id already stored. It is not proof the conversation was persisted, so it certifies nothing over an
 *  `unproven` id; over any other stored status (a stale `not_resumable`/`inconclusive` included, FR-6) it certifies. Only the real
 *  resume probe or the resume-proof rule (confirmResumeProven) lifts the unproven mark. */
export function equalValueEvidenceCertifies(probeStatus: string | null): boolean {
  return probeStatus !== UNPROVEN_RESUME_STATUS;
}

/** The resume credential a piece of equal-value evidence names: its resume type (the provider it came from) and its id. */
export interface ObservedResume {
  type: string;
  token: string;
}

/** workspaces-gwp2: whether equal-value evidence naming `observed` may re-stamp the row as it is stored NOW. The evidence is read
 *  before an await and acted on after it, so the stored credential may have moved: it re-stamps only the credential it named, the
 *  pair (resume type, id) that is the durable resume identity (F001: the same id text under another type is another credential; the
 *  id trimmed, as stored ids are compared everywhere), and never over an unproven one (equalValueEvidenceCertifies). */
export function equalValueRestampPermitted(stored: StoredResume | null, observed: ObservedResume): boolean {
  const token = observed.token.trim();
  return stored !== null && token.length > 0 && stored.type === observed.type && stored.token?.trim() === token
    && equalValueEvidenceCertifies(stored.probeStatus);
}

export type ResumeWriteProvenance = "hook" | "scrape" | "operator" | "adoption";

/** What the row already holds, as stored (untrimmed); null when the session names no row. */
export interface StoredResume {
  /** The resume type the id is stored under (claude_id, codex_id, ...); with the id, the durable resume identity. */
  type: string | null;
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
  provenance?: ResumeWriteProvenance | undefined;
  allowHeldByOtherSeat?: boolean | undefined;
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
    /** The credential changes (its resume type or its id): the rotation recorded for the old one is dropped. */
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
  // workspaces-weyo: the same credential is the pair (resume type, id), the durable resume identity (as equalValueRestampPermitted, gwp2 F001):
  // the same id text under another type is a new credential. The id is compared as stored, untrimmed.
  const sameCredential = stored.type === input.type && stored.token === input.token;
  return {
    action: "write",
    type: input.type,
    token: input.token,
    provenance: input.provenance ?? null,
    certify: !sameCredential || equalValueEvidenceCertifies(stored.probeStatus),
    clearRotation: !sameCredential,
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
