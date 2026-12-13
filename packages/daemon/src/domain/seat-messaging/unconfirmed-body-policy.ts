/** A hook record whose message body is absent from the agent's file is not proof of delivery. Both the live gate and restart reconcile use this policy. */
/** Three retries bound copies of a part whose text never appears on file; then the record stands and health reports the give-up. */
export const MAX_UNCONFIRMED_RESENDS = 3;
/** The live hook may still be writing its body after recording the marker. */
export const BODY_GRACE_MS = 30_000;

export type UnconfirmedBodyDecision = "wait" | "record_stands" | "resend" | "give_up";

export interface UnconfirmedBodyFacts {
  evidence: "missing" | "unreadable";
  /** An active delivery may still write its body; an ended attempt cannot. */
  delivery: { kind: "active"; ageMs: number; graceMs?: number | undefined } | { kind: "ended" };
  resends: number;
  maxResends?: number | undefined;
}

/** Decide whether an unconfirmed body's record waits, stands, or permits one more resend. No store or file I/O belongs here. */
export function decideUnconfirmedBody(facts: UnconfirmedBodyFacts): UnconfirmedBodyDecision {
  if (facts.evidence === "unreadable") {
    if (facts.delivery.kind === "ended") return "wait";
    const grace = facts.delivery.graceMs ?? BODY_GRACE_MS;
    const lapsed = Number.isFinite(facts.delivery.ageMs) && facts.delivery.ageMs >= grace;
    return lapsed ? "record_stands" : "wait";
  }

  if (facts.delivery.kind === "active") {
    const grace = facts.delivery.graceMs ?? BODY_GRACE_MS;
    if (!Number.isFinite(facts.delivery.ageMs) || facts.delivery.ageMs < grace) return "wait";
  }
  return facts.resends >= (facts.maxResends ?? MAX_UNCONFIRMED_RESENDS) ? "give_up" : "resend";
}
