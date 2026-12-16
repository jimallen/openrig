// OPR.0.4.1.6 — read-time-trust derivation for `rig scope` (FR-5).
//
// The scope-and-versioning convention §2 keystone: an `established`/`canonical`
// artifact whose `verified` is stale, absent, bare, or a not-yet-verified
// placeholder is treated as `provisional`. Trust is DERIVED at read time from
// (stage x verified) and NEVER stored (a stored composite re-rots).
//
// This is the static-artifact sibling of the daemon's skill-audit. The 90-day
// freshness window and the age test are the daemon's, read through
// `@openrig/daemon/verified-freshness`; the bare/stale/verified/missing/
// unverified_provenance taxonomy is this module's own (scope trust has two
// statuses the skill audit does not). The convention itself names no age
// window — 90 days is the load-bearing pin shared with skill-audit.
import { FRESHNESS_WINDOW_DAYS, isPastFreshnessWindow } from "@openrig/daemon/verified-freshness";

/** Re-exported for callers that name the window (the scope-trust test). */
export { FRESHNESS_WINDOW_DAYS };

export type VerifiedTrust =
  | "verified"               // <date> against <real source>, within the window
  | "stale_verified"         // <date> against <real source>, older than the window
  | "bare_verified"          // present but no parseable `<date> against <source>`
  | "missing_verified"       // absent / empty
  | "unverified_provenance"; // a tool-scaffolded placeholder source, not a real verification

export interface VerifiedTrustResult {
  status: VerifiedTrust;
  date?: string;
  source?: string;
}

const VERIFIED_RE = /^(\d{4}-\d{2}-\d{2})\s+against\s+(.+)$/i;

// Tool-written placeholder provenances. None is a real verification against a
// named source, so an established/canonical carrying one cannot coast as fresh
// (the exact "looks fresh while lying" trap §2 closes). `rig scope verified`
// replaces these with a real source.
const PLACEHOLDER_PROVENANCE_RE =
  /\bscaffold \(rig scope create\)|\bbackfill \(rig scope repair\)|\(unverified\)/i;

function isValidISODate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return false;
  // Reject overflowed components (e.g. 2026-13-99 → Date rolls over).
  return d.toISOString().slice(0, 10) === dateStr;
}

/** Classify a `verified:` frontmatter value. Mirrors skill-audit checkStaleness. */
export function deriveVerifiedTrust(verified: unknown, now: Date = new Date()): VerifiedTrustResult {
  if (typeof verified !== "string" || verified.trim().length === 0) {
    return { status: "missing_verified" };
  }
  const m = VERIFIED_RE.exec(verified.trim());
  const dateStr = m?.[1];
  const rawSource = m?.[2];
  if (!m || dateStr === undefined || rawSource === undefined) {
    return { status: "bare_verified" };
  }
  const source = rawSource.trim();
  if (!isValidISODate(dateStr)) {
    return { status: "bare_verified", date: dateStr };
  }
  if (PLACEHOLDER_PROVENANCE_RE.test(source)) {
    return { status: "unverified_provenance", date: dateStr, source };
  }
  if (isPastFreshnessWindow(new Date(dateStr), now)) {
    return { status: "stale_verified", date: dateStr, source };
  }
  return { status: "verified", date: dateStr, source };
}

export interface EffectiveStageResult {
  /** The stage as written in frontmatter (echoed, may be empty). */
  declaredStage: string;
  /** The stage to actually trust right now. */
  effectiveStage: string;
  /** True when the declared stage was downgraded by a weak `verified`. */
  downgraded: boolean;
  /** One-line why, or null when not downgraded. */
  reason: string | null;
}

/** Derive the effective (trust-adjusted) stage. Only `established`/`canonical`
 *  can be downgraded — they are the stages that claim "rely on me", so a weak
 *  `verified` knocks them back to `provisional`. wip/provisional/exits are
 *  echoed unchanged. */
export function deriveEffectiveStage(stage: unknown, verifiedStatus: VerifiedTrust): EffectiveStageResult {
  const declaredStage = typeof stage === "string" ? stage : "";
  const claimsReliable = declaredStage === "established" || declaredStage === "canonical";
  const trusted = verifiedStatus === "verified";
  if (claimsReliable && !trusted) {
    return {
      declaredStage,
      effectiveStage: "provisional",
      downgraded: true,
      reason: `${declaredStage} with ${verifiedStatus} verified -> treated as provisional (scope-and-versioning §2)`,
    };
  }
  return { declaredStage, effectiveStage: declaredStage, downgraded: false, reason: null };
}

/** Convenience: derive full read-time trust from a parsed frontmatter object. */
export function deriveScopeTrust(
  frontmatter: Record<string, unknown>,
  now: Date = new Date(),
): { verified: VerifiedTrustResult } & EffectiveStageResult {
  const verified = deriveVerifiedTrust(frontmatter["verified"], now);
  const effective = deriveEffectiveStage(frontmatter["stage"], verified.status);
  return { verified, ...effective };
}
