// workspaces-pocg.9.7 U12c-4b: RESUME-IDENTITY ATTRIBUTION as a domain function over the Session aggregate's port (workspaces-sl1, workspaces-kpp).
//
// The invariant: a session row's resume token is only ever a conversation id its own occupant reported, and a forked occupant never records an id another row holds. This is the
// one place a Claude, Codex, Pi or OMP identity is decided; the hook and runner routes are thin adapters over it. The decision reads only FACTS the port answers (the seat's current
// tenure, whether a generation is registered on it, whether the seat has another session row, which rows hold an id) and one view of the launch in flight (LaunchStanding), and it writes
// only through the port (writeResumeToken, recordHookSessionIdentity) and that view's `hold`. It reads no clock and holds no state: the time a write stamps is the adapter's.
//
// Policies, by runtime:
//  - hook policy (Claude, Codex and the rest): by where the hook's generation stands on its seat (generationStanding):
//      current, or none named (a seat OpenRig did not launch): written by its runtime's rules (Claude: recordHookSessionIdentity; others: writeResumeToken at hook rank);
//      superseded (a retiree's late hook): written nowhere;
//      launching (the seat's in-flight launch, not registered yet): held for the registration that consumes it, written nowhere now;
//      foreign (not registered, not in flight, while the seat has a current tenure: a launch the daemon forgot or abandoned): written nowhere, so a restart mid-launch fails closed;
//      unknown (no tenure row: a first-ever launch, or a seat whose history predates the ledger): written as today.
//    A ledger READ that errors fails closed (verify-qa2, second review, F3): foreign whenever the seat has any other session row (or that cannot be read either); unknown only when
//    the hook's own row is the seat's only one.
//  - runner policy (Pi, OMP; workspaces-kpp): only the seat's registered CURRENT occupant is accepted, and anything else is refused before any write.
// Accepted under either policy, the fork-only rule applies: a forked seat never takes an id another row holds, and a fork state that cannot be read fails closed.

import type { NodeId } from "./node-id.js";
import type { SessionRecords } from "./session-records.js";
import type { HookResumeIdentity, ResumeIdentityDecision, RunnerIdentityRefusal } from "./session-registry.js";

/** workspaces-kpp: the runtimes whose session identity comes from OpenRig's own runner (RPC get_state), which always carries the occupant generation it was launched with. Their identity
 *  is written only for the seat's registered current occupant: none is held for a launch in flight and none is written for a seat with no tenure, unlike a Claude or Codex hook. */
const RUNNER_REPORTED_RUNTIMES: ReadonlySet<string> = new Set(["pi", "omp"]);

/** The one view of the launch in flight that the decision needs: which generation it is, and a place to keep a hook's identity for the registration that consumes the launch. It never
 *  reserves, abandons or consumes a launch (U12c-4c owns the ledger behind it). */
export interface LaunchStanding {
  /** The generation of the seat's launch in flight (reserved, not yet registered or dropped); null for none. */
  inFlight(seat: NodeId): string | null;
  /** Keep this identity for the registration of the seat's in-flight launch of THIS generation (the last one wins). False, keeping nothing, when that generation is not the one in flight. */
  hold(seat: NodeId, generation: string, identity: HookResumeIdentity): boolean;
}

/** What one hook or runner report carries into the decision. `token: null` is an accepted identity with nothing to record (an OMP file not materialized yet): judged, written nowhere. */
export type ResumeIdentityReport = Omit<HookResumeIdentity, "token"> & { token: string | null; sessionId: string; nodeId: NodeId; generation: string | null };

type GenerationStanding = "current" | "superseded" | "launching" | "foreign" | "unknown";

/** Where a hook's generation stands on its seat. */
function generationStanding(records: SessionRecords, launches: LaunchStanding, seat: NodeId, generation: string, session: string): GenerationStanding {
  try {
    const current = records.currentTenureOf(seat);
    if (current?.generationUuid === generation) return "current";
    if (records.generationRegisteredOn(seat, generation)) return "superseded";
    if (launches.inFlight(seat) === generation) return "launching";
    return current ? "foreign" : "unknown";
  } catch {
    if (launches.inFlight(seat) === generation) return "launching";
    return records.seatHasOtherSession(seat, session) ? "foreign" : "unknown";
  }
}

/** The runner policy's generation check, in its order: the ledger is read first, so an unreadable one answers generation_resolver_error even for a post that names no generation. */
function runnerGenerationRefusal(records: SessionRecords, seat: NodeId, generation: string | null): RunnerIdentityRefusal | null {
  try {
    const current = records.currentTenureOf(seat);
    if (!generation) return "generation_unverifiable";
    if (!current || !records.generationRegisteredOn(seat, generation)) return "generation_unresolvable";
    if (current.generationUuid !== generation) return "generation_mismatch";
    return null;
  } catch {
    return "generation_resolver_error";
  }
}

/** isForkClaimingHeldToken for the write decision. A fork state that cannot be read (an older schema without nodes.continuity_outcome, or a failed query) fails closed (verify-qa2, second review,
 *  F1): the id is refused when another row holds it, which needs no fork state; and when even that cannot be read, it is refused. */
function forkClaimsHeldToken(records: SessionRecords, session: string, type: string, token: string): boolean {
  try {
    return records.isForkClaimingHeldToken(session, type, token);
  } catch {
    try {
      return records.isTokenHeldByAnotherRow(session, type, token);
    } catch {
      return true;
    }
  }
}

/** The resume-identity decision for every runtime, by policy (see the file header). `refused` only under the runner policy; otherwise the identity was accepted and `written` says whether this
 *  row's token now came from it. Throws only where the port throws outside the guarded reads (a write). */
export function decideResumeIdentity(records: SessionRecords, launches: LaunchStanding, input: ResumeIdentityReport): ResumeIdentityDecision {
  if (input.runtime !== null && RUNNER_REPORTED_RUNTIMES.has(input.runtime)) {
    const refused = runnerGenerationRefusal(records, input.nodeId, input.generation);
    if (refused) return { refused };
  } else {
    const standing = input.generation ? generationStanding(records, launches, input.nodeId, input.generation, input.sessionId) : "unknown";
    if (standing === "launching") {
      // Not a row yet: held for the registration that consumes the launch. Not persisted.
      if (input.token !== null) {
        launches.hold(input.nodeId, input.generation!, { runtime: input.runtime, type: input.type, token: input.token, ...(input.claude ? { claude: input.claude } : {}) });
      }
      return { refused: null, written: false };
    }
    if (standing === "superseded" || standing === "foreign") return { refused: null, written: false };
  }
  if (input.token === null || forkClaimsHeldToken(records, input.sessionId, input.type, input.token)) return { refused: null, written: false };
  const written = input.runtime === "claude-code" && input.claude
    ? records.recordHookSessionIdentity(input.sessionId, input.type, input.token, input.claude)
    : records.writeResumeToken(input.sessionId, input.type, input.token, "hook").written;
  return { refused: null, written };
}

/** recordHookResumeIdentity: true when an identity was written (a refusal writes nothing). */
export function recordHookResumeIdentity(records: SessionRecords, launches: LaunchStanding, input: HookResumeIdentity & { sessionId: string; nodeId: NodeId; generation: string | null }): boolean {
  const decision = decideResumeIdentity(records, launches, input);
  return decision.refused === null && decision.written;
}
