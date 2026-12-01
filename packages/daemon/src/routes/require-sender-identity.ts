import type { Context } from "hono";
import { getSelfHostId } from "../domain/hosts/fanout-contract.js";
import type { IdentityProvenance } from "../domain/identity-provenance.js";
import type { SeatCredentialAnswer } from "../domain/seat-identity/seat-credentials.js";
import type { SeatActingRoute } from "../domain/seat-identity/seat-acting-routes.js";
import { presentedBearer, requestPeer } from "../middleware/auth-bearer-token.js";

/**
 * P21 sender-provenance chokepoint — the ONE shared route helper that generalizes P18's inline
 * `/inbox/drop` form (b2437104) across every caller-identity site. The acting seat's identity is
 * DERIVED from the authenticated transport header the CLI's DaemonClient stamps once from the seat
 * env (X-OpenRig-Session), and the row records WHICH ERA that derivation came from.
 *
 * P18 DELIVER-AND-LABEL (founder ruling, over-engineering audit — the refusals are deleted). The two
 * refusals this helper used to raise both asserted "this sender is ILLEGITIMATE" when the only thing
 * actually known was "I cannot verify this sender at this boundary". Those are different claims and
 * the system was making the confident one:
 *   - 401 `unattributable_sender` (header absent) — DELETED. A missing header means the sender cannot be
 *     certified at this boundary; the honest response is to DELIVER and record the weaker era-stamp
 *     `claimed:v1`.
 *   - 409 `identity_mismatch` (body claim ≠ transport identity) — DELETED (PM, 2026-08-11, ruling (A):
 *     both refusals die, folded into this ONE sweep — the earlier one-atom-each split was retired as
 *     unnecessary ceremony). A certified wire identity is exactly why refusing was wrong: the wire decides
 *     the actor and the body never does, so a disagreeing body claim is NOISE TO BE SUPERSEDED, not a
 *     reason to refuse. Deliver under the wire identity, labelled transport:v1; the discrepancy is NOT
 *     persisted (no new field/schema). The byte-identical 409 in resolveActorWithDeferral (below) is
 *     retired the same way so the two sibling helpers agree on the supersede rule.
 *
 * With NEITHER a transport header NOR a body actor there is no actor to put on the ledger row at all, so
 * the caller is asked for the missing parameter (400 `actor_required`) — the same shape PM ruled a
 * deliberate keep at queue.ts:215. Requiring a present-but-absent parameter is honest help; it is not a
 * refusal of a named sender.
 *
 * The label half is NOT new machinery: `resolveRecordedProvenance` below already degrades down as its
 * default branch, and `resolveActorWithDeferral` already did deliver-and-label on founder-visible
 * surfaces. This extends that existing, correctly-degrading pattern to the sites that used to refuse.
 */
export const SENDER_IDENTITY_HEADER = "x-openrig-session";
export const ORIGIN_UNKNOWN_HEADER = "x-openrig-origin-unknown";

/**
 * #131 — ONE canonicalizer for the transport identity. Inside one instance a seat is bare `member@rig`
 * (local-bare-identity invariant), but the CLI host-qualifies its sender with THIS daemon's own
 * self-host id whenever its loopback locality probe is slow or fails (client.ts identityHeaders), so a
 * loaded daemon saw `member@rig@<selfHostId>` and every strict actor compare (claim, unclaim, handoff…)
 * refused the seat's own work. A trailing `@<selfHostId>` names this host, so it resolves to the local
 * canonical seat. A FOREIGN host qualifier is a genuine cross-host origin and is preserved verbatim; an
 * unqualified name, a pre-boot (null) self id, or a shape that is not member@rig@host is unchanged.
 * Case-sensitive, matching resolvesToLocalHost.
 *
 * Scope: this canonicalizes the SENDER only. The CLI cannot fix it at the source, because a slow or
 * failed locality probe is precisely the case where the CLI knows least; the daemon knows its own id.
 * Destinations are deliberately untouched: a self-suffixed destination still refuses with the C4
 * teaching (destinationRigTeaching in queue-repository.ts) and is never auto-stripped here.
 */
export function canonicalSenderSession(session: string, selfId: string | null = getSelfHostId()): string {
  if (!selfId) return session;
  const parts = session.split("@");
  if (parts.length !== 3 || parts.some(p => !p) || parts[2] !== selfId) return session;
  return `${parts[0]}@${parts[1]}`;
}

/** The trimmed, canonicalized transport identity (X-OpenRig-Session), or undefined when absent/blank. */
function namedSenderSession(c: Context): string | undefined {
  const raw = c.req.header(SENDER_IDENTITY_HEADER)?.trim();
  return raw ? canonicalSenderSession(raw) : undefined;
}

export function transportSenderSession(c: Context): string | undefined {
  const session = namedSenderSession(c);
  if (session && session.split("@").length < 3 && requestPeer(c) === "remote" && !credentialProvesSeat(c, session)) return undefined;
  return session;
}

/** workspaces-8en0: what the request's seat credential said, as the server middleware resolved it (absent when the daemon has none wired). */
export function seatCredentialAnswer(c: Context): SeatCredentialAnswer {
  return (c.get("seatCredentialAnswer" as never) as SeatCredentialAnswer | undefined) ?? { kind: "absent" };
}

/** workspaces-8en0: true when the request carries a live seat credential for exactly this seat (the name the header gave). */
export function credentialProvesSeat(c: Context, session: string): boolean {
  const answer = seatCredentialAnswer(c);
  return answer.kind === "seat" && answer.sessionName === session;
}

/** workspaces-8en0: whether `route` enforces the seat credential on this daemon (identity.seat_credential.enforce, set on the context by server.ts). */
export function enforcesSeatCredential(c: Context, route: SeatActingRoute): boolean {
  return ((c.get("seatCredentialEnforce" as never) as ReadonlySet<string> | undefined) ?? new Set<string>()).has(route);
}

/**
 * workspaces-8en0 (8en0 design §7, as changed after review on 2026-11-28): on an enforcing acting route, a request whose X-OpenRig-Session names
 * a seat of this host is refused unless its seat credential proves that same seat. Refused, never read as "no identity": a seat's CLI sends
 * this home's terminal token on every request, so "no identity" would give a seat that misstates its name the plain shell's reading. Null (go
 * on) for a headerless request with no credential, a headerless request with a live credential (whose actor is resolved below),
 * a foreign-qualified sender (member@rig@otherhost), a proven seat, or a route that does not enforce.
 */
export function unprovenSeatRefusal(c: Context, route: SeatActingRoute): Response | null {
  const session = namedSenderSession(c);
  const answer = seatCredentialAnswer(c);
  if (!session) {
    if (!enforcesSeatCredential(c, route) || answer.kind === "absent" || answer.kind === "seat") return null;
    return c.json({ error: "seat_credential_required", message: `The seat credential is ${answer.kind}; it cannot act on ${route}. Nothing was changed.` }, 403);
  }
  if (session.split("@").length >= 3 || (requestPeer(c) !== "remote" && !enforcesSeatCredential(c, route)) || credentialProvesSeat(c, session)) return null;
  const why = answer.kind === "absent" ? "this request carries no seat credential"
    : answer.kind === "seat" ? "its seat credential is another seat's"
    : `its seat credential is ${answer.kind}`;
  return c.json({
    error: "seat_credential_required",
    message: `${session} cannot act here: this route (${route}) acts only for a seat its launch credential proves, and ${why}. ` +
      "Run the command from that seat's own shell, where OPENRIG_SEAT_CREDENTIAL is set at launch; a seat launched before this daemon minted " +
      "credentials gets one when it is relaunched. Nothing was changed.",
  }, 403);
}

/** On an enforcing route, a live credential also identifies a seat when the session header is missing. */
export function actingSenderSession(c: Context, route: SeatActingRoute): string | undefined {
  const named = transportSenderSession(c);
  if (named || namedSenderSession(c) || !enforcesSeatCredential(c, route)) return named;
  const answer = seatCredentialAnswer(c);
  return answer.kind === "seat" ? answer.sessionName : undefined;
}

function transportProvenance(c: Context): Exclude<IdentityProvenance, "relay:v1"> {
  if (c.req.header(ORIGIN_UNKNOWN_HEADER) === "true") return "origin-unknown:v1";
  // workspaces-8en0 (label mode): the header still decides the actor; a live credential for that same seat labels the row as proven by it.
  const session = transportSenderSession(c);
  return session !== undefined && credentialProvesSeat(c, session) ? "seat-credential:v1" : "transport:v1";
}

export type SenderIdentity =
  // `provenance` is the NON-RELAY subset — this helper only ever derives locally: transport:v1 when the
  // header proved it here, claimed:v1 when it did not. relay:v1 belongs to the cross-host forward and is
  // decided by resolveRecordedProvenance, never here.
  | { ok: true; session: string; provenance: Exclude<IdentityProvenance, "relay:v1"> }
  | { ok: false; response: Response };

export function requireSenderIdentity(
  c: Context,
  opts?: { verb?: string; bodyClaim?: string | null },
): SenderIdentity {
  const verb = opts?.verb ?? "this action";
  const session = transportSenderSession(c);
  const claim = opts?.bodyClaim?.trim();
  if (session) {
    // Transport path — the header PROVED the actor at this hop. P18 SWEEP: the wire SUPERSEDES any body
    // claim (the 409 identity_mismatch refusal is retired). A disagreeing body actor is noise to be
    // superseded, not an attack to refuse — the wire decides the actor, the body never does. Deliver
    // under the transport seat identity, preserving any unknown-origin marker; the discrepancy is not
    // persisted (ruling (A) — no new field/schema). `claim` is intentionally ignored on this path.
    return { ok: true, session, provenance: transportProvenance(c) };
  }
  // No transport identity: deliver under the body-declared actor, labelled honestly as claimed-era.
  if (claim) return { ok: true, session: claim, provenance: "claimed:v1" };
  // Neither a derived identity nor a declared one — nothing to attribute the row to. Parameter
  // completeness, not distrust.
  return {
    ok: false,
    response: c.json({
      error: "actor_required",
      message:
        `Cannot record ${verb}: no authenticated transport identity (X-OpenRig-Session absent) and no ` +
        "actor named in the request body. The channel of record needs an actor to attribute the row to — " +
        "name one, or run from a managed seat so the identity is derived for you.",
    }, 400),
  };
}

/**
 * P21 — the CLOSED era-provenance union stamped on identity-carrying rows (PM-ratified pin). A shared
 * type so every producer (this helper, the forwarding re-stamp, the recorded-provenance decider) speaks
 * the same closed alphabet:
 *   - `transport:v1` — derived from the transport chokepoint (X-OpenRig-Session on a local request).
 *   - `origin-unknown:v1` — seat known, originating instance unavailable; carried unchanged across hops.
 *   - `relay:v1`     — a forwarding daemon re-stamped from its OWN authenticated context (cross-host).
 *   - `claimed:v1`   — a founder-visible-surface UI/MCP tap under a not-yet-plumbed principal (the named
 *                      deferral); honest "pre-verification" of a TODAY actor.
 * NULL / absent is deliberately NOT a member — it is reserved for pre-sweep-legacy / unstamped rows, so a
 * legacy row stays distinguishable from a `claimed:v1` tap today (the era boundary). A forward must
 * PRESERVE `claimed:v1` (never upgrade it to transport:v1/relay:v1 — that would launder unverified→verified).
 */
/**
 * workspaces-kzjz: the one writer of the tokens presentsHeldBearer reads, on a request's context (server.ts composition; a test that builds its
 * own app). `anyPeer` counts from any peer (the terminal token); `localOnly` only from a loopback or in-process peer (the operator token, which an
 * approved pairing hands to the paired host). Blank and absent tokens are dropped; a token in both lists is local-only.
 */
/** What holdBearerTokens needs of a request context: its setter (any Hono Context, whatever its env and input types). */
export interface BearerContextSlot { set(key: never, value: never): void }
export function holdBearerTokens(c: BearerContextSlot, tokens: { anyPeer: ReadonlyArray<string | null | undefined>; localOnly?: ReadonlyArray<string | null | undefined> }): void {
  const present = (list: ReadonlyArray<string | null | undefined>) => list.map((t) => t?.trim() ?? "").filter((t) => t.length > 0);
  const localOnly = present(tokens.localOnly ?? []);
  c.set("heldBearerTokens" as never, present(tokens.anyPeer).filter((token) => !localOnly.includes(token)) as never);
  c.set("localBearerTokens" as never, localOnly as never);
}

/**
 * workspaces-kzjz (CoS rulings 2026-11-28 15:13Z): true when the request presents a bearer this daemon holds (the terminal or the
 * operator token). Every process of the daemon's user can read those tokens, so this proves "a process of this user", never which seat:
 * it is what a missing identity or a body-named actor must show before it may act. With no token held it is false.
 */
export function presentsHeldBearer(c: Context): boolean {
  // heldBearerTokens count from any peer (the terminal token); localBearerTokens only from a loopback or in-process peer (the operator token,
  // which an approved pairing hands to the paired host, so from beyond loopback it names a paired host, not this user here).
  const anyPeer = (c.get("heldBearerTokens" as never) as readonly string[] | undefined) ?? [];
  const localOnly = requestPeer(c) === "remote" ? [] : ((c.get("localBearerTokens" as never) as readonly string[] | undefined) ?? []);
  const held = [...anyPeer, ...localOnly];
  if (held.length === 0) return false;
  return presentedBearer(c.req.header("Authorization") ?? c.req.header("authorization"), held) === "matches";
}

/** Loopback is trusted for local operations; remote callers must prove a held bearer. */
export function localPeerOrHeldBearer(c: Context): boolean {
  return requestPeer(c) === "loopback" || presentsHeldBearer(c);
}

/**
 * workspaces-kzjz D1: the actor of a route that decides by the actor (it claims, updates or hands on another seat's work, absorbs or
 * denies an inbox entry, approves a scope, records a judgment, holds a classifier lease). The transport header decides, as in
 * requireSenderIdentity. Without it, an actor named in the body acts only when the request also presents a held bearer (the plain
 * shell, the web UI: provenance claimed:v1); otherwise the caller is asked to run from a seat (400 actor_required). Routes that only
 * record who did something keep requireSenderIdentity.
 */
export function requireActingIdentity(c: Context, opts: { verb: string; route: SeatActingRoute; bodyClaim?: string | null }): SenderIdentity {
  const refused = unprovenSeatRefusal(c, opts.route);
  if (refused) return { ok: false, response: refused };
  const session = actingSenderSession(c, opts.route);
  const claim = opts.bodyClaim?.trim();
  if (session) {
    if (!namedSenderSession(c) && claim && canonicalSenderSession(claim) !== session) {
      return { ok: false, response: c.json({ error: "seat_credential_mismatch", message: `The credential names ${session}, not ${claim}. Nothing was changed.` }, 403) };
    }
    return { ok: true, session, provenance: !namedSenderSession(c) ? "seat-credential:v1" : transportProvenance(c) };
  }
  if (claim && localPeerOrHeldBearer(c)) return { ok: true, session: claim, provenance: "claimed:v1" };
  return {
    ok: false,
    response: c.json({
      error: "actor_required",
      message:
        `Cannot ${opts.verb}: it acts as a seat, and this request carries no seat identity (X-OpenRig-Session absent)` +
        (claim ? ` and no bearer this daemon holds, so the actor named in the body (${claim}) cannot act.` : " and names no actor.") +
        " Run it from the seat, where its identity is set for you, or set OPENRIG_SESSION_NAME to the seat that acts.",
    }, 400),
  };
}

export type { IdentityProvenance };   // declared in the domain (workspaces-pocg.16); re-exported for the routes and tests that name it here

export type ActorWithDeferral =
  // provenance is the NON-RELAY subset: this helper only ever produces transport:v1 (header present) or
  // claimed:v1 (the deferral); relay:v1 belongs to the cross-host forward, not a local route derivation.
  | { ok: true; session: string; provenance: Exclude<IdentityProvenance, "relay:v1"> }
  | { ok: false; response: Response };

/**
 * P21 §2 + rail-addendum d00c468d — the FOUNDER-VISIBLE-surface variant of requireSenderIdentity.
 * Header PRESENT ⇒ identical transport derivation (derive + wire-SUPERSEDES a disagreeing body claim +
 * `transport:v1`); the former 409-on-mismatch is RETIRED (P18 ruling A) — the wire decides the actor and
 * the body is superseded, not refused.
 * Header ABSENT ⇒ the body-supplied actor is recorded as the DECLARED claimed-era variant `claimed:v1`
 * (a TODAY tap under a not-yet-plumbed principal — honest "pre-verification", distinct from a legacy null
 * row). This is NEVER silent-accept — the claimed:v1 era-stamp IS the visible gap — and NEVER silent-break.
 * A body actor is still required (some actor must be on the record); its verification is the named gap
 * whose owner + plumbing-path are documented per increment. Use ONLY on surfaces PM-ruled founder-
 * visible-flow-breaking (d00c468d: ui review approve/resolve/refreeze + useFiles write); everything else
 * uses requireSenderIdentity. Post-P18 the two helpers SHARE the deliver-and-label semantics (both
 * supersede a mismatched body, both deliver header-absent under claimed:v1); this helper's remaining
 * distinction is its surface scope, not a different refusal behavior.
 */
export function resolveActorWithDeferral(
  c: Context,
  opts?: { verb?: string; bodyClaim?: string | null },
): ActorWithDeferral {
  const verb = opts?.verb ?? "this action";
  const session = transportSenderSession(c);
  const claim = opts?.bodyClaim?.trim();
  if (session) {
    // Transport path (CLI/DaemonClient stamped the header). P18 SWEEP: the wire SUPERSEDES any body
    // claim — the 409 identity_mismatch is retired here too, so the two sibling helpers agree that a
    // disagreeing body actor is noise to be superseded, never an attack to refuse. Deliver under the
    // transport seat identity, preserving any unknown-origin marker; the discrepancy is not persisted.
    return { ok: true, session, provenance: transportProvenance(c) };
  }
  // Header absent = the browser UI / MCP path → NAMED DEFERRAL (never-break): record the body actor as
  // the DECLARED claimed-era variant `claimed:v1` (not null). A claimed-era actor is still required.
  if (!claim) {
    return {
      ok: false,
      response: c.json({
        error: "actor_required",
        message:
          `Refusing ${verb}: no authenticated transport identity (X-OpenRig-Session absent) and no body ` +
          "actor to record. The channel of record needs at least a claimed-era actor.",
      }, 400),
    };
  }
  return { ok: true, session: claim, provenance: "claimed:v1" };
}

/**
 * The wire header a FORWARDING daemon stamps to carry the provenance it resolved for the actor it is
 * re-stamping, so the origin hop records the TRUTH about that actor's verification instead of inferring
 * it from the mere presence of a re-stamped X-OpenRig-Session. SAME token alphabet as the store
 * (IdentityProvenance) — never an ad-hoc string. Its absence is meaningful (see resolveRecordedProvenance).
 */
export const IDENTITY_PROVENANCE_HEADER = "x-openrig-provenance";
/** Set by a forwarding daemon to mark "this arrived via a relay hop" (the actor was derived elsewhere). */
export const RELAY_HEADER = "x-openrig-relay";

/**
 * P21 §4 — the SOLE decider of the provenance RECORDED on a row (rail 2: exactly one place can ever say
 * `transport:v1`, and only when the transport actually proved it at THIS hop). `identity` is the local
 * derivation from resolveActorWithDeferral (transport:v1 = header present; claimed:v1 = the deferral).
 *
 * Direct request (no relay hop): record exactly what this hop proved — identity.provenance verbatim.
 *
 * Relayed request (a forwarding daemon re-stamped the header): NEVER `transport:v1` — the actor was, at
 * best, verified ONE HOP AWAY, so the strongest honest claim is `relay:v1`, and ONLY when the forwarder
 * explicitly carried a `transport:v1` marker. Rail 1 — DEGRADE DOWN AS THE DEFAULT BRANCH: any other
 * carried value, AND a MISSING marker (an old forwarder that predates this plumbing), records `claimed:v1`.
 * NB the honesty nuance: a missing marker and a forwarder-declared `claimed:v1` are INDISTINGUISHABLE here
 * and that is correct — both are "not verified at this boundary". `claimed:v1` on a relayed row therefore
 * means "unverified", NEVER proof the origin action was a UI tap. Uncertainty weakens the claim; it can
 * never strengthen it — a claimed-era actor can never be laundered into a verified one across a hop.
 */
export function resolveRecordedProvenance(
  c: Context,
  identity: { provenance: Exclude<IdentityProvenance, "relay:v1"> },
): IdentityProvenance {
  const relayed = !!c.req.header(RELAY_HEADER)?.trim();
  if (c.req.header(ORIGIN_UNKNOWN_HEADER) === "true") return "origin-unknown:v1";
  if (!relayed) return identity.provenance; // transport:v1 (proven here) | claimed:v1 (the deferral)
  const carried = c.req.header(IDENTITY_PROVENANCE_HEADER)?.trim();
  // workspaces-8en0: a forwarder's seat-credential:v1 is, here, one hop away, so relay:v1, as transport:v1 is.
  return carried === "origin-unknown:v1" ? carried : carried === "transport:v1" || carried === "seat-credential:v1" ? "relay:v1" : "claimed:v1";
}
