import type { SessionName } from "./types.js";
export type { SessionName } from "./types.js";
import type { LogicalId } from "./logical-id.js";
// A session's name (workspaces-pocg.7, Tier 2d of build-arch's pocg1 review, fifth and last id). It is the name a session is registered and addressed by:
// canonical {pod}-{member}@{rig}, legacy r{NN}-{suffix}, or the name a claimed tmux session already had. A string at rest (`sessions.session_name`) and
// on the wire, a SessionName inside the daemon, so a rig id, a node id, a logical id or a queue item id can no longer be passed where a session's name
// belongs. The brand is born where a string BECOMES a session name: the derivations below, a stored row's `session_name`, a route's explicit session-name
// parameter. A REF (`--seat <ref>`: a name, a logical id or an alias) is never minted: resolving it is the lookup's job and it yields the stored name.
// The template is MessageId (seat-messaging/ports.ts), QitemId, LogicalId, RigId and NodeId.



/** Mints the brand. Checks no shape; keeps its input exactly. Only text that IS a session name is minted, never a ref that may be one. */
export function sessionName(name: string): SessionName {
  return name as SessionName;
}

/** Separators used by both seat-name composition and its storage adapters. */
export const SEAT_LOGICAL_SEPARATOR = ".";
export const SEAT_NAME_SEPARATOR = "-";
export const SEAT_RIG_SEPARATOR = "@";

/** The all-dot canonical seat name used by topology matching and lifecycle message lookup. */
export function composeSeatName(logicalId: string, rigName: string): SessionName {
  return sessionName(`${logicalId.replaceAll(SEAT_LOGICAL_SEPARATOR, SEAT_NAME_SEPARATOR)}${SEAT_RIG_SEPARATOR}${rigName}`);
}

// Session naming: canonical pod-aware format + legacy flat-node format.
// Canonical: {pod}-{member}@{rig} — human-authored, system-validated.
// Legacy: r{NN}-{suffix} — for flat rigs without pods.

const LEGACY_SESSION_NAME_PATTERN = /^r\d{2}-.+$/;
const MANAGED_STEM_PATTERN = /^r\d{2}(?:-|$)/;
const ALLOWED_CHARS_PATTERN = /^[a-zA-Z0-9\-_.@]+$/;

/**
 * Derive a canonical session name from pod, member, and rig name.
 * Pure concatenation — no normalization, no heuristics.
 */
export function deriveCanonicalSessionName(
  podName: string,
  memberName: string,
  rigName: string
): SessionName {
  return sessionName(`${podName}-${memberName}@${rigName}`);
}

/**
 * Legacy session-name derivation for flat rigs without pods.
 * Dots in logicalId are normalized to underscores (tmux compat).
 */
export function deriveSessionName(
  rigName: string,
  logicalId: LogicalId
): SessionName {
  const stem = MANAGED_STEM_PATTERN.test(rigName) ? rigName : `r00-${rigName}`;
  // tmux replaces dots with underscores in session names — normalize to match
  const safeId = logicalId.replace(/\./g, "_");
  return sessionName(`${stem}-${safeId}`);
}

/**
 * Validate a session name. Accepts both:
 * - Legacy: r{NN}-{suffix}
 * - Canonical: {something}@{something} with all chars in allowed set
 * Both branches enforce the allowed character set.
 */
export function validateSessionName(name: string): boolean {
  if (!name || !ALLOWED_CHARS_PATTERN.test(name)) return false;
  // Canonical: contains @
  if (name.includes("@")) return true;
  // Legacy: r{NN}-{suffix}
  return LEGACY_SESSION_NAME_PATTERN.test(name);
}

/**
 * OF-75 — a claimed session keeps the name its tmux session already has, so the canonical-shape rule of
 * validateSessionName does not apply; the character set does. Names reach typed command lines, so a name outside
 * the set (a space, `;`, a quote, a newline) is refused rather than recorded.
 */
export function validateClaimedSessionName(name: string): boolean {
  return typeof name === "string" && name.length <= MAX_CLAIMED_SESSION_NAME_LENGTH && ALLOWED_CHARS_PATTERN.test(name);
}

/** OF-108: a claimed name is at most this long. The longest name on a live host is 38 characters; the bound keeps a
 *  typed line built from the name (the resume probe types it twice-quoted beside a token) inside a pane's input limit
 *  and keeps the registry's refusal message short. */
export const MAX_CLAIMED_SESSION_NAME_LENGTH = 200;

/**
 * Validate characters in a session name component.
 * Returns null if valid, or an error string with the specific invalid character.
 */
export function validateSessionNameChars(
  value: string,
  label: string
): string | null {
  if (!value) return `${label} must not be empty`;
  for (const ch of value) {
    if (!ALLOWED_CHARS_PATTERN.test(ch)) {
      return `${label} "${value}" contains "${ch}" — tmux session names allow: a-z, A-Z, 0-9, -, _, ., @`;
    }
  }
  return null;
}

/**
 * Validate all three components of a canonical session name.
 * Returns an array of errors (empty if valid).
 */
export function validateSessionComponents(
  podName: string,
  memberName: string,
  rigName: string
): string[] {
  const errors: string[] = [];

  if (!podName) {
    errors.push("pod name must not be empty");
  } else {
    const err = validateSessionNameChars(podName, "pod name");
    if (err) errors.push(err);
    if (podName.includes("@")) {
      errors.push('pod name must not contain "@" — it separates the member from the rig');
    }
  }

  if (!memberName) {
    errors.push("member name must not be empty");
  } else {
    const err = validateSessionNameChars(memberName, "member name");
    if (err) errors.push(err);
    if (memberName.includes("@")) {
      errors.push('member name must not contain "@" — it separates the member from the rig');
    }
  }

  if (!rigName) {
    errors.push("rig name must not be empty");
  } else {
    const err = validateSessionNameChars(rigName, "rig name");
    if (err) errors.push(err);
  }

  return errors;
}
// ============================================================================
// OPR.0.4.6.MH1 FR-8 — THE session-name parse contract (parity-pinned).
//
// CANONICAL HOME: packages/daemon/src/domain/session-name.ts. The CLI and UI
// carry identical copies of this block (packages/cli/src/session-name.ts,
// packages/ui/src/lib/session-name.ts) because workspaces do not
// cross-import; the shared-vector parity test
// (packages/daemon/test/session-name-parity.test.ts) runs ONE vector set
// across all three copies — a divergence there means a copy drifted (the
// hosts-registry twin discipline; arch B2 ruling). Edit the daemon copy
// first, then mirror verbatim.
//
// SEMANTICS (pinned to the queue-destination gate, the archetype site):
// - member = everything before the FIRST "@" (non-empty); rig = everything
//   after it (non-empty, MAY contain further "@"s). The greedy rig is
//   load-bearing: "member@rig@x" parses as rig "rig@x", so the registry
//   lookup misses and the queue gate rejects with the SAME
//   unknown_destination_rig error as before this contract existed — host
//   NEVER rides in-band in the session string (BR-1).
// - Human-seat refs (human@kernel / human-<x>@host) are CLASSIFIED BEFORE
//   any parse wherever the distinction matters: call isHumanSeatSessionRef
//   first, as the queue gate does.
// - Legacy flat-rig names (r{NN}-suffix) remain valid NON-canonical names;
//   they carry no rig binding.
// - Exactly ONE structured malformed shape ("malformed_session_name") —
//   no site invents its own.
// - parseSessionName does NOT trim and does NOT validate the character set
//   (validateSessionName owns chars); callers that trimmed before this
//   contract keep trimming — the migration is behavior-identical for every
//   accepted string.
// ============================================================================

export type ParsedSessionName =
  | { kind: "canonical"; member: string; rig: string }
  | { kind: "legacy"; name: string }
  // A2 4th leg — virtual-domain ref (<local>@external). `local` is verbatim up to
  // the domain "@" (the scheme leg, slack:U..., rides `local` LEXICALLY; the
  // registered-vs-scheme split is a GATEWAY parse, never the classifier's).
  | { kind: "external"; local: string; domain: string }
  | { kind: "malformed"; error: "malformed_session_name"; input: string };

const HUMAN_SEAT_SESSION_REF_PATTERN = /^human(?:-[A-Za-z0-9._-]+)?@(kernel|host)$/;
const LEGACY_FLAT_SESSION_PATTERN = /^r\d{2}-.+$/;
// A2 4th leg — CLOSED virtual-domain token set as a NAMED CONSTANT beside the
// pattern (arch: not inline alternation; lexical-only pure fn, no state/IO).
// Future domain words extend this array (e.g. @a2a) as explicit alternation.
// Admission (is this @external ref registered?) is NOT here — it is the A1/A4
// gateway's job; the classifier only recognizes the lexical shape.
export const VIRTUAL_DOMAIN_TOKENS = ["external"] as const;
const VIRTUAL_DOMAIN_SESSION_REF_PATTERN = new RegExp(
  `^[A-Za-z0-9._:-]+@(${VIRTUAL_DOMAIN_TOKENS.join("|")})$`
);

/** Arch tooth 1: human-CLASS classification runs BEFORE any parse at sites where
 *  the human/agent distinction matters (the queue-destination gate + attention
 *  union). A2 widened it: virtual-domain refs (<local>@external) are human-CLASS
 *  too (they join human-route enforcement; NEVER a silent agent-class downgrade).
 *  Admission stays at the A1/A4 gateway. */
export function isHumanSeatSessionRef(sessionRef: string): boolean {
  return HUMAN_SEAT_SESSION_REF_PATTERN.test(sessionRef) ||
    VIRTUAL_DOMAIN_SESSION_REF_PATTERN.test(sessionRef);
}

export function parseSessionName(raw: string): ParsedSessionName {
  // Precedence (arch): human -> EXTERNAL -> canonical -> legacy -> malformed. The
  // virtual-domain leg MUST precede canonical, else "mike@external" parses as
  // member=mike rig=external; A1's rig-name reservation keeps that unambiguous.
  if (VIRTUAL_DOMAIN_SESSION_REF_PATTERN.test(raw)) {
    const domainAt = raw.lastIndexOf("@");
    return { kind: "external", local: raw.slice(0, domainAt), domain: raw.slice(domainAt + 1) };
  }
  const at = raw.indexOf("@");
  if (at > 0 && at < raw.length - 1) {
    return { kind: "canonical", member: raw.slice(0, at), rig: raw.slice(at + 1) };
  }
  if (at === -1 && LEGACY_FLAT_SESSION_PATTERN.test(raw)) {
    return { kind: "legacy", name: raw };
  }
  return { kind: "malformed", error: "malformed_session_name", input: raw };
}

/** Display: the member/local leg — text before the first "@", or the whole
 *  string when no "@" is present (the shipped split("@")[0] rendering,
 *  verbatim: "@rig" yields ""). */
export function sessionMemberLabel(session: string): string {
  const at = session.indexOf("@");
  return at === -1 ? session : session.slice(0, at);
}

/** Routing/grouping: the rig leg of a canonical name, else undefined. */
export function sessionRigOf(session: string): string | undefined {
  const parsed = parseSessionName(session);
  return parsed.kind === "canonical" ? parsed.rig : undefined;
}

/** workspaces-q082e (R147 F1): the rig a seat owner belongs to, for a record that names none. A human-class or virtual-domain reference
 *  (human@kernel, human-ops@host, mike@external) is not a seat of any rig, so it owns none, even where its text parses like member@rig. */
export function seatOwnerRigOf(session: string): string | undefined {
  return isHumanSeatSessionRef(session) ? undefined : sessionRigOf(session);
}
