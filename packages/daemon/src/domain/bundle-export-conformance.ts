// workspaces-pocg.8 F2 (build-arch's daemon DDD review, Tier 2(e)): the rule "does this bundle's spec match the live rig it names, and
// may it be exported" lived in routes/bundles.ts next to a hand-written SQL statement. It lives here now, in the domain's words.
//
// The rig's PERSISTED topology (its `nodes` rows) is read through one outbound port, `LiveRigTopology`; the comparison itself is the
// existing `spec-live-conformance` comparators (public through spec-conformance-surface for the CLI doctor), and the export policy is a
// typed decision. The decision carries facts only: the words an operator reads (the 409 refusal, the console warning, the provenance
// stamp) are the route's.
//
// Domain core: no I/O, no framework, no persistence import.
import {
  compareSpecToLive, topologyFromLegacyRigSpec, topologyFromLiveLogicalIds, topologyFromLiveNodeIds, topologyFromRigSpec,
  type ConformanceResult,
} from "./spec-live-conformance.js";

/** Outbound port: the topology the daemon has on record for a rig, by name. */
export interface LiveRigTopology {
  /**
   * The persisted logical id of each node of the rig of that name, or null when no rig of that name is on record: an honest absence,
   * which is not drift (authoring a NEW rig is not drift). A failed read THROWS: enforcement must not turn a comparison that never
   * happened into "no drift" (that is the fail-open this guard exists to remove). Callers fail closed.
   */
  liveLogicalIds(rigName: string): ReadonlyArray<string | null> | null;
}

/**
 * Compare the spec about to be exported against the rig of the same name on record, STRUCTURED.
 *
 * Null means there is genuinely nothing to compare: no port, a spec with no `name:`, a shape that is neither pod-aware nor legacy, or no
 * rig of that name on record. A failed read propagates (see the port).
 */
export function assessSpecLiveDrift(rawParsed: unknown, live: LiveRigTopology | undefined): ConformanceResult | null {
  if (!live) return null;
  const spec = rawParsed as { name?: unknown; pods?: unknown; nodes?: unknown } | null;
  const rigName = typeof spec?.name === "string" ? spec.name : "";
  if (!rigName) return null;
  // Pod-aware and legacy specs both reach the export and both ship the same wrong artifact. One comparator, two readers: the format only
  // decides how ids are read, never what "drift" means.
  const isPodAware = Array.isArray(spec?.pods);
  const isLegacy = !isPodAware && Array.isArray(spec?.nodes);
  if (!isPodAware && !isLegacy) return null;
  const liveIds = live.liveLogicalIds(rigName);
  if (liveIds === null) return null;
  return isPodAware
    ? compareSpecToLive(topologyFromRigSpec(spec as never), topologyFromLiveLogicalIds(liveIds))
    : compareSpecToLive(topologyFromLegacyRigSpec(spec as never), topologyFromLiveNodeIds(liveIds));
}

/**
 * The same assessment for a REPORTING caller (a banner): it never throws. A banner must never be the reason an export fails, so a failed
 * read is a missing banner here. Enforcement does not share this contract: it calls `assessSpecLiveDrift` and fails closed.
 */
export function reportSpecLiveDrift(rawParsed: unknown, live: LiveRigTopology | undefined): ConformanceResult | null {
  try {
    return assessSpecLiveDrift(rawParsed, live);
  } catch {
    return null;
  }
}

/**
 * Does this spec describe a different rig than the one on record, in EITHER direction?
 *
 * Direction is not the test; disagreement is. `nodes` is the rig's PERSISTED topology, not a list of running sessions: a restore that
 * brings up seats the spec never declared produces a different rig just as surely as one that drops them.
 */
export function specDivergesFromLive(result: ConformanceResult | null): boolean {
  return result ? !result.conforms : false;
}

/** What the export does about the drift, as data. The route says it in words. */
export type BundleExportDecision =
  /** nothing to say: no comparison, or the spec and the live rig agree */
  | { readonly kind: "proceed" }
  /** the operator allowed the divergence: the export goes on and the divergence rides into the artifact's provenance */
  | { readonly kind: "proceed-stamped"; readonly drift: ConformanceResult }
  /** the spec disagrees with the rig it names and the operator did not say they mean it */
  | { readonly kind: "refuse"; readonly drift: ConformanceResult };

export function decideBundleExport(drift: ConformanceResult | null, allowDrift: boolean): BundleExportDecision {
  if (!drift || !specDivergesFromLive(drift)) return { kind: "proceed" };
  return allowDrift ? { kind: "proceed-stamped", drift } : { kind: "refuse", drift };
}
