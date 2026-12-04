// workspaces-pocg.8 F4 (build-arch's daemon DDD review, Tier 2(e)): "does this session address name a seat of a rig this daemon knows" was
// a closure in the composition root (startup.ts) that ran raw SQL, one statement of which wrote the logical-id to seat-name rule a second
// time as a SQL CASE. It lives here now, in the domain's words.
//
// A queue destination is kept exactly as typed (adopted aliases included); an address that matches no seat of a locally known rig is
// ADVICE, never admission authority. This module decides only that: it answers typed facts. The sentence an operator reads is the
// route's.
//
// Domain core: no I/O, no framework, no persistence import.
import { deriveCanonicalSessionName, isHumanSeatSessionRef, parseSessionName, type SessionName } from "./session-name.js";

/** Outbound port: what the daemon has on record for the rigs it knows by name. */
export interface LocalSeatDirectory {
  /** The rigs of that name that are not archived. */
  unarchivedRigsNamed(rigName: string): ReadonlyArray<{ readonly id: string }>;
  /** Whether any node of the rig has had a session of exactly that name. */
  hasSessionNamed(rigId: string, sessionName: string): boolean;
  /** The logical id of every node of the rig. A cheap read: it is all that deciding membership needs. */
  logicalIds(rigId: string): readonly string[];
  /** Every node of the rig: its logical id and the name of its latest session, if it has had one. Read only to say what the rig does have. */
  seatNames(rigId: string): ReadonlyArray<{ readonly logicalId: string; readonly latestSessionName: SessionName | null }>;
}

/**
 * The seat name a logical id answers to inside its rig, the part of a canonical address before `@`: a logical id with no dot is its own
 * name, `<pod>.<member>` is `<pod>-<member>`, and a dot at either end names nothing.
 *
 * This is the rule `deriveCanonicalSessionName` applies; before this module it was written a second time as a SQL CASE in startup.ts.
 */
export function seatMemberOf(logicalId: string): string | null {
  const dot = logicalId.indexOf(".");
  if (dot < 0) return logicalId;
  return dot > 0 && dot < logicalId.length - 1 ? `${logicalId.slice(0, dot)}-${logicalId.slice(dot + 1)}` : null;
}

/** First-dot canonical address for an existing logical id. */
export function canonicalSeatNameOf(logicalId: string, rigName: string): string | null {
  const dot = logicalId.indexOf(".");
  if (dot < 0) return `${logicalId}@${rigName}`;
  return dot > 0 && dot < logicalId.length - 1
    ? deriveCanonicalSessionName(logicalId.slice(0, dot), logicalId.slice(dot + 1), rigName) : null;
}

/** An address that matches no session and no seat of the locally known rig it names. Facts only. */
export interface UnmatchedDestinationSeat {
  readonly kind: "unmatched-seat";
  readonly destinationSession: string;
  /** the rig the address names */
  readonly rig: string;
  /** every canonical address the rig does have, sorted and without duplicates */
  readonly availableDestinations: readonly string[];
}

/**
 * Null when there is nothing to say: a human seat or a non-canonical address, a rig this daemon does not know (or only archived), or an
 * address that names a session or a seat of that rig. Otherwise the unmatched address, with what the rig does have.
 */
export function findUnmatchedDestination(sessionRef: string, directory: LocalSeatDirectory): UnmatchedDestinationSeat | null {
  const parsed = parseSessionName(sessionRef);
  if (isHumanSeatSessionRef(sessionRef) || parsed.kind !== "canonical") return null;
  const rigs = directory.unarchivedRigsNamed(parsed.rig);
  if (rigs.length === 0) return null;
  // Membership needs only registered names and logical seat coordinates, not the full ps projection.
  for (const rig of rigs) {
    if (directory.hasSessionNamed(rig.id, sessionRef)) return null;
    if (directory.logicalIds(rig.id).some((logicalId) => seatMemberOf(logicalId) === parsed.member)) return null;
  }
  const known = rigs.flatMap((rig) => directory.seatNames(rig.id));
  const availableDestinations = [...new Set(known.flatMap((seat) => [seat.latestSessionName, canonicalSeatNameOf(seat.logicalId, parsed.rig)])
    .filter((destination): destination is string => !!destination && parseSessionName(destination).kind === "canonical"))].sort();
  return { kind: "unmatched-seat", destinationSession: sessionRef, rig: parsed.rig, availableDestinations };
}
